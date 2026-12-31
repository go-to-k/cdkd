// go-to-k/cdkd#9849: a nested member the SDK provider does not send is left out of an SDK-written
// record and of both diff sides, so AWS gets it once the deploy may use Cloud Control.
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { validateAndBuildGraph } from '../../../src/deployment/deploy-engine/deploy-flow/validate.js';
import {
  propertiesToRecord,
  withoutUnsentNestedMembers,
} from '../../../src/deployment/deploy-engine/record-shape.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  SDK_UNMODELLED_NESTED_PATHS,
  findSdkUnmodelledNestedProperties,
  withoutSdkUnmodelledNestedMembers,
} from '../../../src/provisioning/sdk-unmodelled-nested-paths.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});

type Bag = Record<string, unknown>;

/** Sets `path` in `bag`; a list-valued parent gets one entry. */
function setPath(bag: Bag, path: string): void {
  const segments = path.split('.');
  let at = bag;
  for (const segment of segments.slice(0, -1)) {
    const next = at[segment];
    if (Array.isArray(next)) at = next[0] as Bag;
    else if (next !== null && typeof next === 'object') at = next as Bag;
    else at = at[segment] = {} as Bag;
  }
  at[segments.at(-1)!] ??= 'set';
}

const templateOf = (type: string, properties: Bag): CloudFormationTemplate =>
  ({ Resources: { Res: { Type: type, Properties: properties } } }) as CloudFormationTemplate;

const stateOf = (type: string, properties: Bag, provisionedBy?: 'sdk' | 'cc-api'): StackState =>
  ({
    version: 19,
    region: 'us-east-1',
    stackName: 'stack',
    resources: {
      Res: {
        physicalId: 'res-1',
        resourceType: type,
        properties,
        attributes: {},
        ...(provisionedBy && { provisionedBy }),
      },
    },
    outputs: {},
    lastModified: 0,
  }) as unknown as StackState;

async function changedPaths(
  type: string,
  desired: Bag,
  record: Bag,
  provisionedBy: 'sdk' | 'cc-api' | undefined,
  allowed: ReadonlySet<string>
): Promise<string[]> {
  const changes = await new DiffCalculator().calculateDiff(
    stateOf(type, record, provisionedBy),
    templateOf(type, desired),
    undefined,
    undefined,
    allowed
  );
  const change = changes.get('Res')!;
  return change.changeType === 'NO_CHANGE'
    ? []
    : (change.propertyChanges ?? []).map(({ path }) => path.split('.')[0]!).sort();
}

const cases = Object.entries(SDK_UNMODELLED_NESTED_PATHS).flatMap(([type, paths]) =>
  paths.flatMap((path) =>
    (['alone', 'beside a sent member'] as const).map((shape) => {
      const top = path.split('.')[0]!;
      const plain: Bag = { Name: 'n' };
      if (shape === 'beside a sent member') setPath(plain, `${top}.Sent`);
      const desired = structuredClone(plain);
      setPath(desired, path);
      return { type, path, shape, top, plain, desired };
    })
  )
);

describe('every declared path, alone and beside a sent member', () => {
  it('covers each declared path twice', () => {
    expect(cases.length).toBeGreaterThanOrEqual(26);
  });

  it.each(cases)('$type $path $shape', async ({ type, top, plain, desired }) => {
    const flag = new Set([`${type}:${top}`]);
    const none = new Set<string>();
    const before = structuredClone(desired);
    const recorded = propertiesToRecord(desired, {}, type, 'sdk');

    expect(recorded).toEqual(plain);
    expect(propertiesToRecord({}, { effectiveProperties: desired }, type, 'sdk')).toEqual(plain);
    expect(propertiesToRecord(desired, {}, type, 'cc-api')).toEqual(desired);
    expect(desired).toEqual(before);
    expect(findSdkUnmodelledNestedProperties(type, recorded)).toEqual([]);

    // `desired` as the record: what a cdkd before this fix wrote. No marker counts as SDK.
    for (const record of [recorded, desired]) {
      for (const by of ['sdk', undefined] as const) {
        expect(await changedPaths(type, desired, record, by, flag)).toEqual([]);
        expect(await changedPaths(type, desired, record, by, none)).toEqual([top]);
        expect(await changedPaths(type, plain, record, by, none)).toEqual([]);
      }
    }
    // Cloud Control sent it, so its record is compared whole.
    expect(await changedPaths(type, desired, desired, 'cc-api', none)).toEqual([]);
    expect(await changedPaths(type, plain, desired, 'cc-api', none)).toEqual([top]);
  });
});

describe('withoutSdkUnmodelledNestedMembers', () => {
  const ZONE = 'AWS::Route53::HostedZone';

  it.each([
    ['a type with no declaration', 'AWS::SQS::Queue', { QueueName: 'q' }],
    ['a type named like an Object.prototype member', 'constructor', { QueueName: 'q' }],
    ['a zone without a declared member', ZONE, { HostedZoneFeatures: {} }],
    ['an empty list, which routes nowhere', ZONE, { HostedZoneFeatures: { ChangeGuardrails: [] } }],
    ['a null member', ZONE, { HostedZoneFeatures: { EnablePublicDNSFallback: null } }],
  ])('returns the input itself for %s', (_label, type, bag) => {
    expect(withoutSdkUnmodelledNestedMembers(type, bag)).toBe(bag);
  });
});

describe('a hosted zone over successive deploys', () => {
  const ZONE = 'AWS::Route53::HostedZone';
  const FLAG = [`${ZONE}:HostedZoneFeatures`];
  const zone = (comment: string, extra: Bag = {}): Bag => ({
    Name: 'example.internal.',
    HostedZoneConfig: { Comment: comment },
    ...extra,
  });
  const FEATURES = {
    HostedZoneFeatures: { ChangeGuardrails: [{ Name: 'NS_OCCLUSION_CHECK', Status: 'ENABLED' }] },
  };

  let state: StackState | null;
  const written = { physicalId: 'Z1', wasReplaced: false, attributes: {} };
  const sdkUpdate = vi.fn();
  const ccUpdate = vi.fn();

  beforeEach(() => {
    state = null;
    sdkUpdate.mockReset().mockResolvedValue(written);
    ccUpdate.mockReset().mockResolvedValue(written);
  });

  async function deploy(
    properties: Bag,
    flag: string[] = [],
    others: CloudFormationTemplate['Resources'] = {},
    options: Record<string, unknown> = {}
  ): Promise<ResourceState> {
    const registry = new ProviderRegistry();
    registry.register(ZONE, {
      create: vi.fn().mockResolvedValue(written),
      update: sdkUpdate,
      delete: vi.fn(),
      getAttribute: vi.fn(),
    } as never);
    registry.register('AWS::SQS::Queue', {
      create: vi.fn().mockRejectedValue(new Error('refused')),
    } as never);
    const cc = registry.getCloudControlProvider();
    vi.spyOn(cc, 'update').mockImplementation(ccUpdate);
    vi.spyOn(cc, 'readCurrentState').mockResolvedValue(undefined);
    registry.allowUnsupportedProperties(flag);
    await new DeployEngine(
      {
        stackInstanceIdForFirstWrite: vi.fn(async () => '0b5f8f9e-3d1c-4a57-9c1e-2f6f1f0a9849'),
        getState: vi.fn(async () => (state ? { state: structuredClone(state), etag: 'e' } : null)),
        saveState: vi.fn(async (_s: string, _r: string, next: StackState) => {
          state = structuredClone(next);
          return 'e';
        }),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      registry,
      { dryRun: false, ...options },
      'us-east-1'
    ).deploy('stack', { Resources: { ...templateOf(ZONE, properties).Resources, ...others } });
    return state!.resources['Res']!;
  }

  it('sends the member in place once the flag is gone', async () => {
    const guarded = zone('a', FEATURES);
    const first = await deploy(guarded, FLAG);
    expect(first).toMatchObject({ provisionedBy: 'sdk', properties: zone('a') });
    expect(first.properties).not.toHaveProperty('HostedZoneFeatures');

    await deploy(guarded, FLAG);
    expect(sdkUpdate).not.toHaveBeenCalled();
    expect(ccUpdate).not.toHaveBeenCalled();

    const third = await deploy(guarded);
    expect(ccUpdate).toHaveBeenCalledTimes(1);
    expect(ccUpdate.mock.calls[0]![3]).toEqual(guarded);
    expect(ccUpdate.mock.calls[0]![4]).toEqual(zone('a'));
    expect(third).toMatchObject({ provisionedBy: 'cc-api', properties: guarded });

    await deploy(guarded);
    expect(ccUpdate).toHaveBeenCalledTimes(1);
  });

  it('keeps the member recorded when the flag comes after Cloud Control sent it', async () => {
    await deploy(zone('a', FEATURES), FLAG);
    await deploy(zone('a', FEATURES));
    const flagged = await deploy(zone('b', FEATURES), FLAG);
    expect(sdkUpdate).not.toHaveBeenCalled();
    expect(flagged).toMatchObject({ provisionedBy: 'cc-api', properties: zone('b', FEATURES) });

    const removed = await deploy(zone('b'), FLAG);
    expect(ccUpdate).toHaveBeenCalledTimes(3);
    expect(ccUpdate.mock.calls[2]![4]).toEqual(zone('b', FEATURES));
    expect(removed.properties).toEqual(zone('b'));
  });

  it('rolls back the first send of a member an older cdkd recorded as sent', async () => {
    await deploy(zone('a', FEATURES), FLAG);
    state!.resources['Res']!.properties = zone('a', FEATURES);

    const failing = {
      Bad: { Type: 'AWS::SQS::Queue', DependsOn: 'Res', Properties: { QueueName: 'q' } },
    };
    await expect(deploy(zone('a', FEATURES), [], failing)).rejects.toThrow();
    expect(ccUpdate).toHaveBeenCalledTimes(2);
    expect(ccUpdate.mock.calls[1]![3]).toEqual(zone('a'));
    expect(ccUpdate.mock.calls[1]![4]).toEqual(zone('a', FEATURES));
    expect(state!.resources['Res']!.properties).toEqual(zone('a'));
  });

  it('gives Cloud Control the member when a record of an older cdkd holds it and another property changes', async () => {
    await deploy(zone('a', FEATURES), FLAG);
    state!.resources['Res']!.properties = zone('a', FEATURES);

    await deploy(zone('b', FEATURES));
    expect(ccUpdate).toHaveBeenCalledTimes(1);
    expect(ccUpdate.mock.calls[0]![4]).toEqual(zone('a'));
  });
});

const LEGACY_ZONE = {
  resourceType: 'AWS::Route53::HostedZone',
  properties: { HostedZoneFeatures: { EnablePublicDNSFallback: true } },
};

describe('withoutUnsentNestedMembers', () => {
  it.each([
    ['a malformed list', [LEGACY_ZONE]],
    ['null', null],
    ['a null record', { Res: null }],
    ['a record without properties', { Res: { resourceType: 'AWS::Route53::HostedZone' } }],
    ['no declared member', { Res: { resourceType: 'AWS::SQS::Queue', properties: {} } }],
  ])('hands back %s itself', (_label, resources) => {
    expect(withoutUnsentNestedMembers(resources as never)).toBe(resources);
  });
});

describe('the pre-flight route report', () => {
  it.each([
    ['--recreate-via-sdk-provider', 'viaSdkProvider', undefined],
    ['--recreate-via-cc-api', 'viaCcApi', 'cc-api'],
  ] as const)('judges a %s target by the route its new copy takes', async (_flag, direction, by) => {
    const validateResourceProperties = vi.fn();
    const targets = { stackName: 'stack', viaCcApi: new Set(), viaSdkProvider: new Set() };
    await validateAndBuildGraph(
      {
        options: { recreateTargets: { ...targets, [direction]: new Set(['Res']) } },
        providerRegistry: { validateResourceTypes: vi.fn(), validateResourceProperties },
        noEchoRun: {},
        logger: { debug: vi.fn(), warn: vi.fn() },
        dagBuilder: { buildGraph: vi.fn(), getExecutionLevels: vi.fn(() => []) },
      } as never,
      {
        currentState: stateOf('Custom::Thing', {}, 'cc-api'),
        effectiveTemplate: templateOf('Custom::Thing', {}),
      }
    );
    expect(validateResourceProperties.mock.calls[0]![0][0].provisionedBy).toBe(by);
  });
});
