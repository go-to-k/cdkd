/**
 * go-to-k/cdkd#7315: which in-place UPDATE results mark their readers for
 * promotion. A new physical id, or an equal id naming a different resource,
 * marks; the same resource under its id, or a same-id re-create (the
 * lost-children handling), does not.
 */
import { describe, it, expect } from 'vite-plus/test';
import { markReplacedFromInPlaceRow } from '../../../src/deployment/deploy-engine/update-in-place/replaced-readers-mark.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import type { ResourceState } from '../../../src/types/state.js';

const SCHEDULE = 'AWS::Scheduler::Schedule';
const record = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>
): ResourceState => ({ resourceType, physicalId, properties }) as ResourceState;

function marked(
  input: Omit<Parameters<typeof markReplacedFromInPlaceRow>[1], 'logicalId'>,
  recreatedUnderSameId = false
): boolean {
  const run = new ReplacementRunState();
  if (recreatedUnderSameId) run.recreatedUnderSameId.add('R');
  markReplacedFromInPlaceRow(run, { logicalId: 'R', ...input });
  return run.replacedFromInPlaceRow.has('R');
}

describe('markReplacedFromInPlaceRow', () => {
  it('marks a result under a new physical id', () => {
    expect(
      marked({
        resourceType: 'AWS::IAM::Role',
        newPhysicalId: 'role',
        oldRecord: record('AWS::IAM::Role', 'Stack-role', { RoleName: 'role' }),
        resolvedProperties: { RoleName: 'role' },
      })
    ).toBe(true);
  });

  it('marks an equal id that names a different resource (a schedule in another group)', () => {
    expect(
      marked({
        resourceType: SCHEDULE,
        newPhysicalId: 'sched',
        oldRecord: record(SCHEDULE, 'sched', { GroupName: 'g1' }),
        resolvedProperties: { GroupName: 'g2' },
      })
    ).toBe(true);
  });

  it('does not mark the same resource under its id', () => {
    expect(
      marked({
        resourceType: SCHEDULE,
        newPhysicalId: 'sched',
        oldRecord: record(SCHEDULE, 'sched', { GroupName: 'g1' }),
        resolvedProperties: { GroupName: 'g1' },
      })
    ).toBe(false);
  });

  it('does not mark a same-id re-create, which the lost-children handling owns', () => {
    expect(
      marked(
        {
          resourceType: SCHEDULE,
          newPhysicalId: 'sched',
          oldRecord: record(SCHEDULE, 'sched', { GroupName: 'g1' }),
          resolvedProperties: { GroupName: 'g2' },
        },
        true
      )
    ).toBe(false);
  });
});
