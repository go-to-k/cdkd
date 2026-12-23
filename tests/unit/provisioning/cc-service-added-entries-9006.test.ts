/**
 * go-to-k/cdkd#9006: Cloud Control applies a patch to the live list, so writing or removing a list
 * by the template alone also drops the ports GameLift opened itself on a Realtime fleet, which
 * CloudFormation keeps. Only those exact rules are kept: any other can be one cdkd sent.
 */
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  CC_SERVICE_ADDED_ENTRIES,
  withoutServiceAddedEntries,
  withServiceAddedEntriesKept,
} from '../../../src/provisioning/cc-service-added-entries.js';
import { confirmLateApplyRevert } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import { appliedModel } from '../../../src/provisioning/cc-patch-model.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import {
  unappliedDeclaredPaths,
  unappliedUpdatePaths,
} from '../../../src/provisioning/cloud-control/unapplied-update.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import { heldRemovedKeys } from '../../../src/deployment/deploy-engine/observed-capture-held-removals.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { withUnsettledRecordChanges } from '../../../src/cli/commands/drift/unsettled-changes.js';
import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;
const FLEET = 'AWS::GameLift::Fleet';
const KEY = 'EC2InboundPermissions';
const rule = (FromPort: number, over: Bag = {}): Bag => ({
  FromPort,
  ToPort: FromPort + 10,
  IpRange: '10.0.0.0/8',
  Protocol: 'UDP',
  ...over,
});
const UDP = rule(33400, { ToPort: 33500, IpRange: '0.0.0.0/0' });
const TCP = rule(1900, { ToPort: 2000, IpRange: '0.0.0.0/0', Protocol: 'TCP' });
const SERVICE = [UDP, TCP];
const [A, B, C] = [rule(100), rule(200), rule(300)];
/** A Realtime fleet, unless `over` says otherwise. */
const bag = (list: Bag[] | undefined, over: Bag = { ScriptId: 'script-1' }): Bag => ({
  ...over,
  ...(list !== undefined && { [KEY]: list }),
});
const sorted = (list: unknown): string[] =>
  ((list as Bag[] | undefined) ?? []).map((r) => JSON.stringify(Object.entries(r).sort())).sort();

/** The list AWS holds after the update, by Cloud Control's own rule: the patch over the live model. */
async function after(args: {
  previous?: Bag[] | undefined;
  desired?: Bag[] | undefined;
  live: Bag[];
  fleet?: Bag;
}): Promise<{ list: unknown; reads: number }> {
  let reads = 0;
  const desired = bag(args.desired, args.fleet);
  const patch = await withServiceAddedEntriesKept(
    FLEET,
    new JsonPatchGenerator().generatePatch(bag(args.previous, args.fleet), desired),
    desired,
    () => {
      reads++;
      return Promise.resolve(bag(args.live));
    }
  );
  return { list: appliedModel(bag(args.live), patch)?.[KEY], reads };
}

describe('an update of the ports of a Realtime fleet (#9006)', () => {
  it.each<[string, Bag[] | undefined, Bag[] | undefined]>([
    ['is removed', [A, B], undefined],
    ['loses an entry', [A, B], [A]],
    ['changes an entry', [A], [C]],
    ['is added', undefined, [A]],
    ['is emptied', [A], []],
    // The previous side of an unsettled or imported list is AWS's own.
    ['is declared again after a removal', SERVICE, [A]],
    ['is read from AWS and then declared', [A, ...SERVICE], [C]],
  ])("keeps GameLift's rules when the list %s", async (_name, previous, desired) => {
    const live = [...(previous ?? []).filter((r) => !SERVICE.includes(r)), ...SERVICE];
    const { list } = await after({ previous, desired, live });
    expect(sorted(list)).toEqual(sorted([...(desired ?? []), ...SERVICE]));
  });

  it.each<[string, Bag[]]>([
    ['of another range', [rule(22, { ToPort: 22, IpRange: '0.0.0.0/0', Protocol: 'TCP' })]],
    ["with GameLift's ports for another address", [{ ...UDP, IpRange: '10.0.0.0/8' }]],
    ["with GameLift's ports for the other protocol", [{ ...UDP, Protocol: 'TCP' }]],
    ["inside GameLift's range", [{ ...UDP, ToPort: 33450 }]],
  ])('revokes an undeclared rule %s, whatever the record says about it', async (_name, left) => {
    const live = [A, ...left, ...SERVICE];
    for (const previous of [[A], live]) {
      const { list } = await after({ previous, desired: [C], live });
      expect(sorted(list)).toEqual(sorted([C, ...SERVICE]));
    }
    // The confirmation still sees one that stayed.
    expect(withoutServiceAddedEntries(FLEET, bag(live), bag([C]))[KEY]).toEqual([A, ...left]);
  });

  it('sends a declared rule once, when it equals one of GameLift, in any spelling', async () => {
    const spelled = { FromPort: '33400', ToPort: '33500', IpRange: '0.0.0.0/0', Protocol: 'udp' };
    const { list } = await after({ previous: [A], desired: [spelled], live: [A, ...SERVICE] });
    expect(list).toEqual([spelled, TCP]);
  });

  it('keeps nothing on a fleet that runs a build', async () => {
    const fleet = { BuildId: 'build-1' };
    const out = await after({ previous: [A, B], desired: [A], live: [A, B, ...SERVICE], fleet });
    expect(out).toEqual({ list: [A], reads: 0 });
  });

  it('reads nothing for another property', async () => {
    let reads = 0;
    const desired = bag([A], { ScriptId: 'script-1', Description: 'new' });
    const patch = new JsonPatchGenerator().generatePatch(bag([A]), desired);
    const out = await withServiceAddedEntriesKept(FLEET, patch, desired, () => {
      reads++;
      return Promise.resolve(bag([A, ...SERVICE]));
    });
    expect(out.map((op) => op.path)).toEqual(['/Description']);
    expect(reads).toBe(0);
  });

  it('sends nothing when the model cannot be read', async () => {
    const read = (): Promise<never> => Promise.reject(new Error('refused'));
    const patch: JsonPatchOp[] = [{ op: 'remove', path: `/${KEY}` }];
    await expect(
      withServiceAddedEntriesKept(FLEET, patch, bag(undefined), read)
    ).rejects.toThrow('refused');
  });
});

describe('what AWS shows after the update (#9006)', () => {
  it('a retry of an applied update is not taken for one AWS ignored', () => {
    const live = [A, B, ...SERVICE];
    const sides = { previous: bag(live), desired: bag([A, B]), live: bag(live) };
    const args = (s: typeof sides) => ({ ...s, writeOnly: new Set<string>() });
    expect(unappliedUpdatePaths(args(sides))).not.toEqual([]);
    expect(unappliedDeclaredPaths(FLEET, args(sides))).toEqual([]);
    const ignored = { ...sides, desired: bag([A]) };
    expect(unappliedDeclaredPaths(FLEET, args(ignored))).toEqual([[KEY]]);
  });

  it.each<[string, Bag[] | undefined, Bag[], boolean]>([
    ['added', [A], [A, ...SERVICE], false],
    ['removed', undefined, SERVICE, false],
    ['removed but still shown', undefined, [A, ...SERVICE], true],
    ['added but not shown', [A], SERVICE, true],
    ['added beside a leftover', [A], [A, B, ...SERVICE], true],
  ])('confirms a list %s, whatever GameLift holds', async (_name, desired, live, resends) => {
    let now = 0;
    let sent = 0;
    await confirmLateApplyRevert({
      logicalId: 'R',
      resourceType: FLEET,
      physicalId: 'fleet-1',
      desired: bag(desired),
      previous: bag([A, ...SERVICE]),
      context: { unsettledProperties: new Set([KEY]), unsettledRecordedValues: bag([A]) },
      first: { physicalId: 'fleet-1', wasReplaced: false },
      read: () => Promise.resolve(bag(live)),
      resend: () => {
        sent++;
        return Promise.resolve({ physicalId: 'fleet-1', wasReplaced: false });
      },
      sleep: () => Promise.resolve(),
      pause: (ms) => {
        now += ms;
        return Promise.resolve(true);
      },
      now: () => now,
      debug: () => undefined,
      warn: () => undefined,
    });
    expect(sent > 0).toBe(resends);
  });
});

describe('the engine and drift, which compare again after the provider (#9006)', () => {
  const provider = (live: Bag) =>
    ({ readCurrentState: () => Promise.resolve(live) }) as unknown as ResourceProvider;
  const cases: Array<[string, Bag[], Bag, string[]]> = [
    ['AWS holds it beside the rules of GameLift', [A, ...SERVICE], { ScriptId: 's' }, []],
    ['a leftover stayed too', [A, B, ...SERVICE], { ScriptId: 's' }, [KEY]],
    ['AWS does not hold it', [B, ...SERVICE], { ScriptId: 's' }, [KEY]],
    ['the fleet runs a build', [A, ...SERVICE], { BuildId: 'b' }, [KEY]],
  ];

  it.each(cases)('an update is settled only if %s', async (_, live, fleet, unsettled) => {
    const recordedProperties = bag([B], fleet);
    const identity = { logicalId: 'R', physicalId: 'fleet-1', resourceType: FLEET, recordedProperties };
    const names = new Set([KEY]);
    const args = { ...identity, provider: provider(bag(live, fleet)), names, desired: bag([A], fleet) };
    expect(await unsettledAfterUpdate(args)).toEqual(unsettled);
  });

  it.each(cases)('drift reports an unsettled list unless %s', async (_, live, fleet, changed) => {
    const aws = bag(live, fleet);
    const resource = {
      ...{ physicalId: 'fleet-1', resourceType: FLEET, properties: bag([A], fleet) },
      ...{ observedProperties: aws, unsettledProperties: [KEY] },
    } as unknown as ResourceState;
    const changes = await withUnsettledRecordChanges({
      ...{ resource, aws, provider: provider(aws), changes: [] },
    });
    expect(changes.map(({ path }) => path)).toEqual(changed);
  });
});

describe('the warning for a removal AWS still shows (#9006)', () => {
  it.each<[string, Bag[], Bag[], string[]]>([
    ['a removed list AWS still holds', [A], [A, ...SERVICE], [KEY]],
    ['a removed list of which only the rules of GameLift are left', [A], SERVICE, []],
    ['a removed empty list', [], SERVICE, []],
  ])('for %s', async (_name, previous, live, warned) => {
    const record = { resourceType: FLEET, properties: bag(undefined), ccRemovalShownKeys: [KEY] };
    const held = await heldRemovedKeys({
      provider: {} as ResourceProvider,
      prior: { resourceType: FLEET, properties: bag(previous) } as unknown as ResourceState,
      record: record as unknown as ResourceState,
      readback: bag(live),
    });
    expect(held).toEqual(warned);
  });
});

describe('cdkd drift and its revert (#9006)', () => {
  const drift = (aws: Bag[], observed?: Bag[], declared = [A]) =>
    computeDriftChanges({
      resource: {
        ...{ physicalId: 'fleet-1', resourceType: FLEET, provisionedBy: 'cc-api' },
        ...{ properties: bag(declared), attributes: {}, dependencies: [] },
        ...(observed && { observedProperties: bag(observed) }),
      } as ResourceState,
      logicalId: 'R',
      comparisonBaseline: bag(observed ?? declared),
      aws: bag(aws),
      provider: {} as ResourceProvider,
      resolvePrincipalUniqueId: () => Promise.resolve(undefined),
    } as Parameters<typeof computeDriftChanges>[0]);

  it.each<[string, Bag[], Bag[] | undefined, boolean]>([
    ['there is no baseline', [A, ...SERVICE], undefined, false],
    ['the baseline is older than the rules of GameLift', [A, ...SERVICE], [A], false],
    ['the baseline holds them', [A, ...SERVICE], [A, ...SERVICE], false],
    ['another rule was opened', [A, B, ...SERVICE], undefined, true],
    ['a rule of GameLift was closed', [A, UDP], [A, ...SERVICE], true],
    ['one was closed with no snapshot', [A, UDP], undefined, false],
    ['a closing was accepted and it was opened again', [A, ...SERVICE], [A, UDP], false],
  ])('compares the ports when %s', async (_name, aws, observed, drifted) => {
    expect((await drift(aws, observed)).length > 0).toBe(drifted);
  });

  it('compares one the template declares, with no snapshot', async () => {
    expect((await drift([A], undefined, [A, UDP])).length).toBeGreaterThan(0);
    expect(await drift([A, ...SERVICE], undefined, [A, UDP])).toEqual([]);
  });

  it('takes the script from the recorded properties, as a snapshot can lack it', async () => {
    const compare = (properties: Bag) =>
      computeDriftChanges({
        resource: {
          ...{ physicalId: 'fleet-1', resourceType: FLEET, provisionedBy: 'cc-api' },
          ...{ properties, observedProperties: bag([A], {}), attributes: {}, dependencies: [] },
        } as unknown as ResourceState,
        logicalId: 'R',
        comparisonBaseline: bag([A], {}),
        aws: bag([A, ...SERVICE], {}),
        provider: {} as ResourceProvider,
        resolvePrincipalUniqueId: () => Promise.resolve(undefined),
      } as Parameters<typeof computeDriftChanges>[0]);
    expect(await compare(bag([A]))).toEqual([]);
    expect(await compare(bag([A], { BuildId: 'build-1' }))).toHaveLength(1);
  });

  it('compares a list the template and the baseline never had, unset at the capture', async () => {
    const compare = (aws: Bag[]) =>
      computeDriftChanges({
        resource: {
          ...{ physicalId: 'fleet-1', resourceType: FLEET, provisionedBy: 'cc-api' },
          ...{ properties: bag(undefined), observedProperties: bag(undefined) },
          ...{ attributes: {}, dependencies: [], ccUnsetKeysAtCapture: [KEY] },
        } as unknown as ResourceState,
        logicalId: 'R',
        comparisonBaseline: bag(undefined),
        aws: bag(aws),
        provider: {} as ResourceProvider,
        resolvePrincipalUniqueId: () => Promise.resolve(undefined),
        readOnlyPathsLookup: Promise.resolve([]),
      } as Parameters<typeof computeDriftChanges>[0]);
    expect(await compare(SERVICE)).toEqual([]);
    expect(await compare([B, ...SERVICE])).toHaveLength(1);
  });

  it('a revert keeps them when neither the read nor the snapshot shows the script', async () => {
    const live = bag([B, ...SERVICE], {});
    const snapshot = bag([A], {});
    const revert = async (recorded: Bag): Promise<unknown> => {
      const update = vi.fn<ResourceProvider['update']>(() =>
        Promise.resolve({ physicalId: 'fleet-1', wasReplaced: false, attributes: {} })
      );
      await applyRevertUpdate({
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        tally: { reverted: [] },
        report: { stackName: 'S', region: 'us-east-1', state: { resources: {} } },
        narrowedByLogicalId: new Map(),
        reRecordedByLogicalId: new Map(),
        settledByRevert: new Map(),
        outcome: {
          ...{ kind: 'drifted', logicalId: 'R', resourceType: FLEET },
          ...{ changes: [], awsProperties: live, uncertifiedPaths: [] },
        },
        stateResource: {
          ...{ physicalId: 'fleet-1', resourceType: FLEET, provisionedBy: 'cc-api' },
          ...{ properties: recorded, observedProperties: snapshot, attributes: {}, dependencies: [] },
        },
        provider: { update },
        secrets: new Map(),
        revertBaseline: snapshot,
        newProperties: snapshot,
        routedThroughCloudControl: true,
      } as unknown as ApplyRevertUpdateArgs);
      const [, , , desired, previous] = update.mock.calls[0]!;
      const patch = new JsonPatchGenerator().generatePatch(previous, desired);
      expect(patch.map((op) => op.path)).toEqual([`/${KEY}`]);
      const sent = await withServiceAddedEntriesKept(FLEET, patch, desired, () => Promise.resolve(live));
      return appliedModel(live, sent)?.[KEY];
    };
    expect(sorted(await revert(bag([A])))).toEqual(sorted([A, ...SERVICE]));
    expect(sorted(await revert(bag([A], { BuildId: 'build-1' })))).toEqual(sorted([A]));
  });

  it('a correct revert settles the ports it was owed, and reports none of them as not reverted', async () => {
    const snapshot = bag([A], {});
    const revert = async (recorded: Bag, shown: Bag[]) => {
      const settledByRevert = new Map<string, ResourceState>();
      const reverted: Array<{ differsFromSent: (live: Bag) => readonly string[] }> = [];
      await applyRevertUpdate({
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        tally: { reverted },
        report: { stackName: 'S', region: 'us-east-1', state: { resources: {} } },
        narrowedByLogicalId: new Map(),
        reRecordedByLogicalId: new Map(),
        settledByRevert,
        outcome: {
          ...{ kind: 'drifted', logicalId: 'R', resourceType: FLEET, uncertifiedPaths: [] },
          ...{ changes: [{ path: KEY }], awsProperties: bag([B, ...SERVICE], {}) },
        },
        stateResource: {
          ...{ physicalId: 'fleet-1', resourceType: FLEET, provisionedBy: 'cc-api' },
          ...{ properties: recorded, observedProperties: snapshot, attributes: {}, dependencies: [] },
          unsettledProperties: [KEY],
        },
        provider: {
          update: () => Promise.resolve({ physicalId: 'fleet-1', wasReplaced: false, attributes: {} }),
          readUnsettled: () => Promise.resolve(bag(shown, {})),
        },
        secrets: new Map(),
        revertBaseline: snapshot,
        newProperties: snapshot,
        routedThroughCloudControl: true,
      } as unknown as ApplyRevertUpdateArgs);
      return {
        settled: settledByRevert.has('R') && !settledByRevert.get('R')!.unsettledProperties?.length,
        differs: reverted[0]!.differsFromSent(bag(shown, {})).length > 0,
      };
    };
    const build = bag([A], { BuildId: 'build-1' });
    expect(await revert(bag([A]), [A, ...SERVICE])).toEqual({ settled: true, differs: false });
    expect(await revert(bag([A]), [A, B, ...SERVICE])).toEqual({ settled: false, differs: true });
    expect(await revert(build, [A, ...SERVICE])).toEqual({ settled: false, differs: true });
  });

  it('a revert to a baseline without them keeps them', async () => {
    const { list } = await after({ previous: [B, ...SERVICE], desired: [A], live: [B, ...SERVICE] });
    expect(sorted(list)).toEqual(sorted([A, ...SERVICE]));
  });
});

describe('every list in the table', () => {
  it('names a real property, and entries of distinct identity', () => {
    for (const [type, lists] of Object.entries(CC_SERVICE_ADDED_ENTRIES))
      for (const [key, { entries, identity, onlyWith }] of Object.entries(lists)) {
        expect(TOP_LEVEL_PROPERTIES.get(type)).toContain(key);
        expect(TOP_LEVEL_PROPERTIES.get(type)).toContain(onlyWith);
        expect(new Set(entries.map(identity)).size).toBe(entries.length);
      }
  });

  it('for any record, template and live list: AWS ends with the declared entries and GameLift own', async () => {
    const subset = fc.subarray([A, B, C, UDP, TCP, rule(400), rule(500)]);
    const optional = fc.option(subset, { nil: undefined });
    await fc.assert(
      fc.asyncProperty(optional, optional, subset, async (previous, desired, live) => {
        const { list } = await after({ previous, desired, live });
        const changed = JSON.stringify(previous) !== JSON.stringify(desired);
        const wanted = desired ?? [];
        const kept = live.filter((r) => SERVICE.includes(r) && !wanted.includes(r));
        expect(sorted(list)).toEqual(sorted(changed ? [...wanted, ...kept] : live));
        const shown = bag(list as Bag[] | undefined);
        const seen = withoutServiceAddedEntries(FLEET, shown, bag(desired));
        if (changed) expect(sorted(seen[KEY])).toEqual(sorted(wanted));
      })
    );
  });
});
