/**
 * Trace validation harness for specs/tla/lock/CdkdLock.tla.
 *
 * Runs two real deploy flows -- `LockManager.acquireLockWithRetry`, a
 * `getState` read, `persistStateAfterOutputFailure` saves (the ETag-mismatch
 * retry path #7523 made own-write-only), `releaseLock` -- plus, on some seeds, a real
 * `forceReleaseLock`, against `ConditionalS3`. Every S3 call on lock.json /
 * state.json parks at a gate; a seeded scheduler picks which parked call S3
 * applies next, when the fake clock advances (renewal timers, retry sleeps,
 * lease expiry), and which renewals fail transiently. Each run's applied calls
 * are the trace.
 *
 * Here the test checks that every run terminates and that the seeds, taken
 * together, reach the interleavings the model is about. With
 * `CDKD_TLA_TRACE_DIR` set it also writes the traces there (one ndjson file per
 * seed, plus TraceData.tla); `specs/tla/run.sh trace <dir>` then has TLC check
 * that each one is a behavior of CdkdLock. CI runs both (ci.yml, tla-models).
 *
 * The harness keeps one modelling assumption true by construction: the clock
 * never advances while a lock PUT is parked, because the code stamps the
 * deadline just before the PUT and the model stamps it at the PUT (CdkdLock L2).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LockManager } from '../../../src/state/lock-manager.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { persistStateAfterOutputFailure } from '../../../src/deployment/deploy-engine/execute.js';
import type { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { STATE_SCHEMA_VERSION_CURRENT, type StackState } from '../../../src/types/state.js';
import { LockError } from '../../../src/utils/error-handler.js';
import { ConditionalS3, traceDataModule, type TraceEvent } from './_conditional-s3.js';

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

const SEEDS = 50;
const EPOCH = Date.UTC(2026, 0, 1);
const STACK = 'TraceStack';
const REGION = 'us-east-1';
/**
 * One bucket NAME per process and seed. The fake ignores `Bucket` (one store),
 * but `readOwnStateWrite` remembers what a process landed in a module-level map
 * keyed by bucket + key (state-record.ts): two real processes do not share it,
 * and these in-process "processes" must not either.
 */
const configFor = (seed: number, proc: string) => ({
  bucket: `trace-${seed}-${proc}`,
  prefix: 'cdkd',
});
const LOCK_KEY = `cdkd/${STACK}/${REGION}/lock.json`;
const STATE_KEY = `cdkd/${STACK}/${REGION}/state.json`;
/** 6000 ms TTL, renewed every 1500 ms (renewalIntervalFor). CdkdLockTrace.cfg's TTL mirrors it. */
const TTL_MINUTES = 0.1;
/** Mirrored by CdkdLockTrace.cfg's Saves. */
const SAVES = 3;
const MAX_RETRIES = 20;
const RETRY_DELAY_MS = 1000;
const MAX_STEPS = 3000;

/** mulberry32: small, seeded, deterministic. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function stateBody(writer: string): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: STACK,
    region: REGION,
    resources: {},
    outputs: { Writer: writer },
    lastModified: Date.now(),
  } as StackState;
}

/** The slice of DeployEngine `persistStateAfterOutputFailure` reads. */
function engineFor(backend: S3StateBackend): DeployEngine {
  const quiet = { debug: () => undefined, info: () => undefined, warn: () => undefined };
  return {
    stateBackend: backend,
    stackRegion: REGION,
    withParentInfo: (state: StackState) => state,
    logger: quiet,
  } as unknown as DeployEngine;
}

interface Profile {
  /** Probability a released renewal answers 503 (starves the lease). */
  renewalFaults: number;
  /** Weight of "advance the clock" against "apply a parked call". */
  advanceWeight: number;
  forceUnlock: boolean;
  /** Upper bound of the provisioning time before each save. */
  workMs: number;
}

function profileFor(seed: number): Profile {
  const r = rng(seed * 7919 + 1);
  return {
    renewalFaults: [0, 0.5, 0.95][Math.floor(r() * 3)]!,
    advanceWeight: [0.3, 0.6, 0.9][Math.floor(r() * 3)]!,
    forceUnlock: r() < 0.4,
    workMs: [0, 3000, 9000][Math.floor(r() * 3)]!,
  };
}

async function settle(): Promise<void> {
  // Every await in these flows is a microtask chain ending at a parked S3
  // call or a fake timer, so one real macrotask turn drains it. Two for margin.
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function deployFlow(
  s3: ConditionalS3,
  seed: number,
  proc: string,
  work: () => number
): Promise<string> {
  const config = configFor(seed, proc);
  const lock = new LockManager(s3.clientFor(proc), config, { ttlMinutes: TTL_MINUTES });
  const backend = new S3StateBackend(s3.clientFor(proc), config);
  try {
    await lock.acquireLockWithRetry(STACK, REGION, `trace-${proc}`, 'deploy', MAX_RETRIES, RETRY_DELAY_MS);
  } catch (error) {
    if (error instanceof LockError) return 'gave-up';
    throw error;
  }
  try {
    const read = await backend.getState(STACK, REGION);
    if (!read) throw new Error('state.json vanished');
    let etag: string | undefined = read.etag;
    for (let k = 0; k < SAVES; k++) {
      // The provisioning between two saves: AWS calls, no S3 call on these keys.
      await new Promise((resolve) => setTimeout(resolve, work()));
      await persistStateAfterOutputFailure(
        engineFor(backend),
        STACK,
        read.state,
        {},
        etag,
        false,
        { state: () => stateBody(`${proc}#${k}`), after: `trace save ${k}` }
      );
      // The deploy engine keeps the ETag its last save returned
      // (`currentEtag = await saveState(...)`, execute.ts:499); this helper
      // returns nothing, so read it off the S3 boundary instead. A failed
      // save (412 on the retry) ends the write phase (CdkdLock L6).
      const mine = s3.events.filter((e) => e.proc === proc && e.obj === 'state' && e.op === 'put');
      const last = mine[mine.length - 1];
      if (!last || last.outcome !== 'ok') break;
      etag = `"${last.etag}"`;
    }
    return 'deployed';
  } finally {
    await lock.releaseLock(STACK, REGION);
  }
}

async function forceUnlockFlow(s3: ConditionalS3, seed: number): Promise<string> {
  const lock = new LockManager(s3.clientFor('force'), configFor(seed, 'force'), {
    ttlMinutes: TTL_MINUTES,
  });
  await lock.forceReleaseLock(STACK, REGION);
  return 'forced';
}

async function runSeed(seed: number): Promise<TraceEvent[]> {
  const profile = profileFor(seed);
  const r = rng(seed);
  const s3 = new ConditionalS3({ [LOCK_KEY]: 'lock', [STATE_KEY]: 'state' }, EPOCH);
  s3.seed(STATE_KEY, JSON.stringify(stateBody('init'), null, 2));

  const outcomes: Array<string | undefined> = [];
  const failures: unknown[] = [];
  const start = (i: number, flow: Promise<string>): void => {
    flow.then(
      (v) => {
        outcomes[i] = v;
      },
      (e: unknown) => {
        outcomes[i] = 'threw';
        failures.push(e);
      }
    );
  };
  const work = rng(seed * 104729 + 3);
  const workMs = (): number => Math.floor(work() * profile.workMs);
  start(0, deployFlow(s3, seed, 'p1', workMs));
  start(1, deployFlow(s3, seed, 'p2', workMs));
  let forceStarted = !profile.forceUnlock;

  for (let step = 0; ; step++) {
    if (step > MAX_STEPS) throw new Error(`seed ${seed}: no termination in ${MAX_STEPS} steps`);
    await settle();
    const done = outcomes.filter((o) => o !== undefined).length === (forceStarted && profile.forceUnlock ? 3 : 2);
    if (done && s3.parked.length === 0) break;

    const lockPutParked = s3.parked.some((_, i) => s3.isLockPut(i));
    const canAdvance = !lockPutParked && vi.getTimerCount() > 0;
    if (!forceStarted && r() < 0.05) {
      forceStarted = true;
      start(2, forceUnlockFlow(s3, seed));
      continue;
    }
    if (s3.parked.length === 0 || (canAdvance && r() < profile.advanceWeight)) {
      if (!canAdvance) {
        throw new Error(`seed ${seed}: stuck -- nothing parked and no timer to advance`);
      }
      await vi.advanceTimersToNextTimerAsync();
      continue;
    }
    const index = Math.floor(r() * s3.parked.length);
    s3.release(index, s3.isRenewal(index) && r() < profile.renewalFaults);
  }
  expect(failures, `seed ${seed}: a flow threw`).toEqual([]);
  return s3.events;
}

describe('lock trace harness (specs/tla/lock/CdkdLockTrace.tla)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(EPOCH);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('the fake applies S3 conditional semantics', async () => {
    const s3 = new ConditionalS3({ k: 'lock' }, EPOCH);
    const client = s3.clientFor('p1');
    const { PutObjectCommand, DeleteObjectCommand } = await import('@aws-sdk/client-s3');
    const put = (cond: Record<string, string>) =>
      client.send(new PutObjectCommand({ Bucket: 'b', Key: 'k', Body: '{"expiresAt":0}', ...cond }));
    const del = (cond: Record<string, string>) =>
      client.send(new DeleteObjectCommand({ Bucket: 'b', Key: 'k', ...cond }));
    const step = async <T>(p: Promise<T>): Promise<T> => {
      await settle();
      s3.release(0);
      return p;
    };
    await expect(step(put({ IfMatch: '"9"' }))).rejects.toMatchObject({ name: 'NoSuchKey' });
    await expect(step(put({ IfNoneMatch: '*' }))).resolves.toEqual({ ETag: '"1"' });
    await expect(step(put({ IfNoneMatch: '*' }))).rejects.toMatchObject({
      name: 'PreconditionFailed',
      $metadata: { httpStatusCode: 412 },
    });
    await expect(step(put({ IfMatch: '"7"' }))).rejects.toMatchObject({ name: 'PreconditionFailed' });
    await expect(step(put({ IfMatch: '"1"' }))).resolves.toEqual({ ETag: '"2"' });
    await expect(step(del({ IfMatch: '"1"' }))).rejects.toMatchObject({ name: 'PreconditionFailed' });
    await expect(step(del({ IfMatch: '"2"' }))).resolves.toEqual({});
    await expect(step(del({}))).resolves.toEqual({});
    expect(s3.events.map((e) => `${e.op}:${e.cond}:${e.outcome}:${e.etag}`)).toEqual([
      'put:ifMatch:404:0',
      'put:ifNoneMatch:ok:1',
      'put:ifNoneMatch:412:0',
      'put:ifMatch:412:0',
      'put:ifMatch:ok:2',
      'del:ifMatch:412:0',
      'del:ifMatch:ok:0',
      'del:none:ok:0',
    ]);
  });

  it(`${SEEDS} seeded interleavings terminate and reach the interleavings CdkdLock is about`, async () => {
    const traces: TraceEvent[][] = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      traces.push(await runSeed(seed));
      vi.clearAllTimers();
      vi.setSystemTime(EPOCH);
    }

    const dir = process.env['CDKD_TLA_TRACE_DIR'];
    if (dir) {
      mkdirSync(join(dir, 'traces'), { recursive: true });
      traces.forEach((t, i) =>
        writeFileSync(
          join(dir, 'traces', `seed-${i + 1}.ndjson`),
          t.map((e) => JSON.stringify(e)).join('\n') + '\n'
        )
      );
      writeFileSync(join(dir, 'TraceData.tla'), traceDataModule(traces));
    }

    // Coverage across the seeds, so a harness change that stops reaching a
    // case fails here rather than leaving TLC to validate easy traces only.
    const isLockDel = (e: TraceEvent): boolean => e.obj === 'lock' && e.op === 'del';
    const isRenewal = (e: TraceEvent): boolean =>
      e.obj === 'lock' && e.op === 'put' && e.cond === 'ifMatch';
    const isStatePut = (e: TraceEvent): boolean => e.obj === 'state' && e.op === 'put';
    // A deploy process's conditional lock DELETE before it ever touched
    // state.json is acquire.ts's takeover of an expired lock.
    const takesOver = (t: TraceEvent[]): boolean =>
      t.some(
        (e, i) =>
          isLockDel(e) &&
          e.proc !== 'force' &&
          e.outcome === 'ok' &&
          !t.slice(0, i).some((x) => x.proc === e.proc && x.obj === 'state')
      );
    // #7523's retry re-reads the record after a 412 (when this process has
    // landed a write) and overwrites only its own last write.
    const retryRereads = (t: TraceEvent[]): boolean =>
      t.some(
        (e, i) =>
          isStatePut(e) &&
          e.outcome === '412' &&
          t[i + 1] !== undefined &&
          t.slice(i + 1).find((x) => x.proc === e.proc)?.obj === 'state' &&
          t.slice(i + 1).find((x) => x.proc === e.proc)?.op === 'get'
      );
    const all = traces.flat();
    const coverage = {
      takeoverOfExpiredLock: traces.some(takesOver),
      forceUnlockOfLiveLock: all.some((e) => isLockDel(e) && e.proc === 'force' && e.existed),
      lostRenewal: all.some((e) => isRenewal(e) && (e.outcome === '412' || e.outcome === '404')),
      transientRenewal: all.some((e) => isRenewal(e) && e.outcome === '503'),
      stateSave412: all.some((e) => isStatePut(e) && e.outcome === '412'),
      stateRetryRereads: traces.some(retryRereads),
      releaseRefused: traces.some((t) =>
        t.some((e, i) => isLockDel(e) && e.proc !== 'force' && e.outcome !== 'ok' && i > 0)
      ),
    };
    expect(coverage).toEqual(Object.fromEntries(Object.keys(coverage).map((k) => [k, true])));
  });
});
