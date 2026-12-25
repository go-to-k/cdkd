/**
 * go-to-k/cdkd#9108: `sentUnshownKeys` outlives every rebuild of a record's marks by a revert or an
 * accept of other keys, as `unsettledReplacedKeys` must (#9222); only an accept of the key itself,
 * or the next capture, clears it.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import type { ResourceState } from '../../../src/types/state.js';
import {
  withRevertMarks,
  withUnappliedMarksKept,
} from '../../../src/cli/commands/drift/revert-unapplied-mark.js';
import { settleUnsettled } from '../../../src/cli/commands/drift/report-json.js';
import { sentUnshownKeysOf, setSentUnshownKeys } from '../../../src/state/sent-unshown-keys.js';
import {
  withUnsettledProperties,
  withoutUnsettledProperties,
} from '../../../src/state/unsettled-properties.js';

const NAMES = ['A', 'B', 'C', 'D'];
const names = fc.subarray(NAMES);

const recordOf = (unsettled: string[], replaced: string[], unshown: string[]): ResourceState =>
  ({
    physicalId: 'p',
    resourceType: 'AWS::KinesisFirehose::DeliveryStream',
    properties: { A: 'a', B: 'b', C: 'c', D: 'd' },
    observedProperties: { A: 'x', B: 'b', C: 'c', D: 'd' },
    ...(unsettled.length > 0 && { unsettledProperties: unsettled }),
    ...(replaced.length > 0 && { unsettledReplacedKeys: replaced }),
    ...(unshown.length > 0 && { sentUnshownKeys: unshown }),
  }) as ResourceState;

/** Every drift rebuilder of a record's marks, over the existing record and the marks left. */
const REBUILDERS: Array<[string, (existing: ResourceState, left: string[]) => Promise<ResourceState>]> = [
  ['withRevertMarks', async (existing, left) => withRevertMarks(existing, withUnsettledProperties(withoutUnsettledProperties(existing), left))],
  ['withUnappliedMarksKept', async (existing, left) => withUnappliedMarksKept(withoutUnsettledProperties(existing), left, existing)],
  ['settleUnsettled', async (existing, left) =>
    settleUnsettled(existing, 'R', () => ({ unsettledInTransition: async () => new Set(left) }) as never)],
];

describe('sentUnshownKeys carriers (go-to-k/cdkd#9108)', () => {
  it.each(REBUILDERS)('%s keeps the list whatever marks it rebuilds', async (_name, rebuild) => {
    await fc.assert(
      fc.asyncProperty(names, names, names, names, async (unsettled, replaced, unshown, left) => {
        const existing = recordOf(unsettled, replaced, unshown);
        const rebuilt = await rebuild(existing, left.filter((k) => unsettled.includes(k)));
        expect([...sentUnshownKeysOf(rebuilt)].sort()).toEqual([...unshown].sort());
      }),
      { numRuns: 150 }
    );
  });

  it('reads a malformed list as none and writes a sorted, unique one', () => {
    expect([...sentUnshownKeysOf({ sentUnshownKeys: 'A' })]).toEqual([]);
    expect([...sentUnshownKeysOf({ sentUnshownKeys: ['A', 1, null] })]).toEqual(['A']);
    const r = recordOf([], [], []);
    setSentUnshownKeys(r, ['B', 'A', 'B']);
    expect(r.sentUnshownKeys).toEqual(['A', 'B']);
    setSentUnshownKeys(r, []);
    expect('sentUnshownKeys' in r).toBe(false);
  });
});
