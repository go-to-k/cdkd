/**
 * go-to-k/cdkd#8743: the write-only removal guard (#8081) refused removals
 * CloudFormation completes with AWS keeping the value: a Redshift Serverless
 * namespace's AdminUserPassword removed together with AdminUsername, and an
 * ElastiCache replication group's EngineVersion. Each is now a measured
 * `no-op-cfn-parity` row, the namespace's only in its measured shape.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  CC_WRITE_ONLY_REMOVALS,
  decideCcWriteOnlyRemoval,
  findCcWriteOnlyRemovalRefusals,
} from '../../../src/provisioning/cc-write-only-removals.js';
import { findCcTopLevelRemovalRefusals } from '../../../src/provisioning/cc-top-level-removals.js';
import { classifyCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const NS = 'AWS::RedshiftServerless::Namespace';
const RG = 'AWS::ElastiCache::ReplicationGroup';

/** The plan input for an update from `recorded` to `desired`. */
function planInput(type: string, recorded: Record<string, unknown>, desired: Record<string, unknown>) {
  const removed = Object.keys(recorded).filter((k) => !Object.hasOwn(desired, k));
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    desiredProperties: desired,
    propertyChanges: removed.map((path) => ({
      path,
      oldValue: recorded[path],
      newValue: undefined,
      requiresReplacement: false,
    })),
  };
  return {
    changes: new Map([['R', change]]),
    stateResources: {
      R: {
        physicalId: 'p',
        resourceType: type,
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api',
        properties: recorded,
      } as ResourceState,
    },
    routesToCloudControl: () => true,
  };
}

/** The write-only guard's refused properties for an update from `recorded` to `desired`. */
function refusedProps(type: string, recorded: Record<string, unknown>, desired: Record<string, unknown>): string[] {
  return findCcWriteOnlyRemovalRefusals(planInput(type, recorded, desired)).map((r) => r.property);
}

/** The top-level guard's refused properties (the #8741 AdminUsername row). */
function topLevelRefused(type: string, recorded: Record<string, unknown>, desired: Record<string, unknown>): string[] {
  return findCcTopLevelRemovalRefusals(planInput(type, recorded, desired)).map((r) => r.property);
}

const NAMESPACE = { NamespaceName: 'ns', AdminUsername: 'adminx', AdminUserPassword: 'Passw0rd!x' };

describe('write-only removals CloudFormation completes with the value kept (go-to-k/cdkd#8743)', () => {
  it('lets AdminUserPassword go together with AdminUsername', () => {
    expect(refusedProps(NS, NAMESPACE, { NamespaceName: 'ns' })).toEqual([]);
  });

  it('still refuses AdminUserPassword removed alone (AdminUsername kept, no managed password)', () => {
    const { AdminUserPassword: _p, ...desired } = NAMESPACE;
    expect(refusedProps(NS, NAMESPACE, desired)).toEqual(['AdminUserPassword']);
  });

  it('keeps the managed-password swap allowed', () => {
    const { AdminUserPassword: _p, ...rest } = NAMESPACE;
    expect(refusedProps(NS, NAMESPACE, { ...rest, ManageAdminPassword: true })).toEqual([]);
  });

  it('passes the top-level guard combined, which still refuses AdminUsername removed alone', () => {
    expect(topLevelRefused(NS, NAMESPACE, { NamespaceName: 'ns' })).toEqual([]);
    const { AdminUsername: _u, ...desired } = NAMESPACE;
    expect(topLevelRefused(NS, NAMESPACE, desired)).toEqual(['AdminUsername']);
  });

  it('the rollback keep decides alike: a combined revert keeps nothing, a lone one keeps the password back', () => {
    const forward = { ...NAMESPACE, AdminUserPassword: '{{resolve:secretsmanager:s:SecretString:password}}' };
    expect(classifyCcRemovals(NS, { NamespaceName: 'ns' }, forward, undefined, [], true).secret).toEqual([]);
    const { AdminUserPassword: _p, ...restored } = forward;
    expect(classifyCcRemovals(NS, restored, forward, undefined, [], true).secret).toEqual(['AdminUserPassword']);
  });

  it('lets an ElastiCache replication group drop EngineVersion', () => {
    const group = { ReplicationGroupDescription: 'd', Engine: 'valkey', EngineVersion: '8.0' };
    const { EngineVersion: _v, ...desired } = group;
    expect(refusedProps(RG, group, desired)).toEqual([]);
  });

  it('decides every orWhileRemovedWith row from its siblings, generated over the ledger', () => {
    let rows = 0;
    for (const [type, byProperty] of CC_WRITE_ONLY_REMOVALS) {
      for (const [property, row] of Object.entries(byProperty)) {
        if (row.verdict !== 'no-op-cfn-parity' || row.orWhileRemovedWith === undefined) continue;
        rows++;
        const label = `${type}.${property}`;
        // No sibling declared, none removed with it: refused as unmeasured.
        expect(decideCcWriteOnlyRemoval(type, property).refused, label).toBe(true);
        for (const sibling of row.orWhileRemovedWith) {
          expect(
            decideCcWriteOnlyRemoval(type, property, undefined, () => false, (k) => k !== sibling).refused,
            `${label} keeping ${sibling}`
          ).toBe(true);
        }
        expect(
          decideCcWriteOnlyRemoval(type, property, undefined, () => false, () => true),
          label
        ).toEqual({ refused: false, why: 'no-op-cfn-parity' });
      }
    }
    expect(rows).toBe(1);
  });

});
