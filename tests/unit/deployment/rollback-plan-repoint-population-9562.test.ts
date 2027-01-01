/**
 * go-to-k/cdkd#9562, class-wide: over every shape of a reader a reversal's re-create moves (where
 * its op sits, its type, the id the re-create answers, which pass reverses the upstream), each
 * delete the real replay sends and each reader it updates appears in the real plan.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  PLAIN_READER_TYPE,
  READER_TYPE,
  namedMovedOff,
  planText,
  expectOnlyAdded,
  reader,
  repointLine,
  replacedX,
  runReplay,
  unchangedReader,
  upstream,
  type Journal,
} from './_repoint-plan-harness.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor/types.js';

const WHERE = ['outside', 'pending', 'older'] as const;
const TYPES = [READER_TYPE, PLAIN_READER_TYPE] as const;
const IDS = ['x-fresh-3', 'x-old-1'] as const;
const ORIGINS = ['completed', 'failed'] as const;

function journalOf(
  where: (typeof WHERE)[number],
  type: string,
  origin: (typeof ORIGINS)[number]
): Journal {
  const r = reader('reader-old', 'x-old-1', type);
  const failedX: FailedOperation = {
    logicalId: 'X',
    changeType: 'UPDATE',
    resourceType: 'AWS::SNS::Topic',
    provisionedBy: 'sdk',
    physicalId: 'x-old-1',
    previousState: upstream('x-old-1', 'old'),
    attemptedProperties: { Tag: 'new' },
    oldDeletedBeforeCreate: true,
  } as FailedOperation;
  const upstreamSegment: { ops: CompletedOperation[]; failed?: FailedOperation[] } =
    origin === 'completed' ? { ops: [replacedX('x-old-1', 'x-new-2')] } : { ops: [], failed: [failedX] };
  const readerOp = unchangedReader('Reader', r);
  const segments =
    where === 'outside'
      ? [upstreamSegment]
      : where === 'pending'
        ? [{ ...upstreamSegment, ops: [...upstreamSegment.ops, readerOp] }]
        : [{ ops: [readerOp] }, upstreamSegment];
  return {
    segments,
    state: {
      X: origin === 'completed' ? upstream('x-new-2', 'new') : upstream('x-old-1', 'old'),
      Reader: r,
    },
  };
}

const cases = WHERE.flatMap((where) =>
  TYPES.flatMap((type) =>
    IDS.flatMap((recreatedId) => ORIGINS.map((origin) => ({ where, type, recreatedId, origin })))
  )
);

describe('every re-point the run sends is in the plan (#9562)', () => {
  const tally = { readerDeletes: new Set<string>(), readerUpdates: new Set<string>() };

  it.each(cases)('$where reader ($type), re-create answers $recreatedId, $origin upstream', async (c) => {
    const journal = journalOf(c.where, c.type, c.origin);
    const outcome = await runReplay(journal, {
      recreatedId: c.recreatedId,
      movesTo: { Reader: 'reader-new' },
    });
    const shown = await planText(journal);
    // Over-reported on a re-create answering the old id again: the plan cannot tell the two apart.
    const line = repointLine(shown, 'Reader');
    expect(line).toBeDefined();
    if (outcome.deleted.includes('Reader:reader-old')) {
      tally.readerDeletes.add(`${c.where}/${c.origin}`);
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
    }
    if (outcome.updated.includes('Reader')) tally.readerUpdates.add(`${c.where}/${c.type}/${c.origin}`);
    if (c.type !== READER_TYPE) expect(line).not.toContain('moves off');
  });

  // A broken harness that never re-points would pass every case vacuously.
  it('reaches a reader delete and update from every location and origin', () => {
    for (const where of WHERE) {
      for (const origin of ORIGINS) {
        expect(tally.readerDeletes).toContain(`${where}/${origin}`);
        for (const type of TYPES) expect(tally.readerUpdates).toContain(`${where}/${type}/${origin}`);
      }
    }
  });
});

// A prediction that fed the plan's own verdicts hid deletes: a placeholder id read as a newer
// reader's refusal, or as a hold keeping a created resource.
describe('re-points only add to the plan: every other line is as it was (#9562)', () => {
  it.each(cases.filter((c) => c.recreatedId === IDS[0]))(
    '$where reader ($type), $origin upstream',
    async (c) => {
      await expectOnlyAdded(journalOf(c.where, c.type, c.origin));
    }
  );
});
