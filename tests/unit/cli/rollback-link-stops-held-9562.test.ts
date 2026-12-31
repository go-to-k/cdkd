/** A row the run keeps sends nothing, so the plan names no stop for its identity read. */
import { describe, expect, it, vi } from 'vite-plus/test';
import type { RollbackPlanItem } from '../../../src/deployment/rollback-executor.js';
import type { PlannedHold } from '../../../src/cli/commands/rollback/preview-holds.js';

vi.mock('../../../src/deployment/rollback-executor/cross-run-identity-skip.js', () => ({
  readsCrossRunIdentity: vi.fn(() => true),
}));

const { linkStopItems } = await import('../../../src/cli/commands/rollback/preview-link-stops.js');

const item = (logicalId: string): RollbackPlanItem =>
  ({
    action: 'reverse-replacement',
    op: { logicalId, changeType: 'UPDATE', resourceType: 'AWS::IAM::Role', physicalId: `${logicalId}-new` },
  }) as unknown as RollbackPlanItem;

const view = {
  C: { physicalId: 'c-copy', resourceType: 'AWS::IAM::Role', properties: {}, attributes: {}, dependencies: [] },
};

describe('linkStopItems and the rows the run keeps', () => {
  it.each<[PlannedHold | undefined, boolean]>([
    [undefined, true],
    ['runtime', true],
    ['kept-listed', true],
    ['held', false],
    ['in-use', false],
  ])('hold %s: a stop %s', (hold, stops) => {
    const c = item('C');
    const held = new Map<RollbackPlanItem, PlannedHold>(hold === undefined ? [] : [[c, hold]]);
    const { may } = linkStopItems([c], view as never, {} as never, held);
    expect(may.map((i) => i.op.logicalId)).toEqual(stops ? ['C'] : []);
  });
});
