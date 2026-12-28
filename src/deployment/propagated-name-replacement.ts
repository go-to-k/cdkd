import {
  isCertainReplacement,
  updateReplacesForCertain,
} from '../analyzer/replacement-certainty.js';
import {
  mentionsMask,
  mentionsMaskedIdSegment,
  valueMentionsDynamicReference,
} from './secret-redaction/recorded-secrecy.js';
import {
  generateResourceName,
  getExplicitSkipPrefix,
  PATTERN_B_NAME_OPTIONS,
  withSkipPrefix,
  withStackScope,
} from '../provisioning/resource-name.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState, StackState } from '../types/state.js';

/**
 * List only reads whose value is the name between fixed text, so a new name always gives a new
 * value.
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
  'AWS::IAM::User': { name: 'UserName', ref: true, attributes: ['Arn'] },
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

/** Whether a replacement creates this resource through its SDK provider; `false` when not known. */
export type ReplacementCreatesWithSdk = (
  logicalId: string,
  change: ResourceChange,
  record: ResourceState
) => boolean;

/** For plan refusals that a replacement lifts: when it is not proven, answer `false`. */
export function planReplacesForCertain(
  logicalId: string,
  input: {
    changes: ReadonlyMap<string, ResourceChange>;
    resources: Readonly<Record<string, ResourceState>>;
    template: CloudFormationTemplate | undefined;
    stackName?: string | undefined;
    createsWithSdk?: ReplacementCreatesWithSdk | undefined;
  }
): boolean {
  const { changes, resources, template, stackName, createsWithSdk } = input;
  const change = changes.get(logicalId);
  if (change?.changeType !== 'UPDATE') return false;
  const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
  if (updateReplacesForCertain(change, record?.resourceType)) return true;
  if (template === undefined) return false;
  return (change.propertyChanges ?? []).some((pc) =>
    isNameDerivedPropagatedReplacement(pc, logicalId, {
      changes,
      state: { resources },
      template,
      stackName,
      createsWithSdk,
    })
  );
}

export function isNameDerivedPropagatedReplacement(
  pc: PropertyChange,
  readerId: string,
  input: {
    changes: ReadonlyMap<string, ResourceChange>;
    state: Pick<StackState, 'resources'>;
    template: CloudFormationTemplate;
    /** Without it, a type whose names can get the stack prefix is never proven. */
    stackName?: string | undefined;
    createsWithSdk?: ReplacementCreatesWithSdk | undefined;
  }
): boolean {
  if (
    pc.replacementPropagated !== true ||
    !pc.requiresReplacement ||
    pc.inPlacePropagated === true ||
    pc.noEchoPromoted === true ||
    pc.provisionalReplacement === true ||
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
    // cdkd may rewrite other declared names, so two different literals can name one resource.
    !SETTLED_NAME.test(oldName) ||
    !SETTLED_NAME.test(newName) ||
    unreadable(oldName) ||
    unreadable(newName) ||
    input.template.Resources?.[read.logicalId]?.Properties?.[derivation.name] !== newName
  ) {
    return false;
  }
  const recordedRead = pc.oldValue;
  if (typeof recordedRead !== 'string' || unreadable(recordedRead)) return false;
  // An earlier deploy may have run with the other prefix setting.
  const recordedName = physicalNamesOf(producerType, oldName, input.stackName, [true, false]).find(
    (name) => holdsNameSegment(recordedRead, name)
  );
  const nextNames = physicalNamesOf(
    producerType,
    newName,
    input.stackName,
    nextPrefixSkips(() => input.createsWithSdk?.(read.logicalId, producer, record) === true)
  );
  return (
    recordedName !== undefined &&
    nextNames.length > 0 &&
    // Some services fold case.
    !nextNames.some((name) => name.toLowerCase() === recordedName.toLowerCase())
  );
}

/** Which prefix settings the next create may use; Cloud Control always gets the declared name. */
function nextPrefixSkips(createsWithSdk: () => boolean): readonly boolean[] {
  const skip = getExplicitSkipPrefix();
  if (skip === true) return [true];
  return skip === false && createsWithSdk() ? [false] : [true, false];
}

/** Empty when the stack name, and so the prefixed form, is not known. */
function physicalNamesOf(
  resourceType: string,
  declared: string,
  stackName: string | undefined,
  skips: readonly boolean[]
): string[] {
  if (!Object.hasOwn(PATTERN_B_NAME_OPTIONS, resourceType)) return [declared];
  if (stackName === undefined) return [];
  const options = { ...PATTERN_B_NAME_OPTIONS[resourceType]!, userSupplied: true };
  return withStackScope({ stackName, stackInstanceId: undefined, nameGenerations: undefined }, () =>
    skips.map((skip) => withSkipPrefix(skip, () => generateResourceName(declared, options)))
  );
}

/** 63 is the shortest name limit among the NAME_DERIVED_READS types. */
const SETTLED_NAME = /^(?=.{1,63}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;

function holdsNameSegment(value: string, name: string): boolean {
  const body = value.endsWith(':*') ? value.slice(0, -2) : value;
  if (body === name) return true;
  if (!body.endsWith(name)) return false;
  const before = body[body.length - name.length - 1];
  return before === '/' || before === ':';
}

function unreadable(value: string): boolean {
  return (
    mentionsMask(value) || mentionsMaskedIdSegment(value) || valueMentionsDynamicReference(value)
  );
}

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
