import { describe, it, expect } from 'vite-plus/test';
import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

// go-to-k/cdkd#8078 (measured in #8040 batch 2, us-east-1): a Keyspaces table
// created PROVISIONED 5/5 reads back the WarmThroughput AWS computed from it.
// Removing BillingMode re-sent those provisioned values, and Keyspaces refused
// them ("WarmThroughput ReadUnitsPerSecond cannot be less than on-demand
// default (12000)") where CloudFormation's update completes.

const TABLE = 'AWS::Cassandra::Table';
const LIVE = {
  KeyspaceName: 'ks',
  TableName: 't',
  PartitionKeyColumns: [{ ColumnName: 'pk', ColumnType: 'text' }],
  BillingMode: {
    Mode: 'PROVISIONED',
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  WarmThroughput: { ReadUnitsPerSecond: 5, WriteUnitsPerSecond: 5 },
};
const TEMPLATE = {
  KeyspaceName: 'ks',
  PartitionKeyColumns: [{ ColumnName: 'pk', ColumnType: 'text' }],
};
const REMOVE_BILLING: JsonPatchOp = { op: 'remove', path: '/BillingMode' };
const REMOVE_WARM: JsonPatchOp = { op: 'remove', path: '/WarmThroughput' };

describe('withCcReadBackDefaultRemovals: AWS::Cassandra::Table (go-to-k/cdkd#8078)', () => {
  it('removes the read-back WarmThroughput beside a BillingMode removal', () => {
    expect(withCcReadBackDefaultRemovals(TABLE, [REMOVE_BILLING], TEMPLATE, LIVE)).toEqual([
      REMOVE_BILLING,
      REMOVE_WARM,
    ]);
  });

  it('sends a WarmThroughput the template declares as written', () => {
    const declared = { ...TEMPLATE, WarmThroughput: { ReadUnitsPerSecond: 13000 } };
    const patch: JsonPatchOp[] = [
      REMOVE_BILLING,
      { op: 'add', path: '/WarmThroughput', value: declared.WarmThroughput },
    ];
    expect(withCcReadBackDefaultRemovals(TABLE, patch, declared, LIVE)).toBe(patch);
  });

  it('removes nothing when the read model has no WarmThroughput', () => {
    const { WarmThroughput: _w, ...live } = LIVE;
    expect(withCcReadBackDefaultRemovals(TABLE, [REMOVE_BILLING], TEMPLATE, live)).toEqual([
      REMOVE_BILLING,
    ]);
  });
});
