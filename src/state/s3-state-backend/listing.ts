import type { S3StateBackend } from '../s3-state-backend.js';
import { lockKey } from '../state-key-layout.js';
import { maskCreateOnlyCredentialText } from '../../deployment/secret-redaction/create-only-credential-copies.js';
import {
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../../utils/s3-listing-keys.js';
import { CrossPrefixReadError } from '../cross-prefix-stack-scan.js';
import {
  displayIdent,
  displaySafe,
  safeMsg,
  STACK_REF_MAX_CODE_POINTS,
} from '../../utils/display-safe.js';
import { verbosePointerTail } from '../../utils/aws-failure-text.js';
import { currentLogLineMasker } from '../../utils/log-line-masker.js';
import { UNRENDERABLE } from '../lock-contention-message.js';
import { producerRecordKey } from '../record-keys.js';
import {
  readEarlierStateResources,
  stateVersionsBefore as readStateVersionsBefore,
  type EarlierStateRecord,
} from '../earlier-state-versions.js';
import { StateError, normalizeAwsError } from '../../utils/error-handler.js';
import {
  purgeNoncurrentKeyVersions,
  type NoncurrentVersionPurgeOptions,
} from '../s3-noncurrent-version-purge.js';
import {
  errorDetail,
  type StackStateRef,
  LEGACY_KEY_DEPTH,
  NEW_KEY_DEPTH,
  REGISTRY_ROOT,
  isConditionFailure,
  isNoSuchKey,
} from './shared.js';

export const EVENT_HISTORY_DELIMITER = '/deployments/';

/** Every key below a stack-name prefix, `deployments/` event history left out. */
async function visitStackKeys(
  this: S3StateBackend,
  namePrefix: string,
  visit: (segments: string[], key: string) => void | Promise<void>
): Promise<void> {
  await this.ensureClientForBucket();
  try {
    const prefix = `${this.config.prefix}/`;
    let continuationToken: string | undefined;

    do {
      const response = await this.s3Client.send(
        new ListObjectsV2Command({
          Bucket: this.config.bucket,
          ...(await this.ownerParam()),
          Prefix: `${prefix}${namePrefix}`,
          // A stack name holds no `/`, so this delimiter only matches a third segment
          // `deployments`, never a region.
          Delimiter: EVENT_HISTORY_DELIMITER,
          // Without URL encoding, a CR in a key comes back as LF.
          EncodingType: LISTING_ENCODING_TYPE,
          ...(continuationToken && { ContinuationToken: continuationToken }),
        })
      );

      for (const obj of response.Contents ?? []) {
        const key = decodeListingKey(obj.Key);
        if (key) await visit(key.slice(prefix.length).split('/'), key);
      }

      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);
  } catch (error) {
    const normalized = normalizeAwsError(error, {
      bucket: this.config.bucket,
      operation: 'ListObjectsV2',
    });
    throw this.wrapS3Failure(
      normalized,
      (text) => new StateError(`Failed to list stacks: ${text}`, normalized)
    );
  }
}

export async function listStacks(this: S3StateBackend, namePrefix = ''): Promise<StackStateRef[]> {
  this.logger.debug(namePrefix === '' ? 'Listing all stacks' : 'Listing stacks by name prefix');
  const refs: StackStateRef[] = [];
  const seen = new Set<string>();
  await visitStackKeys.call(this, namePrefix, async (segments, key) => {
    if (!key.endsWith('/state.json')) return;

    if (segments.length === NEW_KEY_DEPTH) {
      const [stackName, region] = segments;
      if (!stackName || !region) return;
      const dedupeKey = producerRecordKey(stackName, region);
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        refs.push({ stackName, region });
      }
      return;
    }

    if (segments.length === LEGACY_KEY_DEPTH) {
      const [stackName] = segments;
      if (!stackName) return;
      const region = await this.readLegacyRegion(stackName);
      // Don't join with a separator: this region comes from the JSON body and may carry a NUL.
      const dedupeKey = producerRecordKey(stackName, region ?? '');
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        refs.push({ stackName, ...(region ? { region } : {}) });
      }
    }
  });

  this.logger.debug(`Found ${refs.length} stack(s) across regions`);
  return refs;
}

/**
 * Every nested stack below `stackName`, at any depth, with any object in `region`: one whose
 * record was never saved can still have a journal or a create-token ledger.
 */
export async function listNestedStackNames(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<string[]> {
  const names = new Set<string>();
  await visitStackKeys.call(this, `${stackName}~`, ([name, keyRegion, ...rest]) => {
    // A legacy key has no region segment.
    if (name && (rest.length === 0 || keyRegion === region)) names.add(name);
  });
  return [...names];
}

export async function listTopLevelPrefixes(this: S3StateBackend): Promise<string[]> {
  const client = await this.clientForScan();
  const out: string[] = [];
  let continuationToken: string | undefined;
  do {
    const response = await client.send(
      new ListObjectsV2Command({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Delimiter: '/',
        EncodingType: LISTING_ENCODING_TYPE,
        ...(continuationToken && { ContinuationToken: continuationToken }),
      })
    );
    for (const cp of response.CommonPrefixes ?? []) {
      let decoded: string | undefined;
      try {
        decoded = decodeListingKey(cp.Prefix);
      } catch {
        this.logger.debug(
          safeMsg`Skipping a top-level prefix of bucket ${this.config.bucket} that is not valid URL encoding: ${cp.Prefix ?? ''}`
        );
        continue;
      }
      if (decoded === undefined || !decoded.endsWith('/')) continue;
      if (decoded === `${REGISTRY_ROOT}/`) continue;
      out.push(decoded.slice(0, -1));
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);
  return out;
}

export async function putRawObject(
  this: S3StateBackend,
  key: string,
  body: string,
  contentType = 'application/json'
): Promise<void> {
  body = maskCreateOnlyCredentialText(body);
  await this.ensureClientForBucket();
  // Forgotten before the send: a write whose outcome is unknown leaves no verdict behind.
  this.noteBody(key, undefined);
  await this.s3Client.send(
    new PutObjectCommand({
      Bucket: this.config.bucket,
      ...(await this.ownerParam()),
      Key: key,
      Body: body,
      ContentLength: Buffer.byteLength(body),
      ContentType: contentType,
    })
  );
  if (key.endsWith('/rollback-journal.json')) this.noteBody(key, body);
}

export async function rewriteRawObjectIfUnchanged(
  this: S3StateBackend,
  key: string,
  rewrite: (body: string) => string | undefined
): Promise<'written' | 'unchanged'> {
  await this.ensureClientForBucket();
  let body: string | undefined;
  let etag: string | undefined;
  try {
    const response = await this.s3Client.send(
      new GetObjectCommand({ Bucket: this.config.bucket, ...(await this.ownerParam()), Key: key })
    );
    body = await response.Body?.transformToString();
    etag = response.ETag;
  } catch (error) {
    if (isNoSuchKey(error) || (error as { name?: string }).name === 'NotFound') return 'unchanged';
    throw error;
  }
  if (body === undefined || etag === undefined) return 'unchanged';
  const rewritten = rewrite(body);
  if (rewritten === undefined) return 'unchanged';
  const next = maskCreateOnlyCredentialText(rewritten);
  this.noteBody(key, undefined);
  try {
    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
        Body: next,
        ContentLength: Buffer.byteLength(next),
        ContentType: 'application/json',
        IfMatch: etag,
      })
    );
    return 'written';
  } catch (error) {
    if (isConditionFailure(error)) return 'unchanged';
    throw error;
  }
}

export async function earlierStateResources(
  this: S3StateBackend,
  stackName: string,
  region: string,
  max = 10
): Promise<EarlierStateRecord[]> {
  await this.ensureClientForBucket();
  return readEarlierStateResources(
    this.s3Client,
    this.config.bucket,
    await this.ownerParam(),
    this.getStateKey(stackName, region),
    max
  );
}

export async function* stateVersionsBefore(
  this: S3StateBackend,
  stackName: string,
  region: string,
  etag: string
): AsyncGenerator<unknown, void, undefined> {
  await this.ensureClientForBucket();
  yield* readStateVersionsBefore(
    this.s3Client,
    this.config.bucket,
    await this.ownerParam(),
    this.getStateKey(stackName, region),
    etag
  );
}

export async function lockUnderPrefix(
  this: S3StateBackend,
  prefix: string,
  stackName: string,
  region: string
): Promise<boolean> {
  await this.ensureClientForBucket();
  const keys = [lockKey(prefix, stackName, region), lockKey(prefix, stackName, undefined)];
  const held = await Promise.all(
    keys.map(async (key) => {
      try {
        return await this.headObject(key);
      } catch (error) {
        throw new CrossPrefixReadError(key, error);
      }
    })
  );
  return held.some(Boolean);
}

export async function getRawObject(this: S3StateBackend, key: string): Promise<string | null> {
  await this.ensureClientForBucket();
  try {
    const response = await this.s3Client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
      })
    );
    return (await response.Body?.transformToString()) ?? null;
  } catch (error) {
    if (isNoSuchKey(error) || (error as { name?: string }).name === 'NotFound') {
      return null;
    }
    throw error;
  }
}

export async function listRawKeys(
  this: S3StateBackend,
  keyPrefix: string,
  complete = false
): Promise<string[]> {
  await this.ensureClientForBucket();
  const keys: string[] = [];
  let continuationToken: string | undefined;
  do {
    const response = await this.s3Client.send(
      new ListObjectsV2Command({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Prefix: keyPrefix,
        // Without URL encoding, a CR in a key comes back as LF.
        EncodingType: LISTING_ENCODING_TYPE,
        ...(continuationToken && { ContinuationToken: continuationToken }),
      })
    );
    const contents = response.Contents ?? [];
    // `complete`: a partial listing read as whole would hide a record a refusal depends on.
    if (
      complete &&
      typeof response.KeyCount === 'number' &&
      response.KeyCount !== contents.length
    ) {
      throw new Error(
        `S3 returned a listing page of the state bucket whose KeyCount does not match its entries`
      );
    }
    for (const obj of contents) {
      const decoded = decodeListingKey(obj.Key);
      if (!decoded) {
        if (!complete) continue;
        throw new Error(`S3 returned a listing entry of the state bucket with no key`);
      }
      keys.push(decoded);
    }
    if (complete && response.IsTruncated === true && !response.NextContinuationToken) {
      throw new Error(
        `S3 returned a truncated listing of the state bucket with no continuation token`
      );
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);
  return keys;
}

/**
 * Entries missing metadata are dropped, never defaulted: a default date would defeat the sweep's
 * age guard.
 */
export interface ListRawObjectsOptions {
  /** A fresh signal for each page's request, e.g. a per-page time bound. */
  pageSignal?: () => AbortSignal;
  /** Runs after each page arrived; a throw stops the listing. */
  afterPage?: () => void;
}

export async function listRawObjects(
  this: S3StateBackend,
  keyPrefix: string,
  options: ListRawObjectsOptions = {}
): Promise<Array<{ key: string; lastModified: Date; size: number; etag?: string }>> {
  await this.ensureClientForBucket();
  const objects: Array<{ key: string; lastModified: Date; size: number; etag?: string }> = [];
  let continuationToken: string | undefined;
  do {
    const command = new ListObjectsV2Command({
      Bucket: this.config.bucket,
      ...(await this.ownerParam()),
      Prefix: keyPrefix,
      // Without URL encoding, a CR in a key comes back as LF.
      EncodingType: LISTING_ENCODING_TYPE,
      ...(continuationToken && { ContinuationToken: continuationToken }),
    });
    const response = await (options.pageSignal === undefined
      ? this.s3Client.send(command)
      : this.s3Client.send(command, { abortSignal: options.pageSignal() }));
    options.afterPage?.();
    for (const obj of response.Contents ?? []) {
      if (obj.Key === undefined || obj.LastModified === undefined || obj.Size === undefined) {
        const missing = [
          obj.Key === undefined ? 'Key' : undefined,
          obj.LastModified === undefined ? 'LastModified' : undefined,
          obj.Size === undefined ? 'Size' : undefined,
        ]
          .filter((f) => f !== undefined)
          .join(', ');
        this.logger.debug(
          `listRawObjects: dropping an entry under ${displayIdent(keyPrefix, { maxCodePoints: STACK_REF_MAX_CODE_POINTS })} ` +
            `(key: ${obj.Key === undefined ? '<none>' : displayIdent(decodeListingKey(obj.Key) ?? obj.Key, { maxCodePoints: STACK_REF_MAX_CODE_POINTS })}) — ListObjectsV2 returned no ${missing}`
        );
        continue;
      }
      objects.push({
        key: decodeListingKey(obj.Key) ?? obj.Key,
        lastModified: obj.LastModified,
        size: obj.Size,
        ...(obj.ETag !== undefined && { etag: obj.ETag }),
      });
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);
  return objects;
}

/**
 * DeleteObjects reports per-key failures in response.Errors instead of throwing; aggregate and
 * throw them.
 */
export async function deleteRawObjects(this: S3StateBackend, keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  await this.ensureClientForBucket();
  const failures: string[] = [];
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000);
    const response = await this.s3Client.send(
      new DeleteObjectsCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
      })
    );
    for (const err of response.Errors ?? []) {
      // The thrown message carries only S3's error code per key; AWS's Message text goes to debug.
      const shownKey =
        err.Key === undefined
          ? '<unknown>'
          : displayIdent(err.Key, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
      const code = err.Code ?? 'Error';
      const mask = currentLogLineMasker();
      const shownCode = displaySafe(mask ? mask(code) : code, { asciiOnly: true }) || UNRENDERABLE;
      failures.push(`${shownKey} (${shownCode})`);
      this.logger.debug(
        safeMsg`DeleteObjects failed for ${shownKey} (${shownCode}): ${displaySafe(err.Message ?? '', { asciiOnly: true })}`
      );
    }
  }
  if (failures.length > 0) {
    throw new StateError(
      `Failed to delete ${failures.length} object(s) from bucket '${this.config.bucket}': ` +
        `${failures.join('; ')}.${verbosePointerTail()}`
    );
  }
}

/**
 * Must never throw: ensureClientForBucket() and ownerParam() also reach AWS, so keep them inside
 * the try.
 */
export async function purgeNoncurrentVersions(
  this: S3StateBackend,
  keys: string[],
  options: Omit<NoncurrentVersionPurgeOptions, 'requestFields' | 'logger'> = {}
): Promise<void> {
  if (keys.length === 0) return;
  try {
    await this.ensureClientForBucket();
    await purgeNoncurrentKeyVersions(this.s3Client, this.config.bucket, keys, {
      ...options,
      requestFields: await this.ownerParam(),
      logger: this.logger,
    });
  } catch (error) {
    const describing = options.objectDescription ? ` (${options.objectDescription})` : '';
    this.logger.warn(
      `Could not purge noncurrent versions of ${keys.length} key(s) in bucket ` +
        `'${this.config.bucket}': the purge could not be started. Their previous versions ` +
        `survive and remain readable via GetObject with a VersionId${describing}. Grant ` +
        `s3:ListBucketVersions and s3:DeleteObjectVersion on the state bucket, or purge the ` +
        `key(s) by hand. Underlying error: ${errorDetail(error)}`
    );
  }
}
