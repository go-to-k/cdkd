/**
 * Single source for both the Cloud Control poll cap and the outer deadline; keep them in step.
 */
import { HANDLER_TIMEOUT_MINUTES } from './handler-timeouts.generated.js';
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

/** What the registry gives a handler that states no `timeoutInMinutes`: most slow types state none. */
const REGISTRY_DEFAULT_TIMEOUT_MINUTES = 120;
/** Some schemas state 36 h; a stuck operation must not hold a stack that long. */
const CC_TIMEOUT_CEILING_MINUTES = 120;
/** Some schemas state 2 min; never wait less than cdkd always has. */
const CC_TIMEOUT_FLOOR_MINUTES = 15;
/** Setup, the sibling operation of a replacement, and reporting, on top of the poll. */
const CC_DEADLINE_HEADROOM_MS = 15 * MINUTE_MS;

function defaultCcPollMs(resourceType: string, operation: ResourceOperation): number {
  const stated =
    HANDLER_TIMEOUT_MINUTES.get(resourceType)?.[
      operation.toLowerCase() as Lowercase<ResourceOperation>
    ] ?? REGISTRY_DEFAULT_TIMEOUT_MINUTES;
  const minutes = Math.max(CC_TIMEOUT_FLOOR_MINUTES, Math.min(stated, CC_TIMEOUT_CEILING_MINUTES));
  return Math.max(minutes * MINUTE_MS, slowCcOperationTimeoutMs(resourceType, operation));
}

/**
 * How long a Cloud Control operation may run when the user set no `--resource-timeout`: the poll
 * cap, and the per-resource deadline, always above it. An UPDATE's deadline also covers the CREATE
 * and DELETE of a replacement, which is not known when the deadline starts.
 */
export function ccOperationBudget(
  resourceType: string,
  operation: ResourceOperation
): { pollMs: number; deadlineMs: number } {
  const pollMs = defaultCcPollMs(resourceType, operation);
  const longestMs =
    operation === 'UPDATE'
      ? Math.max(
          pollMs,
          defaultCcPollMs(resourceType, 'CREATE'),
          defaultCcPollMs(resourceType, 'DELETE')
        )
      : pollMs;
  return { pollMs, deadlineMs: longestMs + CC_DEADLINE_HEADROOM_MS };
}

/**
 * The Cloud Control status poll's cap. An explicit `--resource-timeout` replaces the default
 * budget, never the table's floors.
 */
export function ccPollCapMs(
  resourceType: string,
  operation: ResourceOperation,
  ownCapMs: number
): number {
  return resolvedResourceTimeoutMs(resourceType) === undefined
    ? Math.max(ownCapMs, ccOperationBudget(resourceType, operation).pollMs)
    : innerWaitCapMs(resourceType, operation, ownCapMs);
}

/**
 * The per-resource deadline when the type has no `TYPE=DURATION` value. `explicitMs` is a bare
 * `--resource-timeout`; it replaces the default, never a floor. Undefined is no deadline: a nested
 * stack's row encloses a whole deploy, whose every resource has its own.
 */
export function defaultOrBareDeadlineMs(input: {
  resourceType: string;
  operation: ResourceOperation;
  viaCloudControl: boolean;
  /** The recorded type an UPDATE deletes through Cloud Control, when it is not `resourceType`. */
  replacedCcType?: string | undefined;
  explicitMs: number | undefined;
  defaultMs: number;
  providerMinMs: number;
}): number | undefined {
  const { resourceType, operation, viaCloudControl, explicitMs, defaultMs, providerMinMs } = input;
  if (resourceType === 'AWS::CloudFormation::Stack' && explicitMs === undefined) return undefined;
  return Math.max(
    providerMinMs,
    slowCcOperationTimeoutMs(resourceType, operation, 'deadline'),
    explicitMs ?? defaultMs,
    ...(viaCloudControl && explicitMs === undefined
      ? [
          ccOperationBudget(resourceType, operation).deadlineMs,
          input.replacedCcType === undefined
            ? 0
            : ccOperationBudget(input.replacedCcType, 'DELETE').deadlineMs,
        ]
      : [])
  );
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
