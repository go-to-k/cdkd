import { natSecondaryReadback } from './nat-secondary-readback.js';
import { recordAttachedPolicies } from '../../../provisioning/cloud-control/elb-classic-mirrors.js';
import { MIRRORED_TOP_LEVEL_VALUES } from '../../../provisioning/mirrored-values.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { holdsPrincipalForm } from '../../../analyzer/drift-principal-normalize.js';
import type { ResourceState } from '../../../types/state.js';
import type { DeclaredMembers, DeclaredNode } from '../../../types/resource.js';
import { coerceCfnBoolean } from '../../../provisioning/config-shape.js';
import {
  readStreamPolicy,
  streamPolicyMatchesDeclared,
} from '../../../provisioning/dynamodb-stream-members.js';
import {
  declaredMemberDocument,
  declaredPolicyDocument,
  efsPolicyMatchesDeclared,
  LAMBDA_PERMISSION_STATEMENT_KEYS,
  lambdaPermissionMatchesDeclared,
  policyDocumentMatchesDeclared,
} from '../../../provisioning/settle-after-own-write.js';
import {
  declaredLifecycle,
  lifecycleMatchesDeclared,
  lifecycleReadIsAbsent,
} from '../../../provisioning/providers/s3-bucket/lifecycle-baseline.js';
import {
  declaredInlinePolicies,
  declaredStringList,
  inlinePoliciesAreDeclared,
  stringListIsDeclared,
} from '../../../provisioning/settle-own-write-members.js';
import { sgRulesAreDeclared } from '../../../provisioning/sg-own-write-rules.js';
import {
  getSettledWriteOnlyPropertyPaths,
  tryGetTopLevelWriteOnlyProperties,
} from '../../../provisioning/write-only-properties.js';
import { readHadAgreeingCopies } from '../../../provisioning/providers/iam-policy/agreeing-copies.js';
import {
  declaredTagsReadback,
  tagsMatchDeclared,
} from '../../../provisioning/tags-own-write-baseline.js';
import {
  efsBackupPolicyIsDeclared,
  instanceMetadataOptionsIsDeclared,
  instanceMonitoringIsDeclared,
  instanceProfileIsDeclared,
} from './transitional-read-heals.js';

/**
 * Other resources, stacks or AWS itself write these keys, so skip them unless the template declares
 * them: --revert would undo the other writer's change. An event bus's policy is compared by statement
 * where each one's writer can be told.
 */
const UNDECLARED_UNCOMPARED_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::S3::Bucket': ['NotificationConfiguration'],
  'AWS::Events::EventBus': ['Policy'],
  'AWS::IAM::ManagedPolicy': ['Groups', 'Roles', 'Users'],
  'AWS::EC2::Instance': ['BlockDeviceMappings'],
  'AWS::RDS::GlobalCluster': ['SourceDBClusterIdentifier'],
  'AWS::DocDB::GlobalCluster': ['SourceDBClusterIdentifier'],
  'AWS::Neptune::GlobalCluster': ['SourceDBClusterIdentifier'],
  // The reads report the service's own activity: the group's last deployment, a device's last uplink.
  'AWS::CodeDeploy::DeploymentGroup': ['Deployment'],
  'AWS::IoTWireless::WirelessDevice': ['LastUplinkReceivedAt'],
  'AWS::IoTWireless::WirelessGateway': ['LastUplinkReceivedAt'],
};

/**
 * Add a key only if no other resource type or AWS process writes it, and a revert from the empty
 * baseline is measured to clear it on AWS.
 */
const UNDECLARED_EMPTY_COMPARED_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::BedrockAgentCore::Runtime': [
    'FilesystemConfigurations',
    'HooksConfiguration',
    'RequestHeaderConfiguration',
    'ResourceConfigurations',
  ],
  'AWS::CodeCommit::Repository': ['Triggers'],
  // A single-metric alarm reads Metrics: []; restoring it over metric math must overlay it, or
  // PutMetricAlarm re-sends the live math.
  'AWS::CloudWatch::Alarm': ['Metrics'],
  'AWS::IAM::User': ['LoginProfile'],
};

export function undeclaredEmptyComparedDriftKeys(resourceType: string): readonly string[] {
  return hasOwnKey(UNDECLARED_EMPTY_COMPARED_KEYS, resourceType)
    ? UNDECLARED_EMPTY_COMPARED_KEYS[resourceType]!
    : [];
}

export function undeclaredUncomparedDriftKeys(resourceType: string, properties: unknown): string[] {
  const keys = hasOwnKey(UNDECLARED_UNCOMPARED_KEYS, resourceType)
    ? UNDECLARED_UNCOMPARED_KEYS[resourceType]!
    : [];
  if (keys.length === 0) return [];
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return [];
  }
  return keys.filter((key) => !hasOwnKey(properties as Record<string, unknown>, key));
}

/**
 * Heals baselines captured too early; skip only while the live value is the declared one (exact
 * set for lists), or real drift is hidden.
 */
export function preFixBaselineUncomparedDriftKeys(
  resourceType: string,
  observed: Record<string, unknown> | undefined,
  properties: unknown,
  aws: Record<string, unknown>
): string[] {
  if (observed === undefined) return [];
  // Never heal a recorded IAM unique id facing a live IAM ARN: principal canonicalization decides
  // that pair, else it is drift.
  return preFixBaselineKeys(resourceType, observed, properties, aws).filter((path) => {
    const key = path.split('.', 1)[0]!;
    return !(
      holdsPrincipalForm({ [key]: observed[key] }, 'uniqueIds') &&
      holdsPrincipalForm({ [key]: aws[key] }, 'arns')
    );
  });
}

function preFixBaselineKeys(
  resourceType: string,
  observed: Record<string, unknown>,
  properties: unknown,
  aws: Record<string, unknown>
): string[] {
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return [];
  }
  if (resourceType === 'AWS::DynamoDB::Table') {
    const bag = properties as Record<string, unknown>;
    return [
      ...(staleTablePolicyBaseline(observed, bag, aws) ? ['ResourcePolicy'] : []),
      ...(streamPolicyOnlyRespelled(
        observed['StreamSpecification'],
        bag['StreamSpecification'],
        aws['StreamSpecification']
      )
        ? ['StreamSpecification.ResourcePolicy']
        : []),
      ...(tagsHeal.liveIsDeclared(bag, aws, observed) ? [tagsHeal.key] : []),
    ];
  }
  if (resourceType === 'AWS::SQS::QueuePolicy' || resourceType === 'AWS::SNS::TopicPolicy') {
    const declared = declaredPolicyDocument(properties);
    return declared !== undefined &&
      policyDocumentMatchesDeclared(aws['PolicyDocument'], declared) &&
      !policyDocumentMatchesDeclared(observed['PolicyDocument'], declared)
      ? ['PolicyDocument']
      : [];
  }
  if (resourceType === 'AWS::Lambda::Permission') {
    const declared = properties as Record<string, unknown>;
    return lambdaPermissionMatchesDeclared(aws, declared) &&
      !lambdaPermissionMatchesDeclared(observed, declared)
      ? [...LAMBDA_PERMISSION_STATEMENT_KEYS]
      : [];
  }
  const members = OWN_WRITE_MEMBERS.get(resourceType);
  if (members !== undefined) {
    return members
      .filter((member) =>
        member.liveIsDeclared(properties as Record<string, unknown>, aws, observed)
      )
      .map((member) => member.key);
  }
  if (resourceType !== 'AWS::Lambda::EventSourceMapping') return [];
  const declared = hasOwnKey(properties as Record<string, unknown>, 'Enabled')
    ? coerceCfnBoolean((properties as Record<string, unknown>)['Enabled'])
    : undefined;
  const recorded = hasOwnKey(observed, 'Enabled')
    ? coerceCfnBoolean(observed['Enabled'])
    : undefined;
  const live = hasOwnKey(aws, 'Enabled') ? aws['Enabled'] : undefined;
  return recorded === false && declared !== false && live === true ? ['Enabled'] : [];
}

type OwnWriteHeal = {
  key: string;
  liveIsDeclared: (
    properties: Record<string, unknown>,
    aws: Record<string, unknown>,
    observed: Record<string, unknown>
  ) => boolean;
};

const documentHeal = (key: string): OwnWriteHeal => ({
  key,
  liveIsDeclared: (properties, aws) => {
    const declared = declaredMemberDocument(properties[key]);
    return declared !== undefined && policyDocumentMatchesDeclared(aws[key], declared);
  },
});

const stringListHeal = (key: string): OwnWriteHeal => ({
  key,
  liveIsDeclared: (properties, aws) => {
    const declared = declaredStringList(properties[key]);
    return declared !== undefined && stringListIsDeclared(aws[key], declared);
  },
});

const boundaryHeal: OwnWriteHeal = {
  key: 'PermissionsBoundary',
  liveIsDeclared: (properties, aws) =>
    typeof properties['PermissionsBoundary'] === 'string' &&
    properties['PermissionsBoundary'] !== '' &&
    aws['PermissionsBoundary'] === properties['PermissionsBoundary'],
};

const inlinePoliciesHeal: OwnWriteHeal = {
  key: 'Policies',
  liveIsDeclared: (properties, aws) => {
    const declared = declaredInlinePolicies(properties['Policies']);
    return declared !== undefined && inlinePoliciesAreDeclared(aws['Policies'], declared);
  },
};

const sgRulesHeal = (key: string, direction: 'ingress' | 'egress'): OwnWriteHeal => ({
  key,
  liveIsDeclared: (properties, aws) => sgRulesAreDeclared(aws[key], properties[key], direction),
});

const tagsHeal: OwnWriteHeal = {
  key: 'Tags',
  liveIsDeclared: (properties, aws) => {
    const declared = declaredTagsReadback(properties['Tags']);
    return declared !== undefined && tagsMatchDeclared(aws['Tags'], declared);
  },
};

const OWN_WRITE_MEMBERS: ReadonlyMap<string, readonly OwnWriteHeal[]> = new Map(
  Object.entries({
    'AWS::KMS::Key': [documentHeal('KeyPolicy')],
    'AWS::Logs::DeliveryDestination': [
      {
        key: 'DeliveryDestinationPolicy',
        liveIsDeclared: (properties, aws) => {
          // An object only, as the provider settles it: CloudFormation refuses a string.
          const inner = (block: unknown): unknown => {
            const document =
              typeof block === 'object' && block !== null && !Array.isArray(block)
                ? (block as Record<string, unknown>)['DeliveryDestinationPolicy']
                : undefined;
            return typeof document === 'object' && document !== null && !Array.isArray(document)
              ? document
              : undefined;
          };
          const declared = inner(properties['DeliveryDestinationPolicy']);
          if (declared === undefined) {
            return (
              properties['DeliveryDestinationPolicy'] === undefined &&
              aws['DeliveryDestinationPolicy'] === undefined
            );
          }
          return policyDocumentMatchesDeclared(inner(aws['DeliveryDestinationPolicy']), declared);
        },
      },
    ],
    'AWS::Logs::LogGroup': [
      {
        key: 'DataProtectionPolicy',
        liveIsDeclared: (properties, aws) => {
          const declared = declaredMemberDocument(properties['DataProtectionPolicy']);
          if (declared === undefined) {
            return (
              (properties['DataProtectionPolicy'] === undefined ||
                properties['DataProtectionPolicy'] === '') &&
              aws['DataProtectionPolicy'] === ''
            );
          }
          return policyDocumentMatchesDeclared(aws['DataProtectionPolicy'], declared);
        },
      },
    ],
    // A removed RestApi `Policy` is left at its live value, so only a declared one settles.
    'AWS::ApiGateway::RestApi': [documentHeal('Policy')],
    'AWS::EFS::FileSystem': [
      {
        key: 'FileSystemPolicy',
        liveIsDeclared: (properties, aws) => {
          const declared = declaredMemberDocument(properties['FileSystemPolicy']);
          if (declared === undefined) {
            return (
              properties['FileSystemPolicy'] === undefined && aws['FileSystemPolicy'] === undefined
            );
          }
          return efsPolicyMatchesDeclared(aws['FileSystemPolicy'], declared);
        },
      },
      { key: 'BackupPolicy', liveIsDeclared: efsBackupPolicyIsDeclared },
    ],
    'AWS::EC2::Instance': [
      { key: 'Monitoring', liveIsDeclared: instanceMonitoringIsDeclared },
      { key: 'IamInstanceProfile', liveIsDeclared: instanceProfileIsDeclared },
      { key: 'MetadataOptions', liveIsDeclared: instanceMetadataOptionsIsDeclared },
    ],
    'AWS::S3::Bucket': [
      {
        // Must be the same comparator the post-write capture settles on.
        key: 'LifecycleConfiguration',
        liveIsDeclared: (properties, aws) => {
          const declared = declaredLifecycle(properties, 'sent');
          const live = aws['LifecycleConfiguration'];
          if (declared === undefined || typeof live !== 'object' || live === null) return false;
          const liveBag = live as Record<string, unknown>;
          return declared.kind === 'absent'
            ? lifecycleReadIsAbsent(liveBag)
            : lifecycleMatchesDeclared(liveBag, declared.expected);
        },
      },
    ],
    'AWS::SecretsManager::Secret': [tagsHeal],
    'AWS::CodeBuild::Project': [
      {
        key: 'Visibility',
        liveIsDeclared: (properties, aws) =>
          typeof properties['Visibility'] === 'string' &&
          properties['Visibility'] !== '' &&
          aws['Visibility'] === properties['Visibility'],
      },
    ],
    'AWS::IAM::Role': [
      documentHeal('AssumeRolePolicyDocument'),
      boundaryHeal,
      stringListHeal('ManagedPolicyArns'),
      inlinePoliciesHeal,
    ],
    'AWS::IAM::User': [
      boundaryHeal,
      stringListHeal('ManagedPolicyArns'),
      stringListHeal('Groups'),
      inlinePoliciesHeal,
    ],
    'AWS::IAM::Group': [stringListHeal('ManagedPolicyArns'), inlinePoliciesHeal],
    'AWS::IAM::ManagedPolicy': [
      documentHeal('PolicyDocument'),
      stringListHeal('Roles'),
      stringListHeal('Users'),
      stringListHeal('Groups'),
    ],
    'AWS::IAM::InstanceProfile': [stringListHeal('Roles')],
    // Only a read whose every copy agreed may skip it; an unmarked bag is compared.
    'AWS::IAM::Policy': [
      {
        key: 'PolicyDocument',
        liveIsDeclared: (properties, aws, observed) =>
          readHadAgreeingCopies(aws) &&
          documentHeal('PolicyDocument').liveIsDeclared(properties, aws, observed),
      },
      {
        key: 'PolicyName',
        liveIsDeclared: (properties, aws) =>
          typeof properties['PolicyName'] === 'string' &&
          properties['PolicyName'] !== '' &&
          aws['PolicyName'] === properties['PolicyName'],
      },
      stringListHeal('Roles'),
      stringListHeal('Users'),
      stringListHeal('Groups'),
    ],
    'AWS::S3::BucketPolicy': [
      {
        key: 'PolicyDocument',
        liveIsDeclared: (properties, aws) => {
          const declared = declaredPolicyDocument(properties);
          return (
            declared !== undefined && policyDocumentMatchesDeclared(aws['PolicyDocument'], declared)
          );
        },
      },
    ],
    // The whole document: a sibling EventBusPolicy's statement must keep it compared.
    'AWS::Events::EventBus': [documentHeal('Policy')],
    'AWS::EC2::SecurityGroup': [
      sgRulesHeal('SecurityGroupIngress', 'ingress'),
      sgRulesHeal('SecurityGroupEgress', 'egress'),
    ],
    'AWS::AppSync::GraphQLSchema': [
      {
        key: 'Definition',
        liveIsDeclared: (properties, aws) =>
          typeof properties['Definition'] === 'string' &&
          properties['Definition'] !== '' &&
          aws['Definition'] === properties['Definition'],
      },
    ],
  })
);

/**
 * A revert sends the recorded block whole when a sibling drifted, so a recorded policy that is not
 * the declared one must stay reported.
 */
function streamPolicyOnlyRespelled(recorded: unknown, declared: unknown, live: unknown): boolean {
  return [recorded, live].every((block) => {
    const policy = readStreamPolicy(block);
    return policy.kind === 'usable' && streamPolicyMatchesDeclared(policy.document, declared);
  });
}

function staleTablePolicyBaseline(
  observed: Record<string, unknown>,
  properties: Record<string, unknown>,
  aws: Record<string, unknown>
): boolean {
  const recorded = readStreamPolicy(observed);
  const declared = readStreamPolicy(properties);
  const live = readStreamPolicy(aws);
  if (recorded.kind === 'usable' && declared.kind === 'absent' && live.kind === 'absent') {
    return true;
  }
  return (
    declared.kind === 'usable' &&
    live.kind === 'usable' &&
    streamPolicyMatchesDeclared(live.document, properties)
  );
}

/**
 * Cloud Control refuses a whole patch that sends a read-only value; declared read-only paths stay
 * compared.
 */
export function readOnlyUncomparedDriftPaths(
  readOnlyPaths: readonly string[] | undefined,
  properties: unknown
): string[] {
  if (!readOnlyPaths || readOnlyPaths.length === 0) return [];
  const declared = (path: string): boolean => {
    let node: unknown = properties;
    for (const segment of path.split('.')) {
      if (typeof node !== 'object' || node === null || Array.isArray(node)) return false;
      if (!hasOwnKey(node as Record<string, unknown>, segment)) return false;
      node = (node as Record<string, unknown>)[segment];
    }
    return true;
  };
  return readOnlyPaths.filter((path) => !declared(path));
}

/**
 * `*` means every list element; `undefined` means neither schema nor snapshot answered. Never
 * throws.
 */
export function writeOnlyDriftPaths(
  resourceType: string
): Promise<ReadonlyArray<readonly string[]> | undefined> {
  let entry = writeOnlyDriftPathsCache.get(resourceType);
  if (entry === undefined) {
    entry = lookUpWriteOnlyDriftPaths(resourceType);
    writeOnlyDriftPathsCache.set(resourceType, entry);
  }
  return entry;
}

export function settledWriteOnlyDriftPaths(
  resourceType: string
): Promise<ReadonlyArray<readonly string[]>> {
  return Promise.resolve(
    getSettledWriteOnlyPropertyPaths(resourceType).filter(
      (segments) => segments.length > 0 && segments.every((segment) => segment !== '')
    )
  );
}

/** Caches failures too: a denied `cloudformation:DescribeType` is not retried for every record. */
const writeOnlyDriftPathsCache = new Map<
  string,
  Promise<ReadonlyArray<readonly string[]> | undefined>
>();

export function clearWriteOnlyDriftPathsCache(): void {
  writeOnlyDriftPathsCache.clear();
}

async function lookUpWriteOnlyDriftPaths(
  resourceType: string
): Promise<ReadonlyArray<readonly string[]> | undefined> {
  try {
    // Top-level write-only names are only containing properties; skipping them hides writable
    // siblings, so take paths from the pointers.
    if ((await tryGetTopLevelWriteOnlyProperties(resourceType)) === undefined) return undefined;
    return getSettledWriteOnlyPropertyPaths(resourceType).filter(
      (segments) => segments.length > 0 && segments.every((segment) => segment !== '')
    );
  } catch {
    return undefined;
  }
}

/** Members a read echoes beside their source, where a write may carry only one of the two. */
const DERIVED_ECHO_MEMBERS: Readonly<
  Record<
    string,
    readonly { parent?: string; source: string; echo: string; undeclaredOnly?: true }[]
  >
> = {
  'AWS::AutoScaling::ScheduledAction': [
    { source: 'Recurrence', echo: 'StartTime', undeclaredOnly: true },
  ],
  'AWS::SecretsManager::RotationSchedule': [
    {
      parent: 'RotationRules',
      source: 'ScheduleExpression',
      echo: 'AutomaticallyAfterDays',
    },
  ],
};

const isSetIn = (bag: Record<string, unknown>, key: string): boolean =>
  hasOwnKey(bag, key) && bag[key] !== undefined && bag[key] !== null && bag[key] !== '';

/**
 * Never by comparing the two sides, so an outside change cannot decide what is compared. A bag to
 * send keeps an undeclared top-level value, at the declared member's: a provider may send both.
 */
export function withoutMirroredValues(
  resourceType: string,
  bag: Record<string, unknown>,
  declared: Record<string, unknown> | undefined,
  isSent = false
): Record<string, unknown> {
  if (declared === undefined || !hasOwnKey(MIRRORED_TOP_LEVEL_VALUES, resourceType)) return bag;
  const nodeOf = (from: Record<string, unknown>, key: string): Record<string, unknown> => {
    const node = hasOwnKey(from, key) ? from[key] : undefined;
    return typeof node === 'object' && node !== null && !Array.isArray(node)
      ? (node as Record<string, unknown>)
      : {};
  };
  let out = bag;
  for (const [parent, members] of Object.entries(MIRRORED_TOP_LEVEL_VALUES[resourceType]!)) {
    const own = nodeOf(declared, parent);
    const kept = Object.entries(nodeOf(bag, parent)).filter(([member]) => {
      const source = hasOwnKey(members, member) ? members[member]! : undefined;
      if (source === undefined || (hasOwnKey(own, member) && own[member] != null)) return true;
      if (isSetIn(declared, source)) return false;
      // AWS never reads back a copy without its source, so an earlier write left this one in the record.
      return isSetIn(bag, source);
    });
    if (kept.length !== Object.keys(nodeOf(bag, parent)).length) {
      out = { ...out, [parent]: Object.fromEntries(kept) };
    }
    for (const [member, source] of Object.entries(members)) {
      if (!isSetIn(own, member) || isSetIn(declared, source) || !hasOwnKey(out, source)) continue;
      const { [source]: _copy, ...rest } = out;
      const value = nodeOf(out, parent)[member];
      if (!isSent) out = rest;
      else if (value !== undefined) out = { ...rest, [source]: value };
    }
  }
  return out;
}

/** A kept copy goes in with its source: a copy alone reads as a stale one. */
export function recordMirrorSources(
  resourceType: string,
  baseline: Record<string, unknown>,
  kept: readonly (string | readonly string[])[],
  from: Record<string, unknown>,
  /** The record's properties, where `from` is an unredacted read. */
  record?: Record<string, unknown>
): void {
  if (kept.length > 0) {
    const isListenerKept = kept.some(
      (address) =>
        (typeof address === 'string' ? address : String(address[0])).split(/[.[]/)[0] ===
        'Listeners'
    );
    recordAttachedPolicies(resourceType, baseline, from, record, isListenerKept);
  }
  if (!hasOwnKey(MIRRORED_TOP_LEVEL_VALUES, resourceType)) return;
  for (const [parent, members] of Object.entries(MIRRORED_TOP_LEVEL_VALUES[resourceType]!)) {
    for (const [member, source] of Object.entries(members)) {
      const node = baseline[parent];
      const holdsCopy = typeof node === 'object' && node !== null && hasOwnKey(node, member);
      const isKept = kept.some((address) =>
        [parent, `${parent}.${member}`].includes(
          typeof address === 'string' ? address : address.join('.')
        )
      );
      if (holdsCopy && isKept && !isSetIn(baseline, source) && isSetIn(from, source)) {
        baseline[source] = structuredClone(from[source]);
      }
    }
  }
}

/**
 * An echo without its source is the configured value and is kept. Never mutate `bag`; return it by
 * identity when nothing is stripped.
 */
export function stripDerivedEchoMembers(
  resourceType: string,
  bag: Record<string, unknown>,
  declared?: Record<string, unknown>,
  options?: { undeclaredOnlyRules?: boolean; isSent?: boolean }
): Record<string, unknown> {
  bag = withoutMirroredValues(resourceType, bag, declared, options?.isSent);
  const rules = DERIVED_ECHO_MEMBERS[resourceType];
  // A NAT gateway echo can be the only field AWS returns, and it is also omitted on the previous
  // side of the patch.
  if (!rules) return natSecondaryReadback(resourceType, bag, declared);
  let out = bag;
  for (const { parent, source, echo, undeclaredOnly } of rules) {
    if (options?.undeclaredOnlyRules && !undeclaredOnly) continue;
    if (undeclaredOnly) {
      const declaredNode = parent === undefined ? declared : declared?.[parent];
      if (typeof declaredNode !== 'object' || declaredNode === null) continue;
      if (hasOwnKey(declaredNode as Record<string, unknown>, echo)) continue;
    }
    const node = parent === undefined ? out : hasOwnKey(out, parent) ? out[parent] : undefined;
    if (typeof node !== 'object' || node === null || Array.isArray(node)) continue;
    const members = node as Record<string, unknown>;
    if (!hasOwnKey(members, echo) || !hasOwnKey(members, source)) continue;
    if (members[source] === undefined || members[source] === null) continue;
    const { [echo]: _echo, ...rest } = members;
    out = parent === undefined ? rest : { ...out, [parent]: rest };
  }
  return out;
}

export function otherPhysicalIds(
  resources: Record<string, ResourceState> | undefined,
  logicalId: string
): string[] {
  const ids: string[] = [];
  for (const [id, record] of Object.entries(resources ?? {})) {
    if (id !== logicalId && typeof record?.physicalId === 'string') ids.push(record.physicalId);
  }
  return ids;
}

export function declaredEmptyProperties(properties: unknown): ReadonlySet<string> {
  const out = new Set<string>();
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return out;
  }
  const isEmpty = (v: unknown): boolean =>
    (Array.isArray(v) && v.length === 0) ||
    (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0);
  for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
    if (typeof value === 'string') {
      if (value.trim() === '') {
        out.add(key);
        continue;
      }
      try {
        if (isEmpty(JSON.parse(value) as unknown)) out.add(key);
      } catch {
        // Not JSON: not empty.
      }
    } else if (isEmpty(value)) {
      out.add(key);
    }
  }
  return out;
}

/** A mask, dynamic reference or intrinsic counts as set, so providers err toward not clearing. */
export function declaredSetProperties(properties: unknown): ReadonlySet<string> {
  const out = new Set<string>();
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return out;
  }
  const hasValue = (v: unknown): boolean => {
    if (typeof v === 'string') return v.trim() !== '';
    if (typeof v === 'number' || typeof v === 'boolean') return true;
    if (Array.isArray(v)) return v.some(hasValue);
    if (typeof v === 'object' && v !== null) return Object.values(v).some(hasValue);
    return false;
  };
  for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
    if (hasValue(value)) out.add(key);
  }
  return out;
}

/** An empty object or list stays one: it declares no member, where a scalar counts as declared whole. */
export function declaredMembers(properties: Readonly<Record<string, unknown>>): DeclaredMembers {
  const node = (value: unknown): DeclaredNode => {
    if (Array.isArray(value)) return value.map(node);
    return typeof value === 'object' && value !== null ? members(value) : true;
  };
  const members = (value: object): DeclaredMembers =>
    Object.fromEntries(Object.entries(value).map(([name, member]) => [name, node(member)]));
  return members(properties);
}

export function declaredTrueProperties(properties: unknown): ReadonlySet<string> {
  const out = new Set<string>();
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return out;
  }
  for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
    if (value === true || value === 'true') out.add(key);
  }
  return out;
}
