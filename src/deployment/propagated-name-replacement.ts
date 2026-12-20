import { isCertainReplacement } from '../analyzer/replacement-certainty.js';
import {
  mentionsMask,
  mentionsMaskedIdSegment,
  valueMentionsDynamicReference,
} from './secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, StackState } from '../types/state.js';

/**
 * Per type: the create-only property that holds its physical name, whether
 * `Ref` returns a value embedding that name (the name itself, an ARN or a
 * URL), and the `Fn::GetAtt` attributes that embed it. Every row is a claim
 * that a new name gives a new value, so only reads whose value is the name
 * placed between fixed text (partition, region, account, a fixed path)
 * belong here. A type or read missing from the table keeps the deploy's
 * run-time decision (go-to-k/cdkd#8687).
 */
export const NAME_DERIVED_READS: Readonly<
  Record<
    string,
    { readonly name: string; readonly ref: boolean; readonly attributes: readonly string[] }
  >
> = {
  'AWS::DynamoDB::Table': { name: 'TableName', ref: true, attributes: ['Arn'] },
  'AWS::ECR::Repository': { name: 'RepositoryName', ref: true, attributes: ['Arn'] },
  'AWS::Events::EventBus': { name: 'Name', ref: true, attributes: ['Arn', 'Name'] },
  'AWS::IAM::Role': { name: 'RoleName', ref: true, attributes: ['Arn'] },
  'AWS::Kinesis::Stream': { name: 'Name', ref: true, attributes: ['Arn'] },
  'AWS::Lambda::Function': { name: 'FunctionName', ref: true, attributes: ['Arn'] },
  'AWS::Logs::LogGroup': { name: 'LogGroupName', ref: true, attributes: ['Arn'] },
  'AWS::S3::Bucket': { name: 'BucketName', ref: true, attributes: ['Arn'] },
  'AWS::SNS::Topic': { name: 'TopicName', ref: true, attributes: ['TopicArn', 'TopicName'] },
  'AWS::SQS::Queue': { name: 'QueueName', ref: true, attributes: ['Arn', 'QueueName', 'QueueUrl'] },
  'AWS::StepFunctions::StateMachine': {
    name: 'StateMachineName',
    ref: true,
    attributes: ['Arn', 'Name'],
  },
};

/**
 * go-to-k/cdkd#8687: whether a replacement-propagated row (`replacementPropagated`,
 * a ceiling the deploy settles once the reference resolves) is in fact a
 * certain replacement the plan can name. It is when the property's template
 * value is exactly a `Ref` or `Fn::GetAtt` of a resource that is certainly
 * replaced through a literal change of its physical name, and the read is one
 * {@link NAME_DERIVED_READS} lists as embedding that name: the resolved value
 * then moves. Anything else (a wrapping `Fn::Join` / `Fn::Sub` / `Fn::If`, a
 * replacement that keeps the name, a generated or intrinsic name, a masked or
 * referenced value, a type or attribute the table does not list) answers
 * `false`, leaving the decision to the deploy. Reads the plan only.
 */
export function isNameDerivedPropagatedReplacement(
  pc: PropertyChange,
  readerId: string,
  input: {
    changes: ReadonlyMap<string, ResourceChange>;
    state: Pick<StackState, 'resources'>;
    template: CloudFormationTemplate;
  }
): boolean {
  if (
    pc.replacementPropagated !== true ||
    !pc.requiresReplacement ||
    pc.inPlacePropagated === true ||
    pc.noEchoPromoted === true ||
    pc.nestedCreateOnlyCeiling === true
  ) {
    return false;
  }
  const read = plainRead(input.template.Resources?.[readerId]?.Properties?.[pc.path]);
  if (read === undefined) return false;
  const producerType = input.template.Resources?.[read.logicalId]?.Type;
  if (producerType === undefined || !Object.hasOwn(NAME_DERIVED_READS, producerType)) return false;
  const derivation = NAME_DERIVED_READS[producerType]!;
  if (
    read.attribute === undefined ? !derivation.ref : !derivation.attributes.includes(read.attribute)
  ) {
    return false;
  }
  const producer = input.changes.get(read.logicalId);
  const record = Object.hasOwn(input.state.resources, read.logicalId)
    ? input.state.resources[read.logicalId]
    : undefined;
  if (
    producer?.changeType !== 'UPDATE' ||
    producer.resourceType !== producerType ||
    record?.resourceType !== producerType ||
    // A prefix rename (`--prefix-user-supplied-names`) moves the name the
    // template does not spell: left to the deploy.
    producer.prefixRename !== undefined
  ) {
    return false;
  }
  const nameRow = (producer.propertyChanges ?? []).find((row) => row.path === derivation.name);
  if (nameRow === undefined || !isCertainReplacement(nameRow)) return false;
  const oldName = nameRow.oldValue;
  const newName = nameRow.newValue;
  if (
    typeof oldName !== 'string' ||
    typeof newName !== 'string' ||
    oldName === '' ||
    newName === '' ||
    // A case-only rename is left to the deploy: some services fold the case.
    oldName.toLowerCase() === newName.toLowerCase() ||
    // One name ending the other may be the same physical name once a stack
    // prefix is added or dropped.
    oldName.endsWith(newName) ||
    newName.endsWith(oldName) ||
    unreadable(oldName) ||
    unreadable(newName) ||
    // The template must spell the new name: a resolved value (a `Ref` to a
    // resource this deploy also renames) was read from the state before it.
    input.template.Resources?.[read.logicalId]?.Properties?.[derivation.name] !== newName
  ) {
    return false;
  }
  // The reader's record must hold a value read from the old name, so the
  // moved name is what moves it.
  return (
    typeof pc.oldValue === 'string' &&
    !unreadable(pc.oldValue) &&
    holdsNameSegment(pc.oldValue, oldName)
  );
}

/**
 * Whether `value` holds `name` as a whole segment, the way each read in
 * {@link NAME_DERIVED_READS} places it: the whole value, or after a `/` or `:`
 * and before the end or a `:` (a log group ARN's `:*`). A substring inside
 * another segment (a one-letter name in `arn:aws`) does not count.
 */
function holdsNameSegment(value: string, name: string): boolean {
  for (let i = value.indexOf(name); i !== -1; i = value.indexOf(name, i + 1)) {
    const end = i + name.length;
    const before = i === 0 || value[i - 1] === '/' || value[i - 1] === ':';
    const after = end === value.length || value[end] === ':';
    if (before && after) return true;
  }
  return false;
}

/** A mask, a masked id segment or a dynamic reference: a value the plan cannot compare. */
function unreadable(value: string): boolean {
  return (
    mentionsMask(value) || mentionsMaskedIdSegment(value) || valueMentionsDynamicReference(value)
  );
}

/** The resource and attribute a value reads when it is exactly a `Ref` or a `Fn::GetAtt` (either spelling). */
function plainRead(value: unknown): { logicalId: string; attribute?: string } | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1) return undefined;
  const obj = value as Record<string, unknown>;
  if (keys[0] === 'Ref') {
    const target = obj['Ref'];
    return typeof target === 'string' && !target.startsWith('AWS::')
      ? { logicalId: target }
      : undefined;
  }
  if (keys[0] !== 'Fn::GetAtt') return undefined;
  const target = obj['Fn::GetAtt'];
  if (Array.isArray(target)) {
    return target.length === 2 && typeof target[0] === 'string' && typeof target[1] === 'string'
      ? { logicalId: target[0], attribute: target[1] }
      : undefined;
  }
  if (typeof target !== 'string') return undefined;
  const dot = target.indexOf('.');
  return dot > 0 && dot < target.length - 1
    ? { logicalId: target.slice(0, dot), attribute: target.slice(dot + 1) }
    : undefined;
}
