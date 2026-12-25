import { describe, expect, it, vi } from 'vite-plus/test';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import type { DriftOutcome } from '../../../src/cli/commands/drift/outcome.js';
import type {
  RevertDriftedOutcomeArgs,
  RevertTally,
} from '../../../src/cli/commands/drift/revert.js';
import { revertDriftedOutcome } from '../../../src/cli/commands/drift/revert-outcome.js';
import { DriftSecretResolvers } from '../../../src/cli/commands/drift/secret-resolution.js';
import { reconcileImportedProperties } from '../../../src/cli/commands/import/pending-changes.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';

import { withChangedElbv2Attributes } from '../../../src/provisioning/elbv2-attributes-patch.js';

const region = 'us-east-1';
const producerRegions = { regions: [region], complete: true };
const logger = new ConsoleLogger('error', false);
type Bag = Record<string, unknown>;

async function compare(resource: ResourceState, aws: Bag, provider = {} as ResourceProvider) {
  const outcomes: DriftOutcome[] = [];
  await compareDriftReadback({
    region,
    resource,
    aws,
    provider,
    logicalId: 'Resource',
    outcomes,
    logger,
    producerRegions,
    secretResolvers: new DriftSecretResolvers(region),
    stackSecretNames: new Map(),
    printing: new Map(),
    secrets: new Map(),
    resolvePrincipalUniqueId: async () => undefined,
    readOnlyPathsLookup: Promise.resolve([]),
  });
  expect(outcomes).toHaveLength(1);
  return outcomes[0]!;
}

// Drive the real comparison, overlay and provider call through to the JSON patch.
async function revert(resource: ResourceState, aws: Bag) {
  const update = vi.fn(
    async (_id: string, physicalId: string, _type: string, _desired: Bag, _previous: Bag) => ({
      physicalId,
      wasReplaced: false,
    })
  );
  const provider = { update } as unknown as ResourceProvider;
  const outcome = await compare(resource, aws, provider);
  if (outcome.kind !== 'drifted') throw new Error(outcome.kind);
  const stackName = 'TestStack';
  const tally: RevertTally = {
    totalFailed: 0,
    totalSucceeded: 0,
    totalUnsupported: 0,
    totalUnresolvable: 0,
    totalSiblingRefused: 0,
    reverted: [],
  };
  await revertDriftedOutcome({
    sentByFailedUpdates: async () => new Map(),
    logger,
    tally,
    outcome,
    stackTypes: new Set([resource.resourceType]),
    report: {
      stackName,
      region,
      outcomes: [outcome],
      producerRegions,
      etag: 'etag',
      migrationPending: false,
      warnings: [],
      state: {
        version: 7,
        stackName,
        region,
        resources: { Resource: resource },
        outputs: {},
        lastModified: 0,
      },
    },
    scope: {
      registry: { getProviderFor: () => ({ provider, provisionedBy: resource.provisionedBy }) },
    } as unknown as RevertDriftedOutcomeArgs['scope'],
    revertSecretResolvers: new DriftSecretResolvers(region),
    revertProducerRegions: producerRegions,
    narrowedByLogicalId: new Map(),
    reRecordedByLogicalId: new Map(),
    settledByRevert: new Map(),
    writeOnlyResend: [],
    writeOnlyLookupFailed: false,
    createOnlyDrift: [],
    unsetKeys: undefined,
  });
  expect(tally.totalSucceeded).toBe(1);
  expect(update).toHaveBeenCalledTimes(1);
  const [, , , desired, previous] = update.mock.calls[0]!;
  return { desired, previous, reverted: tally.reverted[0]! };
}

describe.each([
  ['LoadBalancer', 'LoadBalancerAttributes', 'idle_timeout.timeout_seconds'],
  ['Listener', 'ListenerAttributes', 'routing.http.response.server.enabled'],
  ['TargetGroup', 'TargetGroupAttributes', 'deregistration_delay.timeout_seconds'],
] as const)('preserves unowned %s attributes (#8332)', (kind, name, key) => {
  const type = 'AWS::ElasticLoadBalancingV2::' + kind;
  const wanted = { Key: key, Value: '90' };
  const extra = { Key: 'deletion_protection.enabled', Value: 'false' };
  const properties = { [name]: [wanted] };
  const aws = { [name]: [{ ...wanted, Value: '80' }, extra] };
  const late = { [name]: [aws[name]![0], { ...extra, Value: 'true' }] };

  it('compares only declared keys without an observation', async () => {
    const resource = {
      resourceType: type,
      physicalId: 'arn',
      provisionedBy: 'cc-api',
      properties,
    } as const;
    const live = { [name]: [extra, wanted] };
    expect((await compare(resource, live)).kind).toBe('clean');
    const mismatch = await compare(resource, aws);
    if (mismatch.kind !== 'drifted') throw new Error(mismatch.kind);
    expect(mismatch.changes[0]?.awsValue).toHaveLength(2);
    expect(mismatch.changes[0]?.awsValue).toEqual(expect.arrayContaining(aws[name]!));
    expect((await compare(resource, { [name]: [extra] })).kind).toBe('drifted');
    expect((await compare(resource, { [name]: [wanted, wanted] })).kind).toBe('drifted');
    expect((await compare({ ...resource, observedProperties: properties }, live)).kind).toBe(
      'drifted'
    );
    expect((await compare({ ...resource, provisionedBy: 'sdk' }, live)).kind).toBe('clean');
    expect((await compare({ ...resource, provisionedBy: 'sdk' }, aws)).kind).toBe('drifted');
    expect(
      (await compare({ ...resource, provisionedBy: 'sdk', observedProperties: properties }, live))
        .kind
    ).toBe('drifted');
  });

  it.each([true, false])(
    'retains only baseline keys even after a second read (observed: %s)',
    async (observed) => {
      const baseline = observed ? { [name]: [wanted, extra] } : properties;
      const { desired, previous } = await revert(
        {
          resourceType: type,
          physicalId: 'arn',
          provisionedBy: 'cc-api',
          properties,
          ...(observed && { observedProperties: baseline }),
        },
        aws
      );
      expect(previous).toEqual(aws);
      expect(desired[name]).toEqual(baseline[name]);
      const patch = new JsonPatchGenerator().generatePatch(previous, desired);
      for (const model of [late, undefined]) {
        const wire = await withChangedElbv2Attributes(type, patch, {
          readRequired: async () => model,
        });
        expect(wire).toEqual([{ path: '/' + name, op: 'add', value: baseline[name] }]);
      }
    }
  );

  it('records a pending import only for a mismatched declaration', async () => {
    const read = (observed: Bag) =>
      reconcileImportedProperties({
        logicalId: 'Resource',
        resource: {
          resourceType: type,
          physicalId: 'arn',
          provisionedBy: 'cc-api',
          properties,
          observedProperties: observed,
        },
        provider: {} as ResourceProvider,
        observed,
      });
    expect((await read({ [name]: [extra, wanted] })).recorded).toEqual([]);
    const pending = await read(aws);
    expect(pending.recorded).toEqual([name]);
    expect(pending.properties).toEqual(aws);
  });

  it('leaves the SDK overlay unchanged', async () => {
    const { desired } = await revert(
      { resourceType: type, physicalId: 'arn', provisionedBy: 'sdk', properties },
      aws
    );
    expect(desired[name]).toEqual(expect.arrayContaining([wanted, extra]));
  });
});

describe('Cloud Control listener forwarding defaults (#8332)', () => {
  const target = 'arn:target';
  const action = { Type: 'forward', TargetGroupArn: target };
  const config = {
    TargetGroupStickinessConfig: { Enabled: false },
    TargetGroups: [{ TargetGroupArn: target, Weight: 1 }],
  };
  const resource = {
    resourceType: 'AWS::ElasticLoadBalancingV2::Listener',
    physicalId: 'arn',
    provisionedBy: 'cc-api',
    properties: { DefaultActions: [action] },
  } as const;
  const read = (forward = config) => ({ DefaultActions: [{ ...action, ForwardConfig: forward }] });

  it('also recognizes objects rebuilt without a prototype during reference resolution', async () => {
    const plain = (value: object) => Object.assign(Object.create(null), value);
    const properties = { DefaultActions: [plain(action)] };
    const live = { DefaultActions: [plain({ ...action, ForwardConfig: plain(config) })] };
    expect((await compare({ ...resource, properties }, live)).kind).toBe('clean');
  });

  it('ignores only the exact expansion of a single target', async () => {
    expect((await compare(resource, read())).kind).toBe('clean');
    const properties = { DefaultActions: [{ ...action, Order: 1 }] };
    expect((await compare({ ...resource, properties }, read())).kind).toBe('drifted');
    // go-to-k/cdkd#8430: the expansion is a measured filled default of every
    // route and baseline (`drift-array-element-members.ts`), DescribeListeners'
    // included.
    expect(
      (await compare({ ...resource, observedProperties: resource.properties }, read())).kind
    ).toBe('clean');
    expect((await compare({ ...resource, provisionedBy: 'sdk' }, read())).kind).toBe('clean');
    const result = await reconcileImportedProperties({
      logicalId: 'Listener',
      resource,
      provider: {} as ResourceProvider,
      observed: read(),
    });
    expect(result.recorded).toEqual([]);
  });

  it.each([
    { ...config, TargetGroupStickinessConfig: { Enabled: true } },
    { ...config, TargetGroups: [{ TargetGroupArn: 'other', Weight: 1 }] },
    { ...config, TargetGroups: [{ TargetGroupArn: target, Weight: 0 }] },
    { ...config, TargetGroups: [...config.TargetGroups, { TargetGroupArn: 'other', Weight: 1 }] },
    { ...config, Extra: 'value' },
  ])('keeps non-default forwarding drift %#', async (forward) => {
    expect((await compare(resource, read(forward))).kind).toBe('drifted');
  });
});

it('the check after a revert takes the ARN AWS returns for the key id it sent (#8994)', async () => {
  const kms = (id: string) => `arn:aws:kms:us-east-1:000000000000:key/${id}`;
  const { reverted } = await revert(
    {
      resourceType: 'AWS::CodeBuild::Project',
      physicalId: 'p',
      provisionedBy: 'sdk',
      properties: { EncryptionKey: '1234' },
      attributes: { Arn: 'arn:aws:codebuild:us-east-1:000000000000:project/p' },
    },
    { EncryptionKey: kms('9999') }
  );
  expect(reverted.differsFromSent?.({ EncryptionKey: kms('1234') })).toEqual([]);
  expect(reverted.differsFromSent?.({ EncryptionKey: kms('9999') })).toEqual(['EncryptionKey']);
});
