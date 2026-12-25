/**
 * Best-effort: must never fail or block deploy/destroy. Events carry no resource properties, which
 * may hold secrets.
 */

import { randomUUID } from 'node:crypto';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { getCdkdVersion } from '../version.js';
import type { S3StateBackend } from './s3-state-backend.js';
import type { PrefixPurgeResult } from './s3-noncurrent-version-purge.js';
import {
  DEPLOYMENT_EVENTS_INDEX_VERSION,
  type DeploymentEvent,
  type DeploymentEventRecorder,
  type DeploymentRunCommand,
  type DeploymentRunIndexFile,
  type DeploymentRunResult,
  type DeploymentRunSummary,
} from '../types/deployment-events.js';

export const DEPLOYMENT_EVENTS_MAX_INDEX_RUNS = 20;

const FLUSH_INTERVAL_MS = 2_000;

const FLUSH_EVENT_THRESHOLD = 50;

export { getCdkdVersion };

export function newDeploymentRunId(now: Date = new Date()): string {
  const compact = now.toISOString().replace(/[-:.]/g, '');
  return `${compact}-${randomUUID().slice(0, 8)}`;
}

export function deploymentEventsKey(
  prefix: string,
  stackName: string,
  region: string,
  runId: string
): string {
  return `${prefix}/${stackName}/${region}/deployments/${runId}.jsonl`;
}

export function deploymentEventsIndexKey(
  prefix: string,
  stackName: string,
  region: string
): string {
  return `${prefix}/${stackName}/${region}/deployments/index.json`;
}

function deploymentsDirPrefix(prefix: string, stackName: string, region: string): string {
  return `${prefix}/${stackName}/${region}/deployments/`;
}

export const DEPLOYMENT_EVENTS_OBJECT_DESCRIPTION =
  'deployment-event streams and their index, whose recorded error messages can quote values the secret mask does not catch';

/**
 * DeleteObjects without VersionId only writes delete markers on the versioned bucket, so every
 * delete here must also purge noncurrent versions.
 */
async function deleteAndPurgeEventObjects(
  backend: S3StateBackend,
  keys: string[],
  dirPrefix: string,
  scope: 'deleted-keys' | 'whole-dir' = 'deleted-keys'
): Promise<PrefixPurgeResult | undefined> {
  if (keys.length === 0) return undefined;
  let swept: PrefixPurgeResult | undefined;
  try {
    await backend.deleteRawObjects(keys);
  } finally {
    if (scope === 'whole-dir') {
      swept = await backend.purgeNoncurrentVersionsUnderPrefix(dirPrefix, {
        objectDescription: DEPLOYMENT_EVENTS_OBJECT_DESCRIPTION,
      });
    } else {
      await backend.purgeNoncurrentVersions(keys, {
        ...(keys.length > 1 && { listPrefix: dirPrefix }),
        objectDescription: DEPLOYMENT_EVENTS_OBJECT_DESCRIPTION,
      });
    }
  }
  return swept;
}

export function runIdTimestampMs(runId: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z/.exec(runId);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function runIdFromJsonlKey(key: string, dirPrefix: string): string | null {
  if (!key.startsWith(dirPrefix) || !key.endsWith('.jsonl')) return null;
  return key.slice(dirPrefix.length, -'.jsonl'.length);
}

export interface DeploymentEventsPruneResult {
  deletedRunIds: string[];
  remainingRunIds: string[];
  indexDeleted: boolean;
  earlierVersions?: PrefixPurgeResult;
}

export interface DeploymentEventsPruneOptions {
  keep?: number;
  olderThanMs?: number;
  all?: boolean;
  now?: Date;
}

export interface DeploymentEventsStoreOptions {
  stackName: string;
  region: string;
  command: DeploymentRunCommand;
  runId?: string;
  cdkdVersion?: string;
}

export class DeploymentEventsStore implements DeploymentEventRecorder {
  private logger = getLogger().child('DeploymentEvents');
  private backend: S3StateBackend;
  readonly stackName: string;
  readonly region: string;
  readonly command: DeploymentRunCommand;
  readonly runId: string;
  readonly cdkdVersion: string;
  private startedAt: string;

  private events: DeploymentEvent[] = [];
  private persistedCount = 0;
  private flushTimer: NodeJS.Timeout | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private warnedOnce = false;
  private finalized = false;

  constructor(backend: S3StateBackend, options: DeploymentEventsStoreOptions) {
    this.backend = backend;
    this.stackName = options.stackName;
    this.region = options.region;
    this.command = options.command;
    this.runId = options.runId ?? newDeploymentRunId();
    this.cdkdVersion = options.cdkdVersion ?? getCdkdVersion();
    this.startedAt = new Date().toISOString();
  }

  record(event: Omit<DeploymentEvent, 'timestamp'>): void {
    try {
      if (this.finalized) return;
      this.events.push({ timestamp: new Date().toISOString(), ...event });
      if (this.events.length - this.persistedCount >= FLUSH_EVENT_THRESHOLD) {
        this.scheduleFlush(0);
      } else {
        this.scheduleFlush(FLUSH_INTERVAL_MS);
      }
    } catch {
      // record() must never throw into the deploy path.
    }
  }

  async finalize(result: DeploymentRunResult): Promise<void> {
    if (this.finalized) return;
    this.finalized = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.events.length === 0) return;
    await this.enqueueWrite(async () => {
      // Write the index only after the flush, so it never lists a run whose stream is missing.
      const indexRead = this.readIndexRuns();
      // No-op catch: the read must not go unhandled while the flush is awaited.
      indexRead.catch(() => {});
      await this.doFlush();
      await this.writeIndexAndPrune(result, await indexRead);
    });
  }

  /** Stream DELETE must stay after the index PUT; only the LIST overlaps it. */
  private async writeIndexAndPrune(
    result: DeploymentRunResult,
    existingRuns: DeploymentRunSummary[]
  ): Promise<void> {
    const { key, file, runs } = this.buildIndexUpdate(result, existingRuns);
    const keptRunIds = runs.map((r) => r.runId);
    const willPrune = keptRunIds.length >= DEPLOYMENT_EVENTS_MAX_INDEX_RUNS;
    const dirPrefix = deploymentsDirPrefix(this.backend.prefix, this.stackName, this.region);
    const staleKeysRead = willPrune ? this.backend.listRawKeys(dirPrefix) : undefined;
    staleKeysRead?.catch(() => {});

    await this.backend.putRawObject(key, JSON.stringify(file, null, 2));

    if (!staleKeysRead) return;
    await this.pruneSupersededRunFiles(keptRunIds, dirPrefix, await staleKeysRead);
  }

  async drain(): Promise<void> {
    await this.writeChain;
  }

  private scheduleFlush(delayMs: number): void {
    if (this.flushTimer) {
      if (delayMs > 0) return;
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.enqueueWrite(() => this.doFlush());
    }, delayMs);
    this.flushTimer.unref?.();
  }

  private enqueueWrite(op: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(op).catch((err: unknown) => {
      this.warnOnce(
        `Failed to persist deployment events for run ${this.runId}: ${describeAwsFailure(err).detail}`
      );
    });
    this.writeChain = next;
    return next;
  }

  private async doFlush(): Promise<void> {
    if (this.events.length === 0 || this.events.length === this.persistedCount) return;
    const snapshotCount = this.events.length;
    const body = this.events
      .slice(0, snapshotCount)
      .map((e) => JSON.stringify(e))
      .join('\n');
    await this.backend.putRawObject(
      deploymentEventsKey(this.backend.prefix, this.stackName, this.region, this.runId),
      body + '\n',
      'application/x-ndjson'
    );
    this.persistedCount = snapshotCount;
  }

  private async readIndexRuns(): Promise<DeploymentRunSummary[]> {
    const key = deploymentEventsIndexKey(this.backend.prefix, this.stackName, this.region);
    try {
      const raw = await this.backend.getRawObject(key);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as Partial<DeploymentRunIndexFile>;
        if (Array.isArray(parsed.runs)) return parsed.runs;
      }
    } catch (err) {
      this.logger.debug(
        `Deployment-events index unreadable, rewriting: ${describeAwsFailure(err).detail}`
      );
    }
    return [];
  }

  private buildIndexUpdate(
    result: DeploymentRunResult,
    existingRuns: DeploymentRunSummary[]
  ): { key: string; file: DeploymentRunIndexFile; runs: DeploymentRunSummary[] } {
    const key = deploymentEventsIndexKey(this.backend.prefix, this.stackName, this.region);
    const summary: DeploymentRunSummary = {
      runId: this.runId,
      command: this.command,
      cdkdVersion: this.cdkdVersion,
      startedAt: this.startedAt,
      finishedAt: new Date().toISOString(),
      result,
      eventCount: this.persistedCount,
    };
    const runs = [summary, ...existingRuns.filter((r) => r.runId !== this.runId)].slice(
      0,
      DEPLOYMENT_EVENTS_MAX_INDEX_RUNS
    );
    const file: DeploymentRunIndexFile = {
      indexVersion: DEPLOYMENT_EVENTS_INDEX_VERSION,
      stackName: this.stackName,
      region: this.region,
      runs,
      lastModified: Date.now(),
    };
    return { key, file, runs };
  }

  /** Delete only ids below the oldest retained one, so a concurrent newer run is never touched. */
  private async pruneSupersededRunFiles(
    keptRunIds: string[],
    dirPrefix: string,
    keys: string[]
  ): Promise<void> {
    if (keptRunIds.length < DEPLOYMENT_EVENTS_MAX_INDEX_RUNS) return;
    const cutoff = keptRunIds.reduce((min, id) => (id < min ? id : min), keptRunIds[0]!);
    const stale = keys.filter((k) => {
      const runId = runIdFromJsonlKey(k, dirPrefix);
      return runId !== null && runId < cutoff;
    });
    if (stale.length === 0) return;
    await deleteAndPurgeEventObjects(this.backend, stale, dirPrefix);
    this.logger.debug(
      `Pruned ${stale.length} superseded deployment-event stream(s) for ` +
        `${this.stackName} (${this.region})`
    );
  }

  private warnOnce(message: string): void {
    if (this.warnedOnce) {
      this.logger.debug(message);
      return;
    }
    this.warnedOnce = true;
    this.logger.warn(
      `${message} — continuing; deployment events are best-effort and never block the run.`
    );
  }
}

function newestRunFirst(a: DeploymentRunSummary, b: DeploymentRunSummary): number {
  return a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0;
}

export class DeploymentEventsReader {
  private backend: S3StateBackend;

  constructor(backend: S3StateBackend) {
    this.backend = backend;
  }

  async listRegions(stackName: string): Promise<string[]> {
    const prefix = `${this.backend.prefix}/${stackName}/`;
    const keys = await this.backend.listRawKeys(prefix);
    const regions = new Set<string>();
    for (const key of keys) {
      const rest = key.slice(prefix.length);
      const segments = rest.split('/');
      if (segments.length === 3 && segments[1] === 'deployments' && segments[0]) {
        regions.add(segments[0]);
      }
    }
    return [...regions].sort();
  }

  async listRuns(stackName: string, region: string): Promise<DeploymentRunSummary[]> {
    const key = deploymentEventsIndexKey(this.backend.prefix, stackName, region);
    const dirPrefix = `${this.backend.prefix}/${stackName}/${region}/deployments/`;
    const keysRead = this.backend.listRawKeys(dirPrefix);
    keysRead.catch(() => {});
    let indexed: DeploymentRunSummary[] | undefined;
    try {
      const raw = await this.backend.getRawObject(key);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as Partial<DeploymentRunIndexFile>;
        if (Array.isArray(parsed.runs)) indexed = parsed.runs;
      }
    } catch {
      // Fall through to key enumeration.
    }
    let keys: string[];
    try {
      keys = await keysRead;
    } catch (error) {
      if (indexed === undefined) throw error;
      return indexed;
    }
    const runIds = keys
      .filter((k) => k.endsWith('.jsonl'))
      .map((k) => k.slice(dirPrefix.length, -'.jsonl'.length));
    // Only finalize() writes the index, so a run killed before it is in the run files alone.
    const named = new Set((indexed ?? []).map((r) => r.runId));
    const unindexed = await Promise.all(
      runIds
        .filter((runId) => !named.has(runId))
        .map((runId) => this.summarizeRunFromJsonl(stackName, region, runId))
    );
    if (indexed === undefined) return unindexed.sort(newestRunFirst);
    if (unindexed.length === 0) return indexed;
    return [...indexed, ...unindexed].sort(newestRunFirst);
  }

  private async summarizeRunFromJsonl(
    stackName: string,
    region: string,
    runId: string
  ): Promise<DeploymentRunSummary> {
    const fallback: DeploymentRunSummary = {
      runId,
      command: 'deploy',
      cdkdVersion: 'unknown',
      startedAt: '',
      finishedAt: '',
      result: 'UNKNOWN',
      eventCount: 0,
    };
    let events: DeploymentEvent[] | null = null;
    try {
      events = await this.readRunEvents(stackName, region, runId);
    } catch {
      return fallback;
    }
    if (events === null || events.length === 0) return fallback;

    const started = events.find((e) => e.eventType === 'RUN_STARTED');
    let finished: DeploymentEvent | undefined;
    for (const e of events) {
      if (e.eventType === 'RUN_FINISHED') finished = e;
    }
    return {
      runId,
      command: started?.command ?? fallback.command,
      cdkdVersion: started?.cdkdVersion ?? fallback.cdkdVersion,
      startedAt: started?.timestamp ?? fallback.startedAt,
      finishedAt: finished?.timestamp ?? fallback.finishedAt,
      result: finished?.result ?? 'UNKNOWN',
      eventCount: events.length,
    };
  }

  async readRunEvents(
    stackName: string,
    region: string,
    runId: string
  ): Promise<DeploymentEvent[] | null> {
    const key = deploymentEventsKey(this.backend.prefix, stackName, region, runId);
    const raw = await this.backend.getRawObject(key);
    if (raw === null) return null;
    const events: DeploymentEvent[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        events.push(JSON.parse(trimmed) as DeploymentEvent);
      } catch {
        // Skip a torn or malformed line.
      }
    }
    return events;
  }

  async pruneRuns(
    stackName: string,
    region: string,
    opts: DeploymentEventsPruneOptions = {}
  ): Promise<DeploymentEventsPruneResult> {
    const dirPrefix = deploymentsDirPrefix(this.backend.prefix, stackName, region);
    const keys = await this.backend.listRawKeys(dirPrefix);
    const runIdsDesc = keys
      .map((k) => runIdFromJsonlKey(k, dirPrefix))
      .filter((id): id is string => id !== null)
      .sort()
      .reverse();
    const indexKey = deploymentEventsIndexKey(this.backend.prefix, stackName, region);
    // Check the listing: DeleteObjects reports success for an absent key.
    const indexExisted = keys.includes(indexKey);

    if (opts.all === true) {
      const toDelete = runIdsDesc.map((id) =>
        deploymentEventsKey(this.backend.prefix, stackName, region, id)
      );
      // Delete the index key even if unlisted: it may be written after the listing.
      const earlierVersions = await deleteAndPurgeEventObjects(
        this.backend,
        [...toDelete, indexKey],
        dirPrefix,
        'whole-dir'
      );
      return {
        deletedRunIds: runIdsDesc,
        remainingRunIds: [],
        indexDeleted: indexExisted,
        ...(earlierVersions !== undefined && { earlierVersions }),
      };
    }

    const noGuards = opts.keep === undefined && opts.olderThanMs === undefined;
    const keep = opts.keep ?? (noGuards ? DEPLOYMENT_EVENTS_MAX_INDEX_RUNS : undefined);
    const protectedByCount =
      keep === undefined ? new Set<string>() : new Set(runIdsDesc.slice(0, keep));

    let candidates = runIdsDesc.filter((id) => !protectedByCount.has(id));
    if (opts.olderThanMs !== undefined) {
      const cutoff = (opts.now ?? new Date()).getTime() - opts.olderThanMs;
      candidates = candidates.filter((id) => {
        const t = runIdTimestampMs(id);
        return t !== null && t < cutoff;
      });
    }

    if (candidates.length === 0) {
      return { deletedRunIds: [], remainingRunIds: runIdsDesc, indexDeleted: false };
    }

    const deletedSet = new Set(candidates);
    const deleteKeys = candidates.map((id) =>
      deploymentEventsKey(this.backend.prefix, stackName, region, id)
    );
    const remainingRunIds = runIdsDesc.filter((id) => !deletedSet.has(id));
    const noRunsRemain = remainingRunIds.length === 0;
    if (noRunsRemain) {
      await deleteAndPurgeEventObjects(this.backend, [...deleteKeys, indexKey], dirPrefix);
      return { deletedRunIds: candidates, remainingRunIds, indexDeleted: indexExisted };
    }
    // Rewrite the index before deleting streams, so a partial delete never leaves it naming gone
    // streams.
    await this.rewriteIndexAfterPrune(indexKey, stackName, region, deletedSet);
    await deleteAndPurgeEventObjects(this.backend, deleteKeys, dirPrefix);
    return { deletedRunIds: candidates, remainingRunIds, indexDeleted: false };
  }

  private async rewriteIndexAfterPrune(
    indexKey: string,
    stackName: string,
    region: string,
    deletedRunIds: Set<string>
  ): Promise<void> {
    let raw: string | null;
    try {
      raw = await this.backend.getRawObject(indexKey);
    } catch {
      return;
    }
    if (raw === null) return;
    let parsed: Partial<DeploymentRunIndexFile>;
    try {
      parsed = JSON.parse(raw) as Partial<DeploymentRunIndexFile>;
    } catch {
      return;
    }
    if (!Array.isArray(parsed.runs)) return;
    const remaining = parsed.runs.filter((r) => !deletedRunIds.has(r.runId));
    if (remaining.length === parsed.runs.length) return;
    const file: DeploymentRunIndexFile = {
      indexVersion: DEPLOYMENT_EVENTS_INDEX_VERSION,
      stackName,
      region,
      runs: remaining,
      lastModified: Date.now(),
    };
    await this.backend.putRawObject(indexKey, JSON.stringify(file, null, 2));
    return;
  }
}
