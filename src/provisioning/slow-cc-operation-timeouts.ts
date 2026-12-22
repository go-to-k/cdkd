/**
 * Single source for both the Cloud Control poll cap (default 15 min) and the outer deadline; keep
 * them in step.
 */
import { resolvedResourceTimeoutMs } from './resource-timeout-registry.js';

export type ResourceOperation = 'CREATE' | 'UPDATE' | 'DELETE';

interface SlowOperationTimeouts {
  create?: number;
  createHeadroom?: number;
  update?: number;
  delete?: number;
}

const MINUTE_MS = 60 * 1000;

const SLOW_CC_OPERATION_TIMEOUTS: Record<string, SlowOperationTimeouts> = {
  'AWS::OpenSearchService::Domain': {
    create: 60 * MINUTE_MS,
    update: 60 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  'AWS::Elasticsearch::Domain': {
    create: 60 * MINUTE_MS,
    update: 60 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  'AWS::Redshift::Cluster': {
    create: 60 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  'AWS::ElastiCache::ReplicationGroup': {
    create: 60 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  'AWS::ElastiCache::CacheCluster': {
    create: 60 * MINUTE_MS,
    update: 60 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  'AWS::MemoryDB::Cluster': {
    create: 60 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  'AWS::ImageBuilder::Image': {
    create: 60 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  'AWS::RDS::DBInstance': {
    create: 60 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  'AWS::RDS::DBCluster': {
    create: 60 * MINUTE_MS,
    update: 90 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  // DynamoDB can rate-limit a TTL change for up to an hour and cdkd re-sends it, so keep this
  // above 60 min.
  'AWS::DynamoDB::Table': {
    update: 75 * MINUTE_MS,
  },
  'AWS::DynamoDB::GlobalTable': {
    update: 75 * MINUTE_MS,
  },
  'AWS::EFS::FileSystem': {
    create: 30 * MINUTE_MS,
    // Keeps the caller's deadline above the poll cap: if the caller times out first, the journal
    // loses the pending request token.
    createHeadroom: 15 * MINUTE_MS,
  },
  'AWS::EC2::VerifiedAccessEndpoint': {
    create: 60 * MINUTE_MS,
  },
  'AWS::DirectoryService::MicrosoftAD': {
    create: 60 * MINUTE_MS,
  },
  'AWS::EKS::Cluster': {
    create: 30 * MINUTE_MS,
    delete: 30 * MINUTE_MS,
  },
};

export const SLOW_CC_OPERATION_TYPES: readonly string[] = Object.keys(SLOW_CC_OPERATION_TIMEOUTS);

export function slowCcOperationTimeoutMs(
  resourceType: string,
  operation: ResourceOperation,
  clock: 'poll' | 'deadline' = 'poll'
): number {
  const entry = SLOW_CC_OPERATION_TIMEOUTS[resourceType];
  if (!entry) {
    return 0;
  }
  // The UPDATE deadline starts before replacement is known, so it needs the CREATE headroom; the
  // UPDATE poll does not.
  const create = entry.create ?? 0;
  const createDeadline = create + (entry.createHeadroom ?? 0);
  switch (operation) {
    case 'CREATE':
      return clock === 'deadline' ? createDeadline : create;
    case 'UPDATE':
      if (clock === 'deadline' && entry.createHeadroom !== undefined)
        return Math.max(entry.update ?? 0, createDeadline);
      return entry.update ?? 0;
    case 'DELETE':
      return entry.delete ?? 0;
  }
}

/**
 * Every inner wait sized from this table must read it here, so a user's --resource-timeout reaches
 * it.
 */
export function innerWaitCapMs(
  resourceType: string,
  operation: ResourceOperation,
  ownCapMs: number
): number {
  return Math.max(
    ownCapMs,
    slowCcOperationTimeoutMs(resourceType, operation),
    resolvedResourceTimeoutMs(resourceType) ?? 0
  );
}
