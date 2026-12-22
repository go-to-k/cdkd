/**
 * The handle URL is a bearer credential: never log it. The versioned bucket keeps every signal PUT
 * as its own version.
 */

import { randomUUID } from 'node:crypto';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getAwsClients } from '../utils/aws-clients.js';
import { rebuildClientForBucketRegion } from '../utils/bucket-region-client.js';
import { expectedOwnerParam } from '../utils/expected-bucket-owner.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { purgeNoncurrentKeyVersions } from '../state/s3-noncurrent-version-purge.js';
import { listSignalVersions } from './wait-condition-signal-versions.js';
import { WAIT_CONDITION_SIGNAL_PREFIX } from '../state/state-prefix.js';

/**
 * 12 hours matches CloudFormation; longer only widens the window in which the bearer URL is
 * usable.
 */
export const SIGNAL_URL_EXPIRES_IN_SECONDS = 12 * 60 * 60;

export const MAX_SIGNAL_BYTES = 64 * 1024;

export { LEGACY_HANDLE_ID_PREFIX } from './wait-condition-handle-id.js';
import { isLegacyHandleId } from './wait-condition-handle-id.js';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SIGNAL_KEY = new RegExp(
  `^${WAIT_CONDITION_SIGNAL_PREFIX}/[A-Za-z0-9]{1,255}-${UUID}\\.json$`
);

/** Deletion guard for `cdkd gc`: accept only keys `signalKeyFor` mints. */
export function isSignalKey(key: string): boolean {
  return SIGNAL_KEY.test(key);
}

export function signalKeyFor(logicalId: string): string {
  return `${WAIT_CONDITION_SIGNAL_PREFIX}/${logicalId}-${randomUUID()}.json`;
}

export type HandleUrlVerdict =
  | { kind: 'ours'; key: string }
  | { kind: 'legacy' }
  | { kind: 'foreign' };

export function classifyHandleUrl(handle: string, bucket: string): HandleUrlVerdict {
  if (isLegacyHandleId(handle)) return { kind: 'legacy' };
  let parsed: URL;
  try {
    parsed = new URL(handle);
  } catch {
    return { kind: 'foreign' };
  }
  const marker = `/${WAIT_CONDITION_SIGNAL_PREFIX}/`;
  const at = parsed.pathname.lastIndexOf(marker);
  if (at < 0) return { kind: 'foreign' };
  let key: string;
  try {
    key = decodeURIComponent(parsed.pathname.slice(at + 1));
  } catch {
    return { kind: 'foreign' };
  }
  if (!SIGNAL_KEY.test(key)) return { kind: 'foreign' };
  const before = parsed.pathname.slice(0, at);
  const sameBucket =
    before === `/${bucket}` || (before === '' && parsed.hostname.startsWith(`${bucket}.`));
  return sameBucket ? { kind: 'ours', key } : { kind: 'foreign' };
}

export interface WaitConditionSignal {
  status: 'SUCCESS' | 'FAILURE';
  uniqueId: string;
  data: string;
  reason: string;
}

/** The body is untrusted (any URL holder writes it): read only the documented fields. */
export function parseSignalBody(body: string): WaitConditionSignal | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return undefined;
  const d = doc as Record<string, unknown>;
  const status = typeof d['Status'] === 'string' ? d['Status'].toUpperCase() : undefined;
  if (status !== 'SUCCESS' && status !== 'FAILURE') return undefined;
  const text = (v: unknown): string =>
    v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  return {
    status,
    uniqueId: text(d['UniqueId']),
    data: text(d['Data']),
    reason: text(d['Reason']),
  };
}

export type SignalVerdict =
  | { state: 'pending'; successes: number }
  | { state: 'failed'; signal: WaitConditionSignal }
  | { state: 'succeeded'; data: Record<string, string> };

export function evaluateSignals(
  signals: readonly WaitConditionSignal[],
  count: number
): SignalVerdict {
  const data = new Map<string, string>();
  if (count <= 0) return { state: 'succeeded', data: {} };
  for (const signal of signals) {
    if (signal.status === 'FAILURE') return { state: 'failed', signal };
    data.set(signal.uniqueId, signal.data);
    if (data.size >= count) return { state: 'succeeded', data: Object.fromEntries(data) };
  }
  return { state: 'pending', successes: data.size };
}

export class WaitConditionSignalStore {
  private bucket: string | undefined;
  private readonly clients = new WeakMap<S3Client, Promise<S3Client>>();
  private readonly logger = getLogger().child('WaitConditionSignalStore');

  setBucket(bucket: string): void {
    this.bucket = bucket;
  }

  requireBucket(): string {
    if (this.bucket === undefined || this.bucket === '') {
      throw new Error(
        'No cdkd state bucket is configured, so no wait condition signal URL can be issued.'
      );
    }
    return this.bucket;
  }

  private client(): Promise<S3Client> {
    const base = getAwsClients().s3;
    const bucket = this.requireBucket();
    let resolved = this.clients.get(base);
    if (resolved === undefined) {
      resolved = rebuildClientForBucketRegion(base, bucket, {
        reuseClientCredentials: true,
        tolerateNonStandardClient: true,
      }).then((rebuilt) => rebuilt ?? base);
      this.clients.set(base, resolved);
      resolved.catch(() => {
        if (this.clients.get(base) === resolved) this.clients.delete(base);
      });
    }
    return resolved;
  }

  /** A SigV4 URL cannot outlive temporary signing credentials. */
  async issueSignalUrl(
    logicalId: string
  ): Promise<{ url: string; key: string; expiresAt: Date; limitedByCredentials: boolean }> {
    const bucket = this.requireBucket();
    const client = await this.client();
    const key = signalKeyFor(logicalId);
    const url = await getSignedUrl(client, new PutObjectCommand({ Bucket: bucket, Key: key }), {
      expiresIn: SIGNAL_URL_EXPIRES_IN_SECONDS,
    });
    let expiresAt = new Date(Date.now() + SIGNAL_URL_EXPIRES_IN_SECONDS * 1000);
    let limitedByCredentials = false;
    try {
      const provider = (client as { config?: { credentials?: unknown } }).config?.credentials;
      const creds =
        typeof provider === 'function'
          ? ((await (provider as () => Promise<unknown>)()) as { expiration?: unknown })
          : undefined;
      if (creds?.expiration instanceof Date && creds.expiration < expiresAt) {
        expiresAt = creds.expiration;
        limitedByCredentials = true;
      }
    } catch {
      // The URL is already signed; its lifetime is only reported.
    }
    return { url, key, expiresAt, limitedByCredentials };
  }

  async readSignals(
    key: string,
    seen: Map<string, WaitConditionSignal | null>,
    maxVersions = Infinity
  ): Promise<WaitConditionSignal[]> {
    const bucket = this.requireBucket();
    const client = await this.client();
    const owner = await expectedOwnerParam(client);
    const versions = await listSignalVersions(client, bucket, key, owner);
    if (versions.length > maxVersions) {
      throw Object.assign(
        new Error(`${versions.length} signal versions exceed the limit of ${maxVersions}`),
        { name: 'WaitConditionSignalFlood' }
      );
    }
    const signals: WaitConditionSignal[] = [];
    for (const { versionId, size } of versions) {
      if (!seen.has(versionId)) {
        seen.set(versionId, await this.readVersion(client, bucket, key, versionId, size, owner));
      }
      const signal = seen.get(versionId);
      if (signal) signals.push(signal);
    }
    return signals;
  }

  private async readVersion(
    client: S3Client,
    bucket: string,
    key: string,
    versionId: string,
    size: number,
    owner: { ExpectedBucketOwner?: string }
  ): Promise<WaitConditionSignal | null> {
    if (size === 0) return null;
    if (size > MAX_SIGNAL_BYTES) {
      this.logger.warn(
        safeMsg`Ignoring a wait condition signal of ${size} bytes (over ${MAX_SIGNAL_BYTES}).`
      );
      return null;
    }
    const response = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId, ...owner })
    );
    const body = (await response.Body?.transformToString()) ?? '';
    const signal = parseSignalBody(body);
    if (signal === undefined) {
      // Log only the body's length: the content is whatever the URL holder sent.
      this.logger.warn(
        safeMsg`Ignoring a wait condition signal that is not a {"Status": "SUCCESS" | "FAILURE", ...} document (${body.length} bytes).`
      );
      return null;
    }
    return signal;
  }

  async deleteSignals(key: string): Promise<void> {
    try {
      await this.removeSignalObjects(key);
    } catch (error) {
      const failure = describeAwsFailure(error);
      this.logger.warn(
        safeMsg`Could not remove the wait condition signal object ${key}: ${failure.summary}`
      );
      this.logger.debug(safeMsg`Signal object delete failure detail: ${failure.detail}`);
    }
  }

  async removeSignalObjects(key: string): Promise<void> {
    if (!isSignalKey(key)) {
      throw new Error('Refusing to delete a key that is not a wait condition signal key.');
    }
    const bucket = this.requireBucket();
    const client = await this.client();
    const owner = await expectedOwnerParam(client);
    const deleted = await client.send(
      new DeleteObjectCommand({ Bucket: bucket, Key: key, ...owner })
    );
    await purgeNoncurrentKeyVersions(client, bucket, [key], { requestFields: owner });
    // The delete leaves a marker on the versioned bucket and no lifecycle rule covers it: delete
    // it by version id.
    if (deleted.DeleteMarker === true && typeof deleted.VersionId === 'string') {
      await client.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: key,
          VersionId: deleted.VersionId,
          ...owner,
        })
      );
    }
  }
}
