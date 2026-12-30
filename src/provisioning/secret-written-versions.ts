import { deadlineRetrySleep } from '../deployment/resource-deadline.js';

/**
 * Right after a write `AWSCURRENT` can still serve the previous version, so reads ask for the one
 * written. A write whose version is unknown must forget the id. Version ids only, never values.
 */
const written = new Map<string, string>();

export function noteWrittenSecretVersion(
  ids: readonly unknown[],
  versionId: string | undefined
): void {
  for (const id of ids) {
    if (typeof id !== 'string' || id === '') continue;
    if (typeof versionId === 'string' && versionId !== '') written.set(id, versionId);
    else written.delete(id);
  }
}

export function forgetWrittenSecretVersion(ids: readonly unknown[]): void {
  for (const id of ids) if (typeof id === 'string') written.delete(id);
}

/** Cloud Control does not return the version it wrote. */
export function forgetSecretsWrittenThrough(resourceType: string, ids: readonly unknown[]): void {
  if (resourceType.startsWith('AWS::SecretsManager::')) forgetWrittenSecretVersion(ids);
}

/** A custom resource's handler may write any secret. */
export function forgetAllWrittenSecretVersions(): void {
  written.clear();
}

export function writtenSecretVersion(secretId: string): string | undefined {
  return written.get(secretId);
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
