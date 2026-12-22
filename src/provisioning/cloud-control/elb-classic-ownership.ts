import {
  STICKINESS_ATTRIBUTE,
  arrayOf,
  desiredAttachments,
  isObject,
  listenerPolicyNames,
  managedNames,
  policyName,
  portKey,
} from './elb-classic-policy-detach.js';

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
  managedBefore: ReadonlySet<string> = new Set()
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
      if (managed.has(name) && !(expected.get(port)?.has(name) ?? false)) return false;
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
  // An attachment is the update's unless the pre-deploy read showed it at that port; no read proves none.
  const attachedBefore =
    observedBefore === undefined ? undefined : listenerPolicyNames(observedBefore);
  if (Array.isArray(forward['Listeners'])) {
    out['Listeners'] = forward['Listeners'].map((entry) => {
      if (!isObject(entry) || !Array.isArray(entry['PolicyNames'])) return entry;
      const held = attachedBefore?.get(portKey(entry['LoadBalancerPort']) ?? '');
      const ours = (name: string) =>
        before.has(name) || (attachedBefore !== undefined && !(held?.has(name) ?? false));
      return { ...entry, PolicyNames: entry['PolicyNames'].filter((name) => ours(name as string)) };
    });
  }
  return out;
}

/**
 * Policies a failed update did not create but attached through `LoadBalancerPorts` / `InstancePorts`
 * where the pre-deploy read showed them on no listener: ownership of those attachments only.
 */
export function attachedOnlyNames(
  forward: Bag,
  recorded: Bag,
  observedBefore: Bag | undefined
): Set<string> {
  const out = new Set<string>();
  if (observedBefore === undefined) return out;
  const before = managedNames(recorded);
  const held = managedNames(observedBefore);
  const attached = new Set(
    [...listenerPolicyNames(observedBefore).values()].flatMap((names) => [...names])
  );
  for (const policy of arrayOf(forward['Policies'])) {
    const name = policyName(policy);
    if (name === undefined || before.has(name) || !held.has(name) || attached.has(name)) continue;
    const ports = ['LoadBalancerPorts', 'InstancePorts'].flatMap((key) =>
      isObject(policy) ? arrayOf(policy[key]) : []
    );
    if (ports.length > 0) out.add(name);
  }
  return out;
}

/** A side naming only attachments, for the readers that take managed names from every side. */
export function attachmentSide(names: ReadonlySet<string> | undefined): Bag[] {
  return names === undefined || names.size === 0
    ? []
    : [{ Listeners: [{ PolicyNames: [...names] }] }];
}
