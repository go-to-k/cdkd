/**
 * go-to-k/cdkd#9006: Cloud Control applies a patch to the live list, so writing or removing a list
 * by the template alone also drops entries the service added. CloudFormation, measured on a
 * GameLift Realtime fleet, changes only entries the template declared.
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vite-plus/test';
import {
  CC_SERVICE_ADDED_ENTRIES,
  withoutServiceAddedEntries,
  withServiceAddedEntriesKept,
} from '../../../src/provisioning/cc-service-added-entries.js';
import { confirmLateApplyRevert } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import { appliedModel } from '../../../src/provisioning/cc-patch-model.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import type { UpdateContext } from '../../../src/types/resource.js';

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
const bag = (list: Bag[] | undefined): Bag => (list === undefined ? {} : { [KEY]: list });
const sorted = (list: unknown): string[] =>
  ((list as Bag[] | undefined) ?? []).map((r) => JSON.stringify(Object.entries(r).sort())).sort();

/** The list AWS holds after the update, by Cloud Control's own rule: the patch over the live model. */
async function after(args: {
  previous?: Bag[] | undefined;
  desired?: Bag[] | undefined;
  live: Bag[];
  context?: UpdateContext;
}): Promise<{ list: unknown; reads: number }> {
  let reads = 0;
  const sides = { previous: bag(args.previous), desired: bag(args.desired) };
  const patch = await withServiceAddedEntriesKept(
    FLEET,
    new JsonPatchGenerator().generatePatch(sides.previous, sides.desired),
    sides,
    () => {
      reads++;
      return Promise.resolve(bag(args.live));
    },
    args.context
  );
  return { list: appliedModel(bag(args.live), patch)?.[KEY], reads };
}

describe('an update of a list the service adds entries to (#9006)', () => {
  it.each<[string, Bag[] | undefined, Bag[] | undefined, Bag[]]>([
    ['is removed', [A, B], undefined, []],
    ['loses an entry', [A, B], [A], [A]],
    ['changes an entry', [A], [C], [C]],
    ['is added', undefined, [A], [A]],
    ['is emptied', [A], [], []],
  ])('keeps the service entries when the list %s', async (_name, previous, desired, own) => {
    const { list } = await after({ previous, desired, live: [...(previous ?? []), ...SERVICE] });
    expect(sorted(list)).toEqual(sorted([...own, ...SERVICE]));
  });

  it('revokes a declared entry AWS spells differently, and one equal to a service entry', async () => {
    const spelled = { FromPort: '100', ToPort: '110', IpRange: '10.1.2.3/8', Protocol: 'udp' };
    expect((await after({ previous: [spelled], live: [A, ...SERVICE] })).list).toEqual(SERVICE);
    expect((await after({ previous: [A, UDP], live: [A, ...SERVICE] })).list).toEqual([TCP]);
  });

  it('reads nothing for another property, another type, or a drift revert', async () => {
    expect((await after({ previous: [A], desired: [A], live: [A] })).reads).toBe(0);
    const context = { desiredFromAwsReadback: true };
    expect(await after({ previous: [A, ...SERVICE], desired: [B], live: [A], context })).toEqual({
      list: [B],
      reads: 0,
    });
  });

  it('sends nothing when the model cannot be read', async () => {
    const sides = { previous: bag([A]), desired: {} };
    const read = (_purpose: string, required?: boolean): Promise<undefined> =>
      Promise.reject(new Error(`refused ${required}`));
    await expect(
      withServiceAddedEntriesKept(FLEET, [{ op: 'remove', path: `/${KEY}` }], sides, read, undefined)
    ).rejects.toThrow('refused true');
  });
});

describe('an unsettled list, whose previous side is the list AWS holds (#9006)', () => {
  const unsettledProperties = new Set([KEY]);

  it('keeps the service entries when a removed list is declared again', async () => {
    const context = { unsettledProperties, observedBeforeUpdate: bag(SERVICE) };
    const out = await after({ previous: SERVICE, desired: [A], live: SERVICE, context });
    expect(sorted(out.list)).toEqual(sorted([A, ...SERVICE]));
  });

  it('revokes an entry a failed deploy added and no record names', async () => {
    const live = [A, B, ...SERVICE];
    const context = {
      unsettledProperties,
      unsettledRecordedValues: bag([A]),
      observedBeforeUpdate: bag([A, ...SERVICE]),
    };
    const out = await after({ previous: live, desired: [A], live, context });
    expect(sorted(out.list)).toEqual(sorted([A, ...SERVICE]));
  });

  it('revokes what the update being rolled back added', async () => {
    const live = [A, B, ...SERVICE];
    const context = {
      unsettledProperties,
      replayingState: true,
      unsettledRecordedValues: bag([A]),
      unsettledForwardValues: bag([B]),
    };
    const out = await after({ previous: live, desired: [A], live, context });
    expect(sorted(out.list)).toEqual(sorted([A, ...SERVICE]));
  });

  it.each<[string, Bag[] | undefined, Bag[], number]>([
    ['added', [A], [A, ...SERVICE], 0],
    ['removed', undefined, SERVICE, 0],
    ['removed but still shown', undefined, [A, ...SERVICE], 1],
    ['added but not shown', [A], SERVICE, 1],
  ])('confirms a list %s, whatever the service holds', async (_name, desired, live, resends) => {
    let now = 0;
    const sent: unknown[] = [];
    await confirmLateApplyRevert({
      logicalId: 'R',
      resourceType: FLEET,
      physicalId: 'fleet-1',
      desired: bag(desired),
      previous: bag([A, ...SERVICE]),
      context: {
        unsettledProperties,
        unsettledRecordedValues: bag([A]),
        observedBeforeUpdate: bag([A, ...SERVICE]),
      },
      first: { physicalId: 'fleet-1', wasReplaced: false },
      read: () => Promise.resolve(bag(live)),
      resend: (previous) => {
        sent.push(previous?.[KEY]);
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
    expect(sent.length > 0).toBe(resends > 0);
  });
});

describe('every list in the table', () => {
  it('names a real property', () => {
    for (const [type, lists] of Object.entries(CC_SERVICE_ADDED_ENTRIES))
      for (const key of Object.keys(lists)) expect(TOP_LEVEL_PROPERTIES.get(type)).toContain(key);
  });

  it('for any change: AWS ends with the declared entries plus those never declared', async () => {
    const pool = [A, B, C, UDP, TCP, rule(400), rule(500)];
    const subset = fc.subarray(pool);
    await fc.assert(
      fc.asyncProperty(
        fc.option(subset, { nil: undefined }),
        fc.option(subset, { nil: undefined }),
        subset,
        async (previous, desired, extra) => {
          const own = previous ?? [];
          const live = [...own, ...extra.filter((r) => !own.includes(r))];
          const { list } = await after({ previous, desired, live });
          const changed = JSON.stringify(previous) !== JSON.stringify(desired);
          const wanted = desired ?? [];
          const kept = live.filter((r) => !own.includes(r) && !wanted.includes(r));
          expect(sorted(list)).toEqual(sorted(changed ? [...wanted, ...kept] : live));
          const seen = withoutServiceAddedEntries(
            FLEET,
            bag(list as Bag[] | undefined),
            { previous: bag(previous), desired: bag(desired) },
            undefined
          );
          if (changed) expect(sorted(seen[KEY])).toEqual(sorted(wanted));
        }
      )
    );
  });
});
