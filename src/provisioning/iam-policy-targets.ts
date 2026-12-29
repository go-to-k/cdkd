/**
 * Never cast a recorded principal list to string[]: a string would be iterated per character.
 * Refuse malformed lists before any AWS call.
 */

export const IAM_PRINCIPAL_NAME = /^[\w+=,.@-]{1,128}$/;

/**
 * IAM names are case-insensitive: a case-only change must be neither added nor removed, or the
 * removal drops the membership.
 */
export function diffPrincipalNames(
  desired: readonly string[] | undefined,
  recorded: readonly string[] | undefined
): { added: string[]; removed: string[] } {
  const keys = (names: readonly string[] | undefined) =>
    new Set((names ?? []).map((name) => name.toLowerCase()));
  const unique = (names: readonly string[] | undefined) => {
    const seen = new Set<string>();
    return (names ?? []).filter((name) => {
      const key = name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const desiredKeys = keys(desired);
  const recordedKeys = keys(recorded);
  return {
    added: unique(desired).filter((name) => !recordedKeys.has(name.toLowerCase())),
    removed: unique(recorded).filter((name) => !desiredKeys.has(name.toLowerCase())),
  };
}

export type RecordedPrincipals =
  | { kind: 'absent' }
  | { kind: 'names'; names: string[] }
  | { kind: 'malformed'; detail: string };

/**
 * Only undefined/null are absent; other falsy values are malformed. `detail` must not echo record
 * content.
 */
export function readRecordedPrincipals(value: unknown): RecordedPrincipals {
  if (value === undefined || value === null) return { kind: 'absent' };
  if (!Array.isArray(value)) return { kind: 'malformed', detail: `found ${typeof value}` };
  if (!value.every((v) => typeof v === 'string' && IAM_PRINCIPAL_NAME.test(v))) {
    return {
      kind: 'malformed',
      detail: `a ${value.length}-element list holding a non-name entry`,
    };
  }
  return { kind: 'names', names: value as string[] };
}

export type PrincipalLists<K extends string> =
  | { lists: Record<K, string[] | undefined> }
  | { lists: Record<K, string[] | undefined>; malformed: K[]; secretDerived: K[] };

export function readPrincipalLists<K extends string>(
  values: Record<K, unknown>
): PrincipalLists<K> {
  const lists = {} as Record<K, string[] | undefined>;
  const malformed: K[] = [];
  const secretDerived: K[] = [];
  for (const key of Object.keys(values) as K[]) {
    const value = values[key];
    const recorded = readRecordedPrincipals(value);
    if (recorded.kind === 'malformed') {
      malformed.push(key);
      if (holdsSecretDerivedEntry(value)) secretDerived.push(key);
    } else {
      lists[key] = recorded.kind === 'names' ? recorded.names : undefined;
    }
  }
  return malformed.length > 0 ? { lists, malformed, secretDerived } : { lists };
}

const SECRET_MASK = '***';

/** Match the mask only as a whole string (`a***b` is legitimate); `{{resolve:` matches anywhere. */
export function holdsSecretDerivedEntry(value: unknown): boolean {
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): boolean => {
    if (typeof v === 'string') return v === SECRET_MASK || v.includes('{{resolve:');
    if (typeof v !== 'object' || v === null || depth > 64 || seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) return v.some((e) => walk(e, depth + 1));
    return Object.entries(v).some(([k, e]) => walk(k, depth + 1) || walk(e, depth + 1));
  };
  return walk(value, 0);
}

export function onlySecretDerived<K extends string>(
  read: PrincipalLists<K>
): read is Extract<PrincipalLists<K>, { malformed: K[] }> {
  return 'malformed' in read && read.malformed.every((k) => read.secretDerived.includes(k));
}

export function recordedPrincipalsRepair(
  malformed: readonly string[],
  secretDerived: readonly string[],
  what: string,
  secretDerivedRepair: string
): string {
  const plain = malformed.filter((k) => !secretDerived.includes(k));
  const parts: string[] = [];
  if (plain.length > 0) {
    parts.push(
      `repair the recorded ${plain.join(' / ')} in state.json to a list of ${what} and re-run`
    );
  }
  if (secretDerived.length > 0) {
    parts.push(
      `the recorded ${secretDerived.join(' / ')} is secret-derived (cdkd keeps the dynamic ` +
        `reference or its mask in state), so do not write the name into state.json; ` +
        secretDerivedRepair
    );
  }
  return parts.join('; ');
}

export const SECRET_DERIVED_READ_LIVE =
  'cdkd reads it from IAM instead once every other list is well-formed';

export function recordedPrincipalLists(record: {
  resourceType: string;
  properties?: Record<string, unknown> | undefined;
}): Record<string, unknown> {
  const { properties = {} } = record;
  const keys = Object.hasOwn(RESOLVED_PREVIOUS_PRINCIPAL_KEYS, record.resourceType)
    ? RESOLVED_PREVIOUS_PRINCIPAL_KEYS[record.resourceType]!
    : [];
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(properties, key)).map((key) => [key, properties[key]])
  );
}

export const RESOLVED_PREVIOUS_PRINCIPAL_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::IAM::Policy': ['Roles', 'Groups', 'Users'],
  'AWS::IAM::UserToGroupAddition': ['Users'],
};

const ATTACHMENT_TARGET_KEY: Readonly<Record<string, string>> = {
  'AWS::IAM::Policy': 'PolicyName',
  'AWS::IAM::UserToGroupAddition': 'GroupName',
};

function holdsMask(value: unknown): boolean {
  if (typeof value === 'string') return value === SECRET_MASK;
  if (Array.isArray(value)) return value.some(holdsMask);
  if (typeof value === 'object' && value !== null) return Object.values(value).some(holdsMask);
  return false;
}

function providerRecordedTarget(resourceType: string, physicalId: string): string | undefined {
  if (resourceType !== 'AWS::IAM::Policy') return undefined;
  return physicalId.includes(':') ? physicalId.split(':')[0]! : physicalId;
}

/**
 * Drop, never substitute, unchanged secret references (rotation must still add the new user). All
 * or nothing; a recorded mask cannot be dropped.
 */
export function withUnchangedSecretPrincipalLists(
  resourceType: string,
  physicalId: string,
  previous: Record<string, unknown>,
  desiredRedacted: Record<string, unknown>
): { previous: Record<string, unknown>; dropped: string[] } {
  const untouched = { previous, dropped: [] as string[] };
  const keys = Object.prototype.hasOwnProperty.call(RESOLVED_PREVIOUS_PRINCIPAL_KEYS, resourceType)
    ? RESOLVED_PREVIOUS_PRINCIPAL_KEYS[resourceType]!
    : [];
  if (keys.length === 0) return untouched;
  const target = ATTACHMENT_TARGET_KEY[resourceType]!;
  const recordedTarget = previous[target];
  const derivedTarget = providerRecordedTarget(resourceType, physicalId);
  if (
    holdsSecretDerivedEntry(recordedTarget) ||
    JSON.stringify(recordedTarget) !== JSON.stringify(desiredRedacted[target]) ||
    (derivedTarget !== undefined && recordedTarget !== derivedTarget)
  ) {
    return untouched;
  }
  const rewritten: Array<[string, unknown[]]> = [];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(previous, key)) continue;
    const recorded = previous[key];
    if (!holdsSecretDerivedEntry(recorded)) continue;
    const redacted = desiredRedacted[key];
    if (!Array.isArray(recorded) || !Array.isArray(redacted) || holdsMask(recorded)) {
      return untouched;
    }
    const kept: unknown[] = [];
    for (const entry of recorded) {
      if (!holdsSecretDerivedEntry(entry)) {
        kept.push(entry);
        continue;
      }
      if (typeof entry !== 'string' || !redacted.includes(entry)) return untouched;
    }
    rewritten.push([key, kept]);
  }
  if (rewritten.length === 0) return untouched;
  const out: Record<string, unknown> = { ...previous };
  for (const [key, kept] of rewritten) out[key] = kept;
  return { previous: out, dropped: rewritten.map(([key]) => key) };
}
