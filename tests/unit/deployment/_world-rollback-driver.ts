/**
 * Deploys a `World` and runs `cdkd rollback` over it. A test file mocks `provider-registry.js` to
 * return `registry.current` and passes that holder here.
 */
import { vi } from 'vite-plus/test';
import { runRollbackReplay } from '../../../src/cli/commands/rollback/replay.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { Bag } from './_held-reference-harness.js';
import { REGION, type World } from './_held-reference-world.js';
import { type RollbackJournalApi, rollbackJournalFake } from '../_rollback-journal-fake.js';

let runs = 0;
const registries = new WeakMap<World, unknown>();

/** Deploys under a fresh run id, keeping the world's provider registry for `cdkdRollback`. */
export async function deployRun(
  w: World,
  template: Bag,
  stackTags: Record<string, string>,
  more: Bag = {}
): Promise<unknown> {
  const spy = vi.spyOn(DeployEngine.prototype, 'deploy');
  try {
    return await w.deploy(template, {
      stackTags,
      eventRecorder: {
        runId: `run-${++runs}`,
        record: () => undefined,
        flush: async () => undefined,
      },
      ...more,
    });
  } finally {
    const engine = spy.mock.contexts[0] as { providerRegistry?: unknown } | undefined;
    if (!registries.has(w) && engine?.providerRegistry) registries.set(w, engine.providerRegistry);
    spy.mockRestore();
  }
}

export async function cdkdRollback(w: World, registry: { current: unknown }): Promise<void> {
  const captured = registries.get(w);
  if (captured === undefined) throw new Error('no deploy of this world captured its provider registry');
  registry.current = {
    ...(captured as Bag),
    setCustomResourceResponseBucket: () => undefined,
  };
  await runRollbackReplay({
    providerClasses: {} as never,
    setup: {
      stateBackend: journalWriter(w),
      lockManager: {
        acquireLockWithRetry: async () => true,
        releaseLock: async () => undefined,
        getLockInfo: async () => null,
      },
      awsClients: {},
      region: REGION,
      bucket: 'b',
      prefix: 'cdkd',
      dispose: () => undefined,
    } as never,
    options: { statePrefix: 'cdkd', verbose: false, force: true } as never,
    logger: getLogger() as never,
    stackName: 'R',
    region: REGION,
    crossPrefixScan: Promise.resolve({ kind: 'clear' }) as never,
    finalSnapshotClients: {} as never,
    skipConfirmation: true,
  });
}

/** The journal rewrites `cdkd rollback` makes, over the world's journals. */
function journalWriter(w: World) {
  const rewrite = async (name: string, change: (segments: RollbackJournalSegment[]) => number) => {
    const journal = w.journals.get(name);
    if (journal === undefined) return 0;
    const changed = change(journal.segments);
    if (journal.segments.length === 0) w.journals.delete(name);
    return changed;
  };
  const dropFailed = (segment: RollbackJournalSegment, drop: (op: FailedOperation) => boolean) => {
    const kept = (segment.failedOperations ?? []).filter((op) => !drop(op));
    const dropped = (segment.failedOperations?.length ?? 0) - kept.length;
    if (kept.length === 0) delete segment.failedOperations;
    else segment.failedOperations = kept;
    return dropped;
  };
  return {
    ...rollbackJournalFake(),
    ...w.backend,
    putRawObject: async () => undefined,
    ...({
    dropRollbackJournalSegments: (
      name: string,
      _r: string,
      drop: (s: RollbackJournalSegment) => boolean
    ) =>
      rewrite(name, (segments) => {
        const before = segments.length;
        segments.splice(0, before, ...segments.filter((segment) => !drop(segment)));
        return before - segments.length;
      }),
    dropRollbackJournalFailedOperations: (
      name: string,
      _r: string,
      drop: (op: FailedOperation, segment: RollbackJournalSegment) => boolean
    ) =>
      rewrite(name, (segments) =>
        segments.reduce((sum, segment) => sum + dropFailed(segment, (op) => drop(op, segment)), 0)
      ),
    setRollbackJournalFailedOperations: async (name: string, _r: string, remaining: FailedOperation[]) => {
      await rewrite(name, (segments) => {
        const newest = segments[segments.length - 1];
        if (newest === undefined) return 0;
        if (remaining.length === 0) delete newest.failedOperations;
        else newest.failedOperations = remaining;
        return 1;
      });
    },
    } satisfies Partial<RollbackJournalApi>),
  };
}
