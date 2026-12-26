import type { RecordedSecretValues } from './pairs.js';
import type { ReferenceProvenance } from '../../types/state.js';

export type ReferenceRoute = 'literal' | 'read';

export interface ReferenceResolution {
  region: string | undefined;
  version: string | undefined;
  route: ReferenceRoute;
  throughParameter?: true;
}

interface PassEntry {
  regions: Set<string>;
  regionUnknown: boolean;
  versions: Set<string>;
  versionUnknown: boolean;
  readVersions: Set<string>;
  /** The versions of today, where the recorded one could not be read. */
  servedInstead?: Set<string>;
  throughParameter?: true;
}

const passProvenanceOf = new WeakMap<RecordedSecretValues, Map<string, PassEntry>>();

/** False once a producer's record named the version: the value moves with that producer. */
const givenNow = new WeakMap<RecordedSecretValues, Map<string, boolean>>();

/** `given`: a template spells the reference out, so its value is the one of today on every read. */
export function noteGivenNow(secrets: RecordedSecretValues, token: string, given: boolean): void {
  const table = givenNowTableFor(secrets);
  table.set(token, given && table.get(token) !== false);
}

function givenNowTableFor(secrets: RecordedSecretValues): Map<string, boolean> {
  let table = givenNow.get(secrets);
  if (table === undefined) givenNow.set(secrets, (table = new Map()));
  return table;
}

/** For a value of another resource: only a nested stack hands on what its template spells out. */
export function carryGivenNow(
  from: RecordedSecretValues,
  to: RecordedSecretValues,
  throughNestedStack: boolean
): void {
  for (const token of passProvenanceOf.get(from)?.keys() ?? []) {
    noteGivenNow(to, token, throughNestedStack && isGivenNow(from, token));
  }
}

/** Whether another version of the reference is a rotation alone, which sends nothing. */
export function isGivenNow(secrets: RecordedSecretValues, token: string): boolean {
  return givenNow.get(secrets)?.get(token) ?? passReadVersionsFor(secrets, token) === undefined;
}

export const MAX_REFERENCE_VERSIONS = 8;

function provenanceTableFor(secrets: RecordedSecretValues): Map<string, PassEntry> {
  let table = passProvenanceOf.get(secrets);
  if (table === undefined) {
    table = new Map();
    passProvenanceOf.set(secrets, table);
  }
  return table;
}

export function shareReferenceProvenance(
  view: RecordedSecretValues,
  pass: RecordedSecretValues
): void {
  passProvenanceOf.set(view, provenanceTableFor(pass));
  givenNow.set(view, givenNowTableFor(pass));
}

function entryFor(secrets: RecordedSecretValues, token: string): PassEntry {
  const table = provenanceTableFor(secrets);
  let entry = table.get(token);
  if (entry === undefined) {
    entry = {
      regions: new Set(),
      regionUnknown: false,
      versions: new Set(),
      versionUnknown: false,
      readVersions: new Set(),
    };
    table.set(token, entry);
  }
  return entry;
}

export function recordReferenceResolution(
  secrets: RecordedSecretValues,
  token: string,
  resolution: ReferenceResolution
): void {
  const entry = entryFor(secrets, token);
  if (resolution.throughParameter === true) entry.throughParameter = true;
  if (resolution.region === undefined) entry.regionUnknown = true;
  else entry.regions.add(resolution.region);
  if (resolution.version === undefined) {
    entry.versionUnknown = true;
    return;
  }
  entry.versions.add(resolution.version);
  if (resolution.route === 'read') entry.readVersions.add(resolution.version);
}

/** A missing region or version is UNKNOWN, never "nothing": the union must drop that arm. */
export function recordReferenceProvenanceEntry(
  secrets: RecordedSecretValues,
  token: string,
  provenance: ReferenceProvenance,
  route: ReferenceRoute
): void {
  const entry = entryFor(secrets, token);
  if (provenance.region === undefined) entry.regionUnknown = true;
  else entry.regions.add(provenance.region);
  if (provenance.versions === undefined || provenance.versions.length === 0) {
    entry.versionUnknown = true;
    return;
  }
  for (const version of provenance.versions) {
    entry.versions.add(version);
    if (route === 'read') entry.readVersions.add(version);
  }
  if (route === 'literal') {
    for (const version of provenance.readVersions ?? []) entry.readVersions.add(version);
  }
}

export function noteServedInstead(
  secrets: RecordedSecretValues,
  token: string,
  version: string
): void {
  (entryFor(secrets, token).servedInstead ??= new Set()).add(version);
}

/** The versions of a secret that the values of this pass hold: what a comparison asks for. */
export function versionsServedFor(
  secrets: RecordedSecretValues | undefined,
  token: string
): readonly string[] | undefined {
  const instead = secrets && passProvenanceOf.get(secrets)?.get(token)?.servedInstead;
  return instead === undefined ? passProvenanceFor(secrets, token)?.versions : [...instead];
}

/** For a parameter handed on: the stack above took the token out of a parameter or a mapping. */
export function markThroughParameter(secrets: RecordedSecretValues, token: string): void {
  entryFor(secrets, token).throughParameter = true;
}

export function mergeReferenceProvenance(
  from: RecordedSecretValues,
  to: RecordedSecretValues
): void {
  if (from !== to) {
    for (const [token, given] of givenNow.get(from) ?? []) noteGivenNow(to, token, given);
  }
  const source = passProvenanceOf.get(from);
  if (source === undefined || from === to) return;
  for (const [token, entry] of source) {
    const target = entryFor(to, token);
    for (const region of entry.regions) target.regions.add(region);
    target.regionUnknown ||= entry.regionUnknown;
    for (const version of entry.versions) target.versions.add(version);
    target.versionUnknown ||= entry.versionUnknown;
    for (const version of entry.readVersions) target.readVersions.add(version);
    for (const version of entry.servedInstead ?? []) {
      (target.servedInstead ??= new Set()).add(version);
    }
    if (entry.throughParameter === true) target.throughParameter = true;
  }
}

export function hasPassProvenance(secrets: RecordedSecretValues | undefined): boolean {
  if (secrets === undefined) return false;
  const table = passProvenanceOf.get(secrets);
  return table !== undefined && table.size > 0;
}

export function resolvedThroughParameter(secrets: RecordedSecretValues): boolean {
  return [...(passProvenanceOf.get(secrets)?.values() ?? [])].some(
    (entry) => entry.throughParameter === true
  );
}

export function passProvenanceFor(
  secrets: RecordedSecretValues | undefined,
  token: string
): ReferenceProvenance | undefined {
  if (secrets === undefined) return undefined;
  const entry = passProvenanceOf.get(secrets)?.get(token);
  if (entry === undefined) return undefined;
  return finalize(entry);
}

export function passReadVersionsFor(
  secrets: RecordedSecretValues | undefined,
  token: string
): ReadonlySet<string> | undefined {
  if (secrets === undefined) return undefined;
  const read = passProvenanceOf.get(secrets)?.get(token)?.readVersions;
  return read === undefined || read.size === 0 ? undefined : read;
}

function finalize(entry: PassEntry): ReferenceProvenance {
  const out: ReferenceProvenance = {};
  if (!entry.regionUnknown && entry.regions.size === 1) {
    out.region = [...entry.regions][0]!;
  }
  if (
    !entry.versionUnknown &&
    entry.versions.size > 0 &&
    entry.versions.size <= MAX_REFERENCE_VERSIONS
  ) {
    out.versions = [...entry.versions].sort();
    if (entry.readVersions.size > 0) out.readVersions = [...entry.readVersions].sort();
  }
  if (entry.throughParameter === true) out.throughParameter = true;
  return out;
}

export function snapshotPassProvenance(
  secrets: RecordedSecretValues | undefined
): ReadonlyMap<string, ReferenceProvenance> | undefined {
  if (secrets === undefined) return undefined;
  const table = passProvenanceOf.get(secrets);
  if (table === undefined || table.size === 0) return undefined;
  const out = new Map<string, ReferenceProvenance>();
  for (const [token, entry] of table) out.set(token, finalize(entry));
  return out;
}
