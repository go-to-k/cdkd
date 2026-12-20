import { describe, it, expect } from 'vite-plus/test';
import {
  hasCcReadBackDefaultPaths,
  withCcReadBackDefaultRemovals,
} from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

// go-to-k/cdkd#8719 (measured twice in #8040 batch 11, us-east-1): a Cloud
// Control-routed Aurora cluster, member of a global cluster, reads back
// `EnableGlobalWriteForwarding` the template never declared. The RDS handler's
// ModifyDBCluster sends the desired model's value on every update, so removing
// `GlobalClusterIdentifier` detached the cluster and then had the flag refused
// ("Can't specify EnableGlobalWriteForwarding for a DB cluster that isn't a
// secondary cluster in an Aurora global database"), where CloudFormation's
// update completes.

const CLUSTER = 'AWS::RDS::DBCluster';
const TEMPLATE = { Engine: 'aurora-postgresql', MasterUsername: 'dbadmin' };
const LIVE = {
  ...TEMPLATE,
  DBClusterIdentifier: 'c-1',
  GlobalClusterIdentifier: 'g-1',
  EnableGlobalWriteForwarding: false,
};
const REMOVE_GLOBAL: JsonPatchOp = { op: 'remove', path: '/GlobalClusterIdentifier' };
const REMOVE_FORWARDING: JsonPatchOp = { op: 'remove', path: '/EnableGlobalWriteForwarding' };

describe('withCcReadBackDefaultRemovals: AWS::RDS::DBCluster (go-to-k/cdkd#8719)', () => {
  it('is listed for the type', () => {
    expect(hasCcReadBackDefaultPaths(CLUSTER)).toBe(true);
  });

  for (const live of [false, true]) {
    it(`removes an undeclared read-back EnableGlobalWriteForwarding (${live}) beside the detach`, () => {
      const model = { ...LIVE, EnableGlobalWriteForwarding: live };
      expect(withCcReadBackDefaultRemovals(CLUSTER, [REMOVE_GLOBAL], TEMPLATE, model)).toEqual([
        REMOVE_GLOBAL,
        REMOVE_FORWARDING,
      ]);
    });
  }

  it('removes it beside any other update of a member too, as CloudFormation sends none', () => {
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/BackupRetentionPeriod', value: 2 }];
    expect(withCcReadBackDefaultRemovals(CLUSTER, patch, TEMPLATE, LIVE)).toEqual([
      ...patch,
      REMOVE_FORWARDING,
    ]);
  });

  it('sends a declared value as written', () => {
    const declared = { ...TEMPLATE, EnableGlobalWriteForwarding: true };
    const patch: JsonPatchOp[] = [
      REMOVE_GLOBAL,
      { op: 'replace', path: '/EnableGlobalWriteForwarding', value: true },
    ];
    expect(withCcReadBackDefaultRemovals(CLUSTER, patch, declared, LIVE)).toBe(patch);
  });

  it('keeps a revert sending the read-back value its desired bag holds', () => {
    const desired = { ...LIVE };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/BackupRetentionPeriod', value: 2 }];
    expect(withCcReadBackDefaultRemovals(CLUSTER, patch, desired, LIVE, true)).toBe(patch);
  });

  it('removes nothing for a standalone cluster, whose read model has no flag', () => {
    const { EnableGlobalWriteForwarding: _f, GlobalClusterIdentifier: _g, ...live } = LIVE;
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/BackupRetentionPeriod', value: 2 }];
    expect(withCcReadBackDefaultRemovals(CLUSTER, patch, TEMPLATE, live)).toBe(patch);
  });
});
