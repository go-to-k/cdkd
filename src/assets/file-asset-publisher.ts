import { createReadStream, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Readable } from 'node:stream';
import {
  S3Client,
  AbortMultipartUploadCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import type { FileAsset } from '../types/assets.js';
import type { FileAssetLocation, FileAssetLookup } from './file-asset-lookup.js';
import { resolveFileAssetSourcePath } from './asset-manifest-loader.js';
import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailure, safeStringify } from '../utils/aws-failure-text.js';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';
import { s3ClientDefaults } from '../utils/s3-client-defaults.js';

/** Matches lib-storage's default and S3's minimum part size. */
export const MULTIPART_UPLOAD_THRESHOLD = 5 * 1024 * 1024;

const inFlightUploads = new Map<() => Promise<void>, string>();
let trackerSeq = 0;

export interface InFlightAbort {
  readonly destinations: readonly string[];
  readonly done: Promise<void>;
}

/** For deploy's second Ctrl-C only; the first waits for uploads in progress. */
export function abortInFlightMultipartUploads(): InFlightAbort {
  const entries = [...inFlightUploads];
  return {
    destinations: entries.map(([, destination]) => destination),
    done: Promise.allSettled(entries.map(([interrupt]) => interrupt())).then(() => undefined),
  };
}

export class AssetUploadInterruptedError extends Error {
  constructor(destination: string) {
    super(
      `Asset upload to ${destination} interrupted by user (Ctrl+C); the multipart upload was aborted.`
    );
    // `ASSET_UPLOAD_INTERRUPTED` in `work-graph.ts` matches this name.
    this.name = 'AssetUploadInterruptedError';
  }
}

export class FileAssetPublisher {
  private logger = getLogger().child('FileAssetPublisher');

  async publish(
    assetHash: string,
    asset: FileAsset,
    cdkOutputDir: string,
    accountId: string,
    region: string,
    assetOutdir: string,
    lookup?: FileAssetLookup
  ): Promise<void> {
    // Containment check must precede every S3 call made here and the already-exists skip: the
    // manifest chooses the bucket.
    const destinations = Object.values(asset.destinations)
      .map(
        (d) =>
          `s3://${this.resolvePlaceholders(d.bucketName, accountId, region)}/` +
          `${this.resolvePlaceholders(d.objectKey, accountId, region)}`
      )
      .map((u) => displaySafe(u));
    const sourcePath = resolveFileAssetSourcePath(cdkOutputDir, asset, {
      assetOutdir,
      sink:
        destinations.length > 0
          ? `package that path and upload it to ${destinations.join(', ')}`
          : 'package that path, though this manifest names no destination for it',
    });

    for (const at of this.locations(asset, accountId, region)) {
      const { bucket: bucketName, key: objectKey, region: destRegion } = at;
      this.logger.debug(
        `Publishing file asset ${asset.displayName || assetHash} → s3://${bucketName}/${objectKey}`
      );

      // Another region's storage is not in this stack's used-asset ledger: ask at the last moment.
      const known = destRegion === region ? await lookup?.take(at) : undefined;
      const client = new S3Client({
        ...ambientClientDefaults(),
        ...s3ClientDefaults(),
        region: destRegion,
      });

      try {
        if (known ?? (await this.objectExists(client, bucketName, objectKey))) {
          this.logger.debug(`Asset already exists, skipping: s3://${bucketName}/${objectKey}`);
          continue;
        }

        if (asset.source.packaging === 'zip') {
          await this.uploadZip(client, sourcePath, bucketName, objectKey);
        } else {
          await this.uploadFile(client, sourcePath, bucketName, objectKey);
        }

        lookup?.forget(at);
        this.logger.debug(`✅ Published: s3://${bucketName}/${objectKey}`);
      } finally {
        client.destroy();
      }
    }
  }

  locations(asset: FileAsset, accountId: string, region: string): FileAssetLocation[] {
    return Object.values(asset.destinations).map((dest) => ({
      bucket: this.resolvePlaceholders(dest.bucketName, accountId, region),
      key: this.resolvePlaceholders(dest.objectKey, accountId, region),
      region: dest.region ? this.resolvePlaceholders(dest.region, accountId, region) : region,
    }));
  }

  private async objectExists(client: S3Client, bucket: string, key: string): Promise<boolean> {
    try {
      await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    } catch (error) {
      const err = (error ?? {}) as {
        name?: string;
        message?: string;
        $metadata?: { httpStatusCode?: number };
      };
      if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
        return false;
      }
      const statusCode = err.$metadata?.httpStatusCode;
      if (statusCode === 301 || err.name === 'PermanentRedirect') {
        throw new Error(
          `S3 bucket '${bucket}' is in a different region. ` +
            `Use --region to specify the correct region, or check asset manifest destination.`
        );
      }
      throw new Error(
        `Failed to check S3 object s3://${bucket}/${key}: ${safeStringify(err.name || 'UnknownError')}: ${safeStringify(err.message || error)}`
      );
    }
  }

  private async uploadFile(
    client: S3Client,
    filePath: string,
    bucket: string,
    key: string
  ): Promise<void> {
    const stat = statSync(filePath);
    const stream = createReadStream(filePath);
    try {
      await this.putObject(client, bucket, key, stream, stat.size);
    } catch (error) {
      stream.destroy();
      throw error;
    }
  }

  /**
   * Some S3-compatible endpoints (AWS Emulator) reject a large single PutObject with 413, so use
   * multipart above the threshold.
   */
  private async putObject(
    client: S3Client,
    bucket: string,
    key: string,
    body: Readable | Buffer,
    contentLength: number
  ): Promise<void> {
    if (contentLength <= MULTIPART_UPLOAD_THRESHOLD) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: contentLength,
        })
      );
      return;
    }
    this.logger.debug(
      safeMsg`Uploading s3://${bucket}/${key} (${contentLength} bytes) as a multipart upload`
    );
    // Abort ourselves (`leavePartsOnError`): lib-storage's own failing abort would replace the
    // part's real error.
    const abortController = new AbortController();
    const upload = new Upload({
      client,
      params: { Bucket: bucket, Key: key, Body: body, ContentLength: contentLength },
      partSize: MULTIPART_UPLOAD_THRESHOLD,
      leavePartsOnError: true,
      abortController,
    });
    // `done()` can reject while CreateMultipartUpload is in flight and `uploadId` unset; the abort
    // must await the create's answer.
    let createAnswer: Promise<string | undefined> | undefined;
    const trackerName = `cdkdTrackCreateMultipartUpload${++trackerSeq}`;
    client.middlewareStack?.add(
      (next, context) => async (args) => {
        const result = next(args);
        if (context.commandName === 'CreateMultipartUploadCommand') {
          createAnswer = result.then(
            (r) => (r.output as { UploadId?: string }).UploadId,
            () => undefined
          );
        }
        return result;
      },
      { step: 'initialize', name: trackerName }
    );
    let interrupted = false;
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => (settle = resolve));
    const interrupt = async (): Promise<void> => {
      interrupted = true;
      abortController.abort();
      await settled;
    };
    inFlightUploads.set(interrupt, `s3://${bucket}/${key}`);
    try {
      await upload.done();
    } catch (error) {
      const uploadId = upload.uploadId ?? (await createAnswer);
      await this.abortMultipartUpload(client, bucket, key, uploadId);
      if (interrupted) throw new AssetUploadInterruptedError(`s3://${bucket}/${key}`);
      throw error;
    } finally {
      inFlightUploads.delete(interrupt);
      client.middlewareStack?.remove(trackerName);
      settle();
    }
  }

  private async abortMultipartUpload(
    client: S3Client,
    bucket: string,
    key: string,
    uploadId: string | undefined
  ): Promise<void> {
    if (uploadId === undefined) return;
    try {
      await client.send(
        new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId })
      );
    } catch (abortError) {
      this.logger.debug(
        safeMsg`Could not abort the multipart upload of s3://${bucket}/${key} ` +
          safeMsg`(${describeAwsFailure(abortError).detail}); its parts stay until the bucket's ` +
          `lifecycle rule removes them, or until it is aborted by hand.`
      );
    }
  }

  private async uploadZip(
    client: S3Client,
    dirPath: string,
    bucket: string,
    key: string
  ): Promise<void> {
    // archiver v8 is ESM with no default export or factory; use the per-format classes.
    const { ZipArchive } = await import('archiver');

    const body = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const archive = new ZipArchive({ zlib: { level: 9 } });

      archive.on('data', (chunk: Buffer) => chunks.push(chunk));
      archive.on('end', () => resolve(Buffer.concat(chunks)));
      archive.on('error', reject);

      const stat = statSync(dirPath);
      if (stat.isDirectory()) {
        archive.directory(dirPath, false);
      } else {
        archive.file(dirPath, { name: basename(dirPath) });
      }

      archive.finalize().catch(reject);
    });

    await this.putObject(client, bucket, key, body, body.length);
  }

  private resolvePlaceholders(
    value: string,
    accountId: string,
    region: string,
    partition = 'aws'
  ): string {
    return value
      .replace(/\$\{AWS::AccountId\}/g, accountId)
      .replace(/\$\{AWS::Region\}/g, region)
      .replace(/\$\{AWS::Partition\}/g, partition);
  }
}
