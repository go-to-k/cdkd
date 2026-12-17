/**
 * go-to-k/cdkd#8554: an EMR cluster's undeclared policies are read on drift
 * only, so the deploy's own-write capture (and the rollback replay's refresh)
 * never reads them. A policy `drift --accept` recorded in the baseline is
 * carried through such a capture (`provisioning/drift-only-read-keys.ts`),
 * with no AWS call, so the next drift does not report it again. Real drain,
 * real EMR provider, real drift comparison; a mocked EMR client.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-emr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-emr')>()),
  EMRClient: function EMRClient() {
    return { send, config: { region: async () => 'us-east-1' } };
  },
}));

import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::EMR::Cluster';
const ID = 'j-1A2B3C4D5E6F7';
const MSP = {
  ComputeLimits: { UnitType: 'Instances', MinimumCapacityUnits: 1, MaximumCapacityUnits: 2 },
};
const live: { msp?: Record<string, unknown>; step: number } = { step: 1 };

const names = (): string[] =>
  send.mock.calls.map(([cmd]) => (cmd as { constructor: { name: string } }).constructor.name);
const policyReads = (): string[] => names().filter((n) => /^Get.*PolicyCommand$/.test(n));

beforeEach(() => {
  live.msp = undefined;
  live.step = 1;
  send.mockReset().mockImplementation(async (cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'DescribeClusterCommand':
        return {
          Cluster: {
            Id: ID,
            Name: 'c',
            Status: { State: 'WAITING' },
            StepConcurrencyLevel: live.step,
            InstanceCollectionType: 'INSTANCE_GROUP',
          },
        };
      case 'ListInstanceGroupsCommand':
        return { InstanceGroups: [] };
      case 'GetManagedScalingPolicyCommand':
        return live.msp === undefined ? {} : { ManagedScalingPolicy: structuredClone(live.msp) };
      default:
        return {};
    }
  });
});

const template = (step: number, extra: Record<string, unknown> = {}) => ({
  Name: 'c',
  StepConcurrencyLevel: step,
  ...extra,
});

/** A drift-path read (what `cdkd drift` gives the provider). */
async function driftRead(record: ResourceState): Promise<Record<string, unknown>> {
  return (await new EMRClusterProvider().readCurrentState(ID, 'C', TYPE, record.properties, {
    driftBaseline: record.observedProperties!,
  })) as Record<string, unknown>;
}

async function driftPaths(record: ResourceState): Promise<string[]> {
  const changes = await computeDriftChanges({
    resource: record,
    logicalId: 'C',
    provider: new EMRClusterProvider(),
    comparisonBaseline: record.observedProperties!,
    aws: await driftRead(record),
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map((c) => c.path);
}

/** The record after `drift --accept` of a policy put out of band. */
async function acceptedRecord(previousTemplate = template(1)): Promise<ResourceState> {
  const provider = new EMRClusterProvider();
  const captured = (await provider.readCurrentState(ID, 'C', TYPE, previousTemplate)) as Record<
    string,
    unknown
  >;
  return {
    physicalId: ID,
    resourceType: TYPE,
    provisionedBy: 'sdk',
    properties: previousTemplate,
    observedProperties: { ...captured, ManagedScalingPolicy: structuredClone(MSP) },
    attributes: {},
    dependencies: [],
  };
}

/** Deploy `next` as an in-place update over `previous`, through the real drain. */
async function updateInPlace(
  previous: ResourceState,
  next: Record<string, unknown>
): Promise<ResourceState> {
  const provider = new EMRClusterProvider();
  const capture = new ObservedCapture({
    logger: { debug: () => {}, warn: () => {} },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
  const rebuilt: Record<string, ResourceState> = {
    C: { ...previous, properties: next, observedProperties: undefined },
  };
  send.mockClear();
  capture.kickOffObservedCapture(
    provider,
    'C',
    ID,
    TYPE,
    next,
    { siblings: {}, afterOwnWrite: true },
    undefined,
    undefined,
    { sent: Object.keys(next), inPlace: true }
  );
  await capture.drainObservedCaptures(rebuilt, { C: previous });
  return rebuilt['C']!;
}

describe('an accepted undeclared EMR policy survives an in-place update (#8554)', () => {
  it('accept, then an in-place update of another property: no Get*Policy call, and drift is clean', async () => {
    const accepted = await acceptedRecord();
    live.msp = MSP;
    expect(await driftPaths(accepted)).toEqual([]);
    live.step = 2;
    const updated = await updateInPlace(accepted, template(2));
    expect(policyReads()).toEqual([]);
    expect(updated.observedProperties?.['ManagedScalingPolicy']).toEqual(MSP);
    expect(updated.observedProperties?.['StepConcurrencyLevel']).toBe(2);
    expect(await driftPaths(updated)).toEqual([]);
  });

  it('the accepted policy removed out of band afterwards is drift', async () => {
    live.msp = MSP;
    live.step = 2;
    const updated = await updateInPlace(await acceptedRecord(), template(2));
    live.msp = undefined;
    expect((await driftPaths(updated))[0]).toMatch(/^ManagedScalingPolicy/);
  });

  it('a template newly declaring the policy: the capture reads it, and the read wins', async () => {
    const declared = { ManagedScalingPolicy: { ComputeLimits: { ...MSP.ComputeLimits, MaximumCapacityUnits: 4 } } };
    live.msp = declared.ManagedScalingPolicy;
    const updated = await updateInPlace(await acceptedRecord(), template(1, declared));
    expect(policyReads()).toEqual(['GetManagedScalingPolicyCommand']);
    expect(updated.observedProperties?.['ManagedScalingPolicy']).toEqual(declared.ManagedScalingPolicy);
  });

  it('a template that declared the policy and dropped it (update() removed it): nothing carried', async () => {
    const before = template(1, { ManagedScalingPolicy: MSP });
    const previous = { ...(await acceptedRecord(before)) };
    live.msp = undefined;
    const updated = await updateInPlace(previous, template(1));
    expect(updated.observedProperties).not.toHaveProperty('ManagedScalingPolicy');
  });
});

describe("the rollback replay's refresh carries it too (#8554)", () => {
  const refresh = (
    record: ResourceState,
    recreated?: true,
    forward?: { held?: ResourceState; properties?: Record<string, unknown> }
  ) =>
    withRefreshedObservedBaseline(record, {
      provider: new EMRClusterProvider(),
      routedTo: 'sdk',
      op: {
        logicalId: 'C',
        resourceType: TYPE,
        ...(forward?.properties && { properties: forward.properties }),
      },
      desiredProps: record.properties,
      restored: record,
      stateResources: forward?.held ? { C: forward.held } : {},
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (text: string) => text,
      logger: { debug: () => {} },
      inScope: <T>(fn: () => T) => fn(),
      capture: undefined,
      publicTokens: new Set(),
      ...(recreated && { recreated }),
    } as never);

  it('keeps the accepted policy with no Get*Policy call', async () => {
    const accepted = await acceptedRecord();
    live.msp = MSP;
    send.mockClear();
    const out = await refresh(accepted);
    expect(policyReads()).toEqual([]);
    expect(out.observedProperties?.['ManagedScalingPolicy']).toEqual(MSP);
  });

  it('a forward deploy that declared the policy (the revert removed it) carries nothing (parent review of #8556)', async () => {
    const accepted = await acceptedRecord();
    const forwardTemplate = template(1, {
      ManagedScalingPolicy: { ComputeLimits: { ...MSP.ComputeLimits, MaximumCapacityUnits: 4 } },
    });
    // The revert sent RemoveManagedScalingPolicy: AWS holds none.
    live.msp = undefined;
    for (const forward of [
      { held: { ...accepted, properties: forwardTemplate } },
      { properties: forwardTemplate },
    ]) {
      const out = await refresh(accepted, undefined, forward);
      expect(out.observedProperties).not.toHaveProperty('ManagedScalingPolicy');
    }
  });

  it('a re-created record carries nothing (a new cluster)', async () => {
    const out = await refresh(await acceptedRecord(), true);
    expect(out.observedProperties).not.toHaveProperty('ManagedScalingPolicy');
  });
});
