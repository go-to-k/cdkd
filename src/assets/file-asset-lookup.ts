import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';
import { s3ClientDefaults } from '../utils/s3-client-defaults.js';

export interface FileAssetLocation {
  bucket: string;
  key: string;
  region: string;
}

const idOf = (at: FileAssetLocation): string => JSON.stringify([at.region, at.bucket, at.key]);

/** Reads only: whether an object is there may be asked before its bucket is verified, never written. */
export class FileAssetLookup {
  private readonly answers = new Map<string, Promise<boolean | undefined>>();
  private readonly abort = new AbortController();
  private readonly waiting: (() => void)[] = [];
  private readonly unsent = new Set<string>();
  private readonly expectedBucketOwner: string;
  private free: number;

  constructor(expectedBucketOwner: string, concurrency: number) {
    this.expectedBucketOwner = expectedBucketOwner;
    this.free = Math.max(1, concurrency);
  }

  start(locations: readonly FileAssetLocation[]): void {
    const clients = new Map<string, S3Client>();
    const started: Promise<unknown>[] = [];
    for (const at of locations) {
      const id = idOf(at);
      if (this.answers.has(id)) continue;
      let client = clients.get(at.region);
      if (client === undefined) {
        client = new S3Client({
          ...ambientClientDefaults(),
          ...s3ClientDefaults(),
          region: at.region,
        });
        clients.set(at.region, client);
      }
      const answer = this.ask(client, at, id);
      this.answers.set(id, answer);
      started.push(answer);
    }
    void Promise.all(started).then(() => {
      for (const client of clients.values()) client.destroy();
    });
  }

  /**
   * `undefined`: ask again, as for a lookup still in the queue, which must not hold up a publish.
   * "Absent" is given once: the first to hear it uploads the object.
   */
  async take(at: FileAssetLocation): Promise<boolean | undefined> {
    const id = idOf(at);
    if (this.unsent.delete(id)) this.answers.delete(id);
    const pending = this.answers.get(id);
    if (pending === undefined) return undefined;
    const exists = await pending;
    if (exists === true) return true;
    return this.answers.delete(id) ? exists : undefined;
  }

  /** Uploaded on an answer of the publisher's own: an earlier "absent" is stale. */
  forget(at: FileAssetLocation): void {
    const id = idOf(at);
    this.unsent.delete(id);
    this.answers.delete(id);
  }

  cancel(): void {
    this.abort.abort();
  }

  /** Never rejects: a failed read is repeated, and reported, by the publisher. */
  private async ask(
    client: S3Client,
    at: FileAssetLocation,
    id: string
  ): Promise<boolean | undefined> {
    if (this.free > 0) this.free -= 1;
    else {
      this.unsent.add(id);
      await new Promise<void>((resolve) => this.waiting.push(resolve));
      if (!this.unsent.delete(id)) return this.release();
    }
    try {
      if (this.abort.signal.aborted) return undefined;
      await client.send(
        new HeadObjectCommand({
          Bucket: at.bucket,
          Key: at.key,
          ExpectedBucketOwner: this.expectedBucketOwner,
        }),
        { abortSignal: this.abort.signal }
      );
      return true;
    } catch (error) {
      const err = error as { name?: string; $metadata?: { httpStatusCode?: number } } | undefined;
      return err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404 ? false : undefined;
    } finally {
      this.release();
    }
  }

  private release(): undefined {
    const next = this.waiting.shift();
    if (next) next();
    else this.free += 1;
  }
}
