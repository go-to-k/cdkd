import {
  HELD_BEFORE_SUFFIX,
  STICKINESS_SENT_PATH,
  isUsableAttemptedName,
  unsettledItemsOf,
  unsettledItemsTopKey,
  unsettledPropertiesOf,
} from '../../state/unsettled-properties.js';
import type { UpdateContext } from '../../types/resource.js';
import type { ClassicElbAttachments } from './elb-classic-pre-write.js';

export const CLASSIC_ELB_RESOURCE_TYPE = 'AWS::ElasticLoadBalancing::LoadBalancer';

const POLICY_LIST_KEYS = ['Policies', 'LBCookieStickinessPolicy', 'AppCookieStickinessPolicy'];

/**
 * `unsettledItems` paths naming the policies the load balancer held before a failed update wrote
 * that no record owned, one per key: a record keeps a path's items only while its key is unsettled.
 */
export const CLASSIC_ELB_HELD_BEFORE_PATHS: readonly string[] = POLICY_LIST_KEYS.map(
  (key) => key + HELD_BEFORE_SUFFIX
);
export const CLASSIC_ELB_HELD_BEFORE_PATH = 'Policies.heldBefore';

type Bag = Record<string, unknown>;

export function isObject(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function policyName(policy: unknown): string | undefined {
  if (!isObject(policy)) return undefined;
  const name = policy['PolicyName'];
  return typeof name === 'string' && name !== '' ? name : undefined;
}

/** The policies `bags` define; a listener attaching one owns only the attachment, as in CloudFormation. */
export function definedPolicyNames(bags: readonly Bag[]): Set<string> {
  const out = new Set<string>();
  for (const bag of bags) {
    for (const key of POLICY_LIST_KEYS) {
      for (const entry of arrayOf(bag[key])) {
        const name = policyName(entry);
        if (name !== undefined) out.add(name);
      }
    }
  }
  return out;
}

/** The policies a pre-write read of the load balancer holds that no `owners` bag defines. */
export function heldBeforeNames(model: Bag | undefined, owners: readonly Bag[]): string[] {
  const defined = definedPolicyNames(owners);
  const out = new Set<string>();
  for (const key of POLICY_LIST_KEYS) {
    for (const entry of arrayOf(model?.[key])) {
      const name = policyName(entry);
      if (name === undefined || defined.has(name)) continue;
      if (isUsableAttemptedName(name)) out.add(name);
    }
  }
  return [...out].sort();
}

/**
 * A converged previous side read from AWS lists every policy the load balancer holds; one held
 * before the failed update and owned by no record is not cdkd's, so it leaves that side.
 */
export function withoutHeldBefore(
  resourceType: string,
  previous: Bag,
  substituted: ReadonlySet<string>,
  items: ReadonlyMap<string, ReadonlySet<string>> | undefined
): Bag {
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE) return previous;
  let out = previous;
  for (const key of POLICY_LIST_KEYS) {
    // Each key's own evidence: a rollback joins records whose keys settled at different updates.
    const held = items?.get(key + HELD_BEFORE_SUFFIX);
    if (held === undefined || held.size === 0) continue;
    if (!substituted.has(key) || !Array.isArray(previous[key])) continue;
    const list = previous[key] as unknown[];
    const kept = list.filter((entry) => !held.has(policyName(entry) ?? ''));
    if (kept.length !== list.length) out = { ...out, [key]: kept };
  }
  return out;
}

/**
 * A read model less what a converging update keeps: each key's own held-before names, except one
 * `bags` (the template, the record) define, which is cdkd's to confirm.
 */
export function withoutKeptHeldBefore(
  resourceType: string,
  live: Bag,
  items: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  bags: readonly Bag[],
  keys: ReadonlySet<string> = new Set(POLICY_LIST_KEYS),
  confirmingWith?: ReadonlySet<string>
): Bag {
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE || items === undefined) return live;
  const named = definedPolicyNames(bags);
  const kept = new Map(
    [...items].map(([path, set]) => [path, new Set([...set].filter((n) => !named.has(n)))])
  );
  // Confirming Policies reads stickiness policies from their own keys; a settled key's copy was dropped.
  const policies = kept.get(CLASSIC_ELB_HELD_BEFORE_PATH);
  if (confirmingWith !== undefined && policies !== undefined) {
    for (const key of Object.keys(STICKINESS_KEYS))
      if (!confirmingWith.has(key) && !kept.has(key + HELD_BEFORE_SUFFIX))
        kept.set(key + HELD_BEFORE_SUFFIX, policies);
  }
  return withoutHeldBefore(resourceType, live, keys, kept);
}

/**
 * An older record's held-before marks a rollback restores, less what the rolled-back update created:
 * defined by it and absent from ELB's read just before it wrote (no read proves none).
 */
export function withoutCreatedHeldBefore(
  resourceType: string,
  items: ReadonlyMap<string, ReadonlySet<string>>,
  forward: Bag | undefined,
  preWrite: ClassicElbAttachments | undefined
): ReadonlyMap<string, ReadonlySet<string>> {
  const held = preWrite?.policies;
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE || forward === undefined || held === undefined)
    return items;
  const created = [...definedPolicyNames([forward])].filter((name) => !held.has(name));
  return new Map(
    [...items].map(([path, names]) =>
      isHeldBeforePath(path)
        ? [path, new Set([...names].filter((n) => !created.includes(n)))]
        : [path, names]
    )
  );
}

/**
 * A failed update's held-before marks, given the record it failed from. A read after an earlier
 * failure cannot tell that failure's policies from out-of-band ones, so it only narrows the old marks.
 */
export function heldBeforeAfterFailure(
  record: unknown,
  marks: ReadonlyMap<string, ReadonlySet<string>> | undefined
): ReadonlyMap<string, ReadonlySet<string>> | undefined {
  if (marks === undefined) return marks;
  const unsettled = unsettledPropertiesOf(record);
  if (!POLICY_LIST_KEYS.some((key) => unsettled.has(key))) return marks;
  const items = unsettledItemsOf(record);
  // One read wrote the same names under every key, and the record kept only its unsettled keys'
  // copies: a settled key's names come from them, an unsettled key's only from its own.
  const kept = new Set(
    [...items].flatMap(([path, names]) => (isHeldBeforePath(path) ? [...names] : []))
  );
  const before = (path: string): ReadonlySet<string> =>
    unsettled.has(unsettledItemsTopKey(path)) ? (items.get(path) ?? new Set()) : kept;
  return new Map(
    [...marks].map(([path, names]) =>
      isHeldBeforePath(path)
        ? [path, new Set([...names].filter((n) => before(path).has(n)))]
        : [path, names]
    )
  );
}

/** The record with each held-before path a pre-write read marked replaced by that read. */
export function withLatestHeldBefore<R extends object>(
  record: R,
  marks: ReadonlyMap<string, ReadonlySet<string>> | undefined
): R {
  const items = (record as { unsettledItems?: unknown }).unsettledItems;
  const base = isObject(items) ? items : {};
  const next: Record<string, unknown> = { ...base };
  let changed = false;
  for (const path of CLASSIC_ELB_EVIDENCE_PATHS) {
    const names = marks?.get(path);
    if (names === undefined) continue;
    changed = true;
    delete next[path];
    if (names.size > 0) next[path] = [...names].sort();
  }
  if (!changed) return record;
  if (Object.keys(next).length > 0) return { ...record, unsettledItems: next };
  const { unsettledItems: _dropped, ...without } = record as R & { unsettledItems?: unknown };
  return without as R;
}

const STICKINESS_KEYS: Record<string, [attribute: string, type: string]> = {
  LBCookieStickinessPolicy: ['CookieExpirationPeriod', 'LBCookieStickinessPolicyType'],
  AppCookieStickinessPolicy: ['CookieName', 'AppCookieStickinessPolicyType'],
};

/**
 * `unsettledItems` path naming, as `<name>|<attribute>=<value>`, the stickiness policies updates
 * sent under `Policies` that their pre-write read did not hold, while a later read still shows them.
 */
export const CLASSIC_ELB_STICKINESS_SENT_PATH = STICKINESS_SENT_PATH;

/** Paths each pre-write read replaces rather than adds to. */
export const CLASSIC_ELB_EVIDENCE_PATHS: readonly string[] = [
  ...CLASSIC_ELB_HELD_BEFORE_PATHS,
  CLASSIC_ELB_STICKINESS_SENT_PATH,
];

const stickinessItem = (name: string, attribute: string, value: unknown): string =>
  `${name}|${attribute}=${value === undefined ? '' : String(value)}`;

function liveStickinessItems(model: Bag): Set<string> {
  const out = new Set<string>();
  for (const [key, [attribute]] of Object.entries(STICKINESS_KEYS)) {
    for (const entry of arrayOf(model[key])) {
      const name = policyName(entry);
      if (name !== undefined) out.add(stickinessItem(name, attribute, (entry as Bag)[attribute]));
    }
  }
  return out;
}

/**
 * Records a forward update's pre-write evidence: what it found held, and what it creates. Earlier
 * sent entries survive only while this read still shows them unchanged.
 */
export function markClassicElbEvidence(
  sink: {
    markAttempted?: ((path: string, items: readonly string[]) => void) | undefined;
    stickinessSentBefore?: ReadonlySet<string> | undefined;
  },
  held: Bag | undefined,
  owners: readonly Bag[],
  properties: Bag
): void {
  const { markAttempted } = sink;
  const sentBefore = sink.stickinessSentBefore ?? new Set<string>();
  for (const path of CLASSIC_ELB_HELD_BEFORE_PATHS)
    markAttempted?.(path, heldBeforeNames(held, owners));
  if (held === undefined) return;
  const present = definedPolicyNames([held]);
  const shown = liveStickinessItems(held);
  const sent = new Set([...sentBefore].filter((item) => shown.has(item)));
  for (const policy of arrayOf(properties['Policies'])) {
    const name = policyName(policy);
    if (name === undefined || present.has(name) || !isUsableAttemptedName(name)) continue;
    const kind = Object.values(STICKINESS_KEYS).find(
      ([, type]) => type === (policy as Bag)['PolicyType']
    );
    if (kind === undefined) continue;
    const attribute = arrayOf((policy as Bag)['Attributes']).find(
      (a) => isObject(a) && a['Name'] === kind[0]
    ) as Bag | undefined;
    sent.add(stickinessItem(name, kind[0], attribute?.['Value']));
  }
  markAttempted?.(CLASSIC_ELB_STICKINESS_SENT_PATH, [...sent]);
}

/**
 * A settled `Policies` plus the stickiness policies a failed update sent there that the read lists
 * only under their own keys: Cloud Control never reads one back under `Policies`.
 */
export function withStickinessReadUnderPolicies(
  resourceType: string,
  settled: Bag,
  live: Bag,
  items: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  desired: Bag | undefined,
  substituted: ReadonlySet<string>
): Bag {
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE || !substituted.has('Policies')) return settled;
  const sent = items?.get(CLASSIC_ELB_STICKINESS_SENT_PATH);
  if (sent === undefined) return settled;
  // A listener's attachment is no definition: the read lists one the failed update made.
  const skip = definedPolicyNames([settled, ...(desired !== undefined ? [desired] : [])]);
  const folded: Bag[] = [];
  for (const [key, [attribute, type]] of Object.entries(STICKINESS_KEYS)) {
    for (const entry of arrayOf(live[key])) {
      const name = policyName(entry);
      const value = (entry as Bag)[attribute];
      if (name === undefined || skip.has(name) || !sent.has(stickinessItem(name, attribute, value)))
        continue;
      skip.add(name);
      folded.push({
        PolicyName: name,
        PolicyType: type,
        Attributes: value === undefined ? [] : [{ Name: attribute, Value: String(value) }],
      });
    }
  }
  if (folded.length === 0) return settled;
  return { ...settled, Policies: [...arrayOf(settled['Policies']), ...folded] };
}

export function isReplacedEvidencePath(path: string): boolean {
  return CLASSIC_ELB_EVIDENCE_PATHS.includes(path);
}

export function isHeldBeforePath(path: string): boolean {
  return CLASSIC_ELB_HELD_BEFORE_PATHS.includes(path);
}

/** `drift --revert` restores the baseline, not the template, so a held-before policy is drift to it. */
export function withoutHeldBeforeItems(
  items: ReadonlyMap<string, ReadonlySet<string>>
): ReadonlyMap<string, ReadonlySet<string>> {
  if (!CLASSIC_ELB_HELD_BEFORE_PATHS.some((path) => items.has(path))) return items;
  return new Map([...items].filter(([path]) => !CLASSIC_ELB_HELD_BEFORE_PATHS.includes(path)));
}

/** Set when the previous `Policies` is AWS's read-back: the template-sourced sides naming what cdkd sent. */
export function classicElbRecordedPolicySides(
  context: UpdateContext | undefined
): Record<string, unknown>[] | undefined {
  if (context?.unsettledProperties?.has('Policies') === true) {
    return [context.unsettledRecordedValues, context.unsettledForwardValues]
      .filter((side) => side !== undefined)
      .map((side) => ({ ...side }));
  }
  return context?.desiredFromAwsReadback === true ? [] : undefined;
}
