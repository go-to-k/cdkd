/**
 * Property test of the real `withCreateSlot` over random create times, the twin
 * of `specs/tla/create-slot/CdkdCreateSlot.tla` (go-to-k/cdkd#9005):
 *
 *   NoRefusedCreate -> no create is sent while AWS is still making another one,
 *     be it this process's, one cdkd stopped watching, or another process's.
 *   EveryCreateEnds -> every create is sent in the end.
 *
 * As in the model, another process starts only while AWS is idle. Replay a
 * failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import type { CloudControlClient } from '@aws-sdk/client-cloudcontrol';
import { withCreateSlot, type CreateSlotDeps } from '../../../src/provisioning/cloud-control/create-slot.js';

const PCS = 'AWS::PCS::Cluster';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const seconds = (max: number) => fc.integer({ min: 0, max }).map((s) => s * 1_000 + 7);
const creates = fc.array(
  fc.record({ startAt: fc.oneof(fc.constant(7), seconds(300)), takes: seconds(200), watched: seconds(200) }),
  { minLength: 1, maxLength: 5 }
);
const others = fc.array(fc.record({ startAt: seconds(600), takes: seconds(200) }), { maxLength: 3 });

describe('withCreateSlot over random overlaps (#9005)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('never sends a create AWS would refuse, and sends them all', async () => {
    await fc.assert(
      fc.asyncProperty(creates, others, async (mine, theirs) => {
        let making = 0;
        let refused = 0;
        let sent = 0;
        const make = (takes: number): void => {
          making += 1;
          setTimeout(() => (making -= 1), takes);
        };
        const deps: CreateSlotDeps = {
          client: {
            config: { region: () => Promise.resolve('us-west-2') },
            send: async () => ({
              ResourceDescriptions: making > 0 ? [{ Identifier: 'c', Properties: '{"Status":"CREATING"}' }] : [],
            }),
          } as unknown as CloudControlClient,
          sleep,
          info: () => undefined,
          debug: () => undefined,
        };
        for (const other of theirs) {
          setTimeout(() => {
            if (making === 0) make(other.takes);
          }, other.startAt);
        }
        const runs = mine.map(async ({ startAt, takes, watched }, i) => {
          await sleep(startAt);
          await withCreateSlot(`C${i}`, PCS, deps, async () => {
            sent += 1;
            if (making > 0) refused += 1;
            make(takes);
            await sleep(Math.min(takes, watched));
          });
        });
        const all = Promise.all(runs);
        await vi.advanceTimersByTimeAsync(3_600_000);
        await all;
        expect(refused).toBe(0);
        expect(sent).toBe(mine.length);
      }),
      { numRuns: 60 }
    );
  }, 60_000);
});
