/**
 * Wall-clock timeout floors (ms) for resource types whose asynchronous
 * CREATE / UPDATE / DELETE routinely exceeds cdkd's generic deadlines.
 *
 * Two independent caps otherwise limit a slow operation, and BOTH default
 * shorter than these resources need:
 *   1. The per-resource deploy/destroy deadline (`withResourceDeadline`),
 *      default 30 min (`DEFAULT_RESOURCE_TIMEOUT_MS`).
 *   2. The Cloud Control provider's internal poll cap (`MAX_WAIT_TIME_MS`),
 *      a flat 15 min — so a Cloud-Control-routed slow resource effectively
 *      gets HALF the advertised 30-min deadline.
 *
 * The 15-min inner cap is what aborted the `opensearch-domain-getatt` integ
 * mid-DELETE on 2026-07-20: an OpenSearch domain deletion routinely runs
 * 15-30 min, so `waitForOperation` threw `DELETE timeout ... after 900s`
 * while AWS was still `IN_PROGRESS`, leaving a partial destroy. cdkd's
 * destroy contract is "destroy complete = the resource is actually gone"
 * (the integ suite's 0-orphan guarantee + the `integ-destroy` gate depend
 * on it), and CloudFormation itself blocks synchronously for these deletes,
 * so the correct fix lifts the deadline rather than returning early.
 *
 * This table is the SINGLE source of truth consulted by all three cap sites
 * (the CC inner poll cap + both outer `withResourceDeadline` resolutions), so
 * the inner and outer budgets can never drift back apart. A user-supplied
 * per-type CLI override (`--resource-timeout TYPE=DURATION`) still wins at the
 * outer sites (explicit escape hatch); the inner CC cap takes the max of its
 * flat default and this floor, so it can only ever grow a slow type's budget.
 *
 * The slow phase differs by type. For example, DynamoDB waits on the TTL
 * rate limit during UPDATE (#5451), while EFS waits for initial replication
 * during CREATE (#8385).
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

/**
 * 60 min covers the worst-case observed for each type with headroom over the
 * 15-30 min typical range. Keyed by CloudFormation type name. RDS / ElastiCache
 * carry SDK providers today (only CC-routed via #614), but the outer-deadline
 * sites are provider-agnostic, so listing them here also lifts their SDK-path
 * deletes, which are the same slow class.
 */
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
    // A CacheNodeType change is an in-place modify the update waits out
    // (issue #5438); a cache.t4g scale took about ten minutes, and a larger
    // node can pass the generic 30-minute deadline while AWS keeps scaling.
    update: 60 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  // A single-shard db.t4g.small cluster took 13.5 minutes to create and, in
  // the next run, outlived the flat 15-minute poll cap (go-to-k/cdkd#7515's
  // integ, us-east-1); CloudFormation's create handler allows 3 days.
  'AWS::MemoryDB::Cluster': {
    create: 60 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  // An Image Builder image's create is the whole build (launch, components,
  // AMI snapshot): a one-component AL2023 build outlived the flat 15-minute
  // poll cap (go-to-k/cdkd#7547, us-east-1).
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
    // A Multi-AZ DB cluster's instance class or storage change is an in-place
    // update the provider waits out (go-to-k/cdkd#5639). RDS rolls it across
    // the three member instances one at a time, with a failover; a
    // db.c6gd.medium to large change was still on its third instance after 30
    // minutes (rds-multiaz-cluster integ, us-east-1). 90 minutes leaves
    // headroom for larger classes; CloudFormation's own update handler allows
    // 36 hours (schema `handlers.update.timeoutInMinutes` 2160).
    update: 90 * MINUTE_MS,
    delete: 60 * MINUTE_MS,
  },
  // A TimeToLive change inside DynamoDB's TTL rate-limit interval is re-sent
  // until AWS accepts it, as CloudFormation does (issue #5451). The interval
  // measured about 31 minutes, already past the generic 30, and AWS documents
  // it as up to an hour; 75 minutes leaves room for the rest of the update
  // (a GlobalTable's replica and index waits) on top of a full hour. The
  // tables' delete keeps its own 30-minute minimum.
  'AWS::DynamoDB::Table': {
    update: 75 * MINUTE_MS,
  },
  'AWS::DynamoDB::GlobalTable': {
    update: 75 * MINUTE_MS,
  },
  // EFS waits for the replication source to reach ENABLED. Both the CFN
  // control and the Cloud Control create exceeded the 15-minute cap (#8385).
  'AWS::EFS::FileSystem': {
    create: 30 * MINUTE_MS,
    // Preserve the default gap between the poll and its caller. If the
    // caller times out first, the journal loses the pending request token.
    createHeadroom: 15 * MINUTE_MS,
  },
  // A Verified Access endpoint's create took about 20 minutes, and a Microsoft
  // AD directory's passed the flat 15-minute poll cap too (#8728, us-east-1).
  'AWS::EC2::VerifiedAccessEndpoint': {
    create: 60 * MINUTE_MS,
  },
  'AWS::DirectoryService::MicrosoftAD': {
    create: 60 * MINUTE_MS,
  },
  // EKS control-plane create/delete typically runs 8-15 min and can exceed
  // the flat 15-min inner CC poll cap (issue #1315).
  'AWS::EKS::Cluster': {
    create: 30 * MINUTE_MS,
    delete: 30 * MINUTE_MS,
  },
};

/** The types the table lifts, for the class test of {@link innerWaitCapMs}. */
export const SLOW_CC_OPERATION_TYPES: readonly string[] = Object.keys(SLOW_CC_OPERATION_TIMEOUTS);

/**
 * The wall-clock floor (ms) a given resource type + operation needs, or `0`
 * when the type has no special requirement (the generic default applies).
 *
 * `0` is a safe additive identity for the outer `Math.max(...)` resolution
 * and a safe `Math.max` term for the inner CC cap (never shrinks a budget).
 */
export function slowCcOperationTimeoutMs(
  resourceType: string,
  operation: ResourceOperation,
  clock: 'poll' | 'deadline' = 'poll'
): number {
  const entry = SLOW_CC_OPERATION_TIMEOUTS[resourceType];
  if (!entry) {
    return 0;
  }
  // The engine starts the UPDATE deadline before it knows whether the
  // resource will be replaced. A replacement's CREATE needs the same
  // headroom, even when selected late. The UPDATE poll stays unchanged.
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
 * The cap of a wait INSIDE one operation (the Cloud Control status poll, or an
 * SDK provider's wait sized from this table): the wait's own cap, this table's
 * floor, and the user's explicit `--resource-timeout` for the type, whichever
 * is largest. Every inner wait sized from this table reads it here, so a value
 * the user raised reaches the wait as it reaches the outer deadline
 * (go-to-k/cdkd#8728: a per-type 60m stopped a Cloud Control create at the
 * 15-minute poll cap). A value below the cap leaves the cap, as before; the
 * outer deadline then fires first.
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
