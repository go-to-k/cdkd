import type { ResourceState } from '../../../types/state.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import { markWrittenFromDeployedTemplate } from '../../masked-property-fingerprints.js';
import { repairPhysicalNameCopyLeaves, type RecordedSecretValues } from '../../secret-redaction.js';
import { isMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { secretEchoOf } from '../../secret-redaction/consumed-references.js';

function readsRepeatedSecret(source: unknown, secrets: RecordedSecretValues): boolean {
  if (source === null || typeof source !== 'object') return false;
  if (secretEchoOf(secrets, source) !== undefined) return true;
  return Object.values(source).some((child) => readsRepeatedSecret(child, secrets));
}

/** The stored form of `value` where it equals what the template resolves to now. */
function storedFormOf(value: unknown, resolved: unknown, stored: unknown): unknown {
  if (isMaskLeaf(stored)) {
    return keyOrderFreeJson(value) === keyOrderFreeJson(resolved) ? stored : value;
  }
  return repairPhysicalNameCopyLeaves(value, resolved, stored);
}

/**
 * An older cdkd recorded a secret read through another resource's attribute in the clear. A leaf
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
  repairKey: (bag: Record<string, unknown>, key: string, value: unknown) => void;
}): ReadonlySet<string> {
  const { record, resolvedProps, desired } = args;
  const repaired = new Set<string>();
  const keys = Object.keys(resolvedProps).filter(
    (key) =>
      Object.hasOwn(args.templateProps, key) &&
      readsRepeatedSecret(args.templateProps[key], args.secrets)
  );
  for (const key of keys) {
    for (const bag of args.bags) {
      if (!Object.hasOwn(bag, key)) continue;
      const next = storedFormOf(bag[key], resolvedProps[key], desired[key]);
      if (next === bag[key]) continue;
      args.repairKey(bag, key, next);
      repaired.add(key);
    }
    for (const field of ['attributes', 'observedProperties'] as const) {
      const target = record[field];
      if (target === undefined || target === null || !Object.hasOwn(target, key)) continue;
      target[key] = storedFormOf(target[key], resolvedProps[key], desired[key]);
    }
  }
  return repaired;
}

/** After such a repair the record equals the template, so the save may stamp its masked keys. */
export function markRepairedRecord(record: ResourceState): void {
  markWrittenFromDeployedTemplate(record.properties);
}
