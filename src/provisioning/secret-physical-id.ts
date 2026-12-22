/**
 * Mask for display only: persisted or exported physical ids stay plaintext, as they are the
 * record's identity.
 */

import { isSecretValuedLeaf, isSensitiveAttributeName } from '../utils/stringify.js';

/** CloudFormation writes `apikeys/`; the ARN AppSync documents says `apikey/`. */
export const APPSYNC_APIKEY_ARN_RESOURCE_PATH = /^apis\/([^/|]+)\/apikeys?\/([^/|]+)$/;

const APPSYNC_ARN = /^arn:[^:]+:appsync:[^:]*:[^:]*:(.+)$/;

export const SECRET_PHYSICAL_ID_TYPES: ReadonlySet<string> = new Set([
  'AWS::AppSync::ApiKey',
  'AWS::CloudFormation::WaitConditionHandle',
]);

const SUBSTRING_FLOOR = 4;

export function maskedSecretSegment(segment: string): string {
  return `****${segment.slice(-4)}`;
}

/** A malformed ApiKey id is masked whole: which part is the key cannot be told. */
export function secretPhysicalIdSegment(
  resourceType: unknown,
  physicalId: unknown
): string | undefined {
  if (typeof physicalId !== 'string' || physicalId === '') return undefined;
  if (typeof resourceType !== 'string' || !SECRET_PHYSICAL_ID_TYPES.has(resourceType)) {
    return undefined;
  }
  if (resourceType === 'AWS::CloudFormation::WaitConditionHandle') {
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

export function displayPhysicalId<T>(resourceType: unknown, physicalId: T): T | string {
  const segment = secretPhysicalIdSegment(resourceType, physicalId);
  if (segment === undefined || typeof physicalId !== 'string') return physicalId;
  return maskSegmentsInText(physicalId, [segment]);
}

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

function segmentOfRecord(record: unknown): string | undefined {
  if (record === null || typeof record !== 'object') return undefined;
  const r = record as { resourceType?: unknown; physicalId?: unknown };
  return secretPhysicalIdSegment(r.resourceType, r.physicalId);
}

export function withSecretPhysicalIdMasked<T>(record: T): T {
  const segment = segmentOfRecord(record);
  return segment === undefined ? record : maskSecretSegmentsDeep(record, [segment]);
}

function stringLeavesOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringLeavesOf(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) stringLeavesOf(v, out);
  }
  return out;
}

/** A local copy of `secret-name-needles.ts`'s reader: importing it would close an import cycle. */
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
      if (leaf !== '' && leaf !== '***' && !leaf.includes('{{resolve:')) leaves.push(leaf);
    }
  }
  return leaves;
}

/**
 * Keep equal to `cdkd local`'s `NAMED_LEAF_FLOOR`; a lower floor masks short ordinary values
 * everywhere.
 */
const NAMED_CREDENTIAL_FLOOR = 16;

export function credentialAttributeLeavesOf(record: unknown): string[] {
  if (record === null || typeof record !== 'object') return [];
  const r = record as { resourceType?: unknown; attributes?: unknown };
  const attributes = r.attributes;
  if (attributes === null || typeof attributes !== 'object' || Array.isArray(attributes)) return [];
  const type = typeof r.resourceType === 'string' ? r.resourceType : undefined;
  const leaves: string[] = [];
  // An explicit stack, not recursion: a stored value can nest deeper than the call stack.
  const pending: { path: string; value: unknown }[] = Object.entries(attributes).map(
    ([name, value]) => ({ path: name, value })
  );
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { path, value } = next;
    if (typeof value === 'string') {
      const typed = isSecretValuedLeaf(type, path);
      const floor = typed === 'exact' ? SUBSTRING_FLOOR : NAMED_CREDENTIAL_FLOOR;
      const credential = typed !== false || isSensitiveAttributeName(path);
      if (credential && value.length >= floor && value !== '***') leaves.push(value);
    } else if (Array.isArray(value)) {
      // List elements keep the list's path: an index would defeat the `Arn` / `Id` suffix check.
      for (const v of value) pending.push({ path, value: v });
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) pending.push({ path: `${path}.${k}`, value: v });
    }
  }
  return leaves;
}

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

export function credentialAttributeLeavesOfState(state: unknown): string[] {
  return recordsOfState(state).flatMap((record) => credentialAttributeLeavesOf(record));
}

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
 * Credential leaves stay out of `secretSegmentsOfState`: `cdkd local` matches those by its own
 * floors.
 */
export function displaySecretSegmentsOfState(state: unknown): string[] {
  return [...secretSegmentsOfState(state), ...credentialAttributeLeavesOfState(state)];
}

export function withSecretPhysicalIdsMaskedInState<T>(
  state: T,
  segments: readonly string[] = displaySecretSegmentsOfState(state)
): T {
  return maskSecretSegmentsDeep(state, segments);
}
