import {
  BUS_POLICY_KEY,
  addsUnrecordedDeny,
  onlyAddsRemovableStatements,
} from '../../../provisioning/event-bus-statements.js';
import { isDeepStrictEqual } from 'node:util';
import { UNREVIEWED_SIBLING_WRITERS } from '../../../provisioning/unreviewed-sibling-writers.generated.js';
import { hasOwnKey, ownValue } from '../../../utils/own-keys.js';
import { isCapturedEmpty } from '../../../provisioning/cc-unset-at-capture.js';
import { SG_LIST_KEY } from '../../../provisioning/sg-sibling-rules.js';
import { undeclaredIngressIsAttributable } from '../../../provisioning/sg-undeclared-ingress.js';
import { buildReadCurrentStateContext } from '../../../deployment/read-current-state-context.js';
import { droppedMembers } from '../../../deployment/sibling-redacted-baselines.js';
import {
  ANALYZER_TYPE,
  ARCHIVE_RULES_KEY,
} from '../../../provisioning/undeclared-archive-rules.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DriftedOutcome, StackDriftReport } from './outcome.js';
import { reportHeading, reportResource } from './report.js';
import {
  isWritableParentType,
  unreadableStacksFor,
} from '../../../deployment/cross-stack-writers.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';

/**
 * Fails closed: a masked or unresolved value may name any resource, so it counts as naming this
 * one.
 */
function holdsRedaction(value: unknown): boolean {
  return holdsMaskLeaf(value) || valueMentionsDynamicReference(value);
}

const SG_TYPE = 'AWS::EC2::SecurityGroup';

/** IAM compares names and ARNs ignoring case; every other type compares them as written. */
function namesRecord(
  properties: unknown,
  ids: readonly string[],
  resourceType: string | undefined
): boolean {
  if (resourceType?.startsWith('AWS::IAM::') !== true) {
    return ids.some((id) => namesValue(properties, id));
  }
  return ids.some((id) => namesValue(properties, id.toLowerCase(), true));
}

function namesValue(value: unknown, needle: string, foldCase = false): boolean {
  if (typeof value === 'string') return holdsId(foldCase ? value.toLowerCase() : value, needle);
  if (Array.isArray(value)) return value.some((v) => namesValue(v, needle, foldCase));
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some((v) => namesValue(v, needle, foldCase));
  }
  return false;
}

const NAME_CHARACTER = /[A-Za-z0-9_-]/;
/** An encoded separator ends in a letter or digit, but a name can start right after it. */
const ENDS_IN_ESCAPE = /(?:\\[bfnrtv]|\\u[0-9a-f]{4}|\\x[0-9a-f]{2}|[%$](?:25)*[0-9a-f]{2})$/i;

/** Whether `id` stands on its own in `text`, not inside a longer name. */
function holdsId(text: string, id: string): boolean {
  for (let at = text.indexOf(id); at !== -1; at = text.indexOf(id, at + 1)) {
    const end = at + id.length;
    const startsApart =
      !NAME_CHARACTER.test(id[0]!) ||
      !NAME_CHARACTER.test(text[at - 1] ?? '') ||
      ENDS_IN_ESCAPE.test(text.slice(Math.max(0, at - 20), at));
    const endsApart =
      !NAME_CHARACTER.test(id[id.length - 1]!) || !NAME_CHARACTER.test(text[end] ?? '');
    if (startsApart && endsApart) return true;
  }
  return false;
}

/** An SDK call spells a parameter in either case, so the key matches as a word, ignoring case. */
function namesKey(value: unknown, key: string): boolean {
  const word = new RegExp(
    `(?<![A-Za-z0-9])${key.replace(/[^A-Za-z0-9]/g, '\\$&')}(?![A-Za-z0-9])`,
    'i'
  );
  const walk = (v: unknown): boolean => {
    if (typeof v === 'string') return word.test(v);
    if (Array.isArray(v)) return v.some(walk);
    if (typeof v === 'object' && v !== null) {
      return Object.entries(v).some(([k, inner]) => word.test(k) || walk(inner));
    }
    return false;
  };
  return walk(value);
}

/** Whether a value, or one inside its JSON text, is `name`. */
function holdsName(value: unknown, name: string): boolean {
  if (typeof value === 'string') {
    if (value === name) return true;
    if (!/^\s*[[{]/.test(value)) return false;
    try {
      return holdsName(JSON.parse(value), name);
    } catch {
      return holdsId(value, name);
    }
  }
  if (Array.isArray(value)) return value.some((v) => holdsName(v, name));
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).some((v) => holdsName(v, name))
  );
}

/**
 * Only the physical id and ARN attributes: other attributes (VPC id, port) name other resources
 * too.
 */
function recordIds(
  record: { physicalId?: unknown; attributes?: Record<string, unknown> } | undefined
): string[] {
  if (record === undefined) return [];
  const arns = Object.values(record.attributes ?? {}).filter(
    (v): v is string => typeof v === 'string' && v.startsWith('arn:')
  );
  const ids = [record.physicalId, ...arns].filter(
    (v): v is string => typeof v === 'string' && v !== ''
  );
  const tails = ids
    .filter((id) => id.startsWith('arn:') || id.includes('://'))
    .map((id) => id.split(/[/:]/).pop() ?? '')
    .filter((tail) => NAME_CHARACTER.test(tail));
  return [...new Set([...ids, ...tails])];
}

export function siblingRecordEntries(
  report: Pick<StackDriftReport, 'state' | 'crossStackWriters'>,
  logicalId: string
): Array<[string, WriterRecordLike]> {
  return [
    ...Object.entries(report.state.resources ?? {}).filter(([lid]) => lid !== logicalId),
    ...Object.entries(droppedMembers(report.state)),
    ...Object.entries(report.crossStackWriters?.siblings ?? {}),
  ] as Array<[string, WriterRecordLike]>;
}

type WriterRecordLike = {
  resourceType: string;
  physicalId?: string;
  properties?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
};

/** Child types that write their parent only when this property is set. */
const WRITES_ONLY_WHEN_DECLARED: ReadonlyMap<string, string> = new Map([
  ['AWS::ApiGateway::Deployment', 'StageName'],
  ['AWS::ApiGatewayV2::Deployment', 'StageName'],
]);

/** A record without readable properties counts as a writer. */
function mayWriteParent(record: WriterRecordLike): boolean {
  const key = WRITES_ONLY_WHEN_DECLARED.get(record.resourceType);
  if (key === undefined || typeof record.properties !== 'object' || record.properties === null) {
    return true;
  }
  return ownValue(record.properties, key) !== undefined;
}

/**
 * A stage's id is its name alone, or `<api>|<stage>`, which no deployment holds: compare the two by
 * what they declare. What either side does not show counts as the same.
 */
function namesSameStage(
  writer: WriterRecordLike,
  parent: { properties?: Record<string, unknown> } | undefined
): boolean {
  const [ours, theirs] = [parent?.properties ?? {}, writer.properties ?? {}];
  const differs = (name: string): boolean => {
    const [own, other] = [ownValue(ours, name), ownValue(theirs, name)];
    return (
      own !== undefined && other !== undefined && own !== other && !holdsRedaction([own, other])
    );
  };
  return (
    ownValue(theirs, 'StageName') !== undefined &&
    !['StageName', 'RestApiId', 'ApiId'].some(differs)
  );
}

export function stackResourceTypes(report: Pick<StackDriftReport, 'state'>): ReadonlySet<string> {
  return new Set(
    Object.values(report.state.resources)
      .filter(mayWriteParent)
      .map((r) => r.resourceType)
  );
}

export function otherStackTypesNaming(
  report: Pick<StackDriftReport, 'state' | 'crossStackWriters'>,
  logicalId: string
): ReadonlySet<string> {
  const resources = report.state.resources;
  const record = hasOwnKey(resources, logicalId) ? resources[logicalId] : undefined;
  const ids = recordIds(record);
  if (ids.length === 0) return new Set();
  return new Set(
    Object.values(report.crossStackWriters?.siblings ?? {})
      .filter(
        (r) =>
          mayWriteParent(r) &&
          (holdsRedaction(r.properties) ||
            (WRITES_ONLY_WHEN_DECLARED.has(r.resourceType) &&
            record?.resourceType.endsWith('::Stage') === true
              ? namesSameStage(r, record)
              : namesRecord(r.properties, ids, record?.resourceType)))
      )
      .map((r) => r.resourceType)
  );
}

export function unreadableWriterRevertRefusal(
  outcome: Pick<DriftedOutcome, 'resourceType'>,
  report: Pick<StackDriftReport, 'crossStackWriters'>
): string | undefined {
  const writers = report.crossStackWriters;
  const unreadable = writers ? unreadableStacksFor(writers, outcome.resourceType) : [];
  if (unreadable.length === 0 || !isWritableParentType(outcome.resourceType)) return undefined;
  return (
    `the state of ${unreadable.length} other stack(s) could not be read, ` +
    'and a resource there may manage a member of this resource. ' +
    'Re-run when every stack can be read (any cdkd write to a legacy record with no region ' +
    'migrates it), or use --accept to keep the live value: it records everything but a member that ' +
    'may be a secret of such a stack.'
  );
}

/**
 * Refuse the whole update if it touches a candidate key: a provider may rewrite the collection.
 * Messages carry generated names only, never properties or paths.
 */
export function siblingRevertRefusal(
  outcome: Pick<DriftedOutcome, 'resourceType' | 'changes'>,
  types: ReadonlySet<string>,
  write?:
    | { writeOnlyResend: readonly string[] }
    | { previous: Record<string, unknown>; desired: Record<string, unknown> },
  otherStackTypes: ReadonlySet<string> = new Set()
): string | undefined {
  const candidates = UNREVIEWED_SIBLING_WRITERS.get(outcome.resourceType);
  if (!candidates) return undefined;
  const changed = new Set(outcome.changes.map((c) => c.path.split('.', 1)[0]));
  if (write && 'writeOnlyResend' in write) {
    for (const key of write.writeOnlyResend) changed.add(key);
  }
  for (const { child, keys } of candidates) {
    const where = types.has(child)
      ? 'in this stack'
      : otherStackTypes.has(child)
        ? 'in another stack of this region'
        : undefined;
    if (where === undefined) continue;
    for (const key of keys) {
      if (
        key === '*' ||
        changed.has(key) ||
        (write &&
          'previous' in write &&
          (Object.hasOwn(write.previous, key) !== Object.hasOwn(write.desired, key) ||
            !isDeepStrictEqual(ownValue(write.previous, key), ownValue(write.desired, key))))
      ) {
        const target = key === '*' ? 'this resource' : key;
        return (
          `possible sibling writer ${child} ${where} may manage ${target}. ` +
          'Check ownership and reconcile the live value manually, or use --accept to keep it.'
        );
      }
    }
  }
  return undefined;
}

/**
 * List only custom resource types that write no drift-compared property of a resource they depend
 * on.
 */
const NON_WRITING_CUSTOM_RESOURCES: ReadonlySet<string> = new Set([
  'Custom::S3AutoDeleteObjects',
  'Custom::ECRAutoDeleteImages',
  'Custom::CDKBucketDeployment',
  'Custom::LogRetention',
  'Custom::S3BucketNotifications',
]);

export function customWriterRevertRefusal(
  outcome: Pick<DriftedOutcome, 'logicalId' | 'changes'>,
  report: Pick<StackDriftReport, 'state' | 'crossStackWriters'>
): string | undefined {
  const resources = report.state.resources;
  const record = hasOwnKey(resources, outcome.logicalId) ? resources[outcome.logicalId] : undefined;
  const baseline = record?.observedProperties;
  if (record === undefined || baseline === undefined) return undefined;
  const declared = record.properties ?? {};
  // Compared by member, so what a custom resource added since the snapshot is reported too.
  const isByMember = (key: string): boolean =>
    (record.resourceType === SG_TYPE && key === SG_LIST_KEY.ingress) ||
    (record.resourceType === 'AWS::Events::EventBus' && key === BUS_POLICY_KEY) ||
    (record.resourceType === ANALYZER_TYPE && key === ARCHIVE_RULES_KEY);
  const undeclared = [...new Set(outcome.changes.map((c) => c.path.split('.', 1)[0]!))].filter(
    (key) => !hasOwnKey(declared, key)
  );
  if (undeclared.length === 0) return undefined;
  const recordedUnset = (key: string): boolean =>
    !hasOwnKey(baseline, key) || isCapturedEmpty(ownValue(baseline, key)) || isByMember(key);
  const ids = recordIds(record);
  // A group of the default VPC is addressed by its name too.
  const groupName = ownValue(baseline, 'GroupName');
  const mayNameIt = (properties: unknown): boolean =>
    holdsRedaction(properties) ||
    namesRecord(properties, ids, record.resourceType) ||
    (typeof groupName === 'string' && groupName !== '' && holdsName(properties, groupName));
  const isWriterType = (type: string): boolean =>
    (type.startsWith('Custom::') || type === 'AWS::CloudFormation::CustomResource') &&
    !NON_WRITING_CUSTOM_RESOURCES.has(type);
  const byMember = undeclared.some(isByMember);
  const ownWriters = Object.values(resources).filter(
    (r) =>
      isWriterType(r.resourceType) &&
      ((Array.isArray(r.dependencies) && r.dependencies.includes(outcome.logicalId)) ||
        (byMember && mayNameIt(r.properties)))
  );
  const crossWriters = Object.values({
    ...report.crossStackWriters?.siblings,
    ...report.crossStackWriters?.customResourceWriters,
  }).filter(
    (r) =>
      isWriterType(r.resourceType) &&
      (byMember
        ? mayNameIt(r.properties)
        : holdsRedaction(r.properties) || namesRecord(r.properties, ids, record?.resourceType))
  );
  // A key recorded at an AWS default is the custom resource's only when its call names the key.
  const ownerOf = (
    writers: readonly WriterRecordLike[],
    key: string
  ): WriterRecordLike | undefined =>
    recordedUnset(key) ? writers[0] : writers.find((r) => namesKey(r.properties, key));
  const ownKeys = undeclared.filter((key) => ownerOf(ownWriters, key) !== undefined);
  const crossKeys = undeclared.filter((key) => ownerOf(crossWriters, key) !== undefined);
  const crossOnly = crossKeys.filter((key) => !ownKeys.includes(key)).sort();
  const unreadable = report.crossStackWriters?.customResourceWritersUnreadable ?? [];
  if (ownKeys.length + crossOnly.length === 0) {
    if (unreadable.length === 0 || !undeclared.some(recordedUnset)) return undefined;
    return (
      `the state of ${unreadable.length} other stack(s) could not be read, and a custom resource ` +
      `there may manage ${undeclared.filter(recordedUnset).sort().join(', ')}, which the template ` +
      'does not declare. Re-run when every stack can be read (any cdkd write to a legacy record ' +
      'with no region migrates it), or use --accept to keep the live value.'
    );
  }
  const typesOf = (writers: readonly WriterRecordLike[], owned: readonly string[]): string =>
    [...new Set(owned.map((key) => ownerOf(writers, key)!.resourceType))].sort().join(', ');
  const link = ownKeys.some(isByMember) ? 'depends on or names' : 'depends on';
  const parts = [
    ...(ownKeys.length > 0
      ? [
          `custom resource ${typesOf(ownWriters, ownKeys)} in this stack ${link} this resource ` +
            `and may manage ${[...ownKeys].sort().join(', ')}`,
        ]
      : []),
    ...(crossOnly.length > 0
      ? [
          `custom resource ${typesOf(crossWriters, crossOnly)} in another stack names this ` +
            `resource and may manage ${crossOnly.join(', ')}`,
        ]
      : []),
  ];
  return (
    `${parts.join('; ')}, which the template does not declare. ` +
    'Check ownership and reconcile the live value manually, or use --accept to keep it.'
  );
}

/** A recorded list keeps being compared after a writer cdkd cannot tell apart appears. */
export function unattributableIngressRevertRefusal(
  outcome: Pick<DriftedOutcome, 'logicalId' | 'changes'>,
  report: Pick<StackDriftReport, 'state' | 'crossStackWriters'>
): string | undefined {
  const { state, crossStackWriters } = report;
  const record = hasOwnKey(state.resources, outcome.logicalId)
    ? state.resources[outcome.logicalId]
    : undefined;
  if (
    record?.resourceType !== SG_TYPE ||
    hasOwnKey(record.properties ?? {}, SG_LIST_KEY.ingress) ||
    !outcome.changes.some((c) => c.path.split('.', 1)[0] === SG_LIST_KEY.ingress)
  ) {
    return undefined;
  }
  const context = buildReadCurrentStateContext(
    state,
    outcome.logicalId,
    crossStackWriters?.siblings
  );
  const group = {
    physicalId: record.physicalId,
    groupName: ownValue(record.observedProperties ?? {}, 'GroupName'),
  };
  if (undeclaredIngressIsAttributable(group, context)) return undefined;
  return (
    'a separate ingress rule or an EMR cluster in the state bucket may write ' +
    'SecurityGroupIngress, and cdkd cannot tell its rules from ones added outside cdkd. ' +
    'Check ownership and reconcile the live value manually, or use --accept to keep it.'
  );
}

/** Only a statement that can be taken off by its id is reverted on a bus that sets no policy. */
export function busStatementRevertRefusal(
  outcome: Pick<DriftedOutcome, 'resourceType' | 'logicalId' | 'changes'>,
  report: Pick<StackDriftReport, 'state'>
): string | undefined {
  const { resources } = report.state;
  const record = hasOwnKey(resources, outcome.logicalId) ? resources[outcome.logicalId] : undefined;
  if (outcome.resourceType !== 'AWS::Events::EventBus') return undefined;
  if (hasOwnKey(record?.properties ?? {}, BUS_POLICY_KEY)) return undefined;
  const policyOf = (path: string, value: unknown): unknown =>
    path === BUS_POLICY_KEY ? value : { Statement: value };
  const unsafe = outcome.changes.some(
    ({ path, stateValue, awsValue }) =>
      path.split('.', 1)[0] === BUS_POLICY_KEY &&
      (record?.provisionedBy === 'cc-api' ||
        addsUnrecordedDeny(policyOf(path, stateValue), policyOf(path, awsValue)) ||
        !onlyAddsRemovableStatements(policyOf(path, stateValue), policyOf(path, awsValue)))
  );
  if (!unsafe) return undefined;
  return (
    'cdkd can only take off an added statement by its own Sid, and not on a bus managed through ' +
    'Cloud Control: writing the whole policy could undo what another writer puts there. A ' +
    'statement here has no Sid, or differs from the one recorded under the same Sid, or is ' +
    'a Deny on a bus with no recorded statement, or the bus is managed that way. ' +
    'Correct it with `aws events put-permission` or `remove-permission`, or use --accept to keep it.'
  );
}

export function siblingRevertWarning(
  report: StackDriftReport,
  outcome: DriftedOutcome,
  refusal: string
): string {
  return safeMsg`  ⊘ ${reportHeading(report)} ${reportResource(outcome)}: could not revert — ${refusal}`;
}
