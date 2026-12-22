import type { S3StateBackend } from '../s3-state-backend.js';
import {
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { CrossPrefixReadError, isNotImplemented } from '../cross-prefix-stack-scan.js';
import { RetainedTimeUnconfirmedError } from '../retained-time.js';
import {
  KEPT_AT_CLOCK_TOLERANCE_MS,
  type RetainedResource,
  parseRetainedResources,
  registryMarkerPrefix,
  isConditionalConflict,
  isConditionFailure,
  isNoSuchKey,
} from './shared.js';

export async function loadRetainedResources(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<RetainedResource[]> {
  return (await this.loadRetainedRecord(stackName, region)) ?? [];
}

export async function loadRetainedRecord(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<RetainedResource[] | null> {
  const key = this.getRetainedKey(stackName, region);
  let body: string | null;
  try {
    body = await this.getRawObject(key);
  } catch (error) {
    throw new CrossPrefixReadError(key, error);
  }
  if (body === null) return null;
  const entries = parseRetainedResources(body);
  if (entries === undefined) {
    throw new CrossPrefixReadError(
      key,
      Object.assign(new Error('not a retained-resource record'), { name: 'MalformedRecord' })
    );
  }
  return entries;
}

export async function ensureRetainedTombstone(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<void> {
  await this.ensureClientForBucket();
  const key = this.getRetainedKey(stackName, region);
  const put = async (): Promise<unknown> =>
    this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
        Body: JSON.stringify({ retainedVersion: 1, resources: [] }),
        ContentType: 'application/json',
        IfNoneMatch: '*',
      })
    );
  try {
    try {
      await put();
    } catch (error) {
      // 409 ConditionalRequestConflict is a write in flight, not "exists": retry once.
      if (!isConditionalConflict(error)) throw error;
      await put();
    }
  } catch (error) {
    if (isConditionFailure(error) && !isConditionalConflict(error)) return;
    if (!isNotImplemented(error)) throw error;
    if ((await this.loadRetainedRecord(stackName, region)) === null) {
      await this.saveRetainedResources(stackName, region, []);
    }
  }
}

/** An empty list is written, not deleted: it is the tombstone that ends the history license. */
export async function saveRetainedResources(
  this: S3StateBackend,
  stackName: string,
  region: string,
  entries: readonly RetainedResource[]
): Promise<void> {
  await this.ensureClientForBucket();
  const key = this.getRetainedKey(stackName, region);
  const put = (resources: readonly RetainedResource[]) =>
    this.ownerParam().then((owner) =>
      this.s3Client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          ...owner,
          Key: key,
          Body: JSON.stringify({ retainedVersion: 1, resources }),
          ContentType: 'application/json',
        })
      )
    );
  const fresh = new Set(entries.filter((e) => e.keptAt === undefined));
  // Stamp the local clock first so a crash before the S3-time restamp still leaves a bound.
  const provisional = Date.now();
  await put(entries.map((e) => (fresh.has(e) ? { ...e, keptAt: provisional } : e)));
  if (fresh.size === 0) return;
  try {
    const head = await this.s3Client.send(
      new HeadObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
      })
    );
    const keptAt = head.LastModified instanceof Date ? head.LastModified.getTime() : undefined;
    if (keptAt === undefined) throw new Error('S3 reported no LastModified');
    if (Math.abs(keptAt - provisional) <= KEPT_AT_CLOCK_TOLERANCE_MS) return;
    await put(entries.map((e) => (fresh.has(e) ? { ...e, keptAt } : e)));
  } catch (error) {
    throw new RetainedTimeUnconfirmedError(error);
  }
}

export async function getRefactorMarker(
  this: S3StateBackend
): Promise<{ body: unknown; etag: string } | null> {
  await this.ensureClientForBucket();
  try {
    const response = await this.s3Client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: this.refactorMarkerKey(),
      })
    );
    const text = (await response.Body?.transformToString()) ?? '';
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { body, etag: response.ETag ?? '' };
  } catch (error) {
    if (isNoSuchKey(error) || (error as { name?: string }).name === 'NotFound') return null;
    throw error;
  }
}

export async function saveRefactorMarker(
  this: S3StateBackend,
  body: { moves: unknown[] },
  etag: string | null
): Promise<'saved' | 'conflict'> {
  await this.ensureClientForBucket();
  const key = this.refactorMarkerKey();
  try {
    if (body.moves.length === 0) {
      if (etag === null) return 'saved';
      await this.s3Client.send(
        new DeleteObjectCommand({
          Bucket: this.config.bucket,
          ...(await this.ownerParam()),
          Key: key,
          IfMatch: etag,
        })
      );
      return 'saved';
    }
    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
        Body: JSON.stringify(body, null, 2),
        ContentType: 'application/json',
        ...(etag === null ? { IfNoneMatch: '*' } : { IfMatch: etag }),
      })
    );
    return 'saved';
  } catch (error) {
    if (isConditionFailure(error)) return 'conflict';
    throw error;
  }
}

export async function getRegistryMarker(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<{ prefix: string; etag: string } | null> {
  await this.ensureClientForBucket();
  const key = this.registryMarkerKey(stackName, region);
  let body: string | undefined;
  let etag: string | undefined;
  try {
    const response = await this.s3Client.send(
      new GetObjectCommand({ Bucket: this.config.bucket, ...(await this.ownerParam()), Key: key })
    );
    body = await response.Body?.transformToString();
    etag = response.ETag;
  } catch (error) {
    if (isNoSuchKey(error) || (error as { name?: string }).name === 'NotFound') return null;
    throw new CrossPrefixReadError(key, error);
  }
  const prefix = registryMarkerPrefix(body);
  if (prefix === undefined || etag === undefined) {
    throw new CrossPrefixReadError(
      key,
      Object.assign(new Error('not a registry marker'), { name: 'MalformedMarker' })
    );
  }
  return { prefix, etag };
}

export async function claimRegistryMarker(
  this: S3StateBackend,
  stackName: string,
  region: string,
  ifMatch?: string
): Promise<'claimed' | 'conflict'> {
  await this.ensureClientForBucket();
  const key = this.registryMarkerKey(stackName, region);
  try {
    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
        Body: JSON.stringify({ prefix: this.config.prefix }),
        ContentType: 'application/json',
        ...(ifMatch === undefined ? { IfNoneMatch: '*' } : { IfMatch: ifMatch }),
      })
    );
    return 'claimed';
  } catch (error) {
    if (isConditionFailure(error)) return 'conflict';
    throw new CrossPrefixReadError(key, error);
  }
}

/**
 * Delete only the version read (`If-Match`) so another prefix's re-claim survives; without that
 * support, re-read it just before an unconditional delete.
 */
export async function releaseRegistryMarker(
  this: S3StateBackend,
  stackName: string,
  region: string,
  known?: { prefix: string; etag: string } | null
): Promise<'released' | 'absent' | 'elsewhere'> {
  const marker =
    known !== undefined && (known === null || known.etag !== '')
      ? known
      : await this.getRegistryMarker(stackName, region);
  if (marker === null) return 'absent';
  if (marker.prefix !== this.config.prefix) return 'elsewhere';
  const key = this.registryMarkerKey(stackName, region);
  try {
    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
        IfMatch: marker.etag,
      })
    );
    return 'released';
  } catch (error) {
    if (isConditionFailure(error)) return 'elsewhere';
    if (!isNotImplemented(error)) throw error;
  }
  const again = await this.getRegistryMarker(stackName, region);
  if (again === null) return 'absent';
  if (again.prefix !== this.config.prefix || again.etag !== marker.etag) return 'elsewhere';
  await this.s3Client.send(
    new DeleteObjectCommand({
      Bucket: this.config.bucket,
      ...(await this.ownerParam()),
      Key: key,
    })
  );
  return 'released';
}
