/** An in-memory S3 for lock.json: conditional PUT / DELETE on ETags, a PUT that can be parked. */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectVersionsCommand,
  NoSuchKey,
  PutObjectCommand,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { LockInfo } from '../../../src/types/state.js';

export const s3Status = (name: string, httpStatusCode: number): S3ServiceException =>
  new S3ServiceException({
    name,
    $fault: httpStatusCode >= 500 ? 'server' : 'client',
    $metadata: { httpStatusCode },
    message: name,
  });

export class FakeLockS3 {
  readonly objects = new Map<string, { body: string; etag: number }>();
  readonly calls: string[] = [];
  private n = 0;
  /** Parks the next lock PUT until the returned function is called. */
  private parked: Promise<void> | undefined;
  /** Answers the next PUTs, one each, with these errors. */
  readonly failPuts: S3ServiceException[] = [];
  /** Answers every PUT without an ETag, as an endpoint that omits it does. */
  omitEtag = false;

  client(): S3Client {
    return {
      config: { region: async () => 'us-east-1' },
      send: (command: unknown) => this.send(command),
      destroy: () => undefined,
    } as unknown as S3Client;
  }

  body(key: string): LockInfo | undefined {
    const obj = this.objects.get(key);
    return obj === undefined ? undefined : (JSON.parse(obj.body) as LockInfo);
  }

  hold(): () => void {
    let open!: () => void;
    this.parked = new Promise((resolve) => (open = resolve));
    return open;
  }

  overwrite(key: string, info: LockInfo): void {
    this.objects.set(key, { body: JSON.stringify(info), etag: ++this.n });
  }

  /** Called with each call's name before it is applied. */
  onCall: ((call: string, key: string) => void) | undefined;

  private async send(command: unknown): Promise<unknown> {
    if (command instanceof ListObjectVersionsCommand) return { IsTruncated: false };
    const input = (command as { input: Record<string, unknown> }).input;
    const key = String(input['Key']);
    let current = this.objects.get(key);
    this.onCall?.((command as object).constructor.name, key);
    if (command instanceof GetObjectCommand) {
      this.calls.push('get');
      if (current === undefined) {
        throw new NoSuchKey({ $metadata: { httpStatusCode: 404 }, message: 'NoSuchKey' });
      }
      const body = current.body;
      return { Body: { transformToString: async () => body }, ETag: `"${current.etag}"` };
    }
    if (command instanceof PutObjectCommand) {
      const cond =
        input['IfMatch'] !== undefined ? `ifMatch ${String(input['IfMatch'])}` : 'ifNoneMatch';
      this.calls.push(`put ${cond}`);
      if (this.parked !== undefined) {
        const parked = this.parked;
        this.parked = undefined;
        await parked;
        current = this.objects.get(key);
      }
      const failure = this.failPuts.shift();
      if (failure !== undefined) throw failure;
      if (input['IfNoneMatch'] === '*' && current !== undefined) throw s3Status('PreconditionFailed', 412);
      if (input['IfMatch'] !== undefined && (current === undefined || `"${current.etag}"` !== input['IfMatch'])) {
        throw s3Status('PreconditionFailed', 412);
      }
      this.objects.set(key, { body: String(input['Body']), etag: ++this.n });
      return this.omitEtag ? {} : { ETag: `"${this.n}"` };
    }
    if (command instanceof DeleteObjectCommand) {
      this.calls.push('delete');
      if (input['IfMatch'] !== undefined && current !== undefined && `"${current.etag}"` !== input['IfMatch']) {
        throw s3Status('PreconditionFailed', 412);
      }
      this.objects.delete(key);
      return {};
    }
    throw new Error(`unexpected ${String((command as object).constructor.name)}`);
  }
}
