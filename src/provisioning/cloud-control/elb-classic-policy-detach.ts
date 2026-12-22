import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { IdLogSink } from './id-log.js';
import type { UpdateLiveModel } from './update-live-read.js';
import { carriedLivePaths, markCarriedFromLive } from '../cc-nested-create-only-patch.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';

/**
 * ELB refuses deleting an attached policy and Cloud Control cannot detach (read model shows
 * InstancePorts []), so detach via ELB first.
 */
export const CLASSIC_ELB_RESOURCE_TYPE = 'AWS::ElasticLoadBalancing::LoadBalancer';

export interface ClassicElbAttachments {
  backend: Map<string, string[]>;
  listener: Map<string, string[]>;
  stickiness?: Set<string>;
  /** Each stickiness policy's definition, spelled as `spellingOf` spells a template entry. */
  stickinessDefinitions?: Map<string, string>;
}

const STICKINESS_TYPES = new Set(['LBCookieStickinessPolicyType', 'AppCookieStickinessPolicyType']);

export interface ClassicElbDetach {
  kind: 'backend' | 'listener';
  port: string;
  keep: string[];
  drop: string[];
}

type Bag = Record<string, unknown>;

export function isObject(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function portKey(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) return String(Number(value));
  return undefined;
}

export function policyName(policy: unknown): string | undefined {
  if (!isObject(policy)) return undefined;
  const name = policy['PolicyName'];
  return typeof name === 'string' && name !== '' ? name : undefined;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(canonical);
    return items.every((item) => isObject(item) && typeof item['Name'] === 'string')
      ? [...items].sort((a, b) =>
          String((a as Bag)['Name']).localeCompare(String((b as Bag)['Name']))
        )
      : items;
  }
  if (isObject(value)) {
    const out: Bag = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

function definitionOf(policy: Bag): string {
  return JSON.stringify(canonical({ t: policy['PolicyType'], a: policy['Attributes'] ?? [] }));
}

function declaredPolicies(properties: Bag): Map<string, Bag> {
  const out = new Map<string, Bag>();
  for (const policy of arrayOf(properties['Policies'])) {
    const name = policyName(policy);
    if (name !== undefined) out.set(name, policy as Bag);
  }
  return out;
}

export function managedNames(properties: Bag): Set<string> {
  const names = new Set<string>(declaredPolicies(properties).keys());
  for (const key of ['LBCookieStickinessPolicy', 'AppCookieStickinessPolicy']) {
    for (const policy of arrayOf(properties[key])) {
      const name = policyName(policy);
      if (name !== undefined) names.add(name);
    }
  }
  for (const listener of arrayOf(properties['Listeners'])) {
    if (!isObject(listener)) continue;
    for (const name of arrayOf(listener['PolicyNames'])) {
      if (typeof name === 'string' && name !== '') names.add(name);
    }
  }
  return names;
}

function addTo(map: Map<string, Set<string>>, port: string, name: string): void {
  let set = map.get(port);
  if (set === undefined) map.set(port, (set = new Set()));
  set.add(name);
}

export function listenerPolicyNames(desired: Bag): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const entry of arrayOf(desired['Listeners'])) {
    if (!isObject(entry)) continue;
    const key = portKey(entry['LoadBalancerPort']);
    if (key === undefined) continue;
    for (const name of arrayOf(entry['PolicyNames'])) {
      if (typeof name === 'string' && name !== '') addTo(out, key, name);
    }
  }
  return out;
}

export function desiredAttachments(desired: Bag): {
  backend: Map<string, Set<string>>;
  listener: Map<string, Set<string>>;
} {
  const backend = new Map<string, Set<string>>();
  const listener = new Map<string, Set<string>>();
  for (const [name, policy] of declaredPolicies(desired)) {
    for (const port of arrayOf(policy['InstancePorts'])) {
      const key = portKey(port);
      if (key !== undefined) addTo(backend, key, name);
    }
    for (const port of arrayOf(policy['LoadBalancerPorts'])) {
      const key = portKey(port);
      if (key !== undefined) addTo(listener, key, name);
    }
  }
  for (const entry of arrayOf(desired['Listeners'])) {
    if (!isObject(entry)) continue;
    const key = portKey(entry['LoadBalancerPort']);
    if (key === undefined) continue;
    for (const name of arrayOf(entry['PolicyNames'])) {
      if (typeof name === 'string' && name !== '') addTo(listener, key, name);
    }
  }
  return { backend, listener };
}

export const STICKINESS_ATTRIBUTE: Record<string, [key: string, type: string]> = {
  LBCookieStickinessPolicy: ['CookieExpirationPeriod', 'LBCookieStickinessPolicyType'],
  AppCookieStickinessPolicy: ['CookieName', 'AppCookieStickinessPolicyType'],
};

function attributeKey(attributes: unknown): string {
  return JSON.stringify(
    arrayOf(attributes)
      .filter(isObject)
      .map((a) => [String(a['Name']), String(a['Value'])])
      .sort((x, y) => (x[0]! < y[0]! ? -1 : x[0]! > y[0]! ? 1 : 0))
  );
}

/** What an entry spells: an SSL policy naming a reference is that reference, expanded or not. */
function spellingOf(policy: Bag): string {
  const type = String(policy['PolicyType']);
  if (type === 'SSLNegotiationPolicyType') {
    const reference = arrayOf(policy['Attributes']).find(
      (a) => isObject(a) && a['Name'] === REFERENCE
    ) as Bag | undefined;
    if (typeof reference?.['Value'] === 'string') return `${type}|ref:${reference['Value']}`;
  }
  return `${type}|${attributeKey(policy['Attributes'])}`;
}

/**
 * Whether the read model shows the template's `Policies`. Cloud Control reads every port list as
 * `[]`, a stickiness policy under its own key, a reference SSL policy expanded, and the ELB's
 * default SSL policy although no template names it. Ports are confirmed against ELB elsewhere.
 */
export function classicElbPoliciesShown(
  desired: Bag,
  live: Bag,
  tolerated: (name: string) => boolean = () => false,
  managed: ReadonlySet<string> = new Set()
): boolean {
  const want = new Map<string, string>();
  for (const [name, policy] of declaredPolicies(desired)) want.set(name, spellingOf(policy));
  const elsewhere = new Set<string>();
  for (const key of Object.keys(STICKINESS_ATTRIBUTE)) {
    for (const name of namesIn(desired[key])) elsewhere.add(name);
  }
  const held = new Map<string, string>();
  for (const entry of arrayOf(live['Policies'])) {
    const name = policyName(entry);
    if (name === undefined) continue;
    if (!want.has(name) && ((isDefaultSslPolicy(entry) && !managed.has(name)) || tolerated(name)))
      continue;
    held.set(name, spellingOf(entry as Bag));
  }
  for (const [key, [attribute, type]] of Object.entries(STICKINESS_ATTRIBUTE)) {
    for (const entry of arrayOf(live[key])) {
      const name = policyName(entry);
      if (name === undefined || elsewhere.has(name)) continue;
      if (!want.has(name) && tolerated(name)) continue;
      const value = (entry as Bag)[attribute];
      held.set(
        name,
        spellingOf({
          PolicyType: type,
          Attributes: value === undefined ? [] : [{ Name: attribute, Value: value }],
        })
      );
    }
  }
  return (
    held.size === want.size && [...want].every(([name, spelling]) => held.get(name) === spelling)
  );
}

/**
 * The names the previous sides manage; a read-back side also lists ELB's default SSL policy, which
 * no template names (its shape is indistinguishable from a template SSL policy named like its reference).
 */
export function previouslyManagedNames(
  previous: Bag | readonly Bag[],
  desired: Bag,
  readBack: boolean
): Set<string> {
  const declared = declaredPolicies(desired);
  const out = new Set<string>();
  for (const side of Array.isArray(previous) ? previous : [previous]) {
    if (!readBack) {
      for (const name of managedNames(side)) out.add(name);
      continue;
    }
    const defaults = new Set(
      [...declaredPolicies(side)]
        .filter(([name, entry]) => !declared.has(name) && isDefaultSslPolicy(entry))
        .map(([name]) => name)
    );
    for (const name of managedNames(side)) if (!defaults.has(name)) out.add(name);
  }
  return out;
}

/** What the previous side manages; a read-back side's default SSL policy only when `recorded` declares it. */
function previousManagedNames(
  previous: Bag,
  desired: Bag,
  recorded: readonly Bag[] | undefined
): Set<string> {
  if (recorded === undefined) return managedNames(previous);
  return new Set([
    ...previouslyManagedNames(previous, desired, true),
    ...recorded.flatMap((side) => [...managedNames(side)]),
  ]);
}

/**
 * Whether ELB attaches exactly the template's policies at each port. Names the template never
 * mentions (an HTTPS listener's default SSL policy) are left out of the comparison.
 */
export function holdsDesiredAttachments(
  desired: Bag,
  live: ClassicElbAttachments,
  previous: Bag | readonly Bag[] = {},
  previousReadBack = false,
  attachedPorts?: ReadonlyMap<string, ReadonlySet<string>>
): boolean {
  const want = desiredAttachments(desired);
  const managed = new Set<string>([
    ...previouslyManagedNames(previous, desired, previousReadBack),
    ...managedNames(desired),
    ...[...want.listener.values()].flatMap((names) => [...names]),
  ]);
  const same = (
    wanted: Map<string, Set<string>>,
    held: Map<string, string[]>,
    ports?: ReadonlyMap<string, ReadonlySet<string>>
  ): boolean =>
    [...new Set([...wanted.keys(), ...held.keys()])].every((port) => {
      const have = new Set(
        (held.get(port) ?? []).filter(
          (name) => managed.has(name) || (ports?.get(name)?.has(port) ?? false)
        )
      );
      const need = wanted.get(port) ?? new Set<string>();
      return have.size === need.size && [...need].every((name) => have.has(name));
    });
  return same(want.backend, live.backend) && same(want.listener, live.listener, attachedPorts);
}

/** What {@link holdsDesiredAttachments} confirmed for `desired`, as one comparable string. */
export function attachmentsFingerprint(desired: Bag): string {
  const { backend, listener } = desiredAttachments(desired);
  const flat = (map: Map<string, Set<string>>) =>
    [...map]
      .map(([port, names]) => [port, [...names].sort()] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([flat(backend), flat(listener), canonical(desired['Policies'] ?? [])]);
}

export function touchesPolicies(previous: Bag, desired: Bag): boolean {
  return ['Policies', 'Listeners', 'LBCookieStickinessPolicy', 'AppCookieStickinessPolicy'].some(
    (key) => !sameCanonical(previous[key], desired[key])
  );
}

function sameCanonical(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function changedPolicies(before: Map<string, Bag>, after: Map<string, Bag>): Set<string> {
  const changed = new Set<string>();
  for (const [name, policy] of after) {
    const old = before.get(name);
    if (old !== undefined && definitionOf(old) !== definitionOf(policy)) changed.add(name);
  }
  return changed;
}

/** Only a policy AWS holds as a failed update defined it is that update's, not an out-of-band twin. */
function unheldAsDefined(name: string, policy: Bag, live: ClassicElbAttachments): boolean {
  return live.stickinessDefinitions?.get(name) !== spellingOf(policy);
}

/** Stickiness names only a failed update's side declared that AWS holds with another definition. */
function sideOnlyTwins(
  previous: Bag,
  desired: Bag,
  live: ClassicElbAttachments,
  sides: readonly Bag[] | undefined
): Set<string> {
  const known = new Set([...managedNames(previous), ...managedNames(desired)]);
  const out = new Set<string>();
  for (const side of sides ?? []) {
    for (const [name, policy] of declaredPolicies(side)) {
      if (known.has(name) || !STICKINESS_TYPES.has(String(policy['PolicyType']))) continue;
      if (unheldAsDefined(name, policy, live)) out.add(name);
    }
  }
  return out;
}

/**
 * Never matches on a drift revert: the read model lists no stickiness policies under `Policies`, so a
 * read-back previous side takes them from the template-sourced sides.
 */
export function stickinessPoliciesToDelete(
  previous: Bag,
  desired: Bag,
  live: ClassicElbAttachments,
  options: {
    desiredFromAwsReadback?: boolean | undefined;
    previousPoliciesReadBack?: readonly Bag[] | undefined;
  } = {}
): string[] {
  if (options.desiredFromAwsReadback === true) return [];
  const before = declaredPolicies(previous);
  const after = declaredPolicies(desired);
  const changed = changedPolicies(before, after);
  for (const side of options.previousPoliciesReadBack ?? []) {
    for (const [name, policy] of declaredPolicies(side)) {
      const kept = after.get(name);
      if (kept !== undefined) {
        // A failed update may have applied its own definition of a kept name: re-create it.
        if (definitionOf(kept) === definitionOf(policy)) continue;
        changed.add(name);
        if (!before.has(name)) before.set(name, kept);
        continue;
      }
      if (before.has(name) || unheldAsDefined(name, policy, live)) continue;
      before.set(name, policy);
    }
  }
  const stillNamed = managedNames(desired);
  const out: string[] = [];
  for (const [name, policy] of before) {
    if (!STICKINESS_TYPES.has(String(policy['PolicyType']))) continue;
    if (!(live.stickiness?.has(name) ?? false)) continue;
    if (changed.has(name) || !stillNamed.has(name)) out.push(name);
  }
  return out;
}

/**
 * The handler re-creates every Policies entry that differs from its read model, whose port lists
 * are always [].
 */
export function recreatedPolicies(
  previous: Bag,
  desired: Bag,
  options: { portedOnly?: boolean } = {}
): Set<string> {
  const out = new Set<string>();
  if (sameCanonical(previous['Policies'], desired['Policies'])) return out;
  const before = declaredPolicies(previous);
  const changed = changedPolicies(before, declaredPolicies(desired));
  for (const [name, policy] of declaredPolicies(desired)) {
    if (STICKINESS_TYPES.has(String(policy['PolicyType']))) continue;
    const ported =
      arrayOf(policy['InstancePorts']).length > 0 ||
      arrayOf(policy['LoadBalancerPorts']).length > 0;
    if (ported || (options.portedOnly !== true && changed.has(name))) out.add(name);
  }
  return out;
}

/**
 * On a drift revert, never detach a still-declared backend policy that has no ports: the handler
 * would not re-attach it.
 */
export function planClassicElbDetaches(
  previous: Bag,
  desired: Bag,
  live: ClassicElbAttachments,
  options: {
    desiredFromAwsReadback?: boolean | undefined;
    previousPoliciesReadBack?: readonly Bag[] | undefined;
    attachedPorts?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  } = {}
): ClassicElbDetach[] {
  const readback = options.desiredFromAwsReadback === true;
  const twins = sideOnlyTwins(previous, desired, live, options.previousPoliciesReadBack);
  const managed = new Set(
    [
      ...previousManagedNames(previous, desired, options.previousPoliciesReadBack),
      ...managedNames(desired),
    ].filter((name) => !twins.has(name))
  );
  const wanted = desiredAttachments(desired);
  const after = declaredPolicies(desired);
  const recreated = recreatedPolicies(previous, desired, {
    portedOnly: readback,
  });
  const named = listenerPolicyNames(desired);
  const deleted = new Set(stickinessPoliciesToDelete(previous, desired, live, options));
  // A Listeners change re-creates all listeners; detaching first would let the handler delete an
  // attached default SSL policy (409).
  const listenersRecreated = !sameCanonical(previous['Listeners'], desired['Listeners']);
  const plan: ClassicElbDetach[] = [];
  for (const kind of ['backend', 'listener'] as const) {
    for (const [port, attached] of live[kind]) {
      const keep: string[] = [];
      const drop: string[] = [];
      for (const name of attached) {
        const listed = kind === 'listener' && (named.get(port)?.has(name) ?? false);
        const owned =
          managed.has(name) ||
          (kind === 'listener' && (options.attachedPorts?.get(name)?.has(port) ?? false));
        const dropped =
          owned &&
          (deleted.has(name) ||
            (!listed &&
              !(kind === 'listener' && listenersRecreated) &&
              (recreated.has(name) ||
                (kind === 'backend' && readback
                  ? !after.has(name)
                  : !(wanted[kind].get(port)?.has(name) ?? false)))));
        (dropped ? drop : keep).push(name);
      }
      if (drop.length > 0) plan.push({ kind, port, keep, drop });
    }
  }
  return plan;
}

/** Leave listeners with no desired policies alone: ELB's default SSL policy must stay attached. */
export function planListenerReattaches(
  desired: Bag,
  live: ClassicElbAttachments
): { port: string; policyNames: string[] }[] {
  const out: { port: string; policyNames: string[] }[] = [];
  for (const [port, names] of desiredAttachments(desired).listener) {
    const attached = live.listener.get(port);
    if (attached === undefined) continue;
    if ([...names].every((name) => attached.includes(name))) continue;
    out.push({ port, policyNames: [...names] });
  }
  return out;
}

export type PatchOp = { op: string; path: string; value?: unknown };

function isDefaultSslPolicy(entry: unknown): boolean {
  if (!isObject(entry) || entry['PolicyType'] !== 'SSLNegotiationPolicyType') return false;
  return arrayOf(entry['Attributes']).some(
    (attribute) =>
      isObject(attribute) &&
      attribute['Name'] === 'Reference-Security-Policy' &&
      attribute['Value'] === entry['PolicyName']
  );
}

/**
 * The handler deletes live policies missing from the patched model, so re-state undeclared ones
 * verbatim (not on a drift revert).
 */
export function keepUndeclaredLivePolicies(
  patch: readonly PatchOp[],
  previous: Bag,
  desired: Bag,
  liveModel: Bag,
  options: { readback?: boolean; previousPoliciesReadBack?: readonly Bag[] | undefined } = {}
): { patch: PatchOp[]; kept: string[] } | undefined {
  const out = [...patch];
  const kept: string[] = [];
  const named = (entries: unknown[]) => entries.map((entry) => policyName(entry)!);
  const live = arrayOf(liveModel['Policies']).filter((entry) => policyName(entry) !== undefined);
  const index = out.findIndex((op) => op.path === '/Policies');
  if (index === -1) {
    if (live.length > 0) {
      out.push(markCarriedFromLive({ op: 'add', path: '/Policies', value: live }, [['Policies']]));
      kept.push(...named(live));
    }
  } else {
    const managedBefore = previousManagedNames(previous, desired, options.previousPoliciesReadBack);
    const declared = new Set([
      ...[...declaredPolicies(previous).keys()].filter((name) => managedBefore.has(name)),
      ...(options.previousPoliciesReadBack ?? []).flatMap((side) => [
        ...declaredPolicies(side).keys(),
      ]),
      ...declaredPolicies(desired).keys(),
    ]);
    const keep = live.filter((entry) =>
      options.readback === true
        ? !declaredPolicies(desired).has(policyName(entry)!) && isDefaultSslPolicy(entry)
        : !declared.has(policyName(entry)!)
    );
    if (keep.length > 0) {
      out[index] = withEntries(out[index]!, '/Policies', keep);
      kept.push(...named(keep));
    }
  }
  for (const key of STICKINESS_KEYS) {
    const at = out.findIndex((op) => op.path === `/${key}`);
    if (at === -1) continue;
    const declaredHere = new Set([...namesIn(previous[key]), ...namesIn(desired[key])]);
    const inPolicies = new Set(declaredPolicies(desired).keys());
    const keep = arrayOf(liveModel[key]).filter((entry) => {
      const name = policyName(entry);
      if (name === undefined || namesIn(desired[key]).has(name)) return false;
      return options.readback === true ? inPolicies.has(name) : !declaredHere.has(name);
    });
    if (keep.length > 0) {
      out[at] = withEntries(out[at]!, `/${key}`, keep);
      kept.push(...named(keep));
    }
  }
  return kept.length === 0 ? undefined : { patch: out, kept };
}

const STICKINESS_KEYS = ['LBCookieStickinessPolicy', 'AppCookieStickinessPolicy'] as const;

/**
 * Re-stated entries keep empty port lists: the handler compares verbatim and would delete an
 * attached policy (409).
 */
export function markPolicyListsRestated(patch: readonly PatchOp[]): void {
  for (const op of patch) {
    const key = op.path.slice(1);
    if (
      op.op !== 'remove' &&
      (key === 'Policies' || (STICKINESS_KEYS as readonly string[]).includes(key))
    ) {
      markCarriedFromLive(op, [[key]]);
    }
  }
}

function namesIn(value: unknown): Set<string> {
  const out = new Set<string>();
  for (const entry of arrayOf(value)) {
    const name = policyName(entry);
    if (name !== undefined) out.add(name);
  }
  return out;
}

function withEntries(op: PatchOp, path: string, entries: unknown[]): PatchOp {
  const base = op.op === 'remove' ? [] : arrayOf(op.value);
  const key = path.slice(1);
  return markCarriedFromLive(
    { op: 'add', path, value: [...base, ...entries] },
    entries.map((_, i) => [key, String(base.length + i)])
  );
}

const REFERENCE = 'Reference-Security-Policy';

function referenceOf(policy: Bag): string | undefined {
  if (policy['PolicyType'] !== 'SSLNegotiationPolicyType') return undefined;
  const attributes = arrayOf(policy['Attributes']);
  if (attributes.length < 2) return undefined;
  const reference = attributes.find((a) => isObject(a) && a['Name'] === REFERENCE) as
    | Bag
    | undefined;
  return typeof reference?.['Value'] === 'string' ? reference['Value'] : undefined;
}

export function sslPoliciesSpelledAsReadModel(
  patch: readonly PatchOp[],
  liveModel: Bag
): { name: string; reference: string }[] {
  const op = patch.find((o) => o.path === '/Policies' && o.op !== 'remove');
  if (op === undefined) return [];
  const live = declaredPolicies(liveModel);
  const out: { name: string; reference: string }[] = [];
  for (const entry of arrayOf(op.value)) {
    const name = policyName(entry);
    if (name === undefined) continue;
    const reference = referenceOf(entry as Bag);
    if (reference === undefined) continue;
    const held = live.get(name);
    if (held !== undefined && definitionOf(held) === definitionOf(entry as Bag)) continue;
    out.push({ name, reference });
  }
  return out;
}

/**
 * CreateLoadBalancerPolicy rejects Reference-Security-Policy with other attributes: send it alone
 * only if they match its expansion.
 */
export function respellSslPolicies(
  patch: readonly PatchOp[],
  candidates: readonly { name: string; reference: string }[],
  expansions: ReadonlyMap<string, ReadonlyMap<string, string> | undefined>
): { patch: PatchOp[]; respelled: string[] } | undefined {
  const names = new Set(candidates.map((c) => c.name));
  const respelled: string[] = [];
  const out = patch.map((op) => {
    if (op.path !== '/Policies' || op.op === 'remove') return op;
    const value = arrayOf(op.value).map((entry) => {
      const name = policyName(entry);
      if (name === undefined || !names.has(name)) return entry;
      const policy = entry as Bag;
      const reference = referenceOf(policy);
      const expansion = reference === undefined ? undefined : expansions.get(reference);
      if (expansion === undefined) return entry;
      const others = arrayOf(policy['Attributes']).filter(
        (a) => !(isObject(a) && a['Name'] === REFERENCE)
      );
      const otherNames = new Set(others.map((a) => (isObject(a) ? a['Name'] : undefined)));
      const isExpansion =
        others.length === expansion.size &&
        otherNames.size === expansion.size &&
        others.every(
          (a) =>
            isObject(a) && typeof a['Name'] === 'string' && expansion.get(a['Name']) === a['Value']
        );
      if (!isExpansion) return entry;
      respelled.push(name);
      return { ...policy, Attributes: [{ Name: REFERENCE, Value: reference }] };
    });
    return markCarriedFromLive({ ...op, value }, carriedLivePaths(op));
  });
  return respelled.length === 0 ? undefined : { patch: out, respelled };
}

export interface ClassicElbPolicyClient {
  describe(loadBalancerName: string): Promise<ClassicElbAttachments | undefined>;
  setBackend(loadBalancerName: string, port: string, policyNames: string[]): Promise<void>;
  setListener(loadBalancerName: string, port: string, policyNames: string[]): Promise<void>;
  deletePolicy(loadBalancerName: string, policyName: string): Promise<void>;
  referencePolicyAttributes(reference: string): Promise<Map<string, string> | undefined>;
  destroy(): void;
}

export async function buildClassicElbPolicyClient(
  regionOf: () => Promise<string | undefined>
): Promise<ClassicElbPolicyClient> {
  let region: string | undefined;
  try {
    region = canonicalizeRegion((await regionOf())?.trim());
  } catch {
    region = undefined;
  }
  if (region === undefined || region === '') {
    throw markNonRetryable(
      new Error(
        "cdkd could not resolve the Cloud Control client's region, so it cannot detach the Classic ELB policies the update drops. Re-run with --region set to the stack's region."
      )
    );
  }
  const {
    ElasticLoadBalancingClient,
    DescribeLoadBalancersCommand,
    SetLoadBalancerPoliciesForBackendServerCommand,
    SetLoadBalancerPoliciesOfListenerCommand,
    DeleteLoadBalancerPolicyCommand,
    DescribeLoadBalancerPoliciesCommand,
  } = await import('@aws-sdk/client-elastic-load-balancing');
  const client = new ElasticLoadBalancingClient({
    ...ambientClientDefaults(),
    region,
  });
  return {
    async describe(name) {
      let response;
      try {
        response = await client.send(
          new DescribeLoadBalancersCommand({ LoadBalancerNames: [name] })
        );
      } catch (error) {
        if ((error as { name?: unknown }).name === 'AccessPointNotFoundException') {
          return undefined;
        }
        throw error;
      }
      const description = response.LoadBalancerDescriptions?.[0];
      if (description === undefined) return undefined;
      const backend = new Map<string, string[]>();
      for (const entry of description.BackendServerDescriptions ?? []) {
        const port = portKey(entry.InstancePort);
        if (port !== undefined) backend.set(port, [...(entry.PolicyNames ?? [])]);
      }
      const listener = new Map<string, string[]>();
      for (const entry of description.ListenerDescriptions ?? []) {
        const port = portKey(entry.Listener?.LoadBalancerPort);
        if (port !== undefined) listener.set(port, [...(entry.PolicyNames ?? [])]);
      }
      const stickiness = new Set<string>();
      const stickinessDefinitions = new Map<string, string>();
      const note = (
        name: string | undefined,
        type: string,
        attribute: string,
        value: string | number | undefined
      ) => {
        if (name === undefined) return;
        stickiness.add(name);
        const attributes = value === undefined ? [] : [{ Name: attribute, Value: `${value}` }];
        stickinessDefinitions.set(name, spellingOf({ PolicyType: type, Attributes: attributes }));
      };
      for (const entry of description.Policies?.LBCookieStickinessPolicies ?? [])
        note(
          entry.PolicyName,
          'LBCookieStickinessPolicyType',
          'CookieExpirationPeriod',
          entry.CookieExpirationPeriod
        );
      for (const entry of description.Policies?.AppCookieStickinessPolicies ?? [])
        note(entry.PolicyName, 'AppCookieStickinessPolicyType', 'CookieName', entry.CookieName);
      return { backend, listener, stickiness, stickinessDefinitions };
    },
    async setBackend(name, port, policyNames) {
      await client.send(
        new SetLoadBalancerPoliciesForBackendServerCommand({
          LoadBalancerName: name,
          InstancePort: Number(port),
          PolicyNames: policyNames,
        })
      );
    },
    async setListener(name, port, policyNames) {
      await client.send(
        new SetLoadBalancerPoliciesOfListenerCommand({
          LoadBalancerName: name,
          LoadBalancerPort: Number(port),
          PolicyNames: policyNames,
        })
      );
    },
    async deletePolicy(name, policyName) {
      await client.send(
        new DeleteLoadBalancerPolicyCommand({
          LoadBalancerName: name,
          PolicyName: policyName,
        })
      );
    },
    async referencePolicyAttributes(reference) {
      let response;
      try {
        response = await client.send(
          new DescribeLoadBalancerPoliciesCommand({ PolicyNames: [reference] })
        );
      } catch (error) {
        if ((error as { name?: unknown }).name === 'PolicyNotFoundException') return undefined;
        throw error;
      }
      const description = response.PolicyDescriptions?.[0];
      if (description === undefined) return undefined;
      const out = new Map<string, string>();
      for (const attribute of description.PolicyAttributeDescriptions ?? []) {
        if (attribute.AttributeName !== undefined && attribute.AttributeValue !== undefined) {
          out.set(attribute.AttributeName, attribute.AttributeValue);
        }
      }
      return out;
    },
    destroy() {
      client.destroy();
    },
  };
}

export interface ClassicElbDetachInput {
  logicalId: string;
  physicalId: string;
  resourceType: string;
  properties: Bag;
  previousProperties: Bag;
  desiredFromAwsReadback?: boolean | undefined;
  /** Set when the previous `Policies` is AWS's read-back: the template-sourced sides that name what cdkd sent. */
  previousPoliciesReadBack?: readonly Bag[] | undefined;
  /** Listener ports, by policy, a failed update attached a policy it did not create to. */
  classicElbAttachedPorts?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /** A revert: it reads the forward update's pre-write attachments, never records its own. */
  replaying?: boolean | undefined;
  log: IdLogSink;
  patch?: PatchOp[] | undefined;
  live?: UpdateLiveModel | undefined;
  onWrite?: (() => void) | undefined;
}

export interface ClassicElbUpdateFinish {
  plan: ClassicElbDetach[];
  reattach(): Promise<void>;
  restoreDetached(): Promise<void>;
  destroy(): void;
}

/** What ELB attached just before a forward update wrote, for its automatic rollback in this process. */
const preWriteAttachments = new Map<string, ClassicElbAttachments>();

export function notePreWriteAttachments(
  region: string | undefined,
  name: string,
  live: ClassicElbAttachments
): void {
  preWriteAttachments.set(`${region ?? ''}\u0000${name}`, live);
}

/** Read once: a later update of the same load balancer records its own. */
export function takePreWriteAttachments(
  region: string | undefined,
  name: string
): ClassicElbAttachments | undefined {
  const key = `${region ?? ''}\u0000${name}`;
  const live = preWriteAttachments.get(key);
  preWriteAttachments.delete(key);
  return live;
}

export async function prepareClassicElbUpdate(
  provider: {
    cloudControlClient: {
      config: { region: () => Promise<string | undefined> };
    };
  },
  input: ClassicElbDetachInput,
  buildClient: (
    regionOf: () => Promise<string | undefined>
  ) => Promise<ClassicElbPolicyClient> = buildClassicElbPolicyClient
): Promise<ClassicElbUpdateFinish | undefined> {
  const { logicalId, physicalId, resourceType, properties, previousProperties, log } = input;
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE) return undefined;
  const { patch, live: liveModel } = input;
  const purpose =
    'keep the live Classic ELB policies the handler would delete in the patch (go-to-k/cdkd#8138)';
  const keepLive = async (wrote: boolean): Promise<Bag | undefined> => {
    if (patch === undefined || liveModel === undefined || patch.length === 0) return undefined;
    // Invalidate after writes: an emptied HTTPS listener gets the default SSL policy, created if
    // absent.
    if (wrote) liveModel.invalidate();
    const model = await liveModel.readRequired(purpose);
    const rewritten =
      model === undefined
        ? undefined
        : keepUndeclaredLivePolicies(patch, previousProperties, properties, model, {
            readback: input.desiredFromAwsReadback === true,
            previousPoliciesReadBack: input.previousPoliciesReadBack,
          });
    if (rewritten === undefined) {
      markPolicyListsRestated(patch);
      return model;
    }
    log.info(
      `${logicalId}: keeping Classic ELB ${rewritten.kept.length === 1 ? 'policy' : 'policies'} ${rewritten.kept.join(', ')} in the update's patch, so Cloud Control's handler does not delete ${rewritten.kept.length === 1 ? 'it' : 'them'} (go-to-k/cdkd#8138)`
    );
    patch.splice(0, patch.length, ...rewritten.patch);
    markPolicyListsRestated(patch);
    return model;
  };
  // Read before any write, so a throttled read refuses the update with nothing changed.
  if (patch !== undefined && liveModel !== undefined && patch.length > 0) {
    await liveModel.readRequired(purpose);
  }
  const sides = (input.previousPoliciesReadBack ?? []).map((side) => ({
    ...previousProperties,
    ...side,
  }));
  if (
    (input.classicElbAttachedPorts?.size ?? 0) === 0 &&
    ![previousProperties, ...sides].some((side) => touchesPolicies(side, properties))
  ) {
    await keepLive(false);
    return undefined;
  }
  const client = await buildClient(() => provider.cloudControlClient.config.region());
  const done: Array<{
    kind: 'backend' | 'listener';
    port: string;
    names: string[];
    keep: string[];
  }> = [];
  const gone = new Set<string>();
  const finish: ClassicElbUpdateFinish = {
    plan: [],
    restoreDetached: () =>
      continueAfterDeadline(async () => {
        for (const { kind, port, names, keep } of done.reverse()) {
          const back = names.filter((name) => !gone.has(name));
          if (back.length === keep.length && back.every((name, i) => name === keep[i])) continue;
          if (kind === 'backend') await client.setBackend(physicalId, port, back);
          else await client.setListener(physicalId, port, back);
        }
        if (gone.size === 0) return;
        log.warn(
          `${logicalId}: the update did not apply after cdkd deleted Classic ELB stickiness ${gone.size === 1 ? 'policy' : 'policies'} ${[...gone].join(', ')}; re-run the deploy to create ${gone.size === 1 ? 'it' : 'them'} again`
        );
      }),
    reattach: () =>
      continueAfterDeadline(async () => {
        const after = await client.describe(physicalId);
        if (after === undefined) return;
        for (const step of planListenerReattaches(properties, after)) {
          log.info(
            `${logicalId}: re-attaching Classic ELB ${step.policyNames.length === 1 ? 'policy' : 'policies'} ${step.policyNames.join(', ')} to listener port ${step.port} after the update (go-to-k/cdkd#8138)`
          );
          await client.setListener(physicalId, step.port, step.policyNames);
        }
      }),
    destroy() {
      client.destroy();
    },
  };
  try {
    const live = await client.describe(physicalId);
    if (live === undefined) return finish;
    if (input.replaying !== true)
      notePreWriteAttachments(await provider.cloudControlClient.config.region(), physicalId, live);
    const options = {
      desiredFromAwsReadback: input.desiredFromAwsReadback,
      previousPoliciesReadBack: input.previousPoliciesReadBack,
    };
    finish.plan = planClassicElbDetaches(previousProperties, properties, live, {
      ...options,
      attachedPorts: input.classicElbAttachedPorts,
    });
    const deleted = stickinessPoliciesToDelete(previousProperties, properties, live, options);
    // Check the deadline only before the first write: stopping between detaches would leave them
    // off with nothing re-attaching.
    if (finish.plan.length > 0 || deleted.length > 0) throwIfDeadlineExpired();
    await continueAfterDeadline(async () => {
      for (const step of finish.plan) {
        const where = step.kind === 'backend' ? 'backend port' : 'listener port';
        log.info(
          `${logicalId}: detaching Classic ELB ${step.drop.length === 1 ? 'policy' : 'policies'} ${step.drop.join(', ')} from ${where} ${step.port} before the update (go-to-k/cdkd#8080)`
        );
        if (step.kind === 'backend') await client.setBackend(physicalId, step.port, step.keep);
        else await client.setListener(physicalId, step.port, step.keep);
        done.push({
          kind: step.kind,
          port: step.port,
          names: live[step.kind].get(step.port) ?? [],
          keep: step.keep,
        });
        input.onWrite?.();
      }
      for (const name of deleted) {
        log.info(
          `${logicalId}: deleting Classic ELB stickiness policy ${name}, which the update drops or changes, before the update (go-to-k/cdkd#8080)`
        );
        await client.deletePolicy(physicalId, name);
        gone.add(name);
        input.onWrite?.();
      }
    });
    const model = await keepLive(finish.plan.length > 0 || deleted.length > 0);
    if (model !== undefined) await respellReadModelSslPolicies(input, model, client);
    return finish;
  } catch (error) {
    if (done.length > 0 || gone.size > 0) {
      await finish
        .restoreDetached()
        .catch(() =>
          log.warn(
            `${logicalId}: could not put back the Classic ELB listener policies cdkd detached before the update; re-run the deploy`
          )
        );
    }
    client.destroy();
    throw error;
  }
}

async function respellReadModelSslPolicies(
  input: ClassicElbDetachInput,
  model: Bag,
  client: ClassicElbPolicyClient
): Promise<void> {
  const { patch, log, logicalId } = input;
  if (patch === undefined) return;
  const candidates = sslPoliciesSpelledAsReadModel(patch, model);
  if (candidates.length === 0) return;
  const expansions = new Map<string, Map<string, string> | undefined>();
  for (const { reference } of candidates) {
    if (!expansions.has(reference)) {
      expansions.set(reference, await client.referencePolicyAttributes(reference));
    }
  }
  const rewritten = respellSslPolicies(patch, candidates, expansions);
  if (rewritten === undefined) return;
  log.info(
    `${logicalId}: sending Classic ELB SSL ${rewritten.respelled.length === 1 ? 'policy' : 'policies'} ${rewritten.respelled.join(', ')} as ${rewritten.respelled.length === 1 ? 'its' : 'their'} Reference-Security-Policy alone, which Elastic Load Balancing accepts on create (go-to-k/cdkd#8146)`
  );
  patch.splice(0, patch.length, ...rewritten.patch);
}
