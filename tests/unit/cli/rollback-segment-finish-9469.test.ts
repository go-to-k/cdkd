/**
 * The start of a top-level segment a newer record reads, and the error that ends a run holding
 * ops: a hit that holds nothing refuses the segment as before, and the stop names the way out.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState } from '../../../src/types/state.js';

const holdsMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/deployment/rollback-executor/segment-holds.js', () => ({
  segmentHolds: holdsMock,
}));

import { heldStopError, startSegment } from '../../../src/cli/commands/rollback/segment-finish.js';

const rec = (physicalId: string, dependencies: string[] = []): ResourceState => ({
  physicalId,
  resourceType: 'AWS::SNS::Topic',
  properties: {},
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

describe('startSegment (#9469)', () => {
  it('refuses the whole segment when the holds name a reader but hold nothing', () => {
    holdsMock.mockReturnValue({ hits: [{ reader: 'T', target: 'A' }], held: new Set() });
    const start = startSegment(
      {
        operations: [
          { logicalId: 'A', changeType: 'UPDATE', resourceType: 'AWS::SNS::Topic', physicalId: 'a' },
        ],
        stateResources: { A: rec('a'), T: rec('t', ['A']) },
        newerIds: new Set(['T']),
        orphanLogicalIds: new Set(),
        moves: new Map(),
      },
      [],
      'S'
    );
    expect(start.kind).toBe('refused');
    if (start.kind !== 'refused') return;
    expect(start.refusal.message).toContain('Not rolling back this journal segment');
    expect(start.refusal.message).toContain('T, which a newer deploy wrote');
  });
});

describe('heldStopError (#9469)', () => {
  const holds = (copy: boolean) => ({
    hits: [
      {
        reader: 'T',
        target: 'A',
        ...(copy && { copy: { physicalId: 't-kept', resourceType: 'AWS::SNS::Topic' } }),
      },
    ],
    held: new Set(['A', 'B']),
  });

  it('names the held count, the older segments left unreplayed, and both ways out', () => {
    const error = heldStopError(holds(false), 'S', 2);
    expect(error.name).toBe('PartialFailureError');
    expect(error.message).toContain(
      "Rollback held 2 operation(s) that a newer deploy's resources still read, and rolled back the rest of the segment."
    );
    expect(error.message).toContain(
      'The journal keeps the segment, and its 2 older segment(s) were not replayed. '
    );
    expect(error.message).toContain('Run `cdkd deploy S` to converge the stack');
    expect(error.message).toContain(
      'or run `cdkd rollback S` again once nothing the newer deploy wrote reads them.'
    );
    expect(error.message).not.toContain('a re-run never clears');
    expect(error.message).not.toContain('skipped or could not be recovered');
  });

  it('with no older segment, says only that the journal keeps the segment', () => {
    const error = heldStopError(holds(false), 'S', 0);
    expect(error.message).toContain('The journal keeps the segment. Run');
    expect(error.message).not.toContain('older segment');
  });

  it('a kept copy holding them: a re-run never clears it, so only a deploy is named', () => {
    const error = heldStopError(holds(true), 'S', 0);
    expect(error.message).toContain(
      'A copy a newer rollback left in AWS holds them, which a re-run never clears: run `cdkd deploy S` to converge the stack; its success sets the journal aside.'
    );
    expect(error.message).not.toContain('cdkd rollback S');
  });

  it('counts the other warnings of the run', () => {
    const error = heldStopError(holds(false), 'S', 0, 3);
    expect(error.message).toMatch(
      / 3 other operation\(s\) were skipped or could not be recovered \(see warnings above\)\.$/
    );
  });
});
