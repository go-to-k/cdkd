/**
 * go-to-k/cdkd#7906: the `cdkd rollback` new-copy verdict of a failed
 * delete-first replacement reads the SAME hand-off rule as the replay. A
 * Cloud Control-routed cluster's new copy under `Snapshot` is deleted first
 * (through its SDK provider, with the snapshot) unless its attempted bag
 * names a global cluster cdkd cannot detach it from; then the replay refuses
 * that delete, and the re-create waits ('pending').
 */

import { describe, it, expect } from 'vite-plus/test';
import { planFailedOps, type FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { plannedNewCopy } from '../../../src/deployment/rollback-executor/plan/new-copy.js';
import type { ResourceState } from '../../../src/types/state.js';

function oldRecord(type: string): ResourceState {
  return {
    physicalId: 'old-cluster',
    resourceType: type,
    properties: {},
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api',
  };
}

function deleteFirstUpdate(type: string): FailedOperation {
  return {
    logicalId: 'Cl',
    changeType: 'UPDATE',
    resourceType: type,
    provisionedBy: 'cc-api',
    physicalId: 'old-cluster',
    previousState: oldRecord(type),
    attemptedProperties: {},
    oldDeletedBeforeCreate: true,
  };
}

function newCopy(type: string, attemptedProperties: Record<string, unknown>): FailedOperation {
  return {
    logicalId: 'Cl',
    changeType: 'CREATE',
    resourceType: type,
    provisionedBy: 'cc-api',
    physicalId: 'new-cluster',
    physicalIdRecoveredFromError: true,
    replacedPhysicalId: 'old-cluster',
    replacedResourceType: type,
    attemptedProperties,
    deletionPolicy: 'Snapshot',
  };
}

describe.each([
  ['AWS::Neptune::DBCluster', { GlobalClusterIdentifier: 'g1' }],
  ['AWS::RDS::DBCluster', { GlobalClusterIdentifier: { Ref: 'G' } }],
])('go-to-k/cdkd#7906: new-copy verdict for a cc-api %s', (type, keptBag) => {
  it('a bag that keeps it on Cloud Control: the delete is refused, the re-create is pending', () => {
    const items = planFailedOps([deleteFirstUpdate(type), newCopy(type, keptBag)], {
      Cl: oldRecord(type),
    });
    expect(items[1]!.action).toBe('delete-failed-create-with-final-snapshot');
    expect(items[1]!.effectiveProvisionedBy).toBe('cc-api');
    expect(plannedNewCopy(items[0]!, items, false)).toBe('pending');
  });

  it('a bag with no membership: handed off and deleted first, so nothing is pending', () => {
    const items = planFailedOps([deleteFirstUpdate(type), newCopy(type, {})], {
      Cl: oldRecord(type),
    });
    expect(items[1]!.action).toBe('delete-failed-create-with-final-snapshot');
    expect(plannedNewCopy(items[0]!, items, false)).toBe('none');
  });
});
