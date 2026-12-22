import {
  STICKINESS_ATTRIBUTE,
  arrayOf,
  desiredAttachments,
  isObject,
  managedNames,
  policyName,
  portKey,
} from './elb-classic-policy-detach.js';
import type { ClassicElbAttachments } from './elb-classic-policy-detach.js';

type Bag = Record<string, unknown>;

function spelled(value: unknown): string {
  const text =
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? `${value}`
      : JSON.stringify(value);
  return (text ?? '').toLowerCase();
}

/**
 * Whether the read model shows the template's `Listeners`: it fills `InstanceProtocol` and lists
 * under `PolicyNames` every policy attached to the port. A name on a port is wrong only if the
 * template or `managedBefore` manages it (ELB's default SSL policy and out-of-band ones stay).
 */
export function classicElbListenersShown(
  desired: Bag,
  live: unknown,
  managedBefore: ReadonlySet<string> = new Set(),
  attachedPorts?: ReadonlyMap<string, ReadonlySet<string>>
): boolean {
  const byPort = (list: unknown): Map<string, Bag> | undefined => {
    const out = new Map<string, Bag>();
    for (const entry of arrayOf(list)) {
      const key = isObject(entry) ? portKey(entry['LoadBalancerPort']) : undefined;
      if (key === undefined || out.has(key)) return undefined;
      out.set(key, entry as Bag);
    }
    return out;
  };
  const want = byPort(desired['Listeners']);
  const held = byPort(live);
  if (want === undefined || held === undefined || want.size !== held.size) return false;
  const expected = desiredAttachments(desired).listener;
  const managed = new Set([...managedNames(desired), ...managedBefore]);
  for (const [port, entry] of want) {
    const shown = held.get(port);
    if (shown === undefined) return false;
    for (const [key, value] of Object.entries(entry)) {
      if (key === 'PolicyNames' || value === undefined) continue;
      if (spelled(value) !== spelled(shown[key])) return false;
    }
    const names = new Set(arrayOf(shown['PolicyNames']).filter((n) => typeof n === 'string'));
    for (const name of expected.get(port) ?? []) if (!names.has(name)) return false;
    for (const name of names) {
      if (ownedAt(managed, attachedPorts, name, port) && !(expected.get(port)?.has(name) ?? false))
        return false;
    }
  }
  return true;
}

/**
 * A failed update's sent values, less the policies it did not create: a name it is the first to
 * declare counts only where the pre-deploy read lacked it (else an out-of-band policy shares it).
 */
export function ownedForwardSide(
  forward: Bag,
  recorded: Bag,
  observedBefore: Bag | undefined
): Bag {
  const before = managedNames(recorded);
  const heldBefore = observedBefore === undefined ? undefined : managedNames(observedBefore);
  const owned = (name: unknown): boolean =>
    typeof name === 'string' &&
    (before.has(name) || (heldBefore !== undefined && !heldBefore.has(name)));
  const out: Bag = { ...forward };
  for (const key of ['Policies', ...Object.keys(STICKINESS_ATTRIBUTE)]) {
    if (Array.isArray(forward[key])) out[key] = forward[key].filter((p) => owned(policyName(p)));
  }
  // Attachments are owned per port through attachedOnlyPorts; here only what the record owns.
  if (Array.isArray(forward['Listeners'])) {
    out['Listeners'] = forward['Listeners'].map((entry) =>
      isObject(entry) && Array.isArray(entry['PolicyNames'])
        ? {
            ...entry,
            PolicyNames: entry['PolicyNames'].filter((name) => before.has(name as string)),
          }
        : entry
    );
  }
  return out;
}

/**
 * Listener ports, by policy, where a failed update attached a policy the record does not own and
 * ELB showed none just before that update wrote; the read model shows no backend attachments.
 */
export function attachedOnlyPorts(
  forward: Bag,
  recorded: Bag,
  preWrite: ClassicElbAttachments | undefined
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (preWrite === undefined) return out;
  const before = managedNames(recorded);
  const add = (name: unknown, value: unknown) => {
    const port = portKey(value);
    if (typeof name !== 'string' || before.has(name) || port === undefined) return;
    if (preWrite.listener.get(port)?.includes(name) ?? false) return;
    const ports = out.get(name) ?? new Set<string>();
    ports.add(port);
    out.set(name, ports);
  };
  for (const policy of arrayOf(forward['Policies'])) {
    if (!isObject(policy)) continue;
    for (const port of arrayOf(policy['LoadBalancerPorts'])) add(policyName(policy), port);
  }
  for (const entry of arrayOf(forward['Listeners'])) {
    if (!isObject(entry)) continue;
    for (const name of arrayOf(entry['PolicyNames'])) add(name, entry['LoadBalancerPort']);
  }
  return out;
}

/** Whether `name` at listener `port` is managed: by name, or as an attachment the failed update made there. */
function ownedAt(
  managed: ReadonlySet<string>,
  ports: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  name: string,
  port: string
): boolean {
  return managed.has(name) || (ports?.get(name)?.has(port) ?? false);
}
