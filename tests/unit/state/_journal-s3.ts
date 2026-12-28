import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketLocationCommand,
  GetBucketReplicationCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';
import { noSuchKey, preconditionFailed } from './_conditional-s3.js';

/**
 * A key-agnostic in-memory S3 for the journal crash-consistency property test
 * (specs/tla/journal/CdkdJournal.tla). It drives the REAL `S3StateBackend`, so
 * the order of the state.json / rollback-journal.json / create-tokens.json
 * writes is the production one.
 *
 * Semantics (one object per key, an unversioned bucket, as `_conditional-s3.ts`):
 * - PutObject `IfNoneMatch: '*'` -> 412 when the key exists; `IfMatch: e` ->
 *   404 when absent, 412 when its ETag is not `e`.
 * - DeleteObject `IfMatch` likewise; unconditional deletes are idempotent.
 * - Every call is applied atomically when it is SENT, and answered on a later
 *   microtask: with no timers involved, the order of the writes is a pure
 *   function of the command sequence, so a failing run replays.
 *
 * A process is a {@link Proc}: once it is dead (`kill -9`), every call it
 * sends -- reads included -- stays pending forever, and the objects it wrote
 * survive. `onWrite` runs after each applied write (PUT / DELETE), before the
 * caller sees the answer: the harness counts it toward the crash point and
 * checks its invariants there.
 */

export interface Proc {
  readonly id: string;
  dead: boolean;
  /** Fail the DeleteObject of a key ending in this suffix (once per call). */
  failDeleteOf?: string | readonly string[];
  /** How many DeleteObjects `failDeleteOf` refused. */
  deletesFailed: number;
  /**
   * MBT: holds a write (PUT / DELETE) until the promise settles, before it
   * is applied: the model-based test releases each at its model step.
   */
  hold?: (write: { kind: 'put' | 'delete'; key: string; body?: string }) => Promise<void>;
}

interface StoredObject {
  body: string;
  etag: number;
  lastModified: number;
}

const quote = (n: number): string => `"${n}"`;

function etagNumber(value: unknown): number {
  const m = /^"?(\d+)"?$/.exec(String(value));
  if (!m) throw new Error(`fake S3: unrecognised ETag ${String(value)}`);
  return Number(m[1]);
}

function internalError(): S3ServiceException {
  return new S3ServiceException({
    name: 'InternalError',
    $fault: 'server',
    $metadata: { httpStatusCode: 500, attempts: 1 },
    message: 'We encountered an internal error. Please try again.',
  });
}

function notFound(): S3ServiceException {
  return new S3ServiceException({
    name: 'NotFound',
    $fault: 'client',
    $metadata: { httpStatusCode: 404, attempts: 1 },
    message: 'Not Found',
  });
}

const never = (): Promise<never> => new Promise<never>(() => undefined);

export class JournalS3 {
  readonly objects = new Map<string, StoredObject>();
  /** Starts high: a real ETag never equals a short value a test looks for in the output. */
  private counter = 100_000;
  /** Calls the fake does not model: the harness fails the run on any. */
  readonly unexpected: string[] = [];

  constructor(private readonly onWrite: (proc: Proc, key: string) => void) {}

  body(key: string): string | undefined {
    return this.objects.get(key)?.body;
  }

  clientFor(proc: Proc): S3Client {
    return {
      config: { region: async () => 'us-east-1' },
      send: (command: { input: Record<string, unknown> }) => this.send(proc, command),
      destroy: () => undefined,
    } as unknown as S3Client;
  }

  private answer<T>(proc: Proc, value: () => T): Promise<T> {
    return Promise.resolve().then(() => (proc.dead ? never() : value()));
  }

  private fail(proc: Proc, error: unknown): Promise<never> {
    return Promise.resolve().then(() => (proc.dead ? never() : Promise.reject(error)));
  }

  private wrote(proc: Proc, key: string): void {
    this.onWrite(proc, key);
  }

  /** Writes a `hold` already released (sent through once). */
  private readonly released = new WeakSet<object>();

  private send(proc: Proc, command: { input: Record<string, unknown> }): Promise<unknown> {
    if (proc.dead) return never();
    const input = command.input;
    const write = command instanceof PutObjectCommand ? 'put' : command instanceof DeleteObjectCommand ? 'delete' : undefined;
    if (proc.hold !== undefined && write !== undefined && !this.released.has(command)) {
      const key = String(input['Key']);
      return proc.hold({ kind: write, key, ...(write === 'put' ? { body: String(input['Body']) } : {}) }).then(() => {
        this.released.add(command);
        return this.send(proc, command);
      });
    }
    if (command instanceof GetBucketReplicationCommand) return this.answer(proc, () => ({}));
    if (command instanceof GetBucketLocationCommand) {
      return this.answer(proc, () => ({ LocationConstraint: undefined }));
    }
    if (command instanceof HeadBucketCommand) return this.answer(proc, () => ({}));
    if (command instanceof ListObjectVersionsCommand) {
      return this.answer(proc, () => ({ Versions: [], DeleteMarkers: [], IsTruncated: false }));
    }
    if (command instanceof ListObjectsV2Command) {
      const prefix = String(input['Prefix'] ?? '');
      const delimiter = input['Delimiter'] as string | undefined;
      const contents: Array<Record<string, unknown>> = [];
      const common = new Set<string>();
      for (const [key, obj] of [...this.objects].sort(([a], [b]) => a.localeCompare(b))) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const cut = delimiter ? rest.indexOf(delimiter) : -1;
        if (cut >= 0) common.add(prefix + rest.slice(0, cut + delimiter!.length));
        else {
          contents.push({
            Key: key,
            Size: obj.body.length,
            ETag: quote(obj.etag),
            LastModified: new Date(obj.lastModified),
          });
        }
      }
      return this.answer(proc, () => ({
        Contents: contents,
        CommonPrefixes: [...common].map((Prefix) => ({ Prefix })),
        KeyCount: contents.length + common.size,
        IsTruncated: false,
      }));
    }
    if (command instanceof DeleteObjectsCommand) {
      // Version purges only: this bucket lists no noncurrent versions.
      const objects = (input['Delete'] as { Objects?: unknown[] } | undefined)?.Objects ?? [];
      if (objects.length > 0) this.unexpected.push(`DeleteObjects of ${objects.length} by ${proc.id}`);
      return this.answer(proc, () => ({ Deleted: [] }));
    }

    const key = String(input['Key']);
    const current = this.objects.get(key);
    const ifMatch = input['IfMatch'];
    const ifNoneMatch = input['IfNoneMatch'];
    if (ifNoneMatch !== undefined && ifNoneMatch !== '*') {
      this.unexpected.push(`IfNoneMatch ${String(ifNoneMatch)} on ${key}`);
      return this.fail(proc, new Error('fake S3: unmodelled IfNoneMatch'));
    }

    if (command instanceof GetObjectCommand) {
      if (current === undefined) return this.fail(proc, noSuchKey());
      if (ifMatch !== undefined && current.etag !== etagNumber(ifMatch)) {
        return this.fail(proc, preconditionFailed());
      }
      const { body, etag, lastModified } = current;
      return this.answer(proc, () => ({
        Body: { transformToString: async () => body },
        ETag: quote(etag),
        LastModified: new Date(lastModified),
        ContentLength: body.length,
      }));
    }
    if (command instanceof HeadObjectCommand) {
      if (current === undefined) return this.fail(proc, notFound());
      const { body, etag, lastModified } = current;
      return this.answer(proc, () => ({
        ETag: quote(etag),
        LastModified: new Date(lastModified),
        ContentLength: body.length,
      }));
    }
    if (command instanceof PutObjectCommand) {
      if (ifNoneMatch === '*' && current !== undefined) return this.fail(proc, preconditionFailed());
      if (ifMatch !== undefined) {
        if (current === undefined) return this.fail(proc, noSuchKey());
        if (current.etag !== etagNumber(ifMatch)) return this.fail(proc, preconditionFailed());
      }
      this.counter++;
      const etag = this.counter;
      this.objects.set(key, { body: String(input['Body']), etag, lastModified: Date.now() });
      this.wrote(proc, key);
      return this.answer(proc, () => ({ ETag: quote(etag) }));
    }
    if (command instanceof DeleteObjectCommand) {
      const failing = typeof proc.failDeleteOf === 'string' ? [proc.failDeleteOf] : (proc.failDeleteOf ?? []);
      if (failing.some((suffix) => key.endsWith(suffix))) {
        proc.deletesFailed++;
        return this.fail(proc, internalError());
      }
      if (ifMatch !== undefined) {
        if (current === undefined) return this.fail(proc, noSuchKey());
        if (current.etag !== etagNumber(ifMatch)) return this.fail(proc, preconditionFailed());
      }
      if (current === undefined) return this.answer(proc, () => ({}));
      this.objects.delete(key);
      this.wrote(proc, key);
      return this.answer(proc, () => ({}));
    }
    this.unexpected.push(`${command.constructor.name} on ${key} by ${proc.id}`);
    return this.fail(proc, new Error(`fake S3: unexpected ${command.constructor.name}`));
  }
}
