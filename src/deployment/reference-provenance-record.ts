/**
 * Read these fields only via the validators here (malformed = absent); use Object.hasOwn, keys are
 * template text.
 */
import type { ReferenceProvenance, ResourceState, StackState } from '../types/state.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { isClientSafeRegion } from './intrinsic-resolver/account-drain.js';
import {
  MAX_REFERENCE_VERSIONS,
  hasPassProvenance,
  passProvenanceFor,
} from './secret-redaction/reference-provenance.js';
import type { RecordedSecretValues } from './secret-redaction/pairs.js';
import { dynamicReferenceTokens } from './secret-redaction/redact-path.js';
import { paddedPlaintextsIn } from './secret-redaction/pairs.js';
import { isSingleDynamicReferenceToken } from './secret-redaction/rules.js';
import {
  type ReferenceTrims,
  type TrimmedAtByToken,
  carryTrimmedAt,
  collectTrimmedAt,
  hasRowTrims,
  rowTrimEntry,
  trimsOfValue,
  validTrimmedAt,
  withTrimmedAt,
} from './trimmed-references.js';

const SSM_VERSION = /^[0-9]{1,10}$/;
const SECRETS_MANAGER_VERSION = /^[A-Za-z0-9_+=.@/-]{32,64}$/;

export function referenceTokensIn(value: unknown, into: Set<string> = new Set()): Set<string> {
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      if (!v.includes('{{resolve:')) return;
      for (const token of dynamicReferenceTokens(v)) into.add(token);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    if (v !== null && typeof v === 'object') {
      for (const item of Object.values(v as Record<string, unknown>)) walk(item);
    }
  };
  walk(value);
  return into;
}

export function recordReferenceTokens(record: {
  properties?: unknown;
  attributes?: unknown;
  observedProperties?: unknown;
}): Set<string> {
  const tokens = referenceTokensIn(record.properties);
  referenceTokensIn(record.attributes, tokens);
  referenceTokensIn(record.observedProperties, tokens);
  return tokens;
}

function versionShapeOf(token: string): RegExp | undefined {
  if (token.startsWith('{{resolve:secretsmanager:')) return SECRETS_MANAGER_VERSION;
  if (token.startsWith('{{resolve:ssm:') || token.startsWith('{{resolve:ssm-secure:')) {
    return SSM_VERSION;
  }
  return undefined;
}

export function isValidReferenceVersion(token: string, version: unknown): version is string {
  const shape = versionShapeOf(token);
  return shape !== undefined && typeof version === 'string' && shape.test(version);
}

export function validReferenceRegion(region: unknown): string | undefined {
  if (typeof region !== 'string') return undefined;
  return canonicalizeRegion(region) === region && isClientSafeRegion(region) ? region : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateReferenceProvenance(
  token: string,
  raw: unknown
): ReferenceProvenance | undefined {
  if (!isSingleDynamicReferenceToken(token) || !isPlainObject(raw)) return undefined;
  const versionsRaw = Object.hasOwn(raw, 'versions') ? raw['versions'] : undefined;
  const readRaw = Object.hasOwn(raw, 'readVersions') ? raw['readVersions'] : undefined;
  if (readRaw !== undefined) {
    if (!Array.isArray(readRaw)) return undefined;
    const all = Array.isArray(versionsRaw) ? versionsRaw : [];
    if (!readRaw.every((v) => all.includes(v))) return undefined;
  }
  const out: ReferenceProvenance = {};
  const region = validReferenceRegion(Object.hasOwn(raw, 'region') ? raw['region'] : undefined);
  if (region !== undefined) out.region = region;
  if (Object.hasOwn(raw, 'throughParameter') && raw['throughParameter'] === true) {
    out.throughParameter = true;
  }
  const trimmedAt = validTrimmedAt(Object.hasOwn(raw, 'trimmedAt') ? raw['trimmedAt'] : undefined);
  if (trimmedAt !== undefined) out.trimmedAt = trimmedAt;
  if (
    Array.isArray(versionsRaw) &&
    versionsRaw.length > 0 &&
    versionsRaw.length <= MAX_REFERENCE_VERSIONS &&
    versionsRaw.every((v) => isValidReferenceVersion(token, v)) &&
    (readRaw === undefined || readRaw.every((v) => typeof v === 'string'))
  ) {
    out.versions = [...new Set(versionsRaw as string[])].sort();
    if (readRaw !== undefined && readRaw.length > 0) {
      out.readVersions = [...new Set(readRaw as string[])].sort();
    }
    if (Object.hasOwn(raw, 'versionsSent') && raw['versionsSent'] === true) {
      out.versionsSent = true;
    }
  }
  return out;
}

/**
 * Persist this BEFORE sending another version, so a failed or killed send leaves no version
 * claimed.
 */
export function withTokenVersionsDropped(
  record: ResourceState,
  tokens: ReadonlySet<string>
): ResourceState {
  const field = referenceProvenanceOf(record);
  if (field === undefined || tokens.size === 0) return record;
  const out: Record<string, ReferenceProvenance> = { ...field };
  for (const token of tokens) {
    if (!Object.hasOwn(field, token)) continue;
    const { region, throughParameter, trimmedAt } = field[token]!;
    out[token] = {
      ...(region !== undefined && { region }),
      ...(throughParameter && { throughParameter }),
      ...(trimmedAt !== undefined && { trimmedAt }),
    };
  }
  return withReferenceProvenance(record, out);
}

/** Journaled previousState must not attest: a rollback may restore at a different version. */
export function withoutVersionAttestation<T extends ResourceState>(record: T): T {
  const field = record.referenceProvenance as unknown;
  if (!isPlainObject(field)) return record;
  if (
    !Object.values(field).some(
      (entry) => isPlainObject(entry) && Object.hasOwn(entry, 'versionsSent')
    )
  ) {
    return record;
  }
  const out: Record<string, unknown> = {};
  for (const [token, entry] of Object.entries(field)) {
    if (isPlainObject(entry) && Object.hasOwn(entry, 'versionsSent')) {
      const { versionsSent: _dropped, ...rest } = entry;
      out[token] = rest;
    } else {
      out[token] = entry;
    }
  }
  return { ...record, referenceProvenance: out as Record<string, ReferenceProvenance> };
}

export function referenceProvenanceOf(
  record: unknown
): Record<string, ReferenceProvenance> | undefined {
  if (!isPlainObject(record) || !Object.hasOwn(record, 'referenceProvenance')) return undefined;
  return validatedBag(record['referenceProvenance']);
}

function validatedBag(field: unknown): Record<string, ReferenceProvenance> | undefined {
  if (!isPlainObject(field)) return undefined;
  const out: Record<string, ReferenceProvenance> = Object.create(null) as Record<
    string,
    ReferenceProvenance
  >;
  for (const [token, raw] of Object.entries(field)) {
    const entry = validateReferenceProvenance(token, raw);
    if (entry !== undefined) out[token] = entry;
  }
  return { ...out };
}

export function recordedProvenanceOf(
  record: unknown,
  token: string
): ReferenceProvenance | undefined {
  if (!isPlainObject(record) || !Object.hasOwn(record, 'referenceProvenance')) return undefined;
  const field = record['referenceProvenance'];
  if (!isPlainObject(field) || !Object.hasOwn(field, token)) return undefined;
  return validateReferenceProvenance(token, field[token]);
}

export function recordedReferenceRegions(record: unknown): ReadonlyMap<string, string> | undefined {
  const field = referenceProvenanceOf(record);
  return field === undefined ? undefined : regionsOf(field);
}

export function recordedOutputReferenceRegions(
  state: unknown,
  outputKey: string
): ReadonlyMap<string, string> | undefined {
  const field = outputReferenceProvenanceOf(state, outputKey);
  return field === undefined ? undefined : regionsOf(field);
}

function regionsOf(
  field: Record<string, ReferenceProvenance>
): ReadonlyMap<string, string> | undefined {
  let out: Map<string, string> | undefined;
  for (const [token, entry] of Object.entries(field)) {
    if (entry.region === undefined) continue;
    (out ??= new Map()).set(token, entry.region);
  }
  return out;
}

export function keepHeldTokenProvenance<T extends ResourceState>(record: T): T {
  if (!hasReferenceProvenanceField(record)) return record;
  const field = record.referenceProvenance as unknown;
  if (!isPlainObject(field)) return record;
  const held = recordReferenceTokens(record);
  const keys = Object.keys(field);
  if (keys.every((token) => held.has(token))) return record;
  const kept: Record<string, ReferenceProvenance> = {};
  for (const token of keys) {
    if (held.has(token)) kept[token] = field[token] as ReferenceProvenance;
  }
  return { ...record, referenceProvenance: kept };
}

export function hasReferenceProvenanceField(record: unknown): boolean {
  return (
    isPlainObject(record) &&
    Object.hasOwn(record, 'referenceProvenance') &&
    record['referenceProvenance'] !== undefined
  );
}

export function outputReferenceProvenanceOf(
  state: unknown,
  outputKey: string
): Record<string, ReferenceProvenance> | undefined {
  if (!isPlainObject(state) || !Object.hasOwn(state, 'outputReferenceProvenance')) {
    return undefined;
  }
  const field = state['outputReferenceProvenance'];
  if (!isPlainObject(field) || !Object.hasOwn(field, outputKey)) return undefined;
  return validatedBag(field[outputKey]);
}

/** The trims of an output's stored value, as its stack's record marks them. */
export function outputTrimsOf(
  state: unknown,
  outputKey: string,
  value: unknown
): ReferenceTrims | undefined {
  const field = outputReferenceProvenanceOf(state, outputKey);
  if (field === undefined) return undefined;
  return trimsOfValue(value, '', (token) =>
    Object.hasOwn(field, token) ? field[token] : undefined
  );
}

type OutputProvenance = Record<string, Record<string, ReferenceProvenance>>;

function outputMarksText(field: OutputProvenance | undefined): string {
  const marks = Object.entries(field ?? {}).flatMap(([key, entries]) =>
    Object.entries(entries ?? {}).flatMap(([token, entry]) =>
      Object.entries(entry?.trimmedAt ?? {}).map(([at, edge]) =>
        JSON.stringify([key, token, at, edge])
      )
    )
  );
  return marks.sort().join('\n');
}

export function sameOutputTrims(
  a: OutputProvenance | undefined,
  b: OutputProvenance | undefined
): boolean {
  return outputMarksText(a) === outputMarksText(b);
}

/** The carried entries with this pass's marks: a value can be cut anew while its text is equal. */
export function withOutputTrimsOf(
  carried: OutputProvenance,
  resolved: OutputProvenance | undefined
): OutputProvenance {
  if (sameOutputTrims(carried, resolved)) return carried;
  const out = Object.create(null) as OutputProvenance;
  for (const key of new Set([...Object.keys(carried), ...Object.keys(resolved ?? {})])) {
    const before = Object.hasOwn(carried, key) ? carried[key]! : {};
    const now = resolved !== undefined && Object.hasOwn(resolved, key) ? resolved[key]! : {};
    const entries: Record<string, ReferenceProvenance> = {};
    for (const token of new Set([...Object.keys(before), ...Object.keys(now)])) {
      const { trimmedAt: _stale, ...rest } =
        (Object.hasOwn(before, token) ? before[token] : now[token]) ?? {};
      const trimmedAt = Object.hasOwn(now, token) ? now[token]!.trimmedAt : undefined;
      entries[token] = { ...rest, ...(trimmedAt !== undefined && { trimmedAt }) };
    }
    out[key] = entries;
  }
  return { ...out };
}

function persistable(token: string, entry: ReferenceProvenance | undefined): ReferenceProvenance {
  return (entry === undefined ? undefined : validateReferenceProvenance(token, entry)) ?? {};
}

export interface InPlaceWrite {
  createOnly: ReadonlyArray<readonly string[]> | 'all';
  attributesCarried: boolean;
}

function tokensUnderPaths(
  properties: unknown,
  paths: ReadonlyArray<readonly string[]>
): Set<string> {
  const out = new Set<string>();
  const descend = (value: unknown, path: readonly string[], at: number): void => {
    if (at === path.length) {
      referenceTokensIn(value, out);
      return;
    }
    if (Array.isArray(value)) {
      const next = path[at] === '*' ? at + 1 : at;
      for (const item of value) descend(item, path, next);
      return;
    }
    if (isPlainObject(value) && Object.hasOwn(value, path[at]!)) {
      descend(value[path[at]!], path, at + 1);
    }
  };
  for (const path of paths) descend(properties, path, 0);
  return out;
}

/**
 * In-place update: AWS keeps old values at create-only paths and carried attributes, so union
 * versions there.
 */
export function provenanceForWrittenRecord(
  args: WrittenRecordArgs
): Record<string, ReferenceProvenance> | undefined {
  const { record, sent, secrets, previous, inPlace } = args;
  const entries = writtenRecordEntries(args);
  const previousField = inPlace === undefined ? undefined : referenceProvenanceOf(previous);
  if (
    paddedPlaintextsIn(secrets) === undefined &&
    !hasRowTrims(secrets) &&
    !Object.values(previousField ?? {}).some((entry) => entry.trimmedAt !== undefined)
  ) {
    return entries;
  }
  const trimmed: TrimmedAtByToken = new Map();
  collectTrimmedAt(record.properties, sent?.properties, '/properties', [secrets], trimmed);
  collectTrimmedAt(record.attributes, sent?.attributes, '/attributes', [secrets], trimmed);
  const before = (token: string): ReferenceProvenance | undefined =>
    previousField !== undefined && Object.hasOwn(previousField, token)
      ? previousField[token]
      : undefined;
  // A leaf the update carried over is still the reference text, not what it stands for.
  carryTrimmedAt(record.properties, '/properties', before, trimmed, sent?.properties);
  carryTrimmedAt(
    record.attributes,
    '/attributes',
    (token) =>
      rowTrimEntry(secrets, token) ??
      (inPlace?.attributesCarried === true ? before(token) : undefined),
    trimmed,
    sent?.attributes
  );
  return withTrimmedAt(entries, trimmed);
}

interface WrittenRecordArgs {
  record: { properties?: unknown; attributes?: unknown; observedProperties?: unknown };
  /** The same record before redaction. */
  sent?: { properties?: unknown; attributes?: unknown };
  secrets: RecordedSecretValues | undefined;
  previous: ResourceState | undefined;
  inPlace: InPlaceWrite | undefined;
  walkWithoutPassProvenance?: boolean;
  /** Stamp versionsSent only where the caller proved the write sent that version. */
  attest?: ReadonlySet<string> | undefined;
}

function writtenRecordEntries(
  args: WrittenRecordArgs
): Record<string, ReferenceProvenance> | undefined {
  const { record, secrets, previous, inPlace, attest } = args;
  const previousField = inPlace === undefined ? undefined : referenceProvenanceOf(previous);
  if (
    !hasPassProvenance(secrets) &&
    previousField === undefined &&
    args.walkWithoutPassProvenance !== true
  ) {
    return undefined;
  }
  const tokens = recordReferenceTokens(record);
  if (tokens.size === 0) return undefined;
  let kept: Set<string> | undefined;
  if (inPlace !== undefined) {
    kept =
      inPlace.createOnly === 'all'
        ? tokens
        : tokensUnderPaths(record.properties, inPlace.createOnly);
    if (inPlace.attributesCarried) referenceTokensIn(record.attributes, kept);
  }
  const out: Record<string, ReferenceProvenance> = {};
  for (const token of [...tokens].sort()) {
    const pass = passProvenanceFor(secrets, token);
    if (kept === undefined || !kept.has(token)) {
      const entry = persistable(token, pass);
      if (
        attest?.has(token) === true &&
        entry.versions?.length === 1 &&
        entry.region !== undefined
      ) {
        entry.versionsSent = true;
      }
      out[token] = entry;
      continue;
    }
    const before =
      previousField !== undefined && Object.hasOwn(previousField, token)
        ? previousField[token]
        : undefined;
    if (pass === undefined) {
      // Carried, not sent by this write: never attest it.
      const { versionsSent: _carried, trimmedAt: _recomputed, ...carried } = before ?? {};
      out[token] = carried;
      continue;
    }
    out[token] = persistable(token, unionWithPrevious(pass, before));
  }
  return out;
}

/**
 * Only for a record that reads a reference through a parameter: AWS already holds the value, and
 * without the entry the next deploy would send it again. AWS's version is unknown, so none is kept.
 */
export function importedReferenceProvenance(
  properties: unknown,
  secrets: RecordedSecretValues,
  sent?: unknown
): Record<string, ReferenceProvenance> | undefined {
  const trimmed: TrimmedAtByToken = new Map();
  collectTrimmedAt(properties, sent, '/properties', [secrets], trimmed);
  const out: Record<string, ReferenceProvenance> = {};
  for (const token of referenceTokensIn(properties)) {
    const { region, throughParameter } = persistable(token, passProvenanceFor(secrets, token));
    out[token] = {
      ...(region !== undefined && { region }),
      ...(throughParameter && { throughParameter }),
    };
  }
  return trimmed.size > 0 || Object.values(out).some((entry) => entry.throughParameter)
    ? withTrimmedAt(out, trimmed)
    : undefined;
}

function unionWithPrevious(
  pass: ReferenceProvenance,
  before: ReferenceProvenance | undefined
): ReferenceProvenance {
  const out: ReferenceProvenance = {};
  if (pass.throughParameter === true) out.throughParameter = true;
  if (
    pass.region !== undefined &&
    (before?.region === undefined || before.region === pass.region)
  ) {
    out.region = pass.region;
  }
  if (pass.versions !== undefined && before?.versions !== undefined) {
    out.versions = [...new Set([...before.versions, ...pass.versions])].sort();
    if (pass.readVersions !== undefined) out.readVersions = [...pass.readVersions];
  }
  return out;
}

export function outputProvenanceForPersist(args: {
  outputs: Record<string, unknown>;
  resolvedThisRun: boolean;
  carriedFrom: Pick<StackState, 'outputs' | 'outputReferenceProvenance'> | undefined;
  sinkOf: (outputKey: string) => RecordedSecretValues | undefined;
  /** The outputs before redaction, and the bags of the passes that resolved them. */
  sent?: { outputs: Record<string, unknown>; secrets: readonly RecordedSecretValues[] };
}): Record<string, Record<string, ReferenceProvenance>> | undefined {
  const { outputs, resolvedThisRun, carriedFrom, sinkOf } = args;
  if (!resolvedThisRun) {
    return carriedFrom !== undefined && isPlainObject(carriedFrom.outputReferenceProvenance)
      ? carriedFrom.outputReferenceProvenance
      : undefined;
  }
  let out: Record<string, Record<string, ReferenceProvenance>> | undefined;
  for (const [outputKey, value] of Object.entries(outputs)) {
    const sink = sinkOf(outputKey);
    const trimmed: TrimmedAtByToken = new Map();
    if (args.sent !== undefined && Object.hasOwn(args.sent.outputs, outputKey)) {
      collectTrimmedAt(value, args.sent.outputs[outputKey], '', args.sent.secrets, trimmed);
    }
    if (!hasPassProvenance(sink) && trimmed.size === 0) continue;
    const tokens = referenceTokensIn(value);
    if (tokens.size === 0) continue;
    const resolved: Record<string, ReferenceProvenance> = {};
    for (const token of [...tokens].sort()) {
      resolved[token] = persistable(token, passProvenanceFor(sink, token));
    }
    const entries = withTrimmedAt(resolved, trimmed)!;
    // Null prototype: an Export.Name alias key is template text.
    out ??= Object.create(null) as Record<string, Record<string, ReferenceProvenance>>;
    out[outputKey] = entries;
  }
  return out === undefined ? undefined : { ...out };
}

export const KEEP_REFERENCE_PROVENANCE: unique symbol = Symbol('keep reference provenance');

export function withReferenceProvenance(
  record: ResourceState,
  field: Record<string, ReferenceProvenance> | undefined | typeof KEEP_REFERENCE_PROVENANCE
): ResourceState {
  if (field === KEEP_REFERENCE_PROVENANCE) return record;
  if (field === undefined && !Object.hasOwn(record, 'referenceProvenance')) return record;
  const { referenceProvenance: _previous, ...rest } = record;
  return field === undefined ? rest : { ...rest, referenceProvenance: field };
}
