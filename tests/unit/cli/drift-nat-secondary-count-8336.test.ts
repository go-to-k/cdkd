import { describe, expect, it, vi } from 'vite-plus/test';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import { natSecondaryRevert } from '../../../src/cli/commands/drift/nat-secondary-readback.js';
import { stripDerivedEchoMembers } from '../../../src/cli/commands/drift/baseline-keys.js';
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

const TYPE = 'AWS::EC2::NatGateway';
const COUNT = 'SecondaryPrivateIpAddressCount';
const IPS = 'SecondaryPrivateIpAddresses';
const PRIMARY = '10.33.0.10';
const region = 'us-east-1';
const producerRegions = { regions: [region], complete: true };
const logger = new ConsoleLogger('error', false);

type Bag = Record<string, unknown>;

function read(count: number, offset = 0): Bag {
  return {
    PrivateIpAddress: PRIMARY,
    [COUNT]: count,
    [IPS]: Array.from({ length: count }, (_, i) => '10.33.0.' + (20 + i + offset)),
  };
}

function record(properties: Bag, observedProperties?: Bag): ResourceState {
  return {
    resourceType: TYPE,
    physicalId: 'nat-abc',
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
    logicalId: 'Nat',
    outcomes,
    logger,
    producerRegions,
    secretResolvers: new DriftSecretResolvers(region),
    stackSecretNames: new Map(),
    printing: new Map(),
    secrets: new Map(),
    resolvePrincipalUniqueId: async () => undefined,
    readOnlyPathsLookup: Promise.resolve(['NatGatewayId']),
  });
  expect(outcomes).toHaveLength(1);
  return outcomes[0]!;
}

// Drive the real comparison, overlay and provider call through to the JSON patch.
// Removing an echo on just the desired side would issue a destructive remove.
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
        resources: { Nat: resource },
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
  const [, , , desired, previous] = update.mock.calls[0]!;
  expect(desired['PrivateIpAddress']).toBe(PRIMARY);
  const clearing = resource.provisionedBy === 'cc-api' && outcome.changes.some((c) => c.path === COUNT && c.stateValue === 0);
  const echo = Object.hasOwn(resource.properties, COUNT) && !clearing ? IPS : COUNT;
  expect(desired).not.toHaveProperty(echo);
  expect(previous).not.toHaveProperty(echo);
  return {
    paths: tally.reverted[0]!.paths,
    patch: new JsonPatchGenerator().generatePatch(previous, desired),
  };
}

describe('NAT secondary private addresses (go-to-k/cdkd#8336)', () => {
  it('compares only the declared representation across count and address changes', async () => {
    for (const expected of [0, 1, 2, 3]) {
      for (const actual of [0, 1, 2, 3]) {
        for (const offset of [0, 5]) {
          const baseline = read(expected);
          const live = read(actual, offset);
          for (const key of [COUNT, IPS]) {
            const resource = record({ [key]: baseline[key] }, baseline);
            const outcome = await compare(resource, live);
            const changed = actual !== expected || (key === IPS && offset !== 0 && expected > 0);
            expect(outcome.kind).toBe(changed ? 'drifted' : 'clean');
            if (outcome.kind === 'drifted')
              expect(outcome.changes.map((c) => c.path)).toEqual([key]);
          }
        }
      }
    }
  });

  it.each([true, false])('reverts only the count (observed baseline: %s)', async (observed) => {
    const resource = record({ [COUNT]: 2 }, observed ? read(2) : undefined);
    expect(await revert(resource, read(1))).toEqual({
      paths: [COUNT],
      patch: [{ op: 'add', path: '/' + COUNT, value: 2 }],
    });
    expect((await compare(resource, read(2, 5))).kind).toBe('clean');
    expect((await compare(resource, read(3, 5))).kind).toBe('drifted');
  });

  it('does not restore a stale count when only an explicit address changed', async () => {
    const baseline: Bag = { ...read(2), [COUNT]: 3 };
    const resource = record({ [IPS]: baseline[IPS] }, baseline);
    expect(await revert(resource, read(2, 5))).toEqual({
      paths: [IPS],
      patch: [{ op: 'add', path: '/' + IPS, value: baseline[IPS] }],
    });
  });

  it('restores explicitly named addresses even if AWS also reports a count', async () => {
    const baseline = read(2);
    const resource = record({ [IPS]: baseline[IPS] }, baseline);
    expect(await revert(resource, read(1))).toEqual({
      paths: [IPS],
      patch: [{ op: 'add', path: '/' + IPS, value: baseline[IPS] }],
    });
  });

  it('does not replay a stale list after --accept or touch it for a sibling change', async () => {
    const resource = record({ [COUNT]: 2 }, { ...read(2), [COUNT]: 1, MaxDrainDurationSeconds: 5 });
    expect(await revert(resource, { ...read(1, 5), MaxDrainDurationSeconds: 9 })).toEqual({
      paths: ['MaxDrainDurationSeconds'],
      patch: [{ op: 'add', path: '/MaxDrainDurationSeconds', value: 5 }],
    });
  });

  it('keeps a declared zero and compares a read reporting only the assigned list by its length', async () => {
    const resource = record({ [COUNT]: 0 }, { [IPS]: [] });
    expect((await compare(resource, read(0))).kind).toBe('clean');
    expect((await compare(resource, { PrivateIpAddress: PRIMARY })).kind).toBe('clean');
    expect(await revert(resource, read(2))).toEqual({
      paths: [COUNT],
      patch: [{ op: 'add', path: '/' + IPS, value: [] }],
    });
    expect(
      (
        await compare(record({ [COUNT]: 2 }, read(2)), {
          [IPS]: read(2, 8)[IPS],
          PrivateIpAddress: PRIMARY,
        })
      ).kind
    ).toBe('clean');
  });

  it('records zero when the last secondary address is released and AWS omits both fields', async () => {
    const resource = record({ [COUNT]: 2 }, read(2));
    const empty = { PrivateIpAddress: PRIMARY };
    const outcome = await compare(resource, empty);
    if (outcome.kind !== 'drifted') throw new Error(outcome.kind);
    expect(outcome.changes).toEqual([{ path: COUNT, stateValue: 2, awsValue: 0 }]);
    expect(await revert(resource, empty)).toEqual({
      paths: [COUNT],
      patch: [{ op: 'add', path: '/' + COUNT, value: 2 }],
    });
    const accepted = record(resource.properties, { ...read(2), [COUNT]: outcome.changes[0]!.awsValue });
    expect((await compare(accepted, empty)).kind).toBe('clean');
    const later = await compare(accepted, read(1));
    if (later.kind !== 'drifted') throw new Error(later.kind);
    expect(later.changes).toEqual([{ path: COUNT, stateValue: 0, awsValue: 1 }]);
    expect(await revert(accepted, read(1))).toEqual({
      paths: [COUNT],
      patch: [{ op: 'add', path: '/' + IPS, value: [] }],
    });
    expect(await revert(accepted, { [COUNT]: 1, PrivateIpAddress: PRIMARY })).toEqual({
      paths: [COUNT],
      patch: [{ op: 'add', path: '/' + IPS, value: [] }],
    });
    const imported = await reconcileImportedProperties({
      logicalId: 'Nat',
      resource,
      provider: {} as ResourceProvider,
      observed: empty,
    });
    expect(imported.properties).toEqual({ [COUNT]: 0 });
  });

  it('only translates a positive-to-zero count on an unambiguous Cloud Control revert', async () => {
    const desired = { [COUNT]: 0 };
    const previous = { [COUNT]: 1 };
    for (const declared of [undefined, {}, { [IPS]: [] }, read(2)])
      expect(natSecondaryRevert(desired, previous, declared)).toEqual({ desired, previous });
    for (const live of [0, -1, undefined, 'unreadable']) {
      const before = { [COUNT]: live };
      expect(natSecondaryRevert(desired, before, desired)).toEqual({ desired, previous: before });
    }
    const sdk = { ...record(desired, read(0)), provisionedBy: 'sdk' as const };
    expect(await revert(sdk, read(1))).toEqual({
      paths: [COUNT],
      patch: [{ op: 'add', path: '/' + COUNT, value: 0 }],
    });
  });

  it('keeps an empty explicit list through accept, reload, reallocation and import', async () => {
    const resource = record({ [IPS]: read(1)[IPS] }, read(1));
    const empty = { PrivateIpAddress: PRIMARY };
    const outcome = await compare(resource, empty);
    if (outcome.kind !== 'drifted') throw new Error(outcome.kind);
    expect(outcome.changes).toEqual([{ path: IPS, stateValue: read(1)[IPS], awsValue: [] }]);
    const persisted = JSON.parse(JSON.stringify({ ...read(1), [IPS]: outcome.changes[0]!.awsValue }));
    const accepted = record(resource.properties, persisted);
    expect((await compare(accepted, empty)).kind).toBe('clean');
    const later = await compare(accepted, read(1, 5));
    if (later.kind !== 'drifted') throw new Error(later.kind);
    expect(later.changes).toEqual([{ path: IPS, stateValue: [], awsValue: read(1, 5)[IPS] }]);
    const imported = await reconcileImportedProperties({
      logicalId: 'Nat', resource, provider: {} as ResourceProvider, observed: empty,
    });
    expect(imported.properties).toEqual({ [IPS]: [] });
  });

  it('does not infer a count from a malformed list or choose between ambiguous declarations', () => {
    for (const bad of [null, 'unreadable', [null], ['***']]) {
      expect(stripDerivedEchoMembers(TYPE, { [IPS]: bad }, { [COUNT]: 2 })).not.toHaveProperty(
        COUNT
      );
    }
    const bag = read(2);
    expect(stripDerivedEchoMembers(TYPE, { [IPS]: ['***'] }, { [COUNT]: 0 })).not.toHaveProperty(
      COUNT
    );
    expect(stripDerivedEchoMembers(TYPE, { [COUNT]: 2 }, { [COUNT]: 1 })).toEqual({ [COUNT]: 2 });
    for (const declared of [undefined, {}, bag])
      expect(stripDerivedEchoMembers(TYPE, bag, declared)).toBe(bag);
    expect(stripDerivedEchoMembers('AWS::EC2::NetworkInterface', bag, { [COUNT]: 2 })).toBe(bag);
  });

  it('retains explicit address intent on import even if the read echoes the count', async () => {
    const resource = record({ [IPS]: read(2)[IPS] });
    const imported = await reconcileImportedProperties({
      logicalId: 'Nat',
      resource,
      provider: {} as ResourceProvider,
      observed: read(2, 5),
    });
    expect(imported.properties).toEqual({ [IPS]: read(2, 5)[IPS] });
    expect(imported.recorded).toEqual([IPS]);
  });

  it.each([read(1), { [IPS]: read(1)[IPS] }])(
    'preserves the count-only template shape for import (%j)',
    async (observed) => {
      const resource = record({ [COUNT]: 2 });
      const imported = await reconcileImportedProperties({
        logicalId: 'Nat',
        resource,
        provider: {} as ResourceProvider,
        observed,
      });
      expect(imported.properties).toEqual({ [COUNT]: 1 });
      expect(imported.recorded).toEqual([COUNT]);
    }
  );
});
