import {
  DeleteObjectCommand,
  GetBucketReplicationCommand,
  GetObjectCommand,
  ListObjectVersionsCommand,
  NoSuchKey,
  PutObjectCommand,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';

/**
 * An in-memory S3 with S3's conditional-write semantics, for trace validation
 * (specs/tla/lock/CdkdLockTrace.tla). Every call on a TRACKED key is held at
 * a gate until the scheduler releases it, then applied atomically and
 * RECORDED -- at the S3 boundary, so production code carries no
 * instrumentation.
 *
 * Semantics (one object per key, no versioning):
 * - PutObject `IfNoneMatch: '*'` -> 412 when the key exists.
 * - PutObject / DeleteObject `IfMatch: e` -> 404 `NoSuchKey` when the key is
 *   absent, 412 `PreconditionFailed` when its ETag is not `e`.
 * - An unconditional DeleteObject succeeds whether or not the key exists.
 * - Each successful PUT mints the next ETag from ONE counter shared by every
 *   key: CdkdLock models ETags the same way (its `etag` variable), so a trace
 *   names the same numbers the model does.
 */

/** The object a call addressed, in CdkdLock's vocabulary. */
export type TraceObject = 'lock' | 'state';

export interface TraceEvent {
  proc: string;
  obj: TraceObject;
  op: 'put' | 'get' | 'del';
  cond: 'none' | 'ifNoneMatch' | 'ifMatch';
  condEtag: number;
  outcome: 'ok' | '412' | '404' | '503';
  etag: number;
  exp: number;
  existed: boolean;
  t: number;
}

interface StoredObject {
  body: string;
  etag: number;
  lastModified: number;
}

interface Parked {
  proc: string;
  obj: TraceObject;
  command: { input: Record<string, unknown> };
  kind: 'put' | 'get' | 'del';
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

const quote = (n: number): string => `"${n}"`;

function etagNumber(value: unknown): number {
  const m = /^"?(\d+)"?$/.exec(String(value));
  if (!m) throw new Error(`fake S3: unrecognised ETag ${String(value)}`);
  return Number(m[1]);
}

export function preconditionFailed(): S3ServiceException {
  return new S3ServiceException({
    name: 'PreconditionFailed',
    $fault: 'client',
    // `attempts`: the SDK records it; readOwnStateWrite treats a 412 without it
    // as a PUT that may still have landed (state-record.ts putMayHaveLanded).
    $metadata: { httpStatusCode: 412, attempts: 1 },
    message: 'At least one of the pre-conditions you specified did not hold',
  });
}

export function noSuchKey(): NoSuchKey {
  return new NoSuchKey({
    $metadata: { httpStatusCode: 404, attempts: 1 },
    message: 'The specified key does not exist.',
  });
}

export function slowDown(): S3ServiceException {
  return new S3ServiceException({
    name: 'SlowDown',
    $fault: 'server',
    $metadata: { httpStatusCode: 503 },
    message: 'Please reduce your request rate.',
  });
}

export class ConditionalS3 {
  private readonly objects = new Map<string, StoredObject>();
  private counter = 0;
  readonly events: TraceEvent[] = [];
  readonly parked: Parked[] = [];

  constructor(
    private readonly tracked: Record<string, TraceObject>,
    private readonly epoch: number
  ) {}

  /** Seed an object without recording it (the model's Init). */
  seed(key: string, body: string): number {
    this.counter++;
    this.objects.set(key, { body, etag: this.counter, lastModified: Date.now() });
    return this.counter;
  }

  /** A client whose calls are attributed to `proc`. */
  clientFor(proc: string): S3Client {
    return {
      config: { region: async () => 'us-east-1' },
      send: (command: { input: Record<string, unknown> }) => this.send(proc, command),
      destroy: () => undefined,
    } as unknown as S3Client;
  }

  private send(proc: string, command: { input: Record<string, unknown> }): Promise<unknown> {
    if (command instanceof ListObjectVersionsCommand) {
      return Promise.resolve({ Versions: [], DeleteMarkers: [], IsTruncated: false });
    }
    if (command instanceof GetBucketReplicationCommand) return Promise.resolve({});
    const key = String(command.input['Key']);
    const obj = this.tracked[key];
    const kind =
      command instanceof PutObjectCommand
        ? 'put'
        : command instanceof GetObjectCommand
          ? 'get'
          : command instanceof DeleteObjectCommand
            ? 'del'
            : undefined;
    if (obj === undefined || kind === undefined) {
      return Promise.reject(
        new Error(`fake S3: unexpected ${command.constructor.name} on ${key} by ${proc}`)
      );
    }
    return new Promise((resolve, reject) => {
      this.parked.push({ proc, obj, command, kind, resolve, reject });
    });
  }

  /** Whether parked call `index` is a lock PUT (its deadline is already stamped). */
  isLockPut(index: number): boolean {
    const p = this.parked[index];
    return p !== undefined && p.obj === 'lock' && p.kind === 'put';
  }

  /** Whether parked call `index` is a renewal (a conditional lock PUT). */
  isRenewal(index: number): boolean {
    const p = this.parked[index];
    return this.isLockPut(index) && p!.command.input['IfMatch'] !== undefined;
  }

  /**
   * Apply parked call `index` atomically and record it. `fault` answers it with
   * a transient 503 instead (used for renewals only).
   */
  release(index: number, fault = false): void {
    const [p] = this.parked.splice(index, 1);
    if (!p) throw new Error(`fake S3: no parked call ${index}`);
    const input = p.command.input;
    const key = String(input['Key']);
    const current = this.objects.get(key);
    const ifMatch = input['IfMatch'];
    const ifNoneMatch = input['IfNoneMatch'];
    const event: TraceEvent = {
      proc: p.proc,
      obj: p.obj,
      op: p.kind,
      cond: ifNoneMatch !== undefined ? 'ifNoneMatch' : ifMatch !== undefined ? 'ifMatch' : 'none',
      condEtag: ifMatch !== undefined ? etagNumber(ifMatch) : 0,
      outcome: 'ok',
      etag: 0,
      exp: 0,
      existed: current !== undefined,
      t: Date.now() - this.epoch,
    };
    if (p.obj === 'lock' && p.kind === 'put') {
      const parsed = JSON.parse(String(input['Body'])) as { expiresAt: number };
      event.exp = parsed.expiresAt - this.epoch;
    }
    const fail = (outcome: TraceEvent['outcome'], error: unknown): void => {
      event.outcome = outcome;
      this.events.push(event);
      p.reject(error);
    };

    if (fault) return fail('503', slowDown());
    if (ifNoneMatch !== undefined && ifNoneMatch !== '*') {
      throw new Error(`fake S3: IfNoneMatch ${String(ifNoneMatch)} is not modelled`);
    }
    if (ifNoneMatch === '*' && current !== undefined) return fail('412', preconditionFailed());
    if (ifMatch !== undefined) {
      if (current === undefined) return fail('404', noSuchKey());
      if (current.etag !== event.condEtag) return fail('412', preconditionFailed());
    }

    switch (p.kind) {
      case 'get': {
        if (current === undefined) return fail('404', noSuchKey());
        event.etag = current.etag;
        this.events.push(event);
        const body = current.body;
        p.resolve({
          Body: { transformToString: async () => body },
          ETag: quote(current.etag),
          LastModified: new Date(current.lastModified),
        });
        return;
      }
      case 'put': {
        this.counter++;
        this.objects.set(key, {
          body: String(input['Body']),
          etag: this.counter,
          lastModified: Date.now(),
        });
        event.etag = this.counter;
        this.events.push(event);
        p.resolve({ ETag: quote(this.counter) });
        return;
      }
      case 'del': {
        this.objects.delete(key);
        this.events.push(event);
        p.resolve({});
        return;
      }
    }
  }
}

/** One trace as a TLA+ sequence of records, for the TraceData module. */
export function traceToTla(events: readonly TraceEvent[]): string {
  const str = (s: string): string => JSON.stringify(s);
  const rows = events.map(
    (e) =>
      `[proc |-> ${str(e.proc)}, obj |-> ${str(e.obj)}, op |-> ${str(e.op)}, ` +
      `cond |-> ${str(e.cond)}, condEtag |-> ${e.condEtag}, outcome |-> ${str(e.outcome)}, ` +
      `etag |-> ${e.etag}, exp |-> ${e.exp}, existed |-> ${e.existed ? 'TRUE' : 'FALSE'}, t |-> ${e.t}]`
  );
  return `<<\n    ${rows.join(',\n    ')}\n  >>`;
}

export function traceDataModule(traces: readonly (readonly TraceEvent[])[]): string {
  return (
    '---- MODULE TraceData ----\n' +
    '\\* Generated by tests/unit/state/lock-trace.test.ts. Do not edit.\n' +
    `Traces == <<\n  ${traces.map(traceToTla).join(',\n  ')}\n>>\n` +
    '====\n'
  );
}
