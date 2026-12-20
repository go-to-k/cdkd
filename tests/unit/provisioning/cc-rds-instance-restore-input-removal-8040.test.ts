/**
 * #8040 batch 11: removing `DBClusterSnapshotIdentifier` from a DB instance
 * restored from a Multi-AZ cluster snapshot, on the Cloud Control route.
 * Cloud Control's model never holds the restore-time key, so the read-back
 * guard (#8171) refused the removal; CloudFormation completes the update and
 * the instance is unchanged. The measured `omitRemoval` row lets the removal
 * through and leaves the key out of the Cloud Control patch.
 */
import { describe, it, expect } from 'vite-plus/test';
import { decideCcReadbackOmittedRemoval } from '../../../src/provisioning/cc-readback-omitted-removals.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  ccKeptRemovalKeysToOmit,
} from '../../../src/provisioning/cc-top-level-removals.js';

const TYPE = 'AWS::RDS::DBInstance';
const KEY = 'DBClusterSnapshotIdentifier';
const previous = {
  DBClusterSnapshotIdentifier: 'cluster-snapshot-1',
  DBInstanceClass: 'db.t4g.micro',
};
const desired = { DBInstanceClass: 'db.t4g.micro' };

describe('a restored DB instance drops DBClusterSnapshotIdentifier on Cloud Control (#8040)', () => {
  it('is measured as kept with the key left out of the patch', () => {
    const row = CC_TOP_LEVEL_REMOVALS.get(TYPE)?.[KEY];
    expect(row?.verdict).toBe('kept-cfn-parity');
    expect(row?.omitRemoval).toBeTruthy();
  });

  it('is no longer refused by the read-back guard, even with the omission proven', () => {
    const decision = decideCcReadbackOmittedRemoval(
      TYPE,
      KEY,
      { provisionedBy: 'cc-api', properties: previous, ccReadModelOmittedKeys: [KEY] },
      (key) => (desired as Record<string, unknown>)[key]
    );
    expect(decision).toEqual({ refused: false, warned: false });
  });

  it('leaves the key out of both sides of the Cloud Control patch', () => {
    expect([...ccKeptRemovalKeysToOmit(TYPE, desired, previous)]).toEqual([KEY]);
  });

  it('still sends a declared value', () => {
    expect([...ccKeptRemovalKeysToOmit(TYPE, previous, previous)]).toEqual([]);
  });
});
