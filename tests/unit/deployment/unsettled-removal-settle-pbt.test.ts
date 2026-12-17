/**
 * go-to-k/cdkd#8464, the class: a property an earlier failed update left
 * unsettled and the update now REMOVES is settled only when a read shows what
 * that update sent — nothing there (or the schema default) for a removal, or,
 * on a rollback revert, the restored snapshot value a restore sends instead.
 * Never by the success of the call alone. Driven through BOTH entry points
 * over the whole input space (route, deploy or revert, snapshot shape, what
 * the read shows, the provider's verdict):
 *
 * - Cloud Control: `confirmLateApplyRevert` (#8098's confirmation, which used
 *   to skip every name the desired side omits);
 * - every other route: the shared post-update proof `unsettledAfterUpdate`,
 *   where a revert's read still showing the forward value (not the snapshot
 *   it may have sent) is no proof, and any other read is proven by the call.
 *
 * Models: specs/tla/late-apply/ (LA-removal-prefix.cfg) and
 * specs/tla/observed-restore/ (the revert's proof of an undeclared P).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { confirmLateApplyRevert } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import type { ResourceProvider, UpdateContext } from '../../../src/types/resource.js';

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value))
    throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 8464);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 300);

const TYPE = 'AWS::Demo::Thing';
const P = 'Prop';

type Bag = Record<string, unknown>;

/** What the restored record's snapshot holds for P on a revert. */
const SNAPSHOTS = {
  none: undefined,
  usable: 'kept',
  usableObject: { A: 1 },
  redacted: '***',
  empty: '',
} as const;
type Snapshot = keyof typeof SNAPSHOTS;

/** What the read after the update shows for P. */
const READS = {
  absent: undefined,
  null: null,
  emptyString: '',
  emptyList: [],
  emptyObject: {},
  old: 'forward',
  kept: 'kept',
  keptObject: { A: 1 },
  keptObjectPlus: { A: 1, B: 2 },
} as const;
type Read = keyof typeof READS;

/** What the reverted forward update sent for P. */
const FORWARDS = { none: undefined, scalar: 'forward', object: { A: 1, B: 2 } } as const;
type Forward = keyof typeof FORWARDS;

const scenario = fc.record({
  forward: fc.constantFrom(...(Object.keys(FORWARDS) as Forward[])),
  replaying: fc.boolean(),
  snapshot: fc.constantFrom(...(Object.keys(SNAPSHOTS) as Snapshot[])),
  read: fc.constantFrom(...(Object.keys(READS) as Read[])),
  verdict: fc.constantFrom<boolean | undefined>(undefined, true, false),
});

const liveOf = (read: Read): Bag =>
  READS[read] === undefined ? {} : { [P]: structuredClone(READS[read]) };

const restoredOf = (snapshot: Snapshot): Bag | undefined =>
  SNAPSHOTS[snapshot] === undefined ? undefined : { [P]: structuredClone(SNAPSHOTS[snapshot]) };

/** Whether `read` shows what a removal leaves: nothing at P. */
const showsNothing = (read: Read): boolean =>
  ['absent', 'null', 'emptyString', 'emptyList', 'emptyObject'].includes(read);

/** Whether `read` is exactly the usable snapshot value a revert could have sent. */
const showsSnapshot = (read: Read, snapshot: Snapshot): boolean =>
  (snapshot === 'usable' && read === 'kept') || (snapshot === 'usableObject' && read === 'keptObject');

/** Whether `read` is the value the reverted forward update sent. */
const showsForward = (read: Read, forward: Forward): boolean =>
  (forward === 'scalar' && read === 'old') || (forward === 'object' && read === 'keptObjectPlus');

describe('a removed unsettled property settles only on a read showing what was sent (go-to-k/cdkd#8464)', () => {
  it('Cloud Control: the confirmation holds a removal exactly when the read shows it gone or the restored snapshot', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ replaying, snapshot, read }) => {
        let clock = 0;
        const restored = restoredOf(snapshot);
        const context: UpdateContext = {
          unsettledProperties: new Set([P]),
          ...(replaying && { replayingState: true }),
          ...(restored !== undefined && { restoredObservedProperties: restored }),
        };
        const outcome = await confirmLateApplyRevert({
          logicalId: 'R',
          resourceType: TYPE,
          physicalId: 'r',
          desired: {},
          previous: { [P]: 'forward' },
          context,
          first: { physicalId: 'r', wasReplaced: false },
          read: async () => liveOf(read),
          resend: vi.fn(async () => ({ physicalId: 'r', wasReplaced: false })),
          sleep: async () => undefined,
          pause: async (ms: number) => {
            clock += ms;
            return true;
          },
          now: () => clock,
          debug: () => undefined,
          warn: () => undefined,
        }).then(
          (result) => (result.leftUnsettled?.includes(P) === true ? 'kept' : 'settled'),
          () => 'kept'
        );
        const expected =
          showsNothing(read) || (replaying && showsSnapshot(read, snapshot)) ? 'settled' : 'kept';
        expect(outcome).toBe(expected);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });

  it("any other route: a revert's read still showing the forward value, not the snapshot, is never settled by the call", async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ replaying, snapshot, read, verdict, forward }) => {
        const restored = replaying ? restoredOf(snapshot) : undefined;
        const provider = {
          readCurrentState: async () => liveOf(read),
          unsettledValueSettled: () => verdict,
        } as unknown as ResourceProvider;
        const kept = await unsettledAfterUpdate({
          provider,
          logicalId: 'R',
          physicalId: 'r',
          resourceType: TYPE,
          recordedProperties: {},
          names: new Set([P]),
          desired: {},
          restoredObserved: restored,
          forwardProperties:
            FORWARDS[forward] === undefined ? {} : { [P]: structuredClone(FORWARDS[forward]) },
        });
        const settled = !kept.includes(P);
        const usable = snapshot === 'usable' || snapshot === 'usableObject';
        if (read === 'absent') {
          // A name the read does not report is proven by the call.
          expect(settled).toBe(true);
        } else if (verdict !== undefined) {
          // The provider knows what its removal leaves.
          expect(settled).toBe(verdict);
        } else if (replaying && usable && showsForward(read, forward)) {
          // The revert may have sent the snapshot over the forward value: a
          // read still showing the forward value is no proof.
          expect(settled).toBe(showsSnapshot(read, snapshot));
        } else {
          // An out-of-band value, or no snapshot / forward value to compare:
          // proven by the call, as before (keeping it would make the next
          // deploy's retry overwrite an out-of-band value).
          expect(settled).toBe(true);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
