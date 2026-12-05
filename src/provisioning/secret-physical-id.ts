/**
 * Physical ids that ARE a bearer credential (go-to-k/cdkd#5868).
 *
 * One per-type declaration: a type qualifies only when the id string itself
 * authenticates a caller. `AWS::AppSync::ApiKey`: its id is
 * `<apiId>|<apiKeyId>` (or, on a record imported before #5540, the key's ARN),
 * and the key is the `x-api-key` value. `AWS::CloudFormation::WaitConditionHandle`:
 * a pre-signed PUT URL whose query string is the signature (#6694). An IAM access key's id
 * (`AKIA...`) is the PUBLIC half of its pair, and a Secrets Manager secret's
 * id is its ARN, so neither qualifies.
 *
 * Two consumers: the derived-name judge adds the segment as a LOG-ONLY needle
 * (`secretNameNeedlesOf`), which masks every channel printing under a bound
 * bag, and the display helpers render it for a channel outside any bag (an
 * engine line naming an id no bag holds yet, `cdkd state`'s stdout). Never
 * what is persisted or exported: the id is the record's identity.
 *
 * Persisted holders of such an id, in plaintext by design: the state record,
 * the rollback journal's ops, and (go-to-k/cdkd#7746) a journal segment's
 * `restoredMoves` (`from` / `to` physical ids). Nothing prints the last one
 * today; a renderer of the journal that does must route each id through
 * {@link displayPhysicalId} with the logical id's type.
 */

import { isSecretValuedLeaf, isSensitiveAttributeName } from '../utils/stringify.js';

/**
 * The resource path of an ApiKey ARN, `apis/<apiId>/apikeys/<apiKeyId>`.
 * CloudFormation writes `apikeys/`; the ARN AppSync documents says `apikey/`.
 * The AppSync provider's `CFN_APPSYNC_ARN_RESOURCE_PATHS` reads this one.
 */
export const APPSYNC_APIKEY_ARN_RESOURCE_PATH = /^apis\/([^/|]+)\/apikeys?\/([^/|]+)$/;

/** An AppSync ARN, its resource path in group 2. */
const APPSYNC_ARN = /^arn:[^:]+:appsync:[^:]*:[^:]*:(.+)$/;

/**
 * The types {@link secretPhysicalIdSegment} declares a secret segment for. A
 * new type joins here AND in that function; `secret-physical-id-log.test.ts`
 * fails when the two disagree. Every engine and CLI line rendering a physical
 * id masks it through {@link displayPhysicalId}
 * (`scripts/check-secret-physical-id-log.ts`, go-to-k/cdkd#6716).
 */
export const SECRET_PHYSICAL_ID_TYPES: ReadonlySet<string> = new Set([
  'AWS::AppSync::ApiKey',
  'AWS::CloudFormation::WaitConditionHandle',
]);

/** Shortest segment matched INSIDE a longer value; a shorter one only whole. */
const SUBSTRING_FLOOR = 4;

/**
 * The display form of a secret segment: its last four characters. AppSync's
 * `maskedApiKeyId` is this function, so a key reads identically in the
 * provider's lines and the engine's.
 */
export function maskedSecretSegment(segment: string): string {
  return `****${segment.slice(-4)}`;
}

/**
 * The segment of `physicalId` that is a bearer credential, or `undefined` when
 * the type declares none. An ApiKey id in neither the `<apiId>|<apiKeyId>` nor
 * the ARN form is secret WHOLE: which part of a malformed id is the key cannot
 * be told, so it errs toward over-masking.
 */
export function secretPhysicalIdSegment(
  resourceType: unknown,
  physicalId: unknown
): string | undefined {
  if (typeof physicalId !== 'string' || physicalId === '') return undefined;
  if (typeof resourceType !== 'string' || !SECRET_PHYSICAL_ID_TYPES.has(resourceType)) {
    return undefined;
  }
  if (resourceType === 'AWS::CloudFormation::WaitConditionHandle') {
    // A pre-signed signal URL (#6694): its query string is the signature that
    // authorizes the PUT. A legacy placeholder id carries none.
    const query = physicalId.indexOf('?');
    return query >= 0 && query < physicalId.length - 1 ? physicalId.slice(query + 1) : undefined;
  }
  if (resourceType !== 'AWS::AppSync::ApiKey') return undefined;
  const parts = physicalId.split('|');
  if (parts.length === 2 && parts[0] !== '' && parts[1] !== '') return parts[1];
  const arn = APPSYNC_ARN.exec(physicalId);
  const path = arn ? APPSYNC_APIKEY_ARN_RESOURCE_PATH.exec(arn[1]!) : null;
  if (path) return path[2];
  return physicalId;
}

/** `text` with every occurrence of each of `segments` masked (longest first). */
function maskSegmentsInText(text: string, segments: readonly string[]): string {
  let out = text;
  for (const segment of segments) {
    if (out === segment) return maskedSecretSegment(segment);
    if (segment.length >= SUBSTRING_FLOOR && out.includes(segment)) {
      out = out.split(segment).join(maskedSecretSegment(segment));
    }
  }
  return out;
}

/**
 * `physicalId` with its secret segment rendered by {@link maskedSecretSegment};
 * any other id (and a non-string) is returned unchanged.
 */
export function displayPhysicalId<T>(resourceType: unknown, physicalId: T): T | string {
  const segment = secretPhysicalIdSegment(resourceType, physicalId);
  if (segment === undefined || typeof physicalId !== 'string') return physicalId;
  return maskSegmentsInText(physicalId, [segment]);
}

/**
 * A DISPLAY copy of `value` with every string VALUE holding one of `segments`
 * masked. Object keys are left as they are: a key is a name the record chose
 * (an attribute, a logical id), never the credential. The input is not touched;
 * no segments returns it as is.
 */
export function maskSecretSegmentsDeep<T>(value: T, segments: readonly string[]): T {
  if (segments.length === 0) return value;
  const ordered = [...new Set(segments)].sort((a, b) => b.length - a.length);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return maskSegmentsInText(v, ordered);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, child] of Object.entries(v)) out[k] = walk(child);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** The secret segment of one record-shaped value, if any. */
function segmentOfRecord(record: unknown): string | undefined {
  if (record === null || typeof record !== 'object') return undefined;
  const r = record as { resourceType?: unknown; physicalId?: unknown };
  return secretPhysicalIdSegment(r.resourceType, r.physicalId);
}

/** {@link maskSecretSegmentsDeep} of one record by its own segment. */
export function withSecretPhysicalIdMasked<T>(record: T): T {
  const segment = segmentOfRecord(record);
  return segment === undefined ? record : maskSecretSegmentsDeep(record, [segment]);
}

/** Every string leaf of `value`, walked depth-first. */
function stringLeavesOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringLeavesOf(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) stringLeavesOf(v, out);
  }
  return out;
}

/**
 * The string leaves of a nested-stack row's `attributes` its record names in
 * `secretNamedAttributes`: an `Outputs.<Key>` that carried a child's secret
 * (a child ApiKey's key judged by `secretNameNeedlesOf`), which only the
 * CHILD's record otherwise says is one. A local copy of
 * `secret-name-needles.ts`'s reader: importing it would close an import cycle.
 */
function secretNamedAttributeLeavesOf(record: unknown): string[] {
  if (record === null || typeof record !== 'object') return [];
  const r = record as {
    resourceType?: unknown;
    attributes?: unknown;
    secretNamedAttributes?: unknown;
  };
  if (r.resourceType !== 'AWS::CloudFormation::Stack') return [];
  const names = r.secretNamedAttributes;
  const attributes = r.attributes;
  if (!Array.isArray(names) || attributes === null || typeof attributes !== 'object') return [];
  const leaves: string[] = [];
  for (const name of names) {
    if (typeof name !== 'string' || !Object.hasOwn(attributes, name)) continue;
    for (const leaf of stringLeavesOf((attributes as Record<string, unknown>)[name])) {
      // The mask is no secret, and a reference is masked by its own arm.
      if (leaf !== '' && leaf !== '***' && !leaf.includes('{{resolve:')) leaves.push(leaf);
    }
  }
  return leaves;
}

/**
 * Shortest leaf a NAME judges a credential: such a name can hold a short
 * ordinary value (a `PasswordPolicy` of `strict`), which a substring mask
 * would then hide everywhere. `cdkd local`'s `NAMED_LEAF_FLOOR` is the same.
 */
const NAMED_CREDENTIAL_FLOOR = 16;

/**
 * The string leaves of a record's `attributes` that are a credential
 * (go-to-k/cdkd#7388): an attribute a provider records so that `Fn::GetAtt`
 * can serve it, such as an `AWS::IAM::AccessKey`'s `SecretAccessKey` or a
 * custom resource's `UserPoolClient.ClientSecret`. Judged by the leaf's
 * dotted path ({@link isSensitiveAttributeName}, so `MasterUserSecret.SecretArn`
 * stays visible) or the type's declaration, PER LEAF ({@link isSecretValuedLeaf}:
 * a credential struct's siblings stay visible, go-to-k/cdkd#7391).
 * State keeps the value, which `Fn::GetAtt` needs; only what prints is masked.
 */
export function credentialAttributeLeavesOf(record: unknown): string[] {
  if (record === null || typeof record !== 'object') return [];
  const r = record as { resourceType?: unknown; attributes?: unknown };
  const attributes = r.attributes;
  if (attributes === null || typeof attributes !== 'object' || Array.isArray(attributes)) return [];
  const type = typeof r.resourceType === 'string' ? r.resourceType : undefined;
  const leaves: string[] = [];
  // An explicit stack, not recursion: a stored value can nest deeper than the
  // call stack (`state show` renders such a record as `(unserializable)`).
  const pending: { path: string; value: unknown }[] = Object.entries(attributes).map(
    ([name, value]) => ({ path: name, value })
  );
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { path, value } = next;
    if (typeof value === 'string') {
      // A member UNDER a credential map / container can be any value (a
      // Region, `true`): only the credential path itself gets the short floor.
      const typed = isSecretValuedLeaf(type, path);
      const floor = typed === 'exact' ? SUBSTRING_FLOOR : NAMED_CREDENTIAL_FLOOR;
      const credential = typed !== false || isSensitiveAttributeName(path);
      if (credential && value.length >= floor && value !== '***') leaves.push(value);
    } else if (Array.isArray(value)) {
      // An element keeps its list's path: an index would defeat the `Arn` / `Id` suffix of a list named `SecretArn`.
      for (const v of value) pending.push({ path, value: v });
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) pending.push({ path: `${path}.${k}`, value: v });
    }
  }
  return leaves;
}

/** Every record of a stack state: its resources, orphans and superseded copies. */
function recordsOfState(state: unknown): unknown[] {
  if (state === null || typeof state !== 'object') return [];
  const s = state as { resources?: unknown; orphans?: unknown; supersededResources?: unknown };
  const records: unknown[] = [];
  if (s.resources !== null && typeof s.resources === 'object' && !Array.isArray(s.resources)) {
    records.push(...Object.values(s.resources));
  }
  for (const list of [s.orphans, s.supersededResources]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object') continue;
      records.push((entry as { state?: unknown }).state);
    }
  }
  return records;
}

/** {@link credentialAttributeLeavesOf} over every record of a stack state. */
export function credentialAttributeLeavesOfState(state: unknown): string[] {
  return recordsOfState(state).flatMap((record) => credentialAttributeLeavesOf(record));
}

/**
 * Every secret segment a stack state's records hold: its resources, its
 * rollback orphans (`orphans[].state`) and its superseded copies
 * (`supersededResources[].state`). Malformed containers read as empty.
 */
export function secretSegmentsOfState(state: unknown): string[] {
  const segments: string[] = [];
  for (const record of recordsOfState(state)) {
    const segment = segmentOfRecord(record);
    if (segment !== undefined) segments.push(segment);
    segments.push(...secretNamedAttributeLeavesOf(record));
  }
  return segments;
}

/**
 * What `cdkd state` masks in a stack state: its {@link secretSegmentsOfState}
 * plus its {@link credentialAttributeLeavesOfState} (go-to-k/cdkd#7388), which
 * stay out of the former: `cdkd local` matches those by its own floors.
 */
export function displaySecretSegmentsOfState(state: unknown): string[] {
  return [...secretSegmentsOfState(state), ...credentialAttributeLeavesOfState(state)];
}

/**
 * A DISPLAY copy of a whole stack state with every string value holding a key
 * masked: the records' ids and attributes, and every other place the key was
 * copied to (another resource's property, a stack output, an orphan or a
 * superseded copy). `segments` defaults to the state's own
 * ({@link displaySecretSegmentsOfState}); a nested tree passes the union of its
 * nodes', since a parent passes values to a child.
 */
export function withSecretPhysicalIdsMaskedInState<T>(
  state: T,
  segments: readonly string[] = displaySecretSegmentsOfState(state)
): T {
  return maskSecretSegmentsDeep(state, segments);
}
