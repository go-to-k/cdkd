import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { ProgressEvent } from '@aws-sdk/client-cloudcontrol';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { IdLogSink } from './id-log.js';
import {
  switchLakeFormationOffServiceLinkedRole,
  type LakeFormationRoleSwitchInput,
} from './lakeformation-role-switch.js';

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
 * A policy attached to a listener only through `Listeners[].PolicyNames` is
 * never detached nor deleted here: the handler re-attaches only from a
 * policy's own ports, and `Listeners` is absent from a patch that does not
 * change it, so a detach would stay (a silent loss, e.g. an SSL negotiation
 * policy). Changing such a policy still fails as before (go-to-k/cdkd#8138).
 *
 * A cookie-stickiness policy declared in `Policies` (`LBCookieStickinessPolicyType`,
 * `AppCookieStickinessPolicyType`) is one the handler never deletes: its read
 * model lists it under `LBCookieStickinessPolicy` / `AppCookieStickinessPolicy`,
 * not `Policies` (measured). Removed or renamed, it stayed behind; with changed
 * `Attributes` the handler's create refused it ("Policy Name [st] already
 * exists", 400; measured). This step deletes such a policy after detaching it,
 * so the handler creates the changed one afresh and attaches it from
 * `LoadBalancerPorts` (measured on a rename).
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
  const listed = new Set([...listenerPolicyNames(desired).values()].flatMap((set) => [...set]));
  const out: string[] = [];
  for (const [name, policy] of before) {
    if (!STICKINESS_TYPES.has(String(policy['PolicyType']))) continue;
    // Attached through `Listeners[].PolicyNames`: nothing would re-attach it.
    if (listed.has(name)) continue;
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
 * is always kept (see the module comment).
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
  const recreated = recreatedPolicies(previous, desired, { portedOnly: readback });
  const named = listenerPolicyNames(desired);
  const deleted = new Set(stickinessPoliciesToDelete(previous, desired, live, options));
  const plan: ClassicElbDetach[] = [];
  for (const kind of ['backend', 'listener'] as const) {
    for (const [port, attached] of live[kind]) {
      const keep: string[] = [];
      const drop: string[] = [];
      for (const name of attached) {
        const dropped =
          managed.has(name) &&
          !(kind === 'listener' && (named.get(port)?.has(name) ?? false)) &&
          (deleted.has(name) ||
            recreated.has(name) ||
            (kind === 'backend' && readback
              ? !after.has(name)
              : !(wanted[kind].get(port)?.has(name) ?? false)));
        (dropped ? drop : keep).push(name);
      }
      if (drop.length > 0) plan.push({ kind, port, keep, drop });
    }
  }
  return plan;
}

/** The ELB calls this step makes, behind a seam the tests replace. */
export interface ClassicElbPolicyClient {
  /** The live attachments, or `undefined` when the load balancer is gone. */
  describe(loadBalancerName: string): Promise<ClassicElbAttachments | undefined>;
  setBackend(loadBalancerName: string, port: string, policyNames: string[]): Promise<void>;
  setListener(loadBalancerName: string, port: string, policyNames: string[]): Promise<void>;
  deletePolicy(loadBalancerName: string, policyName: string): Promise<void>;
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
  } = await import('@aws-sdk/client-elastic-load-balancing');
  const client = new ElasticLoadBalancingClient({ ...ambientClientDefaults(), region });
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
        new DeleteLoadBalancerPolicyCommand({ LoadBalancerName: name, PolicyName: policyName })
      );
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
}

/**
 * Detach, before the Cloud Control update, every attachment the update drops
 * (see the module comment). Makes no call for another type, nor when no
 * policy-bearing key changed. Returns the detaches made.
 */
export async function detachDroppedClassicElbPolicies(
  provider: { cloudControlClient: { config: { region: () => Promise<string | undefined> } } },
  input: ClassicElbDetachInput,
  buildClient: (
    regionOf: () => Promise<string | undefined>
  ) => Promise<ClassicElbPolicyClient> = buildClassicElbPolicyClient
): Promise<ClassicElbDetach[]> {
  const { logicalId, physicalId, resourceType, properties, previousProperties, log } = input;
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE) return [];
  if (!touchesPolicies(previousProperties, properties)) return [];
  const client = await buildClient(() => provider.cloudControlClient.config.region());
  try {
    const live = await client.describe(physicalId);
    // A load balancer already gone: the update reports that itself.
    if (live === undefined) return [];
    const plan = planClassicElbDetaches(previousProperties, properties, live, {
      desiredFromAwsReadback: input.desiredFromAwsReadback,
    });
    for (const step of plan) {
      const where = step.kind === 'backend' ? 'backend port' : 'listener port';
      log.info(
        `${logicalId}: detaching Classic ELB ${step.drop.length === 1 ? 'policy' : 'policies'} ${step.drop.join(', ')} from ${where} ${step.port} before the update (go-to-k/cdkd#8080)`
      );
      if (step.kind === 'backend') await client.setBackend(physicalId, step.port, step.keep);
      else await client.setListener(physicalId, step.port, step.keep);
    }
    for (const name of stickinessPoliciesToDelete(previousProperties, properties, live, {
      desiredFromAwsReadback: input.desiredFromAwsReadback,
    })) {
      log.info(
        `${logicalId}: deleting Classic ELB stickiness policy ${name}, which the update drops or changes, before the update (go-to-k/cdkd#8080)`
      );
      await client.deletePolicy(physicalId, name);
    }
    return plan;
  } finally {
    client.destroy();
  }
}

/**
 * The type-specific steps `update()` runs just before it sends the Cloud
 * Control update, in order: this module's detach (go-to-k/cdkd#8080), then the
 * Lake Formation re-registration (go-to-k/cdkd#7121), whose create's event,
 * when it ran, takes the update's place. One call site keeps `update.ts`
 * within its size cap.
 */
export async function runPreUpdateSteps(
  provider: CloudControlProvider,
  input: LakeFormationRoleSwitchInput & { desiredFromAwsReadback?: boolean | undefined }
): Promise<ProgressEvent | undefined> {
  await detachDroppedClassicElbPolicies(provider, input);
  return switchLakeFormationOffServiceLinkedRole(provider, input);
}
