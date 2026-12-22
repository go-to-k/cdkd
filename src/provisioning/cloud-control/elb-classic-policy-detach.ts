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
 * go-to-k/cdkd#8080: an `AWS::ElasticLoadBalancing::LoadBalancer` (Classic
 * ELB) update that stops attaching a policy is detached through the ELB API
 * before Cloud Control applies the update.
 *
 * Elastic Load Balancing refuses to delete a policy still attached to a
 * backend port ("You cannot delete policy [pp] since it is enabled or
 * referred by other enabled policy", HTTP 409). CloudFormation detaches first
 * (`SetLoadBalancerPoliciesForBackendServer` / `SetLoadBalancerPoliciesOfListener`
 * without the policy), then deletes it. Cloud Control's handler cannot: its
 * read model never holds a backend attachment (`Policies[].InstancePorts`
 * reads back `[]`, measured), so it deletes the policy while it is attached.
 * A Cloud Control update that sets `InstancePorts` to `[]` is a no-op on that
 * model (SUCCESS, the policy stays attached; measured), so the detach cannot
 * be expressed as a patch.
 *
 * Measured outcomes before this step (us-east-1, 2026-12-12):
 * - a backend policy removed, renamed, or with changed `Attributes`: 409, the
 *   update fails;
 * - ANY `Policies` change while a policy is attached to a backend port, an
 *   unrelated policy added included: 409. cdkd's patch sends `Policies` whole,
 *   and the handler deletes and re-creates every entry differing from its
 *   read model, whose ports are `[]` (`recreatedPolicies`);
 * - a policy's `InstancePorts` entry removed: SUCCESS, still attached;
 * - a listener policy removed (`Policies[].LoadBalancerPorts`): SUCCESS, still
 *   attached to the listener (cdkd's patch never touches the read model's
 *   `Listeners[].PolicyNames`, which keeps it).
 *
 * With the detach, each applies as CloudFormation does: the handler deletes a
 * dropped policy and re-creates and re-attaches the rest (measured: it
 * attaches every desired `InstancePorts` / `LoadBalancerPorts` port the model
 * lacks). A failed update leaves this step's detaches applied, as the
 * handler leaves its own partial writes; `cdkd rollback --revert-failed`
 * replays the template's side and so re-attaches them (measured).
 *
 * A policy attached to a listener only through `Listeners[].PolicyNames`
 * (go-to-k/cdkd#8138). The handler's last step sets each listener's policies
 * from its desired model's `Listeners[].PolicyNames`, and a patch that does
 * not change `Listeners` leaves that list as the model read when Cloud Control
 * applies it (measured, CloudTrail). So a listed policy the handler re-creates
 * (an SSL negotiation policy whose attributes change) is detached by the
 * handler and re-attached from the live list, and is left alone here; a
 * listed stickiness policy this step deletes is detached from the listener
 * first, and nothing would re-attach it. {@link prepareClassicElbUpdate}
 * therefore re-attaches, once the update succeeds, every desired listener
 * whose live list lacks a name the template attaches there. A patch carrying
 * `Listeners` instead is no way out: on a `Listeners` change the handler
 * deletes and re-creates every listener (measured).
 *
 * The default SSL policy (go-to-k/cdkd#8138). A listener on HTTPS or SSL
 * always has one SSL negotiation policy: Elastic Load Balancing creates
 * `ELBSecurityPolicy-2016-08` (today's default) with the listener, and
 * re-attaches it whenever the listener's list is set empty (measured). Cloud
 * Control's read model lists it in `Policies`, so a patch replacing `Policies`
 * with the template's had the handler delete it; the handler empties the
 * listener first, which re-attached it, and the delete was refused (409, the
 * update fails and leaves the listener on the default, measured on main).
 * CloudFormation never deletes it: its handler compares the previous template,
 * which never declared it. {@link keepUndeclaredLivePolicies} keeps every live
 * `Policies` entry neither side of the update declares out of the handler's
 * delete set the same way.
 *
 * A cookie-stickiness policy declared in `Policies` (`LBCookieStickinessPolicyType`,
 * `AppCookieStickinessPolicyType`) is one the handler never deletes: its read
 * model lists it under `LBCookieStickinessPolicy` / `AppCookieStickinessPolicy`,
 * not `Policies` (measured). Removed or renamed, it stayed behind; with changed
 * `Attributes` the handler's create refused it ("Policy Name [st] already
 * exists", 400; measured, also when a listener lists it). This step deletes
 * such a policy after detaching it, so the handler creates the changed one
 * afresh and attaches it from `LoadBalancerPorts` (measured on a rename), or
 * the re-attach does from `Listeners[].PolicyNames`.
 *
 * The plan is decided against the LIVE attachments, so `drift --revert`
 * (whose previous side is the read model) and the rollback replay (whose
 * sides are swapped) reach it as a forward deploy does. Only policies the
 * resource declares on either side are touched; a policy attached out of band
 * and declared nowhere is left alone.
 */
export const CLASSIC_ELB_RESOURCE_TYPE = 'AWS::ElasticLoadBalancing::LoadBalancer';

/** The live attachments: port -> attached policy names, per kind. */
export interface ClassicElbAttachments {
  backend: Map<string, string[]>;
  listener: Map<string, string[]>;
  /** The live cookie-stickiness policy names (absent: none). */
  stickiness?: Set<string>;
}

/** The policy types the handler keeps out of its `Policies` read model. */
const STICKINESS_TYPES = new Set(['LBCookieStickinessPolicyType', 'AppCookieStickinessPolicyType']);

/** One `Set...` call: the port's new (kept) list and the names it drops. */
export interface ClassicElbDetach {
  kind: 'backend' | 'listener';
  port: string;
  keep: string[];
  drop: string[];
}

type Bag = Record<string, unknown>;

function isObject(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A port as Elastic Load Balancing reports it: the decimal integer, as a string. */
export function portKey(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) return String(Number(value));
  return undefined;
}

function policyName(policy: unknown): string | undefined {
  if (!isObject(policy)) return undefined;
  const name = policy['PolicyName'];
  return typeof name === 'string' && name !== '' ? name : undefined;
}

/** Key order and attribute order do not change a policy; anything else does. */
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

/** What the handler re-creates a policy over: its type and attributes. */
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

/**
 * Every policy name the resource declares: the `Policies` entries, the two
 * cookie-stickiness properties (the read model lists a stickiness policy
 * there), and the names a listener lists.
 */
function managedNames(properties: Bag): Set<string> {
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

/** The names each desired listener lists in its own `PolicyNames`, by port. */
function listenerPolicyNames(desired: Bag): Map<string, Set<string>> {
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

/** The attachments the desired side asks for, per kind. */
function desiredAttachments(desired: Bag): {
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

/**
 * Whether the update can drop an attachment at all: some policy-bearing key
 * differs between the two sides. When none does, the live read is skipped.
 */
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

/**
 * The cookie-stickiness policies to delete (after their detach): declared in
 * the previous side's `Policies` and live, and either no longer named by the
 * desired side at all or declared there with a changed definition. Never on a
 * `drift --revert`, whose previous side (the read model) declares none there.
 */
export function stickinessPoliciesToDelete(
  previous: Bag,
  desired: Bag,
  live: ClassicElbAttachments,
  options: { desiredFromAwsReadback?: boolean | undefined } = {}
): string[] {
  if (options.desiredFromAwsReadback === true) return [];
  const before = declaredPolicies(previous);
  const after = declaredPolicies(desired);
  const changed = changedPolicies(before, after);
  const stillNamed = managedNames(desired);
  const out: string[] = [];
  for (const [name, policy] of before) {
    if (!STICKINESS_TYPES.has(String(policy['PolicyType']))) continue;
    // A listener listing it gets it back after the update (go-to-k/cdkd#8138).
    if (!(live.stickiness?.has(name) ?? false)) continue;
    if (changed.has(name) || !stillNamed.has(name)) out.push(name);
  }
  return out;
}

/**
 * The `Policies` entries the handler deletes and re-creates. cdkd's patch
 * sends `Policies` whole whenever it changed, and the handler re-creates
 * every entry differing from its read model, which holds `InstancePorts` and
 * `LoadBalancerPorts` as `[]` (measured: changing only a stickiness policy's
 * attribute deleted the unchanged, attached proxy-protocol policy, 409). So
 * when `Policies` changed: every desired non-stickiness entry with a port, or
 * with a changed definition. The handler re-attaches each from its ports.
 * `portedOnly` (a revert) leaves out the unported, changed ones: nothing
 * would re-attach them.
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
 * The detaches to make before the update, from the live attachments.
 *
 * A live (port, policy) attachment of a policy either side declares is
 * dropped when the desired side does not attach that policy at that port,
 * when the handler is about to re-create the policy (`recreatedPolicies`; it
 * re-attaches it from the desired ports), or when this step deletes it
 * (`stickinessPoliciesToDelete`).
 *
 * A listener attachment the desired side lists in `Listeners[].PolicyNames`
 * is kept unless this step deletes the policy; the re-attach after the update
 * puts it back (see the module comment).
 *
 * `desiredFromAwsReadback` (`cdkd drift --revert`): the previous side is the
 * read model, and the desired side is the record's baseline, usually the read
 * model too (ports `[]`), so it cannot say which backend ports the template
 * attaches. A backend attachment is then dropped only for a policy the
 * desired side no longer declares at all (the handler is about to delete it),
 * or one the handler re-creates from ports the desired side does declare (a
 * record with no observed baseline carries the template's ports; the handler
 * re-attaches it from them). A declared, unported one is never detached: the
 * handler would not re-attach it, so an out-of-band attribute change to it
 * still fails as before. The listener rule is unchanged: the read model holds
 * `Listeners[].PolicyNames`.
 */
export function planClassicElbDetaches(
  previous: Bag,
  desired: Bag,
  live: ClassicElbAttachments,
  options: { desiredFromAwsReadback?: boolean | undefined } = {}
): ClassicElbDetach[] {
  const readback = options.desiredFromAwsReadback === true;
  const managed = new Set([...managedNames(previous), ...managedNames(desired)]);
  const wanted = desiredAttachments(desired);
  const after = declaredPolicies(desired);
  const recreated = recreatedPolicies(previous, desired, {
    portedOnly: readback,
  });
  const named = listenerPolicyNames(desired);
  const deleted = new Set(stickinessPoliciesToDelete(previous, desired, live, options));
  // A `Listeners` change: the handler deletes and re-creates every listener
  // from the desired lists, so a listener holds nothing it would trip on.
  // Detaching there emptied an HTTPS listener, whose default SSL policy the
  // handler then deleted while attached (409, measured; go-to-k/cdkd#8138).
  const listenersRecreated = !sameCanonical(previous['Listeners'], desired['Listeners']);
  const plan: ClassicElbDetach[] = [];
  for (const kind of ['backend', 'listener'] as const) {
    for (const [port, attached] of live[kind]) {
      const keep: string[] = [];
      const drop: string[] = [];
      for (const name of attached) {
        // A listed name stays unless this step deletes it: the handler
        // detaches and re-attaches the ones it re-creates (go-to-k/cdkd#8138).
        const listed = kind === 'listener' && (named.get(port)?.has(name) ?? false);
        const dropped =
          managed.has(name) &&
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

/**
 * The listener re-attaches to make once the update succeeded
 * (go-to-k/cdkd#8138): each desired listener, live on the load balancer,
 * whose live list lacks a name the desired side attaches there
 * (`Listeners[].PolicyNames` or a policy's `LoadBalancerPorts`), set to the
 * desired names, as the handler sets a listener CloudFormation updates. A
 * listener the desired side attaches nothing to is left alone: an HTTPS
 * listener's default SSL policy, which Elastic Load Balancing attaches, stays.
 */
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

/**
 * The default SSL policy Elastic Load Balancing creates with an HTTPS
 * listener: an SSL negotiation policy named after the reference policy it
 * holds (`ELBSecurityPolicy-2016-08` referencing itself, measured).
 */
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
 * The patch with the live `Policies` entries the handler must not delete
 * (go-to-k/cdkd#8138), or `undefined` when it needs no change. The entries are
 * sent exactly as the read model spells them, so the handler finds them
 * unchanged.
 *
 * - A patch carrying `Policies`: every live entry neither side declares is
 *   added to it. Cloud Control applies the patch to its read model and the
 *   handler deletes every read-model entry the result lacks; CloudFormation's
 *   handler compares the previous template instead, so it never deletes a
 *   policy no template declared: the default SSL policy Elastic Load
 *   Balancing created with an HTTPS listener (see the module comment), or one
 *   attached out of band. On a `drift --revert` (`readback`), whose previous
 *   side is the read model itself, only the default SSL policy the desired
 *   side lacks (a record whose baseline is the template): a revert deletes an
 *   out-of-band policy (#8080).
 * - A patch without `Policies`, whatever it changes: the live `Policies`,
 *   whole. Measured, without it the handler deleted the read model's
 *   policies: on a `Listeners` change an attached backend proxy-protocol
 *   policy (409), the default SSL policy (409), and, on a `drift --revert` of
 *   listener drift, the declared SSL policy before that 409; on a
 *   `LBCookieStickinessPolicy` change or a `HealthCheck` change alone, an
 *   attached backend policy (409).
 * - A patch carrying `LBCookieStickinessPolicy` / `AppCookieStickinessPolicy`:
 *   the read model lists every stickiness policy there, the ones declared in
 *   `Policies` included, and the handler deleted one the patched key lacked
 *   (a listed `stl` while the template changed only another cookie policy:
 *   409, measured). Every live entry neither side declares under that key is
 *   added to it; on a `drift --revert`, only the ones the desired side
 *   declares in `Policies`.
 */
export function keepUndeclaredLivePolicies(
  patch: readonly PatchOp[],
  previous: Bag,
  desired: Bag,
  liveModel: Bag,
  options: { readback?: boolean } = {}
): { patch: PatchOp[]; kept: string[] } | undefined {
  const out = [...patch];
  const kept: string[] = [];
  const named = (entries: unknown[]) => entries.map((entry) => policyName(entry)!);
  const live = arrayOf(liveModel['Policies']).filter((entry) => policyName(entry) !== undefined);
  const index = out.findIndex((op) => op.path === '/Policies');
  if (index === -1) {
    if (live.length > 0) {
      // go-to-k/cdkd#8199: the live entries, re-stated: never pruned.
      out.push(markCarriedFromLive({ op: 'add', path: '/Policies', value: live }, [['Policies']]));
      kept.push(...named(live));
    }
  } else {
    const declared = new Set([
      ...declaredPolicies(previous).keys(),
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
  // The stickiness properties: the read model lists every stickiness policy
  // there, those declared in `Policies` included, and the handler deleted one
  // the patched key lacked (409 on an attached one, measured).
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
 * go-to-k/cdkd#8199: marks each op writing a policy list as re-stating the
 * read model ({@link markCarriedFromLive}), so the undeclared-empty pruning
 * never touches its entries. The handler compares entries verbatim: an entry
 * that lost the read model's `InstancePorts: []` / `LoadBalancerPorts: []`
 * reads as changed, and the handler deletes the attached policy (409,
 * measured on a `drift --revert`), while ELB accepts the empty lists.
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

/** The op as an `add` of its value plus `entries` (a `remove` becomes an add of them alone). */
function withEntries(op: PatchOp, path: string, entries: unknown[]): PatchOp {
  const base = op.op === 'remove' ? [] : arrayOf(op.value);
  // go-to-k/cdkd#8199: the appended entries are the live model's, re-stated.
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

/**
 * go-to-k/cdkd#8146: the `/Policies` entries the handler is about to create
 * that are spelled as the read model spells an SSL negotiation policy: its
 * `Reference-Security-Policy` beside the protocol and cipher attributes
 * Elastic Load Balancing expanded from it. `CreateLoadBalancerPolicy` refuses
 * the reference with any other attribute (400, measured); a template names
 * the reference alone. Such an entry reaches a patch through a desired side
 * that is a read model: the `drift --revert` baseline, or a record whose
 * properties were written from one (`drift --accept`, a rollback replay of
 * such a record). An entry the live model already holds with the same
 * definition is never created, so it is left as it is (the handler finds it
 * unchanged). Returns each candidate's name and reference.
 */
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
 * The patch with each candidate ({@link sslPoliciesSpelledAsReadModel}) sent
 * as the reference alone, when its other attributes are exactly what the
 * reference policy expands to (`expansions`: reference -> attribute name ->
 * value, from `DescribeLoadBalancerPolicies`): the same names, the same
 * values. That is the read model's spelling (measured), so the reference
 * alone creates exactly the policy the entry describes, and its read-back
 * equals the entry. Any other mix of the reference and attributes (a
 * template's, even one that agrees with the reference), or an entry whose
 * reference could not be described, is sent as it is, and Elastic Load
 * Balancing answers it as it answers that template on create (400).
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
    // go-to-k/cdkd#8199: the kept live entries stay marked as re-stated.
    return markCarriedFromLive({ ...op, value }, carriedLivePaths(op));
  });
  return respelled.length === 0 ? undefined : { patch: out, respelled };
}

/** The ELB calls this step makes, behind a seam the tests replace. */
export interface ClassicElbPolicyClient {
  /** The live attachments, or `undefined` when the load balancer is gone. */
  describe(loadBalancerName: string): Promise<ClassicElbAttachments | undefined>;
  setBackend(loadBalancerName: string, port: string, policyNames: string[]): Promise<void>;
  setListener(loadBalancerName: string, port: string, policyNames: string[]): Promise<void>;
  deletePolicy(loadBalancerName: string, policyName: string): Promise<void>;
  /**
   * A predefined SSL policy's attributes (name -> value), or `undefined` when
   * Elastic Load Balancing names no such policy (go-to-k/cdkd#8146).
   */
  referencePolicyAttributes(reference: string): Promise<Map<string, string> | undefined>;
  destroy(): void;
}

/** Build the Classic ELB client in `region` (the Cloud Control client's). */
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
      for (const entry of [
        ...(description.Policies?.LBCookieStickinessPolicies ?? []),
        ...(description.Policies?.AppCookieStickinessPolicies ?? []),
      ]) {
        if (entry.PolicyName !== undefined) stickiness.add(entry.PolicyName);
      }
      return { backend, listener, stickiness };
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
        // No load balancer name: the predefined policies.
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
  /** The desired side, as the patch is generated from. */
  properties: Bag;
  previousProperties: Bag;
  /** `UpdateContext.desiredFromAwsReadback`: the desired side is the read model. */
  desiredFromAwsReadback?: boolean | undefined;
  log: IdLogSink;
  /**
   * The patch about to be sent, rewritten in place to keep the live
   * `Policies` entries no template declares (go-to-k/cdkd#8138). Absent: no
   * rewrite.
   */
  patch?: PatchOp[] | undefined;
  /** The update's shared live model read (`update-live-read.ts`). */
  live?: UpdateLiveModel | undefined;
  /** Called once AWS took each detach or delete (go-to-k/cdkd#8837). */
  onWrite?: (() => void) | undefined;
}

/** What {@link prepareClassicElbUpdate} leaves for after the update. */
export interface ClassicElbUpdateFinish {
  /** The detaches made before the update. */
  plan: ClassicElbDetach[];
  /** Re-attach the desired listener policies; call once the update succeeded. */
  reattach(): Promise<void>;
  /**
   * Put back what the detaches took off, but a deleted policy (warned): for
   * an update that was never sent (go-to-k/cdkd#8837).
   */
  restoreDetached(): Promise<void>;
  destroy(): void;
}

/**
 * Before the Cloud Control update: detach every attachment the update drops,
 * delete the stickiness policies the handler cannot, and keep the live
 * `Policies` entries no template declares in the patch (see the module
 * comment). Makes no call for another type, nor when no policy-bearing key
 * changed (`undefined`). The caller runs `reattach` after a successful update
 * and `destroy` in every case.
 */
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
  // Every update of this type: a patch without `Policies` had the handler
  // delete the read model's policies, whatever else it changed (a
  // `HealthCheck` alone included; measured, see keepUndeclaredLivePolicies).
  const keepLive = async (wrote: boolean): Promise<Bag | undefined> => {
    if (patch === undefined || liveModel === undefined || patch.length === 0) return undefined;
    // The model Cloud Control reads next: after this step's writes (an
    // emptied HTTPS listener gets the default SSL policy, created if absent).
    if (wrote) liveModel.invalidate();
    const model = await liveModel.readRequired(purpose);
    const rewritten =
      model === undefined
        ? undefined
        : keepUndeclaredLivePolicies(patch, previousProperties, properties, model, {
            readback: input.desiredFromAwsReadback === true,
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
  // A still-throttled read refuses the update before any write below.
  if (patch !== undefined && liveModel !== undefined && patch.length > 0) {
    await liveModel.readRequired(purpose);
  }
  if (!touchesPolicies(previousProperties, properties)) {
    await keepLive(false);
    return undefined;
  }
  const client = await buildClient(() => provider.cloudControlClient.config.region());
  const done: Array<{
    kind: 'backend' | 'listener';
    port: string;
    names: string[];
    /** What the detach left attached. */
    keep: string[];
  }> = [];
  const gone = new Set<string>();
  const finish: ClassicElbUpdateFinish = {
    plan: [],
    // Puts back what prepare detached when the update never went out; it
    // finishes past the per-resource deadline (go-to-k/cdkd#8837).
    restoreDetached: () =>
      continueAfterDeadline(async () => {
        for (const { kind, port, names, keep } of done.reverse()) {
          const back = names.filter((name) => !gone.has(name));
          // Nothing to put back when only deleted policies were taken off.
          if (back.length === keep.length && back.every((name, i) => name === keep[i])) continue;
          if (kind === 'backend') await client.setBackend(physicalId, port, back);
          else await client.setListener(physicalId, port, back);
        }
        if (gone.size === 0) return;
        log.warn(
          `${logicalId}: the update did not apply after cdkd deleted Classic ELB stickiness ${gone.size === 1 ? 'policy' : 'policies'} ${[...gone].join(', ')}; re-run the deploy to create ${gone.size === 1 ? 'it' : 'them'} again`
        );
      }),
    // A restore of what the update took off: it finishes past the
    // per-resource deadline (go-to-k/cdkd#8837).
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
    // A load balancer already gone: the update reports that itself.
    if (live === undefined) return finish;
    const options = { desiredFromAwsReadback: input.desiredFromAwsReadback };
    finish.plan = planClassicElbDetaches(previousProperties, properties, live, options);
    const deleted = stickinessPoliciesToDelete(previousProperties, properties, live, options);
    // The deadline is checked once, before the first write: a stop between
    // two detaches would leave some taken off and the update unsent, with
    // nothing re-attaching them (go-to-k/cdkd#8837).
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
    // go-to-k/cdkd#8837: the update is not sent; put back what went out.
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

/**
 * go-to-k/cdkd#8146: rewrite the patch so each SSL negotiation policy the
 * handler is about to create from a read-model spelling goes as its
 * `Reference-Security-Policy` alone ({@link respellSslPolicies}). Needs the
 * live model (which entries the handler creates); without one the patch goes
 * as it is, as before.
 */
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
