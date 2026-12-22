import readline from 'node:readline/promises';
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { ECRClient, DescribeImagesCommand, BatchDeleteImageCommand } from '@aws-sdk/client-ecr';
import { getLogger } from '../../../utils/logger.js';
import type { Logger } from '../../../types/config.js';
import { CdkdError, normalizeAwsError } from '../../../utils/error-handler.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { STATE_KEY_MAX_CODE_POINTS, CUSTOM_RESOURCE_RESPONSE_PREFIX } from '../state-file-keys.js';
import { displayIdent } from '../../../utils/display-safe.js';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../../../utils/s3-listing-keys.js';
import type { AssetReferences } from './asset-references.js';

const S3_DELETE_BATCH_SIZE = 1000;

const ECR_DELETE_BATCH_SIZE = 100;

export interface S3Candidate {
  key: string;
  size: number;
  lastModified: Date;
}

export interface EcrCandidate {
  digest: string;
  tags: string[];
  size: number;
  pushedAt: Date;
}

export async function listS3Candidates(
  s3Client: Pick<S3Client, 'send'>,
  bucket: string,
  accountId: string,
  refs: AssetReferences,
  cutoffMs: number,
  logger: Logger,
  afterPage?: () => void
): Promise<S3Candidate[]> {
  const candidates: S3Candidate[] = [];
  let continuationToken: string | undefined;
  try {
    do {
      const response = await s3Client.send(
        new ListObjectsV2Command({
          // Without EncodingType, a CR in a key comes back as LF.
          EncodingType: LISTING_ENCODING_TYPE,
          Bucket: bucket,
          ExpectedBucketOwner: accountId,
          ...(continuationToken && { ContinuationToken: continuationToken }),
        })
      );
      for (const obj of response.Contents ?? []) {
        const objKey = decodeListingKey(obj.Key);
        if (!objKey) continue;
        if (refs.s3Keys.has(objKey)) continue;
        if (!obj.LastModified || obj.LastModified.getTime() >= cutoffMs) continue;
        candidates.push({ key: objKey, size: obj.Size ?? 0, lastModified: obj.LastModified });
      }
      afterPage?.();
      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);
  } catch (error) {
    // The window's own refusal from `afterPage`, not an AWS failure.
    if (error instanceof CdkdError) throw error;
    const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (err.name === 'NoSuchBucket' || err.name === 'NotFound') {
      logger.info(`Asset bucket ${bucket} does not exist — skipping`);
      return [];
    }
    if (err.$metadata?.httpStatusCode === 403) {
      throw new CdkdError(
        `Asset bucket '${bucket}' exists but is not owned by account ${accountId} ` +
          `(or access is denied). Refusing to touch it.`,
        'ASSET_STORAGE_FOREIGN_BUCKET',
        error as Error
      );
    }
    throw normalizeAwsError(error, { bucket, operation: 'ListObjectsV2' });
  }
  return candidates;
}

export interface ResponsePlaceholderCandidate {
  key: string;
  size: number;
  lastModified: Date;
}

/**
 * `*` not `+`: the suffix can be empty. The shape filter protects state under a colliding
 * --state-prefix.
 */
const RESPONSE_PLACEHOLDER_KEY = /^cdkd-\d+-[0-9a-z]*\.json$/;

export async function listResponsePlaceholderCandidates(
  stateBackend: Pick<S3StateBackend, 'listRawObjects'>,
  cutoffMs: number,
  logger: { debug: (message: string) => void }
): Promise<ResponsePlaceholderCandidate[]> {
  const objects = await stateBackend.listRawObjects(`${CUSTOM_RESOURCE_RESPONSE_PREFIX}/`);
  const candidates: ResponsePlaceholderCandidate[] = [];
  for (const obj of objects) {
    const leaf = obj.key.slice(`${CUSTOM_RESOURCE_RESPONSE_PREFIX}/`.length);
    if (!RESPONSE_PLACEHOLDER_KEY.test(leaf)) {
      logger.debug(
        `gc: keeping ${displayIdent(obj.key, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })} — not a cdkd response placeholder`
      );
      continue;
    }
    if (obj.lastModified.getTime() >= cutoffMs) {
      logger.debug(
        `gc: keeping ${displayIdent(obj.key, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })} — newer than the --older-than cutoff`
      );
      continue;
    }
    candidates.push(obj);
  }
  return candidates;
}

export async function listEcrCandidates(
  ecrClient: Pick<ECRClient, 'send'>,
  repositoryName: string,
  refs: AssetReferences,
  cutoffMs: number,
  logger: Logger,
  afterPage?: () => void
): Promise<EcrCandidate[]> {
  const candidates: EcrCandidate[] = [];
  let nextToken: string | undefined;
  try {
    do {
      const response = await ecrClient.send(
        new DescribeImagesCommand({
          repositoryName,
          ...(nextToken && { nextToken }),
        })
      );
      for (const image of response.imageDetails ?? []) {
        if (!image.imageDigest) continue;
        const tags = image.imageTags ?? [];
        const referenced =
          refs.imageDigests.has(image.imageDigest) || tags.some((t) => refs.imageTags.has(t));
        if (referenced) continue;
        if (!image.imagePushedAt || image.imagePushedAt.getTime() >= cutoffMs) continue;
        candidates.push({
          digest: image.imageDigest,
          tags,
          size: image.imageSizeInBytes ?? 0,
          pushedAt: image.imagePushedAt,
        });
      }
      afterPage?.();
      nextToken = response.nextToken;
    } while (nextToken);
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const err = error as { name?: string };
    if (err.name === 'RepositoryNotFoundException') {
      logger.info(`Container-asset repository ${repositoryName} does not exist — skipping`);
      return [];
    }
    throw normalizeAwsError(error, { operation: 'DescribeImages' });
  }
  return candidates;
}

/** The planned candidates a later listing still reports as candidates; never one it adds. */
export function stillCandidates<T>(planned: T[], relisted: T[], id: (c: T) => string): T[] {
  const still = new Set(relisted.map(id));
  return planned.filter((c) => still.has(id(c)));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 'B';
  for (const u of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = u;
  }
  return `${value.toFixed(1)} ${unit}`;
}

export function formatAge(date: Date): string {
  const ageMs = Date.now() - date.getTime();
  const days = Math.floor(ageMs / (24 * 60 * 60 * 1000));
  if (days >= 1) return `${days}d old`;
  return `${Math.max(0, Math.floor(ageMs / (60 * 60 * 1000)))}h old`;
}

export async function promptGcConfirm(input: {
  planLines: string[];
  yes: boolean;
  region: string;
}): Promise<boolean> {
  const logger = getLogger();
  logger.warn('');
  logger.warn(`cdkd gc will delete the following (region: ${input.region}):`);
  for (const line of input.planLines) {
    logger.warn(`  - ${line}`);
  }

  if (input.yes) return true;

  if (process.stdin.isTTY !== true) {
    throw new CdkdError(
      'The gc confirmation prompt cannot run in a non-interactive environment. ' +
        'Pass --yes / -y to confirm the deletion, or run the command from a real terminal.',
      'NON_INTERACTIVE_CONFIRM'
    );
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('\nContinue? (y/N): ');
    const trimmed = answer.trim().toLowerCase();
    return trimmed === 'y' || trimmed === 'yes';
  } finally {
    rl.close();
  }
}

export async function deleteS3Candidates(
  s3Client: Pick<S3Client, 'send'>,
  bucket: string,
  accountId: string,
  candidates: S3Candidate[],
  beforeChunk?: () => Promise<void>
): Promise<void> {
  const failures: string[] = [];
  for (let i = 0; i < candidates.length; i += S3_DELETE_BATCH_SIZE) {
    await beforeChunk?.();
    const chunk = candidates.slice(i, i + S3_DELETE_BATCH_SIZE);
    const response = await s3Client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        ExpectedBucketOwner: accountId,
        Delete: { Objects: chunk.map((c) => ({ Key: c.key })), Quiet: true },
      })
    );
    for (const err of response.Errors ?? []) {
      failures.push(`${err.Key ?? '<unknown>'} (${err.Code ?? 'Error'}: ${err.Message ?? ''})`);
    }
  }
  if (failures.length > 0) {
    throw new CdkdError(
      `Failed to delete ${failures.length} object(s) from asset bucket '${bucket}': ` +
        failures.join('; '),
      'GC_DELETE_FAILED'
    );
  }
}

export async function deleteEcrCandidates(
  ecrClient: Pick<ECRClient, 'send'>,
  repositoryName: string,
  candidates: EcrCandidate[],
  beforeChunk?: () => Promise<void>
): Promise<void> {
  const failures: string[] = [];
  for (let i = 0; i < candidates.length; i += ECR_DELETE_BATCH_SIZE) {
    await beforeChunk?.();
    const chunk = candidates.slice(i, i + ECR_DELETE_BATCH_SIZE);
    const response = await ecrClient.send(
      new BatchDeleteImageCommand({
        repositoryName,
        imageIds: chunk.map((c) => ({ imageDigest: c.digest })),
      })
    );
    for (const failure of response.failures ?? []) {
      failures.push(
        `${failure.imageId?.imageDigest ?? '<unknown>'} ` +
          `(${failure.failureCode ?? 'Error'}: ${failure.failureReason ?? ''})`
      );
    }
  }
  if (failures.length > 0) {
    throw new CdkdError(
      `Failed to delete ${failures.length} image(s) from repository '${repositoryName}': ` +
        failures.join('; '),
      'GC_DELETE_FAILED'
    );
  }
}
