/**
 * go-to-k/cdkd#7510 (a recurrence of #6610): properties of a resource whose
 * LIVE value belongs to a scaler record of the same stack.
 *
 * An `AWS::ApplicationAutoScaling::ScalableTarget` registers a scalable
 * dimension of ANOTHER resource (a provisioned table's write capacity, an ECS
 * service's desired count), and Application Auto Scaling then writes that
 * property at runtime: at registration (raising it to `MinCapacity`) and on
 * every scaling activity. EC2 Auto Scaling scaling policies and scheduled
 * actions do the same to an Auto Scaling group's `DesiredCapacity`. The
 * parent's template declares the property too (its INITIAL value), so the
 * #6610 rows, which keep comparing a member the parent declares, do not
 * cover it: this is the distinct "declared, but its live value belongs to the
 * scaler" verdict (`live-owned` in `SIBLING_WRITE_PAIRS`).
 *
 * For such a path, `cdkd drift` compares the LIVE value against itself (the
 * baseline takes it), and `drift --revert` sends the live value (the desired
 * bag takes it), so a revert never lowers capacity the scaler raised, even
 * below its own `MinCapacity`. CloudFormation's drift detection reports the
 * change (measured on #7510); it has no revert, and the revert is the
 * destructive half, so detection gives way to keep the two consistent: what
 * drift reports is what `--revert` would write. `cdkd drift` prints one info
 * line naming each such path that differs, so nothing is swallowed silently.
 *
 * The owners come from the stack's OWN state records (no AWS call), matched by
 * the scaler's recorded `ResourceId` against ids built from the parent's
 * physical id. A target that names no recorded parent (a value this table
 * cannot rebuild) leaves the property compared: never a guess.
 *
 * {@link SCALABLE_DIMENSION_VERDICTS} classifies EVERY `ScalableDimension` the
 * Application Auto Scaling SDK defines (a unit test fails on an unclassified
 * one): mapped onto a parent type and property path, or `none` with the
 * evidence that no parent cdkd provisions holds the value.
 */
import { hasOwnKey } from '../../utils/own-keys.js';
import { isPlainRecord, plainString } from './rows.js';

/** A path segment: a property key, or the one list element whose `key` member equals `equals`. */
export type OwnedPathSegment = string | { key: string; equals: string };

/** One property path of a parent a scaler record of the stack owns at runtime. */
export interface ScalingOwnedPath {
  path: readonly OwnedPathSegment[];
  /** The owning record's logical id. */
  owner: string;
  ownerType: string;
}

/** A parent type one scalable dimension writes, and where. */
export interface ScalableDimensionTarget {
  parent: string;
  /** The parent property the dimension writes, as `SIBLING_WRITE_PAIRS` names it. */
  key: string;
  /**
   * The owned path when `resourceId` (the target's recorded `ResourceId`)
   * names this parent, from its physical id and recorded properties;
   * `undefined` when it names another resource or cannot be matched.
   */
  ownedPath: (
    resourceId: string,
    physicalId: string,
    properties: Record<string, unknown>
  ) => OwnedPathSegment[] | undefined;
  /** Which read returns the property. */
  evidence: string;
}

/** One `ScalableDimension` value and its verdict. */
export interface ScalableDimensionVerdict {
  dimension: string;
  /** Empty for a `none` verdict. */
  targets: readonly ScalableDimensionTarget[];
  /** For `none`: why no parent cdkd provisions collides. */
  evidence?: string;
}

/** The text after `marker` in an ARN-shaped `id`, or `undefined`. */
function after(id: string, marker: string): string | undefined {
  const at = id.indexOf(marker);
  return at < 0 ? undefined : id.slice(at + marker.length);
}

/** A target whose ResourceId is `<prefix><physical id>` and writes `path`. */
function byPhysicalId(
  parent: string,
  prefix: string,
  path: string[],
  evidence: string
): ScalableDimensionTarget {
  return {
    parent,
    key: path.join('.'),
    ownedPath: (resourceId, physicalId) =>
      resourceId === `${prefix}${physicalId}` ? path : undefined,
    evidence,
  };
}

const DDB_TABLE = 'AWS::DynamoDB::Table';
const DDB_EVIDENCE =
  'dynamodb-table read-current-state emits ProvisionedThroughput, table and per GSI';

function dynamoDbTable(unit: string): ScalableDimensionTarget {
  return byPhysicalId(DDB_TABLE, 'table/', ['ProvisionedThroughput', unit], DDB_EVIDENCE);
}

function dynamoDbIndex(unit: string): ScalableDimensionTarget {
  return {
    parent: DDB_TABLE,
    key: `GlobalSecondaryIndexes[IndexName].ProvisionedThroughput.${unit}`,
    ownedPath: (resourceId, physicalId) => {
      const prefix = `table/${physicalId}/index/`;
      if (!resourceId.startsWith(prefix) || resourceId.length === prefix.length) return undefined;
      const index = resourceId.slice(prefix.length);
      return [
        'GlobalSecondaryIndexes',
        { key: 'IndexName', equals: index },
        'ProvisionedThroughput',
        unit,
      ];
    },
    evidence: DDB_EVIDENCE,
  };
}

/** A cluster reference (a name, or an ARN naming it after `cluster/`) as the cluster's name. */
function ecsClusterName(cluster: string): string {
  return after(cluster, ':cluster/') ?? cluster;
}

/**
 * The `service/<cluster>/<service>` id an ECS service answers to: from its
 * ARN (`createService` records it), the legacy short ARN plus its recorded
 * `Cluster` (`default` when absent), or the composite `<cluster>|<service>`.
 */
function ecsServiceResourceId(
  physicalId: string,
  properties: Record<string, unknown>
): string | undefined {
  const sep = physicalId.indexOf('|');
  if (sep >= 0) {
    return `service/${ecsClusterName(physicalId.slice(0, sep))}/${physicalId.slice(sep + 1)}`;
  }
  const tail = after(physicalId, ':service/');
  if (tail === undefined || tail === '') return undefined;
  if (tail.includes('/')) return `service/${tail}`;
  if (hasOwnKey(properties, 'Cluster') && properties['Cluster'] !== undefined) {
    const cluster = plainString(properties['Cluster']);
    return cluster === undefined ? undefined : `service/${ecsClusterName(cluster)}/${tail}`;
  }
  return `service/default/${tail}`;
}

/** A Lambda alias or version, by its qualified ARN: `function:<name>:<qualifier>`. */
function lambdaQualified(parent: string): ScalableDimensionTarget {
  const path = ['ProvisionedConcurrencyConfig', 'ProvisionedConcurrentExecutions'];
  return {
    parent,
    key: path.join('.'),
    ownedPath: (resourceId, physicalId) => {
      const tail = after(physicalId, ':function:');
      return tail !== undefined && tail.includes(':') && resourceId === `function:${tail}`
        ? path
        : undefined;
    },
    evidence: 'Cloud Control: the schema holds ProvisionedConcurrencyConfig',
  };
}

function cassandraTable(unit: string): ScalableDimensionTarget {
  const path = ['BillingMode', 'ProvisionedThroughput', unit];
  return {
    parent: 'AWS::Cassandra::Table',
    key: path.join('.'),
    ownedPath: (resourceId, physicalId) => {
      const [keyspace, table, ...rest] = physicalId.split('|');
      return rest.length === 0 && resourceId === `keyspace/${keyspace}/table/${table}`
        ? path
        : undefined;
    },
    evidence: 'Cloud Control: the schema holds BillingMode.ProvisionedThroughput',
  };
}

const CC_SCHEMA = (key: string): string =>
  `Cloud Control: the registry schema holds ${key} (from the schema, not measured)`;

/**
 * Every `ScalableDimension` of `@aws-sdk/client-application-auto-scaling`,
 * classified. A `none` verdict needs no code: no parent cdkd provisions holds
 * the value the dimension writes.
 */
export const SCALABLE_DIMENSION_VERDICTS: readonly ScalableDimensionVerdict[] = [
  {
    dimension: 'appstream:fleet:DesiredCapacity',
    targets: [
      byPhysicalId(
        'AWS::AppStream::Fleet',
        'fleet/',
        ['ComputeCapacity', 'DesiredInstances'],
        CC_SCHEMA('ComputeCapacity.DesiredInstances')
      ),
    ],
  },
  {
    dimension: 'cassandra:table:ReadCapacityUnits',
    targets: [cassandraTable('ReadCapacityUnits')],
  },
  {
    dimension: 'cassandra:table:WriteCapacityUnits',
    targets: [cassandraTable('WriteCapacityUnits')],
  },
  {
    dimension: 'comprehend:document-classifier-endpoint:DesiredInferenceUnits',
    targets: [],
    evidence: 'no CloudFormation type models a Comprehend endpoint',
  },
  {
    dimension: 'comprehend:entity-recognizer-endpoint:DesiredInferenceUnits',
    targets: [],
    evidence: 'no CloudFormation type models a Comprehend endpoint',
  },
  {
    dimension: 'custom-resource:ResourceType:Property',
    targets: [],
    evidence: 'the target is an arbitrary API endpoint, no parent type',
  },
  { dimension: 'dynamodb:index:ReadCapacityUnits', targets: [dynamoDbIndex('ReadCapacityUnits')] },
  {
    dimension: 'dynamodb:index:WriteCapacityUnits',
    targets: [dynamoDbIndex('WriteCapacityUnits')],
  },
  { dimension: 'dynamodb:table:ReadCapacityUnits', targets: [dynamoDbTable('ReadCapacityUnits')] },
  {
    dimension: 'dynamodb:table:WriteCapacityUnits',
    targets: [dynamoDbTable('WriteCapacityUnits')],
  },
  {
    dimension: 'ec2:spot-fleet-request:TargetCapacity',
    targets: [
      byPhysicalId(
        'AWS::EC2::SpotFleet',
        'spot-fleet-request/',
        ['SpotFleetRequestConfigData', 'TargetCapacity'],
        CC_SCHEMA('SpotFleetRequestConfigData.TargetCapacity')
      ),
    ],
  },
  {
    dimension: 'ecs:service:DesiredCount',
    targets: [
      {
        parent: 'AWS::ECS::Service',
        key: 'DesiredCount',
        ownedPath: (resourceId, physicalId, properties) =>
          resourceId === ecsServiceResourceId(physicalId, properties)
            ? ['DesiredCount']
            : undefined,
        evidence: 'ecs read-state emits DesiredCount',
      },
    ],
  },
  {
    dimension: 'elasticmapreduce:instancegroup:InstanceCount',
    // A group declared inside an `AWS::EMR::Cluster` is not matched: the
    // cluster's record holds no instance group id, so its count stays compared.
    targets: [
      {
        parent: 'AWS::EMR::InstanceGroupConfig',
        key: 'InstanceCount',
        ownedPath: (resourceId, physicalId, properties) => {
          const group = physicalId.split('|')[0];
          const cluster = plainString(properties['JobFlowId']);
          return cluster !== undefined && resourceId === `instancegroup/${cluster}/${group}`
            ? ['InstanceCount']
            : undefined;
        },
        evidence: 'emr-instance-group-config read-state emits InstanceCount',
      },
    ],
  },
  {
    dimension: 'elasticache:cache-cluster:Nodes',
    targets: [
      byPhysicalId(
        'AWS::ElastiCache::CacheCluster',
        'cache-cluster/',
        ['NumCacheNodes'],
        'elasticache read-state emits NumCacheNodes'
      ),
    ],
  },
  {
    dimension: 'elasticache:replication-group:NodeGroups',
    targets: [
      byPhysicalId(
        'AWS::ElastiCache::ReplicationGroup',
        'replication-group/',
        ['NumNodeGroups'],
        CC_SCHEMA('NumNodeGroups')
      ),
    ],
  },
  {
    dimension: 'elasticache:replication-group:Replicas',
    targets: [
      byPhysicalId(
        'AWS::ElastiCache::ReplicationGroup',
        'replication-group/',
        ['ReplicasPerNodeGroup'],
        CC_SCHEMA('ReplicasPerNodeGroup')
      ),
    ],
  },
  {
    dimension: 'kafka:broker-storage:VolumeSize',
    targets: [
      byPhysicalId(
        'AWS::MSK::Cluster',
        '',
        ['BrokerNodeGroupInfo', 'StorageInfo', 'EBSStorageInfo', 'VolumeSize'],
        CC_SCHEMA('BrokerNodeGroupInfo.StorageInfo.EBSStorageInfo.VolumeSize')
      ),
    ],
  },
  {
    dimension: 'lambda:function:ProvisionedConcurrency',
    targets: [lambdaQualified('AWS::Lambda::Alias'), lambdaQualified('AWS::Lambda::Version')],
  },
  {
    dimension: 'neptune:cluster:ReadReplicaCount',
    targets: [],
    evidence:
      'the replicas are DB instances Application Auto Scaling adds outside the stack; the DBCluster has no replica count',
  },
  {
    dimension: 'rds:cluster:ReadReplicaCount',
    targets: [],
    evidence:
      'the replicas are DB instances Application Auto Scaling adds outside the stack; the DBCluster has no replica count',
  },
  {
    dimension: 'sagemaker:inference-component:DesiredCopyCount',
    targets: [
      {
        parent: 'AWS::SageMaker::InferenceComponent',
        key: 'RuntimeConfig.CopyCount',
        ownedPath: (resourceId, physicalId) => {
          const name = after(physicalId, ':inference-component/');
          return name !== undefined && resourceId === `inference-component/${name}`
            ? ['RuntimeConfig', 'CopyCount']
            : undefined;
        },
        evidence: CC_SCHEMA('RuntimeConfig.CopyCount'),
      },
    ],
  },
  {
    dimension: 'sagemaker:variant:DesiredInstanceCount',
    targets: [],
    evidence:
      "the Endpoint schema has no instance count; an EndpointConfig's InitialInstanceCount is its own, never rewritten",
  },
  {
    dimension: 'sagemaker:variant:DesiredProvisionedConcurrency',
    targets: [],
    evidence:
      "the Endpoint schema has no provisioned concurrency; an EndpointConfig's ServerlessConfig is its own, never rewritten",
  },
  {
    dimension: 'workspaces:workspacespool:DesiredUserSessions',
    targets: [
      byPhysicalId(
        'AWS::WorkSpaces::WorkspacesPool',
        'workspacespool/',
        ['Capacity', 'DesiredUserSessions'],
        CC_SCHEMA('Capacity.DesiredUserSessions')
      ),
    ],
  },
];

const ASG = 'AWS::AutoScaling::AutoScalingGroup';

/** The group name `AutoScalingGroupName` names. */
const groupNamed = (properties: Record<string, unknown>): string | undefined =>
  plainString(properties['AutoScalingGroupName']);

/**
 * An ECS capacity provider's group, while ECS manages its scaling: ECS then
 * creates a target-tracking policy OUTSIDE the stack that moves the group's
 * `DesiredCapacity`. `AutoScalingGroupArn` takes the group's name (what CDK
 * passes) or its ARN. A provider whose `ManagedScaling.Status` is not
 * `DISABLED` counts as managing it: an absent block is left to the safe side,
 * since a revert lowering a managed group strands tasks.
 */
function capacityProviderGroup(properties: Record<string, unknown>): string | undefined {
  const provider = properties['AutoScalingGroupProvider'];
  if (!isPlainRecord(provider)) return undefined;
  const scaling = provider['ManagedScaling'];
  if (isPlainRecord(scaling) && scaling['Status'] === 'DISABLED') return undefined;
  const group = plainString(provider['AutoScalingGroupArn']);
  if (group === undefined) return undefined;
  return after(group, ':autoScalingGroupName/') ?? group;
}

/** Writers of an Auto Scaling group's sizes, matched by the group name `group` reads. */
export const EC2_AUTO_SCALING_WRITERS: ReadonlyArray<{
  child: string;
  /** The group the writer's recorded properties name. */
  group: (properties: Record<string, unknown>) => string | undefined;
  /** The ASG keys this writer's recorded properties make it write. */
  keys: (properties: Record<string, unknown>) => string[];
  key: string;
}> = [
  {
    child: 'AWS::AutoScaling::ScalingPolicy',
    group: groupNamed,
    keys: () => ['DesiredCapacity'],
    key: 'DesiredCapacity',
  },
  {
    child: 'AWS::ECS::CapacityProvider',
    group: capacityProviderGroup,
    keys: () => ['DesiredCapacity'],
    key: 'DesiredCapacity',
  },
  {
    // A scheduled action sets the sizes it declares; a new MinSize / MaxSize
    // moves DesiredCapacity too, so that is always the action's.
    child: 'AWS::AutoScaling::ScheduledAction',
    group: groupNamed,
    keys: (properties) => [
      'DesiredCapacity',
      ...['MinSize', 'MaxSize'].filter(
        (k) => hasOwnKey(properties, k) && properties[k] !== undefined
      ),
    ],
    key: 'DesiredCapacity / MinSize / MaxSize',
  },
];

const VERDICT_BY_DIMENSION = new Map(SCALABLE_DIMENSION_VERDICTS.map((v) => [v.dimension, v]));

/** A path for display: `GlobalSecondaryIndexes[IndexName=gsi].ProvisionedThroughput.ReadCapacityUnits`. */
export function formatOwnedPath(path: readonly OwnedPathSegment[]): string {
  let out = '';
  for (const segment of path) {
    if (typeof segment === 'string') out += out === '' ? segment : `.${segment}`;
    else out += `[${segment.key}=${segment.equals}]`;
  }
  return out;
}

/**
 * The paths of this resource (its own recorded `properties`, for an ECS
 * service's `Cluster` or a group's `JobFlowId`) that a scaler record of the
 * stack (`context.siblings`) owns.
 */
export function scalingOwnedPaths(
  resourceType: string,
  physicalId: string | undefined,
  properties: Record<string, unknown> | undefined,
  context: { siblings?: Record<string, { resourceType: string; properties?: unknown }> } | undefined
): ScalingOwnedPath[] {
  if (typeof physicalId !== 'string' || physicalId === '') return [];
  const own = properties ?? {};
  const out: ScalingOwnedPath[] = [];
  const seen = new Set<string>();
  const add = (path: OwnedPathSegment[], owner: string, ownerType: string): void => {
    const label = formatOwnedPath(path);
    if (seen.has(label)) return;
    seen.add(label);
    out.push({ path, owner, ownerType });
  };
  for (const [logicalId, sibling] of Object.entries(context?.siblings ?? {})) {
    const props = sibling.properties;
    if (!isPlainRecord(props)) continue;
    if (sibling.resourceType === 'AWS::ApplicationAutoScaling::ScalableTarget') {
      const dimension = plainString(props['ScalableDimension']);
      const resourceId = plainString(props['ResourceId']);
      if (dimension === undefined || resourceId === undefined) continue;
      for (const target of VERDICT_BY_DIMENSION.get(dimension)?.targets ?? []) {
        if (target.parent !== resourceType) continue;
        const path = target.ownedPath(resourceId, physicalId, own);
        if (path !== undefined) add(path, logicalId, sibling.resourceType);
      }
      continue;
    }
    if (resourceType !== ASG) continue;
    const writer = EC2_AUTO_SCALING_WRITERS.find((w) => w.child === sibling.resourceType);
    if (writer === undefined || writer.group(props) !== physicalId) continue;
    for (const key of writer.keys(props)) add([key], logicalId, sibling.resourceType);
  }
  return out;
}

/** Loose scalar equality: a template's `"2"` and a read's `2` are one size. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  const scalar = (v: unknown): boolean => typeof v === 'string' || typeof v === 'number';
  if (scalar(a) && scalar(b)) return String(a) === String(b);
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The one element of `list` whose `key` member equals `equals`, as its index; -1 when none or several. */
function soleMatch(list: readonly unknown[], key: string, equals: string): number {
  let found = -1;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!isPlainRecord(e) || !hasOwnKey(e, key) || e[key] !== equals) continue;
    if (found >= 0) return -1;
    found = i;
  }
  return found;
}

/**
 * `live`'s value at `path` (property keys only) wrapped in just that path's
 * containers, `undefined` when live lacks it or the path selects a list element.
 */
function onlyPath(
  live: unknown,
  path: readonly OwnedPathSegment[]
): { value: unknown } | undefined {
  const [head, ...rest] = path;
  if (head === undefined) return { value: live };
  if (typeof head !== 'string' || !isPlainRecord(live) || !hasOwnKey(live, head)) return undefined;
  const inner = onlyPath(live[head], rest);
  return inner === undefined ? undefined : { value: { [head]: inner.value } };
}

/**
 * `bag` with `live`'s value at `path`, copy-on-write; `bag` by identity when
 * nothing changes, or when live lacks the value (a missing live value, or an
 * element `equals` matches not exactly once on each side, leaves the property
 * compared). A container the bag lacks (a Lambda alias whose template sets no
 * `ProvisionedConcurrencyConfig`) is added holding the owned leaf alone.
 *
 * `loose` asks only whether a value the bag HOLDS differs (`"2"` and `2` are
 * one size): a bag without the path has nothing the scaler moved.
 */
function withLiveAt(
  bag: unknown,
  live: unknown,
  path: readonly OwnedPathSegment[],
  loose: boolean
): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return bag;
  if (typeof head === 'string') {
    if (!isPlainRecord(bag) || !isPlainRecord(live) || !hasOwnKey(live, head)) return bag;
    if (rest.length === 0) {
      if (!hasOwnKey(bag, head)) return loose ? bag : { ...bag, [head]: live[head] };
      return (loose ? sameValue : Object.is)(bag[head], live[head])
        ? bag
        : { ...bag, [head]: live[head] };
    }
    if (!hasOwnKey(bag, head)) {
      if (loose) return bag;
      const built = onlyPath(live[head], rest);
      return built === undefined ? bag : { ...bag, [head]: built.value };
    }
    const next = withLiveAt(bag[head], live[head], rest, loose);
    return next === bag[head] ? bag : { ...bag, [head]: next };
  }
  if (!Array.isArray(bag) || !Array.isArray(live)) return bag;
  const at = soleMatch(bag, head.key, head.equals);
  const liveAt = soleMatch(live, head.key, head.equals);
  if (at < 0 || liveAt < 0) return bag;
  const next = withLiveAt(bag[at], live[liveAt], rest, loose);
  if (next === bag[at]) return bag;
  const copy = [...bag];
  copy[at] = next;
  return copy;
}

/** `bag` holding `live`'s value at every owned path; `bag` by identity when nothing changes. */
export function withLiveScalingOwnedValues(
  bag: Record<string, unknown>,
  live: Record<string, unknown>,
  owned: readonly ScalingOwnedPath[]
): Record<string, unknown> {
  let out = bag;
  for (const { path } of owned) out = withLiveAt(out, live, path, false) as Record<string, unknown>;
  return out;
}

/** The owned paths whose `bag` value differs from `live`'s (`"2"` and `2` alike), for the info line. */
export function scalingOwnedDifferences(
  bag: Record<string, unknown>,
  live: Record<string, unknown>,
  owned: readonly ScalingOwnedPath[]
): ScalingOwnedPath[] {
  return owned.filter((o) => withLiveAt(bag, live, o.path, true) !== bag);
}
