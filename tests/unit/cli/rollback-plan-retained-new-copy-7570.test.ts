/**
 * go-to-k/cdkd#7570: the `cdkd rollback` plan row of a failed delete-first
 * replacement names the arm the replay takes for it. With the replacement's
 * new copy retained (`DeletionPolicy: Retain`, the
 * `rollback-skip-delete-first` fixture's shape) the replay skips the
 * re-create, so the row says skip and why; with the copy deleted first, or no
 * copy at all, it still says recreate.
 */

import { describe, it, expect } from 'vite-plus/test';
import { failedActionLabel } from '../../../src/cli/commands/rollback/render.js';
import {
  planFailedOps,
  type FailedOperation,
  type FailedOpPlanItem,
} from '../../../src/deployment/rollback-executor.js';
import { plannedNewCopy } from '../../../src/deployment/rollback-executor/plan/new-copy.js';
import { NewCopyTracker } from '../../../src/deployment/rollback-executor/replay-failed-replaced-deleted.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
const OLD_ARN =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/cdkd-rb-skip/0000000000000001';
const NEW_ARN =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/cdkd-rb-skip/0000000000000002';

function oldRecord(): ResourceState {
  return {
    physicalId: OLD_ARN,
    resourceType: TYPE,
    properties: { Name: 'cdkd-rb-skip', Scheme: 'internal' },
    attributes: {},
    dependencies: [],
  };
}

/** The failed `--replace` UPDATE the fixture journals: the old ALB deleted first. */
function deleteFirstUpdate(): FailedOperation {
  return {
    logicalId: 'Alb',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: OLD_ARN,
    previousState: oldRecord(),
    attemptedProperties: { Name: 'cdkd-rb-skip', Scheme: 'internet-facing' },
    oldDeletedBeforeCreate: true,
  };
}

/** Its replacement's new copy, journaled after it as a proven orphan. */
function newCopy(deletionPolicy?: 'Retain' | 'Snapshot'): FailedOperation {
  return {
    logicalId: 'Alb',
    changeType: 'CREATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: NEW_ARN,
    physicalIdRecoveredFromError: true,
    replacedPhysicalId: OLD_ARN,
    replacedResourceType: TYPE,
    attemptedProperties: { Name: 'cdkd-rb-skip', Scheme: 'internet-facing' },
    ...(deletionPolicy && { deletionPolicy }),
  };
}

function plan(ops: FailedOperation[]): FailedOpPlanItem[] {
  return planFailedOps(ops, { Alb: oldRecord() });
}

/** The verdict the replay reads after the orphan's planned arm ran (or threw). */
function replayVerdict(items: FailedOpPlanItem[], refusedOrphan = false): string {
  const ops = items.map((i) => i.op);
  const pending = new Set<FailedOperation>();
  const tracker = new NewCopyTracker(ops, pending);
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.action === 'recreate-failed-replaced-deleted') return tracker.of(item.op);
    if (refusedOrphan) pending.add(item.op);
    tracker.noteOutcome(item.op, item.action, false);
  }
  throw new Error('no re-create planned');
}

describe('rollback plan row of a failed delete-first replacement (go-to-k/cdkd#7570)', () => {
  it('says skip, and why, when the new copy is retained', () => {
    const items = plan([deleteFirstUpdate(), newCopy('Retain')]);
    expect(items.map((i) => i.action)).toEqual([
      'recreate-failed-replaced-deleted',
      'orphan-failed-create-retain',
    ]);
    const row = failedActionLabel(items[0]!, false, items);
    expect(row).toMatch(/^ {2}- skip {5}Alb \(AWS::ElasticLoadBalancingV2::LoadBalancer\) — /);
    expect(row).toContain(
      'not re-created: the new copy its replacement left is kept, and may hold its name'
    );
    expect(row).not.toContain('recreate');
    expect(row).not.toContain('re-created from its recorded properties');
    // The replay's own verdict for the same pair.
    expect(plannedNewCopy(items[0]!, items, false)).toBe('left');
    expect(replayVerdict(items)).toBe('left');
  });

  it('still says recreate when the new copy is deleted first', () => {
    const items = plan([deleteFirstUpdate(), newCopy()]);
    expect(items[1]!.action).toBe('delete-failed-create');
    const row = failedActionLabel(items[0]!, false, items);
    expect(row).toMatch(/^ {2}- recreate Alb /);
    expect(row).toContain('re-created from its recorded properties');
    expect(plannedNewCopy(items[0]!, items, false)).toBe('none');
    expect(replayVerdict(items)).toBe('none');
  });

  it('still says recreate with no new copy journaled', () => {
    const items = plan([deleteFirstUpdate()]);
    expect(failedActionLabel(items[0]!, false, items)).toMatch(/^ {2}- recreate Alb /);
  });

  it('says not yet when the new copy is a final-snapshot delete the replay refuses', () => {
    const items = plan([deleteFirstUpdate(), newCopy('Snapshot')]);
    expect(items[1]!.action).toBe('delete-failed-create-with-final-snapshot');
    const row = failedActionLabel(items[0]!, false, items);
    expect(row).toMatch(/^ {2}- skip {5}Alb /);
    expect(row).toContain('not re-created yet');
    expect(plannedNewCopy(items[0]!, items, false)).toBe('pending');
    expect(replayVerdict(items, true)).toBe('pending');
    // --skip-final-snapshot plain-deletes it, so the re-create runs.
    expect(failedActionLabel(items[0]!, true, items)).toMatch(/^ {2}- recreate Alb /);
  });

  it('still says recreate when the new copy is a final-snapshot delete the replay takes', () => {
    const RDS = 'AWS::RDS::DBInstance';
    const update: FailedOperation = {
      ...deleteFirstUpdate(),
      resourceType: RDS,
      physicalId: 'db-old',
      previousState: { ...oldRecord(), resourceType: RDS, physicalId: 'db-old' },
    };
    const copy: FailedOperation = {
      ...newCopy('Snapshot'),
      resourceType: RDS,
      physicalId: 'db-new',
      replacedPhysicalId: 'db-old',
      replacedResourceType: RDS,
    };
    const items = planFailedOps([update, copy], {
      Alb: { ...oldRecord(), resourceType: RDS, physicalId: 'db-old' },
    });
    expect(items.map((i) => [i.action, i.effectiveProvisionedBy])).toEqual([
      ['recreate-failed-replaced-deleted', 'sdk'],
      ['delete-failed-create-with-final-snapshot', 'sdk'],
    ]);
    expect(plannedNewCopy(items[0]!, items, false)).toBe('none');
    expect(failedActionLabel(items[0]!, false, items)).toMatch(/^ {2}- recreate Alb /);
  });

  it('says skip for a superseded new copy the replay leaves, as the replay does', () => {
    const items = plan([deleteFirstUpdate(), { ...newCopy(), physicalIdRecoveredFromError: false }]);
    expect(items[1]!.action).toBe('skip-failed-superseded');
    expect(failedActionLabel(items[0]!, false, items)).toContain('not re-created: the new copy');
    expect(replayVerdict(items)).toBe('left');
  });

  it('says not yet for a new copy journaled before its UPDATE, as the replay does', () => {
    const items = plan([newCopy(), deleteFirstUpdate()]);
    const update = items.find((i) => i.action === 'recreate-failed-replaced-deleted')!;
    // Planned as a delete, but the newest-first replay meets the UPDATE first.
    expect(plannedNewCopy(update, items, false)).toBe('pending');
    expect(failedActionLabel(update, false, items)).toContain('not re-created yet');
    const tracker = new NewCopyTracker(
      items.map((i) => i.op),
      new Set()
    );
    expect(tracker.of(update.op)).toBe('pending');
  });

  it('masks the deleted old resource as the neighbouring rows do', () => {
    const items = plan([deleteFirstUpdate(), newCopy('Retain')]);
    const skip = failedActionLabel(items[0]!, false, items);
    const recreate = failedActionLabel(plan([deleteFirstUpdate()])[0]!, false, plan([deleteFirstUpdate()]));
    const shown = (row: string): string => row.split('deleted the old resource ')[1]!.split(' before')[0]!;
    expect(shown(skip)).toBe(shown(recreate));
  });
});
