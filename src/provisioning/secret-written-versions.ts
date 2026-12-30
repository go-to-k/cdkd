import { deadlineRetrySleep } from '../deployment/resource-deadline.js';

/**
 * Right after a write `AWSCURRENT` can still serve the previous version, so reads ask for the one
 * written. A write whose version is unknown must forget the id. Version ids only, never values.
 */
const written = new Map<string, { readonly versionId: string; readonly at: number }>();

/** Covers the read lag only: past it `AWSCURRENT` is right, and may hold a write cdkd never saw. */
export const WRITTEN_VERSION_WINDOW_MS = 60_000;

export function noteWrittenSecretVersion(
  ids: readonly unknown[],
  versionId: string | undefined
): void {
  for (const id of ids) {
    if (typeof id !== 'string' || id === '') continue;
    if (typeof versionId === 'string' && versionId !== '') {
      written.set(id, { versionId, at: Date.now() });
    } else written.delete(id);
  }
}

export function forgetWrittenSecretVersion(ids: readonly unknown[]): void {
  for (const id of ids) if (typeof id === 'string') written.delete(id);
}

/** Cloud Control does not return the version it wrote. */
export function forgetSecretsWrittenThrough(resourceType: string, ids: readonly unknown[]): void {
  if (resourceType.startsWith('AWS::SecretsManager::')) forgetWrittenSecretVersion(ids);
}

export function forgetAllWrittenSecretVersions(): void {
  written.clear();
}

/** What each running custom resource was given; `undefined` names every secret. */
const unknownWriters = new Set<{ readonly given: string | undefined }>();

function secretName(arn: string): string | undefined {
  return /:secret:(.+)-[A-Za-z0-9]{6}$/.exec(arn)?.[1];
}

function mayWrite(given: string | undefined, secretId: string): boolean {
  if (given === undefined || given.includes(secretId)) return true;
  const name = secretName(secretId);
  return name !== undefined && given.includes(name);
}

/**
 * A custom resource's handler may write a secret it is given, by ARN or name, at any time while it
 * runs: call the returned end. Given nothing readable, it may write any.
 */
export function beginUnknownSecretWriter(...given: unknown[]): () => void {
  let text: string | undefined;
  try {
    text = given.some((g) => g === undefined) ? undefined : JSON.stringify(given);
  } catch {
    text = undefined;
  }
  const writer = { given: text };
  unknownWriters.add(writer);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    unknownWriters.delete(writer);
    for (const id of [...written.keys()]) if (mayWrite(writer.given, id)) written.delete(id);
  };
}

function suspended(secretId: string): boolean {
  for (const writer of unknownWriters) if (mayWrite(writer.given, secretId)) return true;
  return false;
}

export function writtenSecretVersion(secretId: string): string | undefined {
  const entry = written.get(secretId);
  if (entry === undefined || suspended(secretId)) return undefined;
  return Date.now() - entry.at <= WRITTEN_VERSION_WINDOW_MS ? entry.versionId : undefined;
}

/** Past the window too: a value cached before this write is stale however long ago it was. */
export function lastWrittenSecretVersion(secretId: string): string | undefined {
  return suspended(secretId) ? undefined : written.get(secretId)?.versionId;
}

export const writtenVersionReadDelays: { sleep?: (ms: number) => Promise<void> } = {};

const NOT_YET_READABLE_DELAYS_MS = [250, 500, 1000, 2000, 4000, 4000, 4000];

export async function readWrittenVersion<T>(read: () => Promise<T>, waits: boolean): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const name = (error as { name?: unknown } | null)?.name;
      if (!waits || name !== 'ResourceNotFoundException') throw error;
      const delay = NOT_YET_READABLE_DELAYS_MS[attempt];
      if (delay === undefined) throw error;
      await deadlineRetrySleep(delay, error, writtenVersionReadDelays.sleep);
    }
  }
}
