import { stringifyValue } from '../../../utils/stringify.js';

/** Keep free of SDK imports: the diff analyzer imports this, and providers load lazily. */

/**
 * Order matters: FilterPolicy before FilterPolicyScope, so a cleared policy is gone before the
 * scope returns to default.
 */
export const MUTABLE_ATTRIBUTES = [
  'RawMessageDelivery',
  'FilterPolicy',
  'FilterPolicyScope',
  'RedrivePolicy',
  'DeliveryPolicy',
  'ReplayPolicy',
  'SubscriptionRoleArn',
] as const;

const RESET_VALUES = {
  RawMessageDelivery: 'false',
  FilterPolicy: '',
  FilterPolicyScope: 'MessageAttributes',
  RedrivePolicy: '',
  DeliveryPolicy: '',
  ReplayPolicy: '{}',
} as const satisfies Partial<Record<MutableAttribute, string>>;

const CLEARED_BY_OMISSION: ReadonlySet<string> = new Set(['RedrivePolicy', 'DeliveryPolicy']);

/**
 * SNS clears RedrivePolicy only when the value is omitted (refuses '' and '{}'); DeliveryPolicy
 * likewise. FilterPolicy '' does clear.
 */
export function wireAttributeValue(name: string, value: string): string | undefined {
  return CLEARED_BY_OMISSION.has(name) && value === '' ? undefined : value;
}

type MutableAttribute = (typeof MUTABLE_ATTRIBUTES)[number];
type UnresettableAttribute = Exclude<MutableAttribute, keyof typeof RESET_VALUES>;

const UNRESETTABLE_REASONS: Readonly<Record<UnresettableAttribute, SubscriptionReplaceReason>> = {
  SubscriptionRoleArn: 'SubscriptionRoleArn removed, which SNS cannot reset',
};

export function toAttributeValue(key: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    key === 'FilterPolicy' ||
    key === 'RedrivePolicy' ||
    key === 'DeliveryPolicy' ||
    key === 'ReplayPolicy'
  ) {
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  return stringifyValue(value);
}

function resetValueOf(name: string): string | undefined {
  return Object.hasOwn(RESET_VALUES, name)
    ? RESET_VALUES[name as keyof typeof RESET_VALUES]
    : undefined;
}

// An absent value equals the attribute's default: AWS omits RawMessageDelivery on an email
// subscription, where setting it is refused.
function sameAttributeValue(name: string, desired: string, current: string | undefined): boolean {
  if (current === undefined) return desired === resetValueOf(name);
  if (desired === current) return true;
  try {
    return JSON.stringify(JSON.parse(desired)) === JSON.stringify(JSON.parse(current));
  } catch {
    return false;
  }
}

function holdsNoFilterPolicy(current: Readonly<Record<string, string | undefined>>): boolean {
  return current['FilterPolicy'] === undefined || current['FilterPolicy'] === '';
}

export type SubscriptionReplaceReason =
  | 'FilterPolicy and FilterPolicyScope change together'
  | 'SubscriptionRoleArn removed, which SNS cannot reset';

export type SubscriptionAttributePlan =
  | { kind: 'in-place'; calls: Array<[string, string]> }
  | { kind: 'replace'; reason: SubscriptionReplaceReason };

/**
 * On a confirmed subscription holding a policy, never split a new FilterPolicy and a scope change
 * into two calls. SNS keeps but hides the scope with no policy.
 */
export function planSubscriptionAttributes(
  current: Readonly<Record<string, string | undefined>>,
  properties: Readonly<Record<string, unknown>>,
  options: { readonly pendingConfirmation?: boolean } = {}
): SubscriptionAttributePlan {
  const calls: Array<[string, string]> = [];
  const desiredPolicy = toAttributeValue('FilterPolicy', properties['FilterPolicy']);
  const hiddenScopeReset =
    desiredPolicy !== undefined &&
    desiredPolicy !== '' &&
    holdsNoFilterPolicy(current) &&
    (toAttributeValue('FilterPolicyScope', properties['FilterPolicyScope']) ??
      RESET_VALUES.FilterPolicyScope) === RESET_VALUES.FilterPolicyScope;
  for (const name of MUTABLE_ATTRIBUTES) {
    if (name === 'FilterPolicyScope' && hiddenScopeReset) continue;
    const desired = toAttributeValue(name, properties[name]);
    const now = current[name];
    if (desired !== undefined) {
      if (!sameAttributeValue(name, desired, now)) calls.push([name, desired]);
      continue;
    }
    if (now === undefined || now === '') continue;
    const reset = resetValueOf(name);
    if (reset === undefined) {
      return { kind: 'replace', reason: UNRESETTABLE_REASONS[name as UnresettableAttribute] };
    }
    if (now !== reset) calls.push([name, reset]);
  }
  const policy = calls.find(([name]) => name === 'FilterPolicy');
  if (
    policy !== undefined &&
    policy[1] !== '' &&
    calls.some(([name]) => name === 'FilterPolicyScope')
  ) {
    if (options.pendingConfirmation !== true) {
      return { kind: 'replace', reason: 'FilterPolicy and FilterPolicyScope change together' };
    }
    return { kind: 'in-place', calls: clearPolicyAroundScope(calls, policy[1], current) };
  }
  if (hiddenScopeReset) calls.unshift(['FilterPolicyScope', RESET_VALUES.FilterPolicyScope]);
  return { kind: 'in-place', calls };
}

function clearPolicyAroundScope(
  calls: ReadonlyArray<[string, string]>,
  policy: string,
  current: Readonly<Record<string, string | undefined>>
): Array<[string, string]> {
  const ordered: Array<[string, string]> = [];
  for (const call of calls) {
    if (call[0] === 'FilterPolicy') {
      if (!holdsNoFilterPolicy(current)) ordered.push(['FilterPolicy', RESET_VALUES.FilterPolicy]);
      continue;
    }
    ordered.push(call);
    if (call[0] === 'FilterPolicyScope') ordered.push(['FilterPolicy', policy]);
  }
  return ordered;
}

export function recordedSubscriptionAttributes(
  recorded: Readonly<Record<string, unknown>>
): Record<string, string | undefined> {
  const attributes: Record<string, string | undefined> = {};
  for (const name of MUTABLE_ATTRIBUTES) {
    attributes[name] = toAttributeValue(name, recorded[name]);
  }
  return attributes;
}
