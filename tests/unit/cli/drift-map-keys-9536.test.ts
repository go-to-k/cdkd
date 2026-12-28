import { describe, expect, it, vi } from 'vite-plus/test';
import { alignMapKeys } from '../../../src/analyzer/drift-map-keys.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import type { DriftOutcome } from '../../../src/cli/commands/drift/outcome.js';
import type {
  RevertDriftedOutcomeArgs,
  RevertTally,
} from '../../../src/cli/commands/drift/revert.js';
import { revertDriftedOutcome } from '../../../src/cli/commands/drift/revert-outcome.js';
import { DriftSecretResolvers } from '../../../src/cli/commands/drift/secret-resolution.js';
import { deploySentKeys } from '../../../src/cli/commands/drift/revert-deploy-sent.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';

vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-refs.js', async (original) => ({
  ...(await original<object>()),
  resolveDynamicReferences: async (_resolver: unknown, text: string) =>
    text.replace('{{resolve:ssm:/pool}}', 'cognito-idp.us-east-1.amazonaws.com/us-east-1_a'),
}));

/**
 * go-to-k/cdkd#9536: AWS keys `RoleMappings` by the identity provider, so a record without an
 * observed baseline compared the template's key with AWS's.
 */
const TYPE = 'AWS::Cognito::IdentityPoolRoleAttachment';
const A = 'cognito-idp.us-east-1.amazonaws.com/us-east-1_a:client1';
const B = 'cognito-idp.us-east-1.amazonaws.com/us-east-1_a:client2';
const region = 'us-east-1';
const producerRegions = { regions: [region], complete: true };
const logger = new ConsoleLogger('error', false);

type Bag = Record<string, unknown>;

const token = (provider: string | undefined, resolution = 'Deny'): Bag => ({
  ...(provider !== undefined && { IdentityProvider: provider }),
  Type: 'Token',
  AmbiguousRoleResolution: resolution,
});
const bag = (mappings: Bag): Bag => ({
  IdentityPoolId: 'us-east-1:pool',
  Roles: { authenticated: 'arn:aws:iam::111111111111:role/a' },
  RoleMappings: mappings,
});

function record(properties: Bag, observedProperties?: Bag): ResourceState {
  return {
    resourceType: TYPE,
    physicalId: 'us-east-1:pool',
    provisionedBy: 'cc-api',
    properties,
    ...(observedProperties && { observedProperties }),
  };
}

async function compare(resource: ResourceState, aws: Bag, provider = {} as ResourceProvider) {
  const outcomes: DriftOutcome[] = [];
  await compareDriftReadback({
    region,
    resource,
    aws,
    provider,
    logicalId: 'Ra',
    outcomes,
    logger,
    producerRegions,
    secretResolvers: new DriftSecretResolvers(region),
    stackSecretNames: new Map(),
    printing: new Map(),
    secrets: new Map(),
    resolvePrincipalUniqueId: async () => undefined,
    readOnlyPathsLookup: Promise.resolve(['Id']),
  });
  expect(outcomes).toHaveLength(1);
  return outcomes[0]!;
}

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
    stackTypes: new Set([TYPE]),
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
        resources: { Ra: resource },
        outputs: {},
        lastModified: 0,
      },
    },
    scope: {
      registry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) },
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
  return { paths: tally.reverted[0]!.paths, sent: update.mock.calls[0]![3] };
}

describe('role mappings AWS keys by the provider (go-to-k/cdkd#9536)', () => {
  const template = bag({ web: token(A), app: token(B) });

  it('is clean on either baseline while AWS holds the template', async () => {
    const live = bag({ [B]: token(B), [A]: token(A) });
    expect((await compare(record(template), live)).kind).toBe('clean');
    expect((await compare(record(template, live), live)).kind).toBe('clean');
  });

  it('is clean when the provider is the template key itself', async () => {
    const named = bag({ [A]: token(undefined) });
    expect((await compare(record(named), bag({ [A]: token(undefined) }))).kind).toBe('clean');
  });

  it('reports a hand change under the template key and sends one entry per provider', async () => {
    const live = bag({ [A]: token(A, 'AuthenticatedRole'), [B]: token(B) });
    const outcome = await compare(record(template), live);
    if (outcome.kind !== 'drifted') throw new Error(outcome.kind);
    expect(outcome.changes.map((c) => c.path)).toEqual([
      'RoleMappings.web.AmbiguousRoleResolution',
    ]);
    const { sent } = await revert(record(template), live);
    expect(sent['RoleMappings']).toEqual(template['RoleMappings']);
  });

  it('sends one entry for a provider the template reads from a parameter', async () => {
    const named = bag({ web: token('{{resolve:ssm:/pool}}:client1') });
    expect((await compare(record(named), bag({ [A]: token(A) }))).kind).toBe('clean');
    const { sent } = await revert(record(named), bag({ [A]: token(A, 'AuthenticatedRole') }));
    expect(sent['RoleMappings']).toEqual({ web: token(A) });
  });

  it('a first baseline taken over a hand change keeps the sent mapping, under one key', async () => {
    const { baseline } = await baselineHoldingExpected({
      logicalId: 'Ra',
      record: record(bag({ web: token(A) })),
      read: bag({ [A]: token(A, 'AuthenticatedRole') }),
      provider: {} as ResourceProvider,
    });
    expect(baseline['RoleMappings']).toEqual({ web: token(A) });
  });

  it('a deploy that leaves the mapping alone drops an older baseline once AWS holds the template', async () => {
    const { baseline } = await baselineHoldingExpected({
      logicalId: 'Ra',
      record: record(bag({ web: token(A) })),
      read: bag({ [A]: token(A) }),
      unsent: bag({ [A]: token(A, 'AuthenticatedRole') }),
      keys: new Set(['RoleMappings']),
      provider: {} as ResourceProvider,
    });
    expect(baseline['RoleMappings']).toEqual({ web: token(A) });
  });

  it('knows the value the last deploy sent although the baseline has the other key', async () => {
    const changed = record(bag({ web: token(A, 'AuthenticatedRole') }), bag({ [A]: token(A) }));
    const live = bag({ [A]: token(A, 'AuthenticatedRole') });
    const outcome = await compare(changed, live);
    if (outcome.kind !== 'drifted') throw new Error(outcome.kind);
    expect(await deploySentKeys(changed, outcome, {} as ResourceProvider)).toEqual([
      'RoleMappings',
    ]);
  });

  it('knows a mapping the last deploy added that the baseline does not hold', async () => {
    const added = record(template, bag({ [A]: token(A) }));
    const outcome = await compare(added, bag({ [A]: token(A), [B]: token(B) }));
    if (outcome.kind !== 'drifted') throw new Error(outcome.kind);
    expect(await deploySentKeys(added, outcome, {} as ResourceProvider)).toEqual(['RoleMappings']);
  });

  it('sends one entry per provider from a baseline AWS keyed', async () => {
    const observed = bag({ [A]: token(A), [B]: token(B) });
    const cases: Record<string, Bag> = {
      edited: { [A]: token(A, 'AuthenticatedRole'), [B]: token(B) },
      removed: { [A]: token(A) },
      added: { [A]: token(A), [B]: token(B), other: token('other') },
    };
    for (const [name, mappings] of Object.entries(cases)) {
      const { sent } = await revert(record(template, observed), bag(mappings));
      const entries = Object.values(sent['RoleMappings'] as Bag) as Bag[];
      expect(entries, name).toHaveLength(2);
      expect(entries, name).toEqual(expect.arrayContaining([token(A), token(B)]));
    }
  });

  it('reports a mapping removed by hand and one moved to another provider', async () => {
    const removed = await compare(record(template), bag({ [A]: token(A) }));
    if (removed.kind !== 'drifted') throw new Error(removed.kind);
    expect(removed.changes.map((c) => c.path)).toEqual(['RoleMappings.app']);
    const moved = await compare(record(bag({ web: token(A) })), bag({ [B]: token(B) }));
    if (moved.kind !== 'drifted') throw new Error(moved.kind);
    expect(moved.changes.map((c) => c.path)).toEqual(['RoleMappings.web']);
  });

  it('never drops an entry of the read, over every key and provider pairing', () => {
    const providers = [A, B, undefined];
    const keys = ['web', 'app', A, B];
    for (const heldKey of keys)
      for (const heldBy of providers)
        for (const [k1, k2] of [
          [A, B],
          [B, A],
          ['web', A],
          ['app', B],
        ] as const)
          for (const by1 of providers)
            for (const by2 of providers) {
              const read = { [k1]: token(by1, 'one'), [k2]: token(by2, 'two') };
              const out = alignMapKeys(TYPE, bag({ [heldKey]: token(heldBy) }), bag(read));
              expect(Object.values(out['RoleMappings'] as Bag)).toEqual(Object.values(read));
            }
  });

  it('leaves other types and unusual values alone', () => {
    const live = bag({ [A]: token(A) });
    expect(alignMapKeys('AWS::S3::Bucket', template, live)).toBe(live);
    for (const odd of [undefined, null, 'x', [], 3]) {
      expect(alignMapKeys(TYPE, { RoleMappings: odd }, live)).toBe(live);
      const oddRead = { RoleMappings: odd };
      expect(alignMapKeys(TYPE, template, oddRead)).toBe(oddRead);
    }
  });
});
