import type { ResourceState } from '../../../types/state.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import {
  markWrittenFromDeployedTemplate,
  maskedPropertyFingerprint,
  withRebaselinedFingerprints,
} from '../../masked-property-fingerprints.js';
import {
  noEchoParametersReadBy,
  repairPhysicalNameCopyLeaves,
  type RecordedSecretValues,
} from '../../secret-redaction.js';
import {
  holdsMaskLeaf,
  isMaskLeaf,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';
import { eachAttributeRead } from '../../nested-output-reads.js';
import { derivedSecretCoordinatesOf } from '../../secret-redaction/derived-secret-leaves.js';
import { maskedLeafCoordinatesOf } from '../../secret-redaction/noecho-leaves.js';
import { plaintextOfReferencesIn } from '../../intrinsic-resolver/getatt/secret-echo.js';
import { secretEchoOf } from '../../secret-redaction/consumed-references.js';

export function readsRepeatedSecret(source: unknown, secrets: RecordedSecretValues): boolean {
  if (source === null || typeof source !== 'object') return false;
  if (secretEchoOf(secrets, source)?.repeats === true) return true;
  return Object.values(source).some((child) => readsRepeatedSecret(child, secrets));
}

/**
 * Where `resolved` holds secret text that two equal masks do not prove unchanged: `readsMove` names
 * a producer this run sent another masked value.
 */
export function unprovenSecretCoordinates(
  templateProps: Record<string, unknown>,
  resolved: Record<string, unknown>,
  stored: Record<string, unknown>,
  secrets: RecordedSecretValues,
  readsMove: (key: string) => boolean
): (string | number)[][] {
  const keys = new Set(Object.keys(templateProps).filter(readsMove));
  if (keys.size === 0) return [];
  const derived = derivedSecretCoordinatesOf(templateProps, resolved, secrets).filter(
    (coordinate) => keys.has(String(coordinate[0]))
  );
  for (const { 0: key } of derived) keys.delete(String(key));
  // Text assembled from that value and a reference is no transform of one secret.
  return [
    ...derived,
    ...[...keys].flatMap((key) =>
      maskedLeafCoordinatesOf(stored[key]).map((path) => [key, ...path])
    ),
  ];
}

/** In memory only: what a rollback in this run sends back where the record holds the mask. */
export function holdReplayValues(
  held: Map<string, Map<string, unknown>>,
  logicalId: string,
  key: string,
  value: unknown
): void {
  const values = held.get(logicalId) ?? new Map<string, unknown>();
  if (!values.has(key)) values.set(key, structuredClone(value));
  held.set(logicalId, values);
}

/**
 * `resolved` with each leaf as `recorded` spells it where they are one text: an older cdkd left a
 * secret in the clear beside the reference to another.
 */
function asRecorded(recorded: unknown, resolved: unknown, secrets: RecordedSecretValues): unknown {
  if (typeof recorded === 'string') {
    return plaintextOfReferencesIn(recorded, secrets) === resolved ? recorded : resolved;
  }
  if (recorded === null || typeof recorded !== 'object') return resolved;
  if (resolved === null || typeof resolved !== 'object') return resolved;
  if (Array.isArray(resolved)) {
    return resolved.map((item, i) => asRecorded((recorded as unknown[])[i], item, secrets));
  }
  return Object.fromEntries(
    Object.entries(resolved).map(([key, item]) => [
      key,
      asRecorded((recorded as Record<string, unknown>)[key], item, secrets),
    ])
  );
}

/** The stored form of `value` where it equals what the template resolves to now. */
function storedFormOf(value: unknown, resolved: unknown, stored: unknown): unknown {
  if (isMaskLeaf(stored)) {
    return keyOrderFreeJson(value) === keyOrderFreeJson(resolved) ? stored : value;
  }
  return repairPhysicalNameCopyLeaves(value, resolved, stored);
}

/** Whether every recorded leaf is known to be what the template resolves to now. */
function matchesTemplate(recorded: unknown, resolved: unknown, stored: unknown): boolean {
  if (isMaskLeaf(recorded)) return false;
  if (keyOrderFreeJson(recorded) === keyOrderFreeJson(resolved)) return true;
  if (recorded === null || typeof recorded !== 'object') return recorded === stored;
  if (resolved === null || typeof resolved !== 'object') return false;
  const keys = Object.keys(recorded);
  return (
    keys.length === Object.keys(resolved).length &&
    keys.every(
      (key) =>
        Object.hasOwn(resolved, key) &&
        matchesTemplate(
          (recorded as Record<string, unknown>)[key],
          (resolved as Record<string, unknown>)[key],
          stored !== null && typeof stored === 'object'
            ? (stored as Record<string, unknown>)[key]
            : stored
        )
    )
  );
}

/** Whether the producer's record still spells a name in what it returns as its reference. */
function readsNameOfReference(source: unknown, desired: unknown): boolean {
  if (!valueMentionsDynamicReference(desired) || holdsMaskLeaf(desired)) return false;
  let read = false;
  eachAttributeRead(source, () => (read = true));
  return read;
}

/**
 * An older cdkd recorded a secret read through another resource's attribute, or a piece passed to a
 * nested stack, in the clear. A leaf
 * equal to what the template resolves to now is what AWS holds, so rewrite the record and send
 * nothing. Mutates in place: the journal's previousState is a shallow copy of this record.
 */
export function repairRepeatedSecretReads(args: {
  record: ResourceState;
  bags: ReadonlySet<Record<string, unknown>>;
  templateProps: Record<string, unknown>;
  resolvedProps: Record<string, unknown>;
  desired: Record<string, unknown>;
  secrets: RecordedSecretValues;
  inputFingerprints: Readonly<Record<string, string>> | undefined;
  repairKey: (bag: Record<string, unknown>, key: string, value: unknown) => void;
  hold: (key: string, value: unknown) => void;
  /** Parameters the parent stack passed a secret for. */
  passedSecrets: ReadonlySet<string>;
}): ReadonlySet<string> {
  const { record, resolvedProps, desired } = args;
  const repaired = new Set<string>();
  const unproven = new Set<string>();
  const keys = Object.keys(resolvedProps).filter(
    (key) =>
      Object.hasOwn(args.templateProps, key) &&
      (readsRepeatedSecret(args.templateProps[key], args.secrets) ||
        readsNameOfReference(args.templateProps[key], desired[key]) ||
        noEchoParametersReadBy(args.templateProps[key], { parameters: args.passedSecrets }).length >
          0)
  );
  for (const key of keys) {
    for (const bag of args.bags) {
      if (!Object.hasOwn(bag, key)) continue;
      const resolved = asRecorded(bag[key], resolvedProps[key], args.secrets);
      const next = storedFormOf(bag[key], resolved, desired[key]);
      if (next === bag[key]) continue;
      if (!matchesTemplate(bag[key], resolved, desired[key])) unproven.add(key);
      if (bag === record.properties) args.hold(key, bag[key]);
      args.repairKey(bag, key, next);
      repaired.add(key);
    }
    for (const field of ['attributes', 'observedProperties'] as const) {
      const target = record[field];
      if (target === undefined || target === null || !Object.hasOwn(target, key)) continue;
      const resolved = asRecorded(target[key], resolvedProps[key], args.secrets);
      target[key] = storedFormOf(target[key], resolved, desired[key]);
    }
  }
  // A leaf the record already masked may have changed since: its old fingerprint tells.
  const proven = new Set([...repaired].filter((key) => !unproven.has(key)));
  stampRepairedKeys(record, proven, args.templateProps, args.inputFingerprints ?? {});
  return repaired;
}

/** The save stamps no record whose other properties are still to be sent, so stamp these here. */
export function stampRepairedKeys(
  record: ResourceState,
  keys: ReadonlySet<string>,
  templateProps: Record<string, unknown>,
  inputs: Readonly<Record<string, string>>,
  /** The save masks these. */
  newlyHidden: readonly string[] = []
): void {
  const masked = [
    ...[...keys].filter((key) => holdsMaskLeaf(record.properties[key])),
    ...newlyHidden,
  ];
  if (masked.length === 0) return;
  const stamped = withRebaselinedFingerprints(
    {
      ...record,
      maskedPropertyFingerprints: {
        ...record.maskedPropertyFingerprints,
        ...Object.fromEntries(
          masked.map((key) => [key, maskedPropertyFingerprint(templateProps[key])])
        ),
      },
    },
    Object.fromEntries(Object.entries(inputs).filter(([key]) => masked.includes(key)))
  );
  Object.assign(record, stamped);
}

/** After such a repair the record equals the template, so the save may stamp its masked keys. */
export function markRepairedRecord(record: ResourceState): void {
  markWrittenFromDeployedTemplate(record.properties);
}
