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

let unknownWriters = 0;

/**
 * A custom resource's handler may write any secret at any time while it runs, one its properties
 * never name included (its function's environment): call the returned end.
 */
export function beginUnknownSecretWriter(): () => void {
  unknownWriters++;
  written.clear();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    unknownWriters--;
    written.clear();
  };
}

export function writtenSecretVersion(secretId: string): string | undefined {
  const entry = written.get(secretId);
  if (entry === undefined || unknownWriters > 0) return undefined;
  return Date.now() - entry.at <= WRITTEN_VERSION_WINDOW_MS ? entry.versionId : undefined;
}

/** Past the window too: a value cached before this write is stale however long ago it was. */
export function lastWrittenSecretVersion(secretId: string): string | undefined {
  return unknownWriters > 0 ? undefined : written.get(secretId)?.versionId;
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
