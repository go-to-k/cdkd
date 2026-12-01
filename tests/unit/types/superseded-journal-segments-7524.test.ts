/**
 * go-to-k/cdkd#7524: the record's stamp of the rollback-journal segments a
 * successful deploy superseded — its identity, its validated read, and the
 * field a success save writes.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  isSegmentSupersededBySuccess,
  stampSupersededJournalSegments,
  supersededJournalSegmentsField,
  supersededJournalSegmentsOf,
  supersededJournalStampPending,
} from '../../../src/types/state/superseded-journal-segments.js';
import { stackInstanceIdCarriedFrom } from '../../../src/types/state/helpers.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { StackState } from '../../../src/types/state.js';

const seg = (
  timestamp: number,
  runId?: string,
  reason: RollbackJournalSegment['reason'] = 'no-rollback-failure'
): RollbackJournalSegment => ({
  timestamp,
  ...(runId !== undefined && { runId }),
  reason,
  initialDeploy: false,
  operations: [],
});

const record = (extra: Partial<StackState> = {}): StackState => ({
  version: 18,
  stackName: 'S',
  region: 'us-east-1',
  resources: {},
  outputs: {},
  lastModified: 0,
  ...extra,
});

describe('supersededJournalSegments (go-to-k/cdkd#7524)', () => {
  it('names a segment by timestamp AND runId', () => {
    const stamp = [{ timestamp: 100, runId: 'r1' }];
    expect(isSegmentSupersededBySuccess(stamp, seg(100, 'r1'))).toBe(true);
    expect(isSegmentSupersededBySuccess(stamp, seg(100, 'r2'))).toBe(false);
    expect(isSegmentSupersededBySuccess(stamp, seg(101, 'r1'))).toBe(false);
    // A runId-less segment matches only a runId-less entry.
    expect(isSegmentSupersededBySuccess(stamp, seg(100))).toBe(false);
    expect(isSegmentSupersededBySuccess([{ timestamp: 100 }], seg(100))).toBe(true);
    expect(isSegmentSupersededBySuccess([{ timestamp: 100 }], seg(100, 'r1'))).toBe(false);
  });

  it('never names a nested-pending-parent segment', () => {
    expect(
      isSegmentSupersededBySuccess(
        [{ timestamp: 100, runId: 'r1' }],
        seg(100, 'r1', 'nested-pending-parent')
      )
    ).toBe(false);
    expect(
      supersededJournalSegmentsField([seg(100, 'r1', 'nested-pending-parent'), seg(200, 'r2')])
    ).toEqual({ supersededJournalSegments: [{ timestamp: 200, runId: 'r2' }] });
  });

  it('reads a malformed field or entry as none', () => {
    for (const bad of ['x', 1, {}, null]) {
      expect(supersededJournalSegmentsOf(record({ supersededJournalSegments: bad as never }))).toEqual(
        []
      );
    }
    expect(
      supersededJournalSegmentsOf(
        record({
          supersededJournalSegments: [
            { timestamp: 1, runId: 'ok' },
            { timestamp: '2' },
            { timestamp: Number.NaN },
            { timestamp: 3, runId: 4 },
            null,
            { timestamp: 5 },
          ] as never,
        })
      )
    ).toEqual([{ timestamp: 1, runId: 'ok' }, { timestamp: 5 }]);
    expect(supersededJournalSegmentsOf(undefined)).toEqual([]);
  });

  it('a success save stamps the segments read at start, drops the field for none, keeps it on an unread journal', () => {
    const a = record({ supersededJournalSegments: [{ timestamp: 1 }] });
    expect(stampSupersededJournalSegments(a, [seg(100, 'r1')])).toBe(true);
    expect(a.supersededJournalSegments).toEqual([{ timestamp: 100, runId: 'r1' }]);
    // Same journal again: unchanged.
    expect(stampSupersededJournalSegments(a, [seg(100, 'r1')])).toBe(false);

    const b = record({ supersededJournalSegments: [{ timestamp: 1 }] });
    expect(stampSupersededJournalSegments(b, [])).toBe(true);
    expect(Object.hasOwn(b, 'supersededJournalSegments')).toBe(false);

    // The read failed: what the record carried stays.
    const c = record({ supersededJournalSegments: [{ timestamp: 1 }] });
    expect(stampSupersededJournalSegments(c, undefined)).toBe(false);
    expect(c.supersededJournalSegments).toEqual([{ timestamp: 1 }]);
  });

  it('a no-change save is owed only for a segment the record does not name yet', () => {
    const stamped = record({ supersededJournalSegments: [{ timestamp: 100, runId: 'r1' }] });
    expect(supersededJournalStampPending(stamped, [seg(100, 'r1')])).toBe(false);
    expect(supersededJournalStampPending(stamped, [seg(100, 'r1'), seg(200, 'r2')])).toBe(true);
    expect(supersededJournalStampPending(record(), [])).toBe(false);
    expect(supersededJournalStampPending(record(), undefined)).toBe(false);
    // A gone segment is not worth a write.
    expect(supersededJournalStampPending(stamped, [])).toBe(false);
    expect(
      supersededJournalStampPending(record(), [seg(100, 'r1', 'nested-pending-parent')])
    ).toBe(false);
  });

  it('every non-success writer carries the stamp verbatim', () => {
    const stamp = [{ timestamp: 100, runId: 'r1' }];
    expect(stackInstanceIdCarriedFrom({ supersededJournalSegments: stamp })).toEqual({
      supersededJournalSegments: stamp,
    });
    expect(Object.hasOwn(stackInstanceIdCarriedFrom({}), 'supersededJournalSegments')).toBe(false);
  });
});
