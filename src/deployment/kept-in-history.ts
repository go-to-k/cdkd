/**
 * The redeploy license from history is read only when this prefix has no `retained.json` for the
 * stack; even an empty one ends it.
 */
import { shouldRetainResource } from '../types/state.js';
import type { DeploymentEvent } from '../types/deployment-events.js';
import type { EarlierStateRecord } from '../state/earlier-state-versions.js';
import type { KeptInHistory } from './generated-name-guard.js';

export function keptInEarlierRecords(records: readonly EarlierStateRecord[]): KeptInHistory[] {
  const out: KeptInHistory[] = [];
  for (const record of records) {
    for (const [logicalId, raw] of Object.entries(record.resources)) {
      if (raw === null || typeof raw !== 'object') continue;
      const r = raw as { resourceType?: unknown; physicalId?: unknown; deletionPolicy?: unknown };
      if (typeof r.resourceType !== 'string' || typeof r.physicalId !== 'string') continue;
      if (r.physicalId === '') continue;
      if (!shouldRetainResource(r.deletionPolicy as Parameters<typeof shouldRetainResource>[0]))
        continue;
      out.push({
        logicalId,
        resourceType: r.resourceType,
        physicalId: r.physicalId,
        ...(record.writtenAt !== undefined && { keptAt: record.writtenAt }),
      });
    }
  }
  return out;
}

/** `runs` is oldest first, each run's events in order. */
export function keptInEventHistory(
  runs: ReadonlyArray<readonly DeploymentEvent[]>,
  stackName: string
): KeptInHistory[] {
  const made = new Map<string, { resourceType: string; physicalId: string }>();
  const out: KeptInHistory[] = [];
  for (const events of runs) {
    for (const e of events) {
      if (e.stackName !== stackName || typeof e.logicalId !== 'string') continue;
      if (typeof e.resourceType !== 'string') continue;
      if (
        e.eventType === 'RESOURCE_SUCCEEDED' &&
        (e.operation === 'CREATE' || e.operation === 'UPDATE') &&
        typeof e.physicalId === 'string' &&
        e.physicalId !== ''
      ) {
        made.set(e.logicalId, { resourceType: e.resourceType, physicalId: e.physicalId });
      } else if (e.eventType === 'RESOURCE_RETAINED') {
        const m = made.get(e.logicalId);
        if (m !== undefined && m.resourceType === e.resourceType) {
          const keptAt = Date.parse(e.timestamp);
          out.push({
            logicalId: e.logicalId,
            ...m,
            ...(Number.isFinite(keptAt) && { keptAt }),
          });
        }
      }
    }
  }
  return out;
}

/**
 * The newest 20 runs that finished. An unfinished run (killed, or this process's own) records
 * creates no state holds yet: counting them would keep a killed create's leftover as kept.
 */
function finishedRuns<T extends { result?: string }>(listed: ReadonlyArray<T>): T[] {
  return listed.filter((r) => r.result !== 'UNKNOWN').slice(0, 20);
}

export interface KeptInHistorySources {
  earlierStateResources(stackName: string, region: string): Promise<EarlierStateRecord[]>;
  listRuns(
    stackName: string,
    region: string
  ): Promise<ReadonlyArray<{ runId: string; result?: string }>>;
  readRunEvents(
    stackName: string,
    region: string,
    runId: string
  ): Promise<DeploymentEvent[] | null>;
}

export async function loadKeptInHistory(
  sources: KeptInHistorySources,
  stackName: string,
  region: string
): Promise<KeptInHistory[]> {
  const [records, runs] = await Promise.all([
    sources.earlierStateResources(stackName, region).catch(() => []),
    readRecentRuns(sources, stackName, region),
  ]);
  return [...keptInEarlierRecords(records), ...keptInEventHistory(runs, stackName)];
}

async function readRecentRuns(
  sources: Pick<KeptInHistorySources, 'listRuns' | 'readRunEvents'>,
  stackName: string,
  region: string
): Promise<DeploymentEvent[][]> {
  const runsOf = stackName.split('~')[0]!;
  return (async () => {
    const listed = finishedRuns(await sources.listRuns(runsOf, region));
    const read = await Promise.all(
      listed.map((r) => sources.readRunEvents(runsOf, region, r.runId).catch(() => null))
    );
    // `listRuns` is newest first.
    return read.filter((e): e is DeploymentEvent[] => e !== null).reverse();
  })().catch(() => [] as DeploymentEvent[][]);
}

export const RETAINED_SURVIVOR_REASON_PREFIX =
  "UpdateReplacePolicy: Retain kept the replacement's new";

export interface RollbackRetainedCopy {
  logicalId: string;
  resourceType: string;
  /** Masked where it spelled a secret. */
  physicalId: string;
}

export function rollbackRetainedInEventHistory(
  runs: ReadonlyArray<readonly DeploymentEvent[]>,
  stackName: string
): RollbackRetainedCopy[] {
  const out: RollbackRetainedCopy[] = [];
  for (const events of runs) {
    for (const e of events) {
      if (e.stackName !== stackName || e.eventType !== 'ROLLBACK_RESOURCE_SUCCEEDED') continue;
      if (typeof e.logicalId !== 'string' || typeof e.resourceType !== 'string') continue;
      if (typeof e.physicalId !== 'string' || e.physicalId === '') continue;
      if (typeof e.reason !== 'string' || !e.reason.startsWith(RETAINED_SURVIVOR_REASON_PREFIX)) {
        continue;
      }
      out.push({ logicalId: e.logicalId, resourceType: e.resourceType, physicalId: e.physicalId });
    }
  }
  return out;
}

export async function loadRollbackRetainedCopies(
  sources: Pick<KeptInHistorySources, 'listRuns' | 'readRunEvents'>,
  stackName: string,
  region: string
): Promise<RollbackRetainedCopy[]> {
  return rollbackRetainedInEventHistory(
    await readRecentRuns(sources, stackName, region),
    stackName
  );
}

/** STRICT, unlike the readers above: any read failure throws, so `cdkd destroy` fails closed. */
export async function loadEverRecordedPhysicalIds(
  sources: KeptInHistorySources,
  stackName: string,
  region: string
): Promise<Set<string>> {
  const runsOf = stackName.split('~')[0]!;
  const [records, listed] = await Promise.all([
    sources.earlierStateResources(stackName, region),
    sources.listRuns(runsOf, region),
  ]);
  const runs = await Promise.all(
    finishedRuns(listed).map((r) => sources.readRunEvents(runsOf, region, r.runId))
  );
  const ids = new Set<string>();
  for (const record of records) {
    for (const raw of Object.values(record.resources)) {
      const physicalId = (raw as { physicalId?: unknown } | null)?.physicalId;
      if (typeof physicalId === 'string' && physicalId !== '') ids.add(physicalId);
    }
  }
  for (const events of runs) {
    for (const e of events ?? []) {
      if (e.stackName !== stackName || typeof e.physicalId !== 'string' || e.physicalId === '') {
        continue;
      }
      // Every row type counts: a replacement's surviving old copy is recorded only as
      // RESOURCE_SKIPPED.
      ids.add(e.physicalId);
    }
  }
  return ids;
}
