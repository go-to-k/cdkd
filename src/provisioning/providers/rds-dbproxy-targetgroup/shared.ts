import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';

const RDS_TARGET_IDENTIFIER = /^[A-Za-z][A-Za-z0-9-]{0,62}$/;

type TargetListValues = {
  DBClusterIdentifiers: unknown;
  DBInstanceIdentifiers: unknown;
};
export type TargetListKind = keyof TargetListValues;

interface TargetLists {
  lists: Record<TargetListKind, string[]>;
  malformed: TargetListKind[];
  secretDerived: TargetListKind[];
}

/**
 * Refuse malformed lists: a string cast to string[] is walked per character, and the SDK
 * serializer sends no list for a string.
 */
export function readTargetLists(values: TargetListValues): TargetLists {
  const lists: Record<TargetListKind, string[]> = {
    DBClusterIdentifiers: [],
    DBInstanceIdentifiers: [],
  };
  const malformed: TargetListKind[] = [];
  const secretDerived: TargetListKind[] = [];
  for (const kind of ['DBClusterIdentifiers', 'DBInstanceIdentifiers'] as const) {
    const value = values[kind];
    if (value === undefined || value === null) continue;
    if (
      Array.isArray(value) &&
      value.every((v) => typeof v === 'string' && RDS_TARGET_IDENTIFIER.test(v))
    ) {
      lists[kind] = value as string[];
      continue;
    }
    malformed.push(kind);
    if (holdsSecretDerivedEntry(value)) secretDerived.push(kind);
  }
  return { lists, malformed, secretDerived };
}

export const SECRET_DERIVED_TARGETS_REPAIR =
  'cdkd reads it from the proxy instead once the desired lists are well-formed';

/**
 * Don't cast: the SDK sends `{}` as `[object Object]`, whose NotFound a delete reads as "already
 * gone".
 */
export function readProxyName(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * RDS lowercases identifiers: compare case-insensitively so a case change does not deregister and
 * re-register.
 */
export function missingIdentifiers(from: readonly string[], against: readonly string[]): string[] {
  const seen = new Set(against.map((id) => id.toLowerCase()));
  const out: string[] = [];
  for (const id of from) {
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

/** A skip reason is classified by substring: keep the wording fixed. */
export const MALFORMED_TARGETS_SKIP_REASON =
  'malformed target list in state — no target deregistered';

export const NON_DEFAULT_GROUP_SKIP_REASON =
  'target group name other than default in state — no target deregistered';

export function withoutKey(bag: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _dropped, ...rest } = bag;
  return rest;
}
