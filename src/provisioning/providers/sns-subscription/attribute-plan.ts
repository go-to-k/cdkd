import { stringifyValue } from '../../../utils/stringify.js';

/**
 * The attribute half of an `AWS::SNS::Subscription` update: which
 * `SetSubscriptionAttributes` calls bring a subscription's attributes to the
 * template, or why the change must re-create the subscription instead.
 *
 * A LEAF with no SDK import, shared by the provider's `update()` (planned
 * against the attributes AWS holds) and the diff (planned against the state
 * record, go-to-k/cdkd#6509), so `cdkd diff` reports the replacement the deploy
 * makes. The analyzer imports this module, never the provider: providers load
 * lazily (#4521).
 */

/**
 * The attributes `SetSubscriptionAttributes` changes in place (go-to-k/cdkd#4853),
 * in the order an update applies them: `FilterPolicy` before
 * `FilterPolicyScope`, so a cleared policy is gone before its scope returns to
 * the default (the one exception, a scope SNS hides, goes first: see
 * {@link planSubscriptionAttributes}). `TopicArn` / `Protocol` / `Endpoint` are
 * create-only.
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

/**
 * The value that clears an attribute dropped from the template, for the ones
 * where AWS documents one or a measurement found one. An attribute missing here
 * (`SubscriptionRoleArn`) is removed by re-creating the subscription without
 * it, as before go-to-k/cdkd#4853. `RedrivePolicy`'s and `DeliveryPolicy`'s
 * `''` are the plan's sentinel only: {@link wireAttributeValue} sends them as an
 * omitted value. `ReplayPolicy: '{}'` is what CloudFormation's removal sends
 * (CloudTrail of a real CloudFormation A/B on an sqs subscription to an
 * archive-enabled FIFO topic, go-to-k/cdkd#7538): SNS accepts it, the
 * subscription keeps its ARN, and `GetSubscriptionAttributes` no longer lists
 * a `ReplayPolicy`.
 */
const RESET_VALUES = {
  RawMessageDelivery: 'false',
  FilterPolicy: '',
  FilterPolicyScope: 'MessageAttributes',
  RedrivePolicy: '',
  DeliveryPolicy: '',
  ReplayPolicy: '{}',
} as const satisfies Partial<Record<MutableAttribute, string>>;

/** The attributes {@link wireAttributeValue} clears by omitting the value. */
const CLEARED_BY_OMISSION: ReadonlySet<string> = new Set(['RedrivePolicy', 'DeliveryPolicy']);

/**
 * The `AttributeValue` that `SetSubscriptionAttributes` sends for a planned
 * call. SNS clears a `RedrivePolicy` only when the value is OMITTED: it refuses
 * `''` ("missing required value") and `'{}'` ("Missing deadLetterTargetArn
 * attribute"), measured on real AWS (go-to-k/cdkd#6835). A `DeliveryPolicy`
 * is cleared in place the same way, as CloudFormation's removal does
 * (measured on an sqs subscription, go-to-k/cdkd#7538). `FilterPolicy: ''`
 * does clear, so it is sent as planned.
 */
export function wireAttributeValue(name: string, value: string): string | undefined {
  return CLEARED_BY_OMISSION.has(name) && value === '' ? undefined : value;
}

type MutableAttribute = (typeof MUTABLE_ATTRIBUTES)[number];
/** The attributes with no reset: removing one re-creates the subscription. */
type UnresettableAttribute = Exclude<MutableAttribute, keyof typeof RESET_VALUES>;

const UNRESETTABLE_REASONS: Readonly<Record<UnresettableAttribute, SubscriptionReplaceReason>> = {
  SubscriptionRoleArn: 'SubscriptionRoleArn removed, which SNS cannot reset',
};

/**
 * A template value in the string form `Subscribe` / `SetSubscriptionAttributes`
 * take: policies as JSON, a boolean as `"true"` / `"false"`. `undefined` for an
 * absent value.
 */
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

/**
 * Does AWS already hold `desired` for attribute `name`? A JSON policy compares
 * parsed, and an absent value equals the attribute's default (AWS omits
 * `RawMessageDelivery` on an email subscription, where setting it is refused).
 */
function resetValueOf(name: string): string | undefined {
  return Object.hasOwn(RESET_VALUES, name)
    ? RESET_VALUES[name as keyof typeof RESET_VALUES]
    : undefined;
}

function sameAttributeValue(name: string, desired: string, current: string | undefined): boolean {
  if (current === undefined) return desired === resetValueOf(name);
  if (desired === current) return true;
  try {
    return JSON.stringify(JSON.parse(desired)) === JSON.stringify(JSON.parse(current));
  } catch {
    return false;
  }
}

/** Is no `FilterPolicy` held? AWS omits the attribute; a cleared one reads `''`. */
function holdsNoFilterPolicy(current: Readonly<Record<string, string | undefined>>): boolean {
  return current['FilterPolicy'] === undefined || current['FilterPolicy'] === '';
}

/** Why an attribute change re-creates the subscription; fixed wording, shown by `cdkd diff`. */
export type SubscriptionReplaceReason =
  | 'FilterPolicy and FilterPolicyScope change together'
  | 'SubscriptionRoleArn removed, which SNS cannot reset';

export type SubscriptionAttributePlan =
  | { kind: 'in-place'; calls: Array<[string, string]> }
  | { kind: 'replace'; reason: SubscriptionReplaceReason };

/**
 * The `SetSubscriptionAttributes` calls that bring `current` to `properties`,
 * in order, or the reason the change must re-create the subscription:
 *
 * - an attribute dropped from the template with no reset in `RESET_VALUES`;
 * - a new (non-empty) `FilterPolicy` and a `FilterPolicyScope` change in one
 *   plan, whether the template declares the scope or dropped it: `Subscribe`
 *   applies them together, two calls would apply one at a time against the
 *   other's old value. Either order has that gap (a scope set first is refused
 *   against the old policy's shape). An EMPTY policy is exempt: cleared first,
 *   the subscription filters nothing between the calls. A scope the template
 *   DECLARES is still sent onto a subscription left with no policy (only raw
 *   CloudFormation spells that; CDK pairs a scope with a policy).
 *
 * SNS keeps a subscription's scope while it holds no policy, but
 * `GetSubscriptionAttributes` stops listing it, and the next policy is applied
 * under it (go-to-k/cdkd#7677, measured on real AWS). So a dropped scope is
 * reset even when the same plan clears the policy (SNS accepts a scope on a
 * subscription with no policy), and a policy added to a subscription holding
 * none, wanting the default scope, sends `FilterPolicyScope:
 * MessageAttributes` FIRST: the hidden scope cannot be read, and with no
 * policy held the scope filters nothing until the policy lands, so this stays
 * in place. That also repairs a subscription an earlier cdkd left with a
 * hidden `MessageBody` scope.
 *
 * `current` holds attribute strings as `GetSubscriptionAttributes` returns
 * them; an absent key is the attribute's default.
 *
 * `pendingConfirmation` (go-to-k/cdkd#7715): the subscription is still
 * `PendingConfirmation`, so it cannot be re-created (SNS refuses to unsubscribe
 * it, and refuses the same endpoint subscribed again with different
 * attributes) and it receives no messages. A new policy with a scope change
 * then stays in place in three calls: clear the held policy, set the scope,
 * set the policy (SNS refuses a nested policy under the `MessageAttributes`
 * scope, so neither two-call order is safe). The filter gap between them
 * filters nothing, as nothing is delivered. Measured on real AWS.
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
    // Dropped from the template: clear what AWS still holds.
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

/**
 * A pending subscription's policy-and-scope change as three calls
 * (go-to-k/cdkd#7715): the held policy is cleared where the plan set the new
 * one (skipped when none is held), and the new policy is set right after the
 * scope. `calls` lists `FilterPolicy` before `FilterPolicyScope`
 * ({@link MUTABLE_ATTRIBUTES}' order).
 */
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

/**
 * The state record's `properties` in the attribute form
 * {@link planSubscriptionAttributes} reads as `current`: the diff's stand-in
 * for the `GetSubscriptionAttributes` readback the deploy plans against.
 */
export function recordedSubscriptionAttributes(
  recorded: Readonly<Record<string, unknown>>
): Record<string, string | undefined> {
  const attributes: Record<string, string | undefined> = {};
  for (const name of MUTABLE_ATTRIBUTES) {
    attributes[name] = toAttributeValue(name, recorded[name]);
  }
  return attributes;
}
