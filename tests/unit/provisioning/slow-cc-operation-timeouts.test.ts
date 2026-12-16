import { describe, it, expect } from 'vite-plus/test';
import { resourceDeadlineBudget } from '../../../src/deployment/deploy-engine/resource-budget.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { slowCcOperationTimeoutMs } from '../../../src/provisioning/slow-cc-operation-timeouts.js';

describe('slowCcOperationTimeoutMs', () => {
  const HOUR_MS = 60 * 60 * 1000;

  it('allows an EFS replication source to finish CREATE but respects a per-type deadline (#8385)', () => {
    const type = 'AWS::EFS::FileSystem';
    const providerRegistry = new ProviderRegistry();
    const options = { resourceTimeoutMs: 900_000 };
    expect(slowCcOperationTimeoutMs(type, 'CREATE')).toBe(1_800_000);
    expect(slowCcOperationTimeoutMs(type, 'UPDATE')).toBe(0);
    expect(slowCcOperationTimeoutMs(type, 'DELETE')).toBe(0);
    expect(resourceDeadlineBudget({ providerRegistry, options }, type, 'CREATE').timeoutMs).toBe(2_700_000);
    expect(resourceDeadlineBudget({ providerRegistry, options }, type, 'UPDATE').timeoutMs).toBe(2_700_000);
    expect(resourceDeadlineBudget({ providerRegistry, options }, type, 'DELETE').timeoutMs).toBe(900_000);
    const override = { ...options, resourceTimeoutByType: { [type]: 600_000 } };
    expect(resourceDeadlineBudget({ providerRegistry, options: override }, type, 'CREATE').timeoutMs).toBe(600_000);
    expect(resourceDeadlineBudget({ providerRegistry, options: override }, type, 'UPDATE').timeoutMs).toBe(600_000);
  });

  it('returns 0 for a type with no special requirement (generic default applies)', () => {
    expect(slowCcOperationTimeoutMs('AWS::SNS::Topic', 'DELETE')).toBe(0);
    expect(slowCcOperationTimeoutMs('AWS::S3::Bucket', 'CREATE')).toBe(0);
    expect(slowCcOperationTimeoutMs('AWS::Logs::LogGroup', 'UPDATE')).toBe(0);
  });

  it('lifts OpenSearch domain CREATE / UPDATE / DELETE to 60 min (the observed slow case)', () => {
    expect(slowCcOperationTimeoutMs('AWS::OpenSearchService::Domain', 'CREATE')).toBe(HOUR_MS);
    expect(slowCcOperationTimeoutMs('AWS::OpenSearchService::Domain', 'UPDATE')).toBe(HOUR_MS);
    expect(slowCcOperationTimeoutMs('AWS::OpenSearchService::Domain', 'DELETE')).toBe(HOUR_MS);
  });

  it('lifts the legacy Elasticsearch domain type the same way', () => {
    expect(slowCcOperationTimeoutMs('AWS::Elasticsearch::Domain', 'DELETE')).toBe(HOUR_MS);
  });

  it('lifts Redshift / ElastiCache / MemoryDB / RDS CREATE + DELETE', () => {
    for (const type of [
      'AWS::Redshift::Cluster',
      // go-to-k/cdkd#7515: a single-shard cluster's create outlived 15 min.
      'AWS::MemoryDB::Cluster',
      // go-to-k/cdkd#7547: an image build outlived 15 min.
      'AWS::ImageBuilder::Image',
      'AWS::ElastiCache::ReplicationGroup',
      'AWS::ElastiCache::CacheCluster',
      'AWS::RDS::DBInstance',
      'AWS::RDS::DBCluster',
    ]) {
      expect(slowCcOperationTimeoutMs(type, 'CREATE')).toBe(HOUR_MS);
      expect(slowCcOperationTimeoutMs(type, 'DELETE')).toBe(HOUR_MS);
    }
  });

  it('lifts ElastiCache CacheCluster UPDATE to 60 min: a node-type scale is an in-place update (#5438)', () => {
    expect(slowCcOperationTimeoutMs('AWS::ElastiCache::CacheCluster', 'UPDATE')).toBe(HOUR_MS);
  });

  it('lifts RDS DBCluster UPDATE to 90 min: a Multi-AZ class change rolls across three instances (#5639)', () => {
    expect(slowCcOperationTimeoutMs('AWS::RDS::DBCluster', 'UPDATE')).toBe(90 * 60 * 1000);
  });

  it('lifts DynamoDB Table / GlobalTable UPDATE only, past an hour: the TTL rate-limit wait (#5451)', () => {
    for (const type of ['AWS::DynamoDB::Table', 'AWS::DynamoDB::GlobalTable']) {
      expect(slowCcOperationTimeoutMs(type, 'UPDATE')).toBe(75 * 60 * 1000);
      expect(slowCcOperationTimeoutMs(type, 'CREATE')).toBe(0);
      expect(slowCcOperationTimeoutMs(type, 'DELETE')).toBe(0);
    }
  });

  it('does not lift UPDATE for the cluster types that only declare create/delete', () => {
    // Only the domain types, the ElastiCache CacheCluster (#5438) and the RDS
    // DBCluster (#5639) declare an update floor; another cluster UPDATE falls
    // back to the generic default (0), so an in-place cluster modify is not
    // silently given an hour.
    expect(slowCcOperationTimeoutMs('AWS::Redshift::Cluster', 'UPDATE')).toBe(0);
    expect(slowCcOperationTimeoutMs('AWS::RDS::DBInstance', 'UPDATE')).toBe(0);
    expect(slowCcOperationTimeoutMs('AWS::ElastiCache::ReplicationGroup', 'UPDATE')).toBe(0);
  });

  it('is safe to use as a Math.max term (never negative, never shrinks a budget)', () => {
    const DEFAULT = 15 * 60 * 1000;
    // A slow type grows the budget; a normal type leaves it untouched.
    expect(Math.max(DEFAULT, slowCcOperationTimeoutMs('AWS::OpenSearchService::Domain', 'DELETE'))).toBe(
      HOUR_MS
    );
    expect(Math.max(DEFAULT, slowCcOperationTimeoutMs('AWS::SNS::Topic', 'DELETE'))).toBe(DEFAULT);
  });
});
