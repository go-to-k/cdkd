/**
 * go-to-k/cdkd#8549: every branch of `CloudControlProvider.delete` that hands
 * the delete to an SDK provider is a row of `CC_DELETE_HAND_OFFS`, and the
 * destroy runner gives such a delete the deadline floor of the SDK provider
 * cdkd registers for the type. This binds the table to `delete.ts` (every
 * branch name opens there, nothing else does) and each branch's delegate to
 * the registered provider whose floor is read, so a branch or a delegate
 * cannot drift from the floor.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: vi.fn(), config: { region: () => Promise.resolve('eu-west-1') } },
  }),
}));

import {
  CC_DELETE_HAND_OFFS,
  ccDeleteHandsOff,
  ccDeleteMayHandOff,
  type CcDeleteHandOff,
} from '../../../src/provisioning/cloud-control/delete-guards.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { LakeFormationDataLakeSettingsProvider } from '../../../src/provisioning/providers/lakeformation-data-lake-settings-provider.js';
import type { DeleteContext } from '../../../src/provisioning/region-check.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

/** A context each branch's gate opens on. */
const OPENS: Record<CcDeleteHandOff, DeleteContext> = {
  asg: { deletionPolicy: 'Delete', removeProtection: true },
  emr: { deletionPolicy: 'Delete', removeProtection: true },
  'final-snapshot': { deletionPolicy: 'Snapshot', finalSnapshotIdentifier: 'snap-1' },
  'no-snapshot': { deletionPolicy: 'Delete' },
  'remove-protection': { deletionPolicy: 'Delete', removeProtection: true },
  'mrsc-global-table': { deletionPolicy: 'Delete' },
  'iam-user': { deletionPolicy: 'Delete' },
  'shared-data-lake-settings': { deletionPolicy: 'Delete' },
};

/** The delegate the branch builds, as `delete.ts` builds it. */
async function delegateOf(branch: CcDeleteHandOff, type: string): Promise<ResourceProvider> {
  if (branch === 'asg') return new ASGProvider();
  if (branch === 'emr') return new EMRClusterProvider();
  if (branch === 'iam-user') return new IAMUserGroupProvider();
  if (branch === 'shared-data-lake-settings') return new LakeFormationDataLakeSettingsProvider();
  return new CloudControlProvider().sdkDeleteDelegateInCcRegion(type, 'R', 'r-1');
}

const ROWS = (Object.keys(CC_DELETE_HAND_OFFS) as CcDeleteHandOff[]).flatMap((branch) =>
  [...CC_DELETE_HAND_OFFS[branch].types].map((type) => [branch, type] as const)
);

describe('Cloud Control delete hand-offs and their deadline floor (#8549)', () => {
  it('every branch of the table opens a hand-off in delete.ts, and only those do', () => {
    const src = readFileSync(
      new URL('../../../src/provisioning/cloud-control/delete.ts', import.meta.url),
      'utf8'
    );
    const used = [...src.matchAll(/ccDeleteHandsOff\('([a-z-]+)'/g)].map((m) => m[1]);
    expect([...new Set(used)].sort()).toEqual(Object.keys(CC_DELETE_HAND_OFFS).sort());
    // Every SDK delegate delete.ts builds sits behind one of those gates: one
    // delegate construction per gate call (the RDS DeleteAutomatedBackups arm
    // shares the no-snapshot gate, hence the +1).
    const delegateSites =
      (src.match(/this\.sdkDeleteDelegateInCcRegion\(/g) ?? []).length +
      (src.match(/await import\('\.\.\/providers\//g) ?? []).length;
    expect(delegateSites).toBe(used.length + 1);
  });

  it.each(ROWS)('%s: %s reports the floor of the provider it is handed to', async (branch, type) => {
    expect(ccDeleteHandsOff(branch, type, OPENS[branch])).toBe(true);
    expect(ccDeleteMayHandOff(type, OPENS[branch])).toBe(true);
    const registered = registry.getProviderFor({ resourceType: type, provisionedBy: 'sdk' }).provider;
    const delegate = await delegateOf(branch, type);
    expect(delegate.constructor).toBe(registered.constructor);
    expect(registered.getMinResourceTimeoutMs?.() ?? 0).toBe(delegate.getMinResourceTimeoutMs?.() ?? 0);
  });

  it('no branch opens without its condition', () => {
    for (const [branch, type] of ROWS) {
      // The user hand-off is unconditional: the handler would strip every key the user has.
      if (branch === 'iam-user') continue;
      // Deleting the shared settings through Cloud Control empties them, whatever the policy.
      expect(ccDeleteMayHandOff(type, { deletionPolicy: 'Retain' }), type).toBe(
        branch === 'shared-data-lake-settings'
      );
    }
  });

  it('the IAM user hand-off opens under any DeletionPolicy', () => {
    for (const deletionPolicy of [undefined, 'Delete', 'Retain'] as const) {
      expect(ccDeleteHandsOff('iam-user', 'AWS::IAM::User', { deletionPolicy })).toBe(true);
    }
  });

  it('the floors that matter are non-zero', () => {
    for (const type of ['AWS::DynamoDB::Table', 'AWS::DynamoDB::GlobalTable', 'AWS::EMR::Cluster']) {
      const p = registry.getProviderFor({ resourceType: type, provisionedBy: 'sdk' }).provider;
      expect(p.getMinResourceTimeoutMs?.() ?? 0, type).toBeGreaterThan(0);
    }
  });
});
