import { deadlineRetrySleep } from '../deployment/resource-deadline.js';

/**
 * Right after a write `AWSCURRENT` can still serve the previous version, so reads ask for the one
 * written. A write whose version is unknown must forget the id. Version ids only, never values.
 * Keyed by full ARN; a name or partial ARN matches an entry only where Secrets Manager would take
 * it for that secret: the same name and region, and for a partial ARN the same partition and
 * account. A bare name carries no account, so its reader checks the secret it got (#9805).
 */
const written = new Map<string, { readonly versionId: string; readonly at: number }>();

/** Covers the read lag only: past it `AWSCURRENT` is right, and may hold a write cdkd never saw. */
export const WRITTEN_VERSION_WINDOW_MS = 60_000;

/**
 * Counts every write cdkd made to a secret, known version or not, by full ARN or `name:<name>`
 * (a write named by a bare name or partial ARN); only a test reset clears it.
 */
const writes = new Map<string, number>();

interface SecretArn {
  readonly partition: string;
  readonly region: string;
  readonly account: string;
  /** With its random suffix stripped when the ARN is a full one. */
  readonly name: string;
  readonly full: boolean;
}

const ARN = /^arn:([^:]+):secretsmanager:([^:]+):(\d{12}):secret:(.+)$/;
const SUFFIX = /^(.+)-[A-Za-z0-9]{6}$/;

/** A full ARN reads as its secret; the bare name after `secret:` reads as a partial ARN too. */
function arnReadings(id: string): SecretArn[] {
  const m = ARN.exec(id);
  if (!m) return [];
  const [, partition, region, account, tail] = m as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  const out: SecretArn[] = [{ partition, region, account, name: tail, full: false }];
  const full = SUFFIX.exec(tail);
  if (full) out.push({ partition, region, account, name: full[1]!, full: true });
  return out;
}

/** Where a bare-name reference is read: its client's region. */
export interface SecretReadPlace {
  readonly region: string;
}

/** A full ARN names its own entry; read as a partial ARN, its whole tail is the name. */
function sameSecret(key: string, id: string, place: SecretReadPlace | undefined): boolean {
  if (key === id) return true;
  const entry = arnReadings(key).find((r) => r.full);
  if (!entry) return false;
  const partial = arnReadings(id)[0];
  if (partial !== undefined) {
    return (
      partial.name === entry.name &&
      partial.partition === entry.partition &&
      partial.region === entry.region &&
      partial.account === entry.account
    );
  }
  if (id.startsWith('arn:') || place === undefined) return false;
  return id === entry.name && place.region === entry.region;
}

function nameOf(id: string): string {
  const readings = arnReadings(id);
  return (readings.find((r) => r.full) ?? readings[0])?.name ?? id;
}

/** `...:secret:my-secret` may be the full ARN of `my` or a partial ARN of `my-secret`. */
function namesOf(id: string): string[] {
  const readings = arnReadings(id);
  return readings.length === 0 ? [id] : [...new Set(readings.map((r) => r.name))];
}

function countWrite(key: string): void {
  writes.set(key, (writes.get(key) ?? 0) + 1);
}

export function noteWrittenSecretVersion(
  ids: readonly unknown[],
  versionId: string | undefined
): void {
  for (const id of ids) {
    if (typeof id !== 'string' || id === '') continue;
    if (!arnReadings(id).some((r) => r.full)) {
      forgetWrittenSecretVersion([id]);
      continue;
    }
    countWrite(id);
    if (typeof versionId === 'string' && versionId !== '') {
      written.set(id, { versionId, at: Date.now() });
    } else written.delete(id);
  }
}

/** A bare name may be any region's or account's secret: every entry of that name goes. */
export function forgetWrittenSecretVersion(ids: readonly unknown[]): void {
  for (const id of ids) {
    if (typeof id !== 'string' || id === '') continue;
    const name = nameOf(id);
    const exact = written.has(id) || writes.has(id);
    for (const key of new Set([...written.keys(), ...writes.keys()])) {
      if (key.startsWith('name:')) continue;
      const broad = !id.startsWith('arn:') && nameOf(key) === name;
      if (key === id || broad || sameSecret(key, id, undefined)) {
        countWrite(key);
        written.delete(key);
      }
    }
    if (!exact) for (const n of namesOf(id)) countWrite(`name:${n}`);
  }
}

/** Cloud Control does not return the version it wrote. A resource policy writes no value. */
export function forgetSecretsWrittenThrough(resourceType: string, ids: readonly unknown[]): void {
  if (resourceType === 'AWS::SecretsManager::ResourcePolicy') return;
  if (resourceType.startsWith('AWS::SecretsManager::')) forgetWrittenSecretVersion(ids);
}

export function forgetAllWrittenSecretVersions(): void {
  written.clear();
  writes.clear();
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

/** Only a bare name needs its read region, and only if cdkd wrote a secret of that name. */
export function readPlaceMatters(secretId: string): boolean {
  for (const key of written.keys()) if (nameOf(key) === secretId) return true;
  for (const key of writes.keys()) {
    if (key === `name:${secretId}` || (!key.startsWith('name:') && nameOf(key) === secretId)) {
      return true;
    }
  }
  return false;
}

/** The version written and the secret it was written to, within the read lag. */
export function writtenSecretEntry(
  secretId: string,
  place?: SecretReadPlace
): { readonly versionId: string; readonly arn: string } | undefined {
  if (unknownWriters > 0) return undefined;
  const matches = [...written].filter(([key]) => sameSecret(key, secretId, place));
  if (matches.length !== 1) return undefined;
  const [arn, entry] = matches[0]!;
  if (Date.now() - entry.at > WRITTEN_VERSION_WINDOW_MS) return undefined;
  return { versionId: entry.versionId, arn };
}

export function writtenSecretVersion(
  secretId: string,
  place?: SecretReadPlace
): string | undefined {
  return writtenSecretEntry(secretId, place)?.versionId;
}

/** A value cached at an older count is stale, however long ago, whatever cleared the version. */
export function secretWriteCount(secretId: string, place?: SecretReadPlace): number {
  let count = 0;
  for (const n of namesOf(secretId)) count += writes.get(`name:${n}`) ?? 0;
  for (const [key, n] of writes) {
    if (!key.startsWith('name:') && sameSecret(key, secretId, place)) count += n;
  }
  return count;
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
