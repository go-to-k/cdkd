import { getLogger } from '../../../utils/logger.js';
import { stringifyValue } from '../../../utils/stringify.js';
import { maskDeep, type MaskerFn } from '../../masked-retry-logger.js';
import type { SecretMasker } from '../../../types/resource.js';

/**
 * SNS refuses '' for MaximumMessageSize, so a removal resets to 256 KiB; a fresh topic reports no
 * value.
 */
export const SNS_MAXIMUM_MESSAGE_SIZE_DEFAULT = '262144';

/**
 * SNS refuses '' for these and reads an unset one back as ''; a removal resets to the default and
 * drift folds it to ''.
 */
export const SNS_TRACING_CONFIG_DEFAULT = 'PassThrough';
export const SNS_SIGNATURE_VERSION_DEFAULT = '1';
export const SNS_TOPIC_DRIFT_DEFAULT_FOLDS: ReadonlyArray<readonly [string, string]> = [
  ['TracingConfig', SNS_TRACING_CONFIG_DEFAULT],
  ['SignatureVersion', SNS_SIGNATURE_VERSION_DEFAULT],
];

export function snsTopicAttributes(topicArn: string): Record<string, unknown> {
  return { TopicArn: topicArn, TopicName: topicArn.split(':').pop() };
}

const SNS_SUBSCRIPTION_ATTRIBUTE_KEYS = [
  'RawMessageDelivery',
  'FilterPolicy',
  'FilterPolicyScope',
  'RedrivePolicy',
  'DeliveryPolicy',
  'ReplayPolicy',
  'SubscriptionRoleArn',
] as const;

export function buildSubscriptionAttributes(sub: Record<string, unknown>): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const key of SNS_SUBSCRIPTION_ATTRIBUTE_KEYS) {
    const value = sub[key];
    if (value === undefined || value === null) continue;
    attributes[key] = typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  return attributes;
}

// AWS attribute prefixes are PascalCase and differ from template spellings: 'http/s' and 'https'
// map to HTTP; no HTTPS prefix exists.
const SNS_DELIVERY_STATUS_PROTOCOLS = ['Application', 'Firehose', 'HTTP', 'Lambda', 'SQS'] as const;

type SnsDeliveryStatusProtocol = (typeof SNS_DELIVERY_STATUS_PROTOCOLS)[number];

const SNS_DELIVERY_STATUS_PROTOCOL_SPELLINGS = [
  'application',
  'firehose',
  'http/s',
  'lambda',
  'sqs',
] as const;

const SNS_DELIVERY_STATUS_ATTRIBUTE_SUFFIXES = [
  'SuccessFeedbackRoleArn',
  'SuccessFeedbackSampleRate',
  'FailureFeedbackRoleArn',
] as const;

/**
 * 'warn' is for desired sides not from a template (update, state replay): throwing would make a
 * bad state record permanently unreplayable.
 */
export function buildDeliveryStatusAttributeMap(
  logging: unknown,
  logicalId: string,
  onMalformed: 'throw' | 'warn' | 'skip',
  maskSecrets: SecretMasker = (text) => text
): Map<string, string> {
  const map = new Map<string, string>();
  if (logging == null) return map;
  // Mask both each raw leaf and the finished message: the masker ignores substring needles under 4
  // characters.
  const warn = (message: string): void => {
    getLogger().child('SNSTopicProvider').warn(maskSecrets(message));
  };
  // Mask leaves before JSON.stringify: escaping hides a secret from a mask applied to the finished
  // line.
  const maskLeaf = (value: unknown): unknown => maskDeep(value, maskSecrets);
  const seenProtocols = new Set<SnsDeliveryStatusProtocol>();
  if (!Array.isArray(logging)) {
    if (onMalformed === 'throw') {
      throw new Error(
        `SNS topic ${logicalId}: DeliveryStatusLogging must be an array of ` +
          `{Protocol, ...} objects, got ${JSON.stringify(maskLeaf(logging))}`
      );
    }
    if (onMalformed === 'warn') {
      warn(
        `SNS topic ${logicalId}: DeliveryStatusLogging must be an array of ` +
          `{Protocol, ...} objects, got ${JSON.stringify(maskLeaf(logging))} — treating it ` +
          `as empty, so no delivery-status attribute is applied (on an update, any ` +
          `previously set one is reset). The desired properties can come from a cdkd ` +
          `state record (rollback replay / drift --revert), so this does not fail the ` +
          `operation; fix the template (or the state record on a replay) to clear ` +
          `this warning.`
      );
    }
    return map;
  }
  for (const entry of logging) {
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
      if (onMalformed === 'throw') {
        throw new Error(
          `SNS topic ${logicalId}: DeliveryStatusLogging entries must be ` +
            `{Protocol, ...} objects, got ${JSON.stringify(maskLeaf(entry))}`
        );
      }
      if (onMalformed === 'warn') {
        warn(
          `SNS topic ${logicalId}: skipping DeliveryStatusLogging entry ` +
            `${JSON.stringify(maskLeaf(entry))} — entries must be {Protocol, ...} objects. ` +
            `Attributes previously set for the skipped entry's protocol are reset, ` +
            `as if the entry had been removed.`
        );
      }
      continue;
    }
    const config = entry as Record<string, unknown>;
    let protocol: SnsDeliveryStatusProtocol;
    if (onMalformed === 'throw') {
      protocol = normalizeDeliveryStatusProtocolOrThrow(config['Protocol'], logicalId, maskLeaf);
    } else {
      const normalized = normalizeDeliveryStatusProtocol(config['Protocol']);
      if (normalized === undefined) {
        if (onMalformed === 'warn') {
          warn(
            `SNS topic ${logicalId}: skipping DeliveryStatusLogging entry with ` +
              `unsupported protocol ${JSON.stringify(maskLeaf(config['Protocol']))}. Expected ` +
              `one of ${SNS_DELIVERY_STATUS_PROTOCOL_SPELLINGS.join(', ')} ` +
              `(case-insensitive). Attributes previously set for the skipped ` +
              `entry's protocol are reset, as if the entry had been removed.`
          );
        }
        continue;
      }
      protocol = normalized;
    }
    if (onMalformed !== 'skip' && seenProtocols.has(protocol)) {
      warn(
        `SNS topic ${logicalId}: DeliveryStatusLogging declares more than one entry ` +
          `for the "${protocol}" attribute prefix (${JSON.stringify(maskLeaf(config['Protocol']))} ` +
          `canonicalizes to it). AWS has one attribute set per prefix, so these are ` +
          `merged per field — a later entry overwrites only the sub-fields it ` +
          `declares, and a field it omits keeps the earlier entry's value. ` +
          `Declare a single entry per protocol.`
      );
    }
    seenProtocols.add(protocol);
    for (const suffix of SNS_DELIVERY_STATUS_ATTRIBUTE_SUFFIXES) {
      const value = config[suffix];
      if (value == null) continue;
      map.set(`${protocol}${suffix}`, stringifyValue(value));
    }
  }
  return map;
}

/** Removal reset: AWS rejects '' for the sample rate (needs '0'); RoleArns clear with ''. */
export function deliveryStatusRemovalResetValue(attributeName: string): string {
  return attributeName.endsWith('SuccessFeedbackSampleRate') ? '0' : '';
}

export function normalizeDeliveryStatusProtocol(
  input: unknown
): SnsDeliveryStatusProtocol | undefined {
  if (typeof input !== 'string') return undefined;
  const lower = input.toLowerCase();
  switch (lower) {
    case 'application':
      return 'Application';
    case 'firehose':
      return 'Firehose';
    case 'http/s':
    case 'http':
    case 'https':
      return 'HTTP';
    case 'lambda':
      return 'Lambda';
    case 'sqs':
      return 'SQS';
    default:
      return undefined;
  }
}

function normalizeDeliveryStatusProtocolOrThrow(
  input: unknown,
  logicalId: string,
  maskValue: (value: unknown) => unknown = (value) => value
): SnsDeliveryStatusProtocol {
  const normalized = normalizeDeliveryStatusProtocol(input);
  if (normalized === undefined) {
    throw new Error(
      `SNS topic ${logicalId}: unsupported DeliveryStatusLogging protocol ${JSON.stringify(
        maskValue(input)
      )}. Expected one of ${SNS_DELIVERY_STATUS_PROTOCOL_SPELLINGS.join(', ')} (case-insensitive).`
    );
  }
  return normalized;
}

export function stateProtocolCaseMap(
  stateLogging: unknown
): Map<SnsDeliveryStatusProtocol, string> {
  const map = new Map<SnsDeliveryStatusProtocol, string>();
  if (!Array.isArray(stateLogging)) return map;
  for (const entry of stateLogging) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = (entry as Record<string, unknown>)['Protocol'];
    if (typeof raw !== 'string') continue;
    const normalized = normalizeDeliveryStatusProtocol(raw);
    if (!normalized) continue;
    if (!map.has(normalized)) map.set(normalized, raw);
  }
  return map;
}

export function mapDeliveryStatusLogging(
  attrs: Record<string, string>,
  stateCaseMap: Map<SnsDeliveryStatusProtocol, string> = new Map()
): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const protocol of SNS_DELIVERY_STATUS_PROTOCOLS) {
    const success = attrs[`${protocol}SuccessFeedbackRoleArn`];
    const sample = attrs[`${protocol}SuccessFeedbackSampleRate`];
    const failure = attrs[`${protocol}FailureFeedbackRoleArn`];
    if (success === undefined && sample === undefined && failure === undefined) continue;
    const entry: Record<string, unknown> = {
      Protocol: stateCaseMap.get(protocol) ?? protocol,
    };
    if (success !== undefined) entry['SuccessFeedbackRoleArn'] = success;
    if (sample !== undefined) entry['SuccessFeedbackSampleRate'] = sample;
    if (failure !== undefined) entry['FailureFeedbackRoleArn'] = failure;
    result.push(entry);
  }
  return result;
}

export function refuseMalformedInlineSubscription(
  sub: Record<string, unknown>,
  logicalId: string,
  mask: MaskerFn
): { protocol: string; endpoint: string } {
  const protocol = sub['Protocol'];
  const endpoint = sub['Endpoint'];
  if (typeof protocol !== 'string' || typeof endpoint !== 'string') {
    throw new Error(
      `SNS topic ${logicalId}: inline Subscription entry requires string Protocol and ` +
        `Endpoint, got ${JSON.stringify(maskDeep(sub, mask))}`
    );
  }
  return { protocol, endpoint };
}
