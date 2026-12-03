import { describe, it, expect } from 'vite-plus/test';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

/**
 * go-to-k/cdkd#7627: a cluster restored from its own automated snapshot is
 * refused by `create()` before any call (go-to-k/cdkd#5628), on the
 * identifier the create computes. `refuseCreate` runs that same guard, so a
 * destroy-then-create replacement refuses before the delete. The wire fence's
 * bags never name a cluster's own snapshot, so this pins it.
 */
const CASES: { type: string; provider: () => ResourceProvider; props: Record<string, unknown> }[] = [
  {
    type: 'AWS::RDS::DBCluster',
    provider: () => new RDSProvider(),
    props: { DBClusterIdentifier: 'c1', Engine: 'aurora-mysql', SnapshotIdentifier: 'rds:c1-2024-01-01-00-00' },
  },
  {
    type: 'AWS::DocDB::DBCluster',
    provider: () => new DocDBProvider(),
    props: { DBClusterIdentifier: 'c1', SnapshotIdentifier: 'rds:c1-2024-01-01-00-00' },
  },
  {
    type: 'AWS::Neptune::DBCluster',
    provider: () => new NeptuneProvider(),
    props: { DBClusterIdentifier: 'c1', SnapshotIdentifier: 'rds:c1-2024-01-01-00-00' },
  },
];

describe('cluster refuseCreate refuses a restore from its own automated snapshot (#7627)', () => {
  it.each(CASES)('$type: refused before any call', ({ type, provider, props }) => {
    expect(() => provider().refuseCreate!('L', type, structuredClone(props))).toThrow(/automated snapshot/);
  });

  it.each(CASES)("$type: another cluster's snapshot is not refused", ({ type, provider, props }) => {
    const other = { ...props, SnapshotIdentifier: 'rds:other-2024-01-01-00-00' };
    expect(() => provider().refuseCreate!('L', type, other)).not.toThrow();
  });
});
