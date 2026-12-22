import type { RepositoryTrigger, RepositoryTriggerEventEnum } from '@aws-sdk/client-codecommit';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';

export interface CfnTag {
  Key?: unknown;
  Value?: unknown;
}

export function toSdkTagMap(tags: CfnTag[] | undefined): Record<string, string> | undefined {
  if (!tags || tags.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const tag of tags) {
    if (typeof tag?.Key !== 'string' || tag.Key.length === 0) continue;
    const value = tag.Value;
    out[tag.Key] =
      typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : '';
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function tagMapsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((k) => b[k] === a[k]);
}

export interface CfnCode {
  BranchName?: unknown;
  S3?: {
    Bucket?: unknown;
    Key?: unknown;
    ObjectVersion?: unknown;
  };
}

export interface CfnTrigger {
  Name?: unknown;
  DestinationArn?: unknown;
  CustomData?: unknown;
  Branches?: unknown;
  Events?: unknown;
}

export const DEFAULT_SEED_BRANCH = 'main';

function scalarToString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** `PutRepositoryTriggers` rejects null `branches`; `[]` means all branches. */
export function toSdkTriggers(triggers: CfnTrigger[] | undefined): RepositoryTrigger[] {
  if (!Array.isArray(triggers) || triggers.length === 0) return [];
  return triggers.map((t) => {
    const events: unknown[] = Array.isArray(t?.Events) ? t.Events : [];
    const branches: unknown[] = Array.isArray(t?.Branches) ? t.Branches : [];
    const trigger: RepositoryTrigger = {
      name: scalarToString(t?.Name),
      destinationArn: scalarToString(t?.DestinationArn),
      events: events.map((e) => scalarToString(e)) as RepositoryTriggerEventEnum[],
      branches: branches.map((b) => scalarToString(b)),
    };
    if (t?.CustomData !== undefined && t.CustomData !== null) {
      trigger.customData = scalarToString(t.CustomData);
    }
    return trigger;
  });
}

export function triggersEqual(a: RepositoryTrigger[], b: RepositoryTrigger[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export const RECORDED_IDENTITY_DELETE_GUARD = 'delete-recorded-identity';

/** A MASKED id counts as none: comparing it would refuse the resource's own repository. */
export function recordedRepositoryId(
  attributes: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  const value = attributes?.['RepositoryId'];
  return typeof value === 'string' && value.length > 0 && !holdsSecretDerivedEntry(value)
    ? value
    : undefined;
}

export function recordedRepositoryIdMasked(
  attributes: Readonly<Record<string, unknown>> | undefined
): boolean {
  const value = attributes?.['RepositoryId'];
  return typeof value === 'string' && holdsSecretDerivedEntry(value);
}

// `PutRepositoryTriggers` replaces the whole set, so a malformed list must never read as empty.

export type RepoListKind = 'Triggers' | 'Tags';
export type RepoListSide = 'desired' | 'recorded';

export type RepoListRead =
  | { kind: 'list'; items: Record<string, unknown>[] }
  | { kind: 'malformed'; onlySecret: boolean };

export const REPO_LIST_WHAT: Record<RepoListKind, string> = {
  Triggers: 'triggers with a Name, a string DestinationArn and list-valued Events / Branches',
  Tags: 'tags with a string Key',
};

function isScalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isScalarList(value: unknown): boolean {
  return value == null || (Array.isArray(value) && value.every(isScalar));
}

/**
 * In an identity member, a secret reference or mask is malformed on the desired side only;
 * recorded state legitimately holds one.
 */
function isWellFormedRepoEntry(
  kind: RepoListKind,
  entry: unknown,
  side: RepoListSide,
  ignoreSecrets = false
): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  const identity = kind === 'Tags' ? [e['Key']] : [scalarToString(e['Name']), e['DestinationArn']];
  if (!identity.every(isNonEmptyString)) return false;
  if (side === 'desired' && !ignoreSecrets && identity.some((v) => holdsSecretDerivedEntry(v))) {
    return false;
  }
  return kind === 'Tags' || (isScalarList(e['Events']) && isScalarList(e['Branches']));
}

export function readRepoList(kind: RepoListKind, value: unknown, side: RepoListSide): RepoListRead {
  if (value === undefined || value === null) return { kind: 'list', items: [] };
  if (Array.isArray(value) && value.every((e) => isWellFormedRepoEntry(kind, e, side))) {
    return { kind: 'list', items: value as Record<string, unknown>[] };
  }
  return {
    kind: 'malformed',
    onlySecret:
      Array.isArray(value) && value.every((e) => isWellFormedRepoEntry(kind, e, side, true)),
  };
}

export function triggersToCfn(
  triggers: readonly RepositoryTrigger[] | undefined
): Array<Record<string, unknown>> {
  return (triggers ?? []).map((t) => ({
    Name: t.name ?? '',
    DestinationArn: t.destinationArn ?? '',
    ...(t.customData !== undefined && { CustomData: t.customData }),
    Branches: [...(t.branches ?? [])],
    Events: [...(t.events ?? [])],
  }));
}

export function canonicalizeTriggers(properties: Record<string, unknown>): Record<string, unknown> {
  const list = properties['Triggers'];
  if (!Array.isArray(list)) return properties;
  const asStrings = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((m) => scalarToString(m)) : [];
  let changed = false;
  const next = list.map((entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const t = entry as Record<string, unknown>;
    const out: Record<string, unknown> = { ...t };
    for (const key of ['Name', 'DestinationArn']) {
      if (key in t && typeof t[key] !== 'string') out[key] = scalarToString(t[key]);
    }
    if (t['CustomData'] === null) delete out['CustomData'];
    else if (t['CustomData'] !== undefined && typeof t['CustomData'] !== 'string') {
      out['CustomData'] = scalarToString(t['CustomData']);
    }
    out['Branches'] = asStrings(t['Branches']);
    out['Events'] = asStrings(t['Events']);
    const same =
      Object.keys(out).length === Object.keys(t).length &&
      Object.keys(out).every((k) => JSON.stringify(out[k]) === JSON.stringify(t[k]));
    if (same) return entry;
    changed = true;
    return out;
  });
  return changed ? { ...properties, Triggers: next } : properties;
}
