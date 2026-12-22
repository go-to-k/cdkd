import { usableRecordedName } from '../secret-redaction/recorded-secrecy.js';
import type { ProvisionedBy } from '../../provisioning/provider-registry.js';
import { explicitNamePropertyFor } from '../../provisioning/resource-name.js';
import { renderNameHeldElsewhere, isPlainName } from './holder.js';
import { CASE_INSENSITIVE_NAME_TYPES } from './name-keys.js';

export interface ReplacementNameChange {
  property: string;
  desiredName: string;
  heldName: string | undefined;
  heldProperty: string | undefined;
  physicalId: string;
  generated?: true;
}

export function nameValue(
  bag: Record<string, unknown> | undefined,
  property: string
): string | undefined {
  return usableRecordedName(bag?.[property]);
}

export function physicalIdNames(physicalId: string, desired: string): boolean {
  if (physicalId === desired) return true;
  // Split on : and / only in ARNs/URLs; a plain name id may contain /.
  const separators = /^(arn:|https?:\/\/)/.test(physicalId) ? /[:/|]/ : /\|/;
  const cut = physicalId.length - desired.length - 1;
  if (cut >= 0 && physicalId.endsWith(desired) && separators.test(physicalId.charAt(cut))) {
    return true;
  }
  // Secrets Manager ARNs append "-" and 6 random characters to the name.
  if (!physicalId.includes(':secret:')) return false;
  const last = physicalId.split(':').pop() ?? '';
  return last.length === desired.length + 7 && last.startsWith(`${desired}-`);
}

export function replacementRequestsDifferentName(input: {
  oldResourceType: string;
  newResourceType: string;
  desiredProperties: Record<string, unknown> | undefined;
  recorded: Record<string, unknown> | undefined;
  observed: Record<string, unknown> | undefined;
  physicalId: string;
  /** Exact compare for name-adopting creates: there a case-only rename is a different name. */
  caseSensitive?: boolean;
}): ReplacementNameChange | undefined {
  const property = explicitNamePropertyFor(input.newResourceType);
  if (property === undefined) return undefined;
  const desiredName = nameValue(input.desiredProperties, property);
  if (desiredName === undefined) return undefined;
  const fold =
    input.caseSensitive === true
      ? (v: string): string => v
      : (v: string): string => v.toLowerCase();
  const desired = fold(desiredName);

  const oldProperty = explicitNamePropertyFor(input.oldResourceType);
  const heldName =
    oldProperty === undefined
      ? undefined
      : (nameValue(input.recorded, oldProperty) ?? nameValue(input.observed, oldProperty));

  const physicalId = fold(input.physicalId);
  if (heldName !== undefined && fold(heldName) === desired) return undefined;
  if (heldName === undefined && physicalId === '') return undefined;
  if (physicalId !== '' && physicalIdNames(physicalId, desired)) return undefined;
  return {
    property,
    desiredName,
    heldName,
    heldProperty: heldName === undefined ? undefined : oldProperty,
    physicalId: input.physicalId,
  };
}

/**
 * These SDK creates return or overwrite a same-named resource, so probe first (not atomic).
 * LogGroup refuses one but stays: its generated-name guard needs the probe.
 */
const NAME_ADOPTING_SDK_CREATE_TYPES: ReadonlySet<string> = new Set([
  'AWS::CloudWatch::Alarm',
  'AWS::ECS::Cluster',
  'AWS::ElasticLoadBalancingV2::LoadBalancer',
  'AWS::ElasticLoadBalancingV2::TargetGroup',
  'AWS::Events::Rule',
  'AWS::Lightsail::Alarm',
  'AWS::Logs::LogGroup',
  'AWS::S3::Bucket',
  'AWS::SNS::Topic',
  'AWS::SQS::Queue',
  'AWS::StepFunctions::StateMachine',
]);

const STATE_MACHINE_ARN = /^(arn:[^:]+:states:[^:]+:[^:]+:stateMachine:)[^:]+$/;

export function replacementCreateAdoptsName(
  resourceType: string,
  createdVia: ProvisionedBy | undefined
): boolean {
  return createdVia !== 'cc-api' && NAME_ADOPTING_SDK_CREATE_TYPES.has(resourceType);
}

/**
 * Step Functions only: derive the ARN from the old resource's ARN, not STS (may be unreachable);
 * looking up a made-up ARN would answer "free".
 */
export function replacementNameProbe(input: {
  resourceType: string;
  createdVia: ProvisionedBy | undefined;
  change: ReplacementNameChange;
  region?: string | undefined;
}): { knownPhysicalId?: string } | null | undefined {
  if (!replacementCreateAdoptsName(input.resourceType, input.createdVia)) return undefined;
  if (input.resourceType !== 'AWS::StepFunctions::StateMachine') return {};
  if (input.change.desiredName.includes(':')) return null;
  const own = STATE_MACHINE_ARN.exec(input.change.physicalId);
  if (own !== null) return { knownPhysicalId: `${own[1]}${input.change.desiredName}` };
  const other = ANY_ARN.exec(input.change.physicalId);
  if (other === null || input.region === undefined || other[2] !== input.region) return null;
  return {
    knownPhysicalId: `arn:${other[1]}:states:${other[2]}:${other[3]}:stateMachine:${input.change.desiredName}`,
  };
}

export interface CreateNameQuestion {
  property: string;
  desiredName: string;
}

/** cdkd-generated names are not probed: their holder is presumed this stack's own. */
export function createNameQuestion(input: {
  resourceType: string;
  createdVia: ProvisionedBy | undefined;
  properties: Record<string, unknown>;
}): CreateNameQuestion | undefined {
  if (!replacementCreateAdoptsName(input.resourceType, input.createdVia)) return undefined;
  const property = explicitNamePropertyFor(input.resourceType);
  if (property === undefined) return undefined;
  const raw = input.properties[property];
  const desiredName =
    typeof raw === 'number' && Number.isFinite(raw)
      ? String(raw)
      : nameValue(input.properties, property);
  return desiredName === undefined ? undefined : { property, desiredName };
}

export function createLookupArn(
  resourceType: string,
  name: string,
  account: { partition: string; region: string; accountId: string }
): { arn: string } | { unbuildable: 'name' | 'account' } | undefined {
  const shape = CREATE_LOOKUP_ARN[resourceType];
  if (shape === undefined) return undefined;
  if (name.includes(':')) return { unbuildable: 'name' };
  if (!/^\d{12}$/.test(account.accountId) || account.region === '') {
    return { unbuildable: 'account' };
  }
  return {
    arn: `arn:${account.partition}:${shape.service}:${account.region}:${account.accountId}:${shape.prefix}${name}`,
  };
}

const CREATE_LOOKUP_ARN: Readonly<Record<string, { service: string; prefix: string }>> = {
  'AWS::SNS::Topic': { service: 'sns', prefix: '' },
  'AWS::StepFunctions::StateMachine': { service: 'states', prefix: 'stateMachine:' },
};

const ANY_ARN = /^arn:([^:]+):[^:]+:([a-z0-9-]+):(\d{12}):/;

const S3_CREDENTIAL_ERRORS: ReadonlySet<string> = new Set([
  'ExpiredToken',
  'InvalidAccessKeyId',
  'InvalidToken',
  'RequestTimeTooSkewed',
  'SignatureDoesNotMatch',
  'TokenRefreshRequired',
]);

/**
 * HeadBucket 403: another account owns the name, s3:ListBucket is denied, or credentials were
 * rejected.
 */
export function probeErrorMeansNameHeld(resourceType: string, error: unknown): boolean {
  if (resourceType !== 'AWS::S3::Bucket' || error === null || typeof error !== 'object') {
    return false;
  }
  const e = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  if (typeof e.name === 'string' && S3_CREDENTIAL_ERRORS.has(e.name)) return false;
  return e.name === 'Forbidden' || e.$metadata?.httpStatusCode === 403;
}

export function renderReplacementNameChange(
  change: ReplacementNameChange,
  createProps: Record<string, unknown>,
  oldResourceType: string
): string {
  if (change.property !== 'EventBusName') return renderNameHeldElsewhere(change, oldResourceType);
  const name = createProps['Name'];
  const rule =
    typeof name === 'string' && isPlainName(name) ? `rule "${name}"` : 'the rule (by its Name)';
  const bus = (value: string | undefined, fallback: string): string =>
    value !== undefined && isPlainName(value) ? `bus "${value}"` : fallback;
  return (
    `The replacement moves ${rule} from ${bus(change.heldName, 'its current bus')} to ` +
    `${bus(change.desiredName, 'another bus')}, where another rule already holds that name`
  );
}

export function replacementOrderIsCaseSensitive(resourceType: string): boolean {
  return !CASE_INSENSITIVE_NAME_TYPES.has(resourceType);
}

const DEFAULT_EVENT_BUS = 'default';

function eventBusName(value: unknown): string | undefined {
  if (value === undefined) return DEFAULT_EVENT_BUS;
  const name = usableRecordedName(value);
  if (name === undefined) return undefined;
  const arn = /^arn:[^:]+:events:[^:]*:[^:]*:event-bus\/(.+)$/.exec(name);
  return arn === null ? name : arn[1];
}

/** Rule names are per bus, and PutRule overwrites a same-named rule on the new bus. */
export function replacementMovesEventBus(input: {
  oldResourceType: string;
  newResourceType: string;
  desiredProperties: Record<string, unknown> | undefined;
  recorded: Record<string, unknown> | undefined;
  observed: Record<string, unknown> | undefined;
  physicalId: string;
}): ReplacementNameChange | undefined {
  const rule = 'AWS::Events::Rule';
  if (input.oldResourceType !== rule || input.newResourceType !== rule) return undefined;
  const desired = eventBusName(input.desiredProperties?.['EventBusName']);
  const recordedBus = input.recorded?.['EventBusName'];
  const observedBus = input.observed?.['EventBusName'];
  const held = eventBusName(recordedBus !== undefined ? recordedBus : observedBus);
  if (desired === undefined || held === undefined || desired === held) return undefined;
  return {
    property: 'EventBusName',
    desiredName: desired,
    heldName: held,
    heldProperty: 'EventBusName',
    physicalId: input.physicalId,
  };
}

/**
 * SQS spells queue URL hosts two ways: sqs.<region>.amazonaws.com and
 * <region>.queue.amazonaws.com.
 */
export function probeFoundSameId(resourceType: string, a: string, b: string): boolean {
  if (a === b) return true;
  if (resourceType !== 'AWS::SQS::Queue') return false;
  const path = (url: string): string | undefined =>
    /^https:\/\/[^/]+(\/\d+\/[^/]+)\/?$/.exec(url)?.[1];
  const pa = path(a);
  return pa !== undefined && pa === path(b);
}

export function nameAdoptingSdkCreateTypes(): readonly string[] {
  return [...NAME_ADOPTING_SDK_CREATE_TYPES].sort();
}
