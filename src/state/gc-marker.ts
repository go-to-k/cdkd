/**
 * The per-region record of a `cdkd gc` / `cdkd bootstrap --destroy` deletion window in the state
 * bucket. A deploy that uses cdkd asset storage reads it after taking its stack lock.
 */
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import type { S3StateBackend } from './s3-state-backend.js';
import { isConditionFailure, isNoSuchKey } from './s3-state-backend/shared.js';

/** Outside every state prefix. */
export const GC_MARKER_ROOT = '_cdkd-gc';

/** A `running` marker not rewritten for this long belongs to a run that died. */
export const GC_MARKER_TTL_MS = 5 * 60 * 1000;

export const GC_HEARTBEAT_INTERVAL_MS = 60 * 1000;

/**
 * The longest one S3 / ECR call inside a deletion window may take, retries included: its send is
 * aborted then. The lease check subtracts it, so a call cannot outlive the lease.
 */
export const GC_CALL_TIMEOUT_MS = 30 * 1000;

const CUT_SHORT = Symbol.for('cdkd.gcCallCutShort');

/**
 * Marks an error thrown while or after `signal` aborted, whatever its name: an abort mid-body
 * surfaces as a plain ECONNRESET. S3 may still complete such a request.
 */
export function noteCutShort<E>(error: E, signal: AbortSignal): E {
  if (signal.aborted && error !== null && typeof error === 'object') {
    (error as Record<symbol, unknown>)[CUT_SHORT] = true;
  }
  return error;
}

export function wasCutShort(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 10 && current !== null && typeof current === 'object'; depth++) {
    if ((current as Record<symbol, unknown>)[CUT_SHORT] === true) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** A signal that aborts after `GC_CALL_TIMEOUT_MS`, or with `parent`. */
export function boundedCallSignal(parent?: AbortSignal): AbortSignal {
  const timeout = new AbortController();
  const timer = setTimeout(
    () =>
      timeout.abort(
        Object.assign(new Error('The call exceeded its time bound.'), { name: 'TimeoutError' })
      ),
    GC_CALL_TIMEOUT_MS
  );
  timer.unref();
  return parent === undefined ? timeout.signal : AbortSignal.any([timeout.signal, parent]);
}

export type GcMarkerState = 'running' | 'done';

export interface GcMarkerFields {
  state: GcMarkerState;
  runId: string;
  /** Epoch ms on the writer's clock; informational, never compared. */
  heartbeatMs: number;
}

export interface GcMarker {
  state: GcMarkerState;
  runId: string;
  etag: string;
  /** S3's clock: every heartbeat rewrites the object. */
  lastModifiedMs: number;
  /** S3's clock at this read (the response `Date`); the local clock at receipt when absent. */
  serverNowMs: number;
  /** `serverNowMs` minus the local clock when the response arrived. */
  clockOffsetMs: number;
}

export type GcMarkerBackend = Pick<
  S3StateBackend,
  'ensureClientForBucket' | 'ownerParam' | 's3Client' | 'config'
>;

const META_STATE = 'cdkd-gc-state';
const META_RUN_ID = 'cdkd-gc-run-id';
const META_HEARTBEAT = 'cdkd-gc-heartbeat';

export function gcMarkerKey(region: string): string {
  return `${GC_MARKER_ROOT}/${canonicalizeRegion(region)}.json`;
}

/** Compares S3 times only. A LastModified ahead of S3's own clock counts as fresh just now. */
export function isFreshRunning(marker: GcMarker | null): boolean {
  if (marker?.state !== 'running') return false;
  return Math.max(0, marker.serverNowMs - marker.lastModifiedMs) < GC_MARKER_TTL_MS;
}

/**
 * HEAD only: the fields live in metadata. A marker whose metadata is not `running` reads as `done`,
 * which every reader treats as "a window may have closed at LastModified".
 */
export async function readGcMarker(
  backend: GcMarkerBackend,
  region: string,
  options: { abortSignal?: AbortSignal } = {}
): Promise<GcMarker | null> {
  await backend.ensureClientForBucket();
  const command = new HeadObjectCommand({
    Bucket: backend.config.bucket,
    ...(await backend.ownerParam()),
    Key: gcMarkerKey(region),
  });
  let serverDate: number | undefined;
  command.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      const date = (result.response as { headers?: Record<string, string> } | undefined)?.headers?.[
        'date'
      ];
      const parsed = date === undefined ? NaN : Date.parse(date);
      if (Number.isFinite(parsed)) serverDate = parsed;
      return result;
    },
    { step: 'deserialize', name: 'cdkdGcMarkerServerDate' }
  );
  let response;
  const signal = boundedCallSignal(options.abortSignal);
  try {
    response = await backend.s3Client.send(command, { abortSignal: signal });
  } catch (caught) {
    const error = noteCutShort(caught, signal);
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (isNoSuchKey(error) || (error as { name?: string }).name === 'NotFound' || status === 404) {
      return null;
    }
    throw error;
  }
  // The receive time: the `Date` header is stamped as S3 answers, not as the request was sent.
  const localNow = Date.now();
  const serverNowMs = serverDate ?? localNow;
  const meta = response.Metadata ?? {};
  return {
    state: meta[META_STATE] === 'running' ? 'running' : 'done',
    runId: meta[META_RUN_ID] ?? '',
    etag: response.ETag ?? '',
    lastModifiedMs: response.LastModified?.getTime() ?? serverNowMs,
    serverNowMs,
    clockOffsetMs: serverNowMs - localNow,
  };
}

/** `'conflict'` when the condition failed: another run wrote the marker since `etag` was read. */
export async function writeGcMarker(
  backend: GcMarkerBackend,
  region: string,
  fields: GcMarkerFields,
  etag: string | null
): Promise<{ etag: string } | 'conflict'> {
  await backend.ensureClientForBucket();
  const body = JSON.stringify(fields);
  const signal = boundedCallSignal();
  try {
    const response = await backend.s3Client.send(
      new PutObjectCommand({
        Bucket: backend.config.bucket,
        ...(await backend.ownerParam()),
        Key: gcMarkerKey(region),
        Body: body,
        ContentType: 'application/json',
        Metadata: {
          [META_STATE]: fields.state,
          [META_RUN_ID]: fields.runId,
          [META_HEARTBEAT]: String(fields.heartbeatMs),
        },
        ...(etag === null ? { IfNoneMatch: '*' } : { IfMatch: etag }),
      }),
      { abortSignal: signal }
    );
    return { etag: response.ETag ?? '' };
  } catch (error) {
    if (isConditionFailure(error)) return 'conflict';
    throw noteCutShort(error, signal);
  }
}
