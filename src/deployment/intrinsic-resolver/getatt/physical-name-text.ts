import type { ResourceState } from '../../../types/state.js';
import { SECRET_PHYSICAL_ID_TYPES } from '../../../provisioning/secret-physical-id.js';
import {
  MIN_NEEDLE_LENGTH,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../secret-redaction.js';
import { maskedSourceAt } from '../../secret-redaction/masked-sources/records.js';
import { derivedSecretTextOf } from '../../secret-redaction/consumed-references.js';

const ARN_FRAME = /^arn:[^:]*:[^:]*:[^:]*:[^:]*:/;

/** Exact: a rotated name can be part of the old one. Services may store a name in lower case. */
export function namesResource(physicalId: unknown, name: string): boolean {
  if (typeof physicalId !== 'string' || name === '') return false;
  const names = [physicalId];
  if (physicalId.startsWith('https://')) names.push(physicalId.split('/').at(-1)!);
  if (physicalId.startsWith('arn:')) {
    const resource = physicalId.replace(ARN_FRAME, '');
    names.push(resource, resource.replace(/^[^:/]*[:/]/, ''));
  }
  return names.some((held) => held === name || held === name.toLowerCase());
}

/**
 * Whether `value` is the producer's physical name, or an ARN or URL that ends in it: an identifier
 * is public, also one built from a secret. Text of any other secret beside it is not.
 */
export function isPhysicalNameText(
  value: unknown,
  resource: Pick<ResourceState, 'physicalId' | 'resourceType'> | undefined,
  secrets: RecordedSecretValues | undefined
): boolean {
  const physicalId: unknown = resource?.physicalId;
  if (typeof value !== 'string' || typeof physicalId !== 'string') return false;
  if (SECRET_PHYSICAL_ID_TYPES.has(resource!.resourceType)) return false;
  if (namesResource(physicalId, value)) return true;
  if (!/^(arn:|https?:\/\/)/.test(value)) return false;
  const name = value.split(/[:/]/).at(-1)!;
  if (!namesResource(physicalId, name)) return false;
  const [text, id] = [value.toLowerCase(), physicalId.toLowerCase()];
  const known = secrets === undefined ? [] : [...secrets.keys(), ...derivedSecretTextOf(secrets)];
  return !known.some((secret) => {
    const held = secret.toLowerCase();
    return secret.length >= MIN_NEEDLE_LENGTH && text.includes(held) && !id.includes(held);
  });
}

/**
 * The ARN of a queue does not hold its physical id, a URL, but shows the same public name. A value
 * scan masks it, and a nested stack that runs again would then give its parent the mask.
 */
export function withNameTextsShown(
  scrubbed: ResourceState,
  raw: ResourceState,
  secrets: RecordedSecretValues
): ResourceState {
  if (scrubbed.attributes === raw.attributes) return scrubbed;
  const masked = scrubbed.attributes ?? {};
  const shown = Object.entries(raw.attributes ?? {}).filter(
    ([name, value]) =>
      Object.hasOwn(masked, name) &&
      masked[name] === SECRET_MASK &&
      typeof value === 'string' &&
      /^(arn:|https?:)/.test(value) &&
      isPhysicalNameText(value, raw, secrets)
  );
  return shown.length === 0
    ? scrubbed
    : { ...scrubbed, attributes: { ...scrubbed.attributes, ...Object.fromEntries(shown) } };
}

/** The attributes that hold the last part of the physical id: the name the resource was given. */
const NAME_ATTRIBUTES: Readonly<Record<string, string>> = {
  'AWS::SNS::Topic': 'TopicName',
  'AWS::SQS::Queue': 'QueueName',
  'AWS::StepFunctions::Activity': 'Name',
  'AWS::StepFunctions::StateMachine': 'Name',
};

/**
 * What a masked name attribute holds, read from the physical id beside it. Only where the mask
 * hides a piece of a reference: readers of a `NoEcho` value record a mask of their own.
 */
export function nameFromPhysicalId(
  resource: ResourceState,
  attributeName: string
): string | undefined {
  const { physicalId, resourceType }: { physicalId: unknown; resourceType: string } = resource;
  if (typeof physicalId !== 'string' || !/^(arn:|https:\/\/)/.test(physicalId)) return undefined;
  if (
    !Object.hasOwn(NAME_ATTRIBUTES, resourceType) ||
    NAME_ATTRIBUTES[resourceType] !== attributeName ||
    maskedSourceAt(resource, ['attributes', attributeName]) === undefined
  ) {
    return undefined;
  }
  return physicalId.split(/[:/]/).at(-1) || undefined;
}
