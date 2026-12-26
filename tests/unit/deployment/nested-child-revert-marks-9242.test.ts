/**
 * go-to-k/cdkd#9242: a nested child's revert saves the `destroyUnsettled` marker naming a record
 * before a replay delete of the resource it names, and names an in-place revert's keys unsettled
 * in every child save until the step's own.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';

const seen = vi.hoisted(() => ({
  atDelete: undefined as unknown,
  atUpdate: undefined as unknown,
  revertRefused: false,
}));
const saved = vi.hoisted(() => [] as unknown[]);
const refuse = vi.hoisted(() => ({ unsettled: false }));

vi.mock('../../../src/deployment/rollback-executor.js', () => ({
  replayFailedOperations: vi.fn(async () => ({
    failures: 0,
    warnings: 0,
    remainingFailedOps: [],
    movedUpstreams: [],
  })),
  replayRollback: vi.fn(
    async (
      _ops: unknown[],
      stateResources: Record<string, unknown>,
      _stackName: string,
      ctx: {
        deleteMarks?: { beforeDelete(id: string): Promise<void> };
        beforeRevert?: (id: string) => Promise<void>;
      },
      options: { afterOp?: (logicalId: string) => Promise<void> }
    ) => {
      try {
        await ctx.beforeRevert?.('U');
        seen.atUpdate = structuredClone(saved.at(-1));
        stateResources['U'] = { ...(stateResources['U'] as object), properties: { Tag: 'v1' } };
        await options.afterOp?.('U');
      } catch {
        seen.revertRefused = true;
      }
      await ctx.deleteMarks?.beforeDelete('C');
      seen.atDelete = structuredClone(saved.at(-1));
      delete stateResources['C'];
      await options.afterOp?.('C');
      return { failures: 0, warnings: 0, interrupted: false, orphaned: [] };
    }
  ),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { getLogger: () => l };
});

import {
  revertNestedChildFromJournal,
  type NestedRevertRun,
} from '../../../src/deployment/nested-child-journal.js';

const REGION = 'us-east-1';
const CHILD = 'Parent~Child';
const TYPE = 'AWS::SQS::Queue';

async function revertChild(): Promise<void> {
    const state: StackState = {
      version: 10,
      stackName: CHILD,
      region: REGION,
      resources: {
        C: { physicalId: 'c-1', resourceType: TYPE, properties: {}, attributes: {} },
        U: { physicalId: 'u-1', resourceType: TYPE, properties: { Tag: 'v2' }, attributes: {} },
      } as StackState['resources'],
      outputs: {},
      lastModified: 0,
    };
    const segment = {
      runId: 'run-1',
      timestamp: 0,
      reason: 'nested-pending-parent',
      initialDeploy: false,
      operations: [
        { logicalId: 'C', resourceType: TYPE, changeType: 'CREATE', physicalId: 'c-1' },
        {
          logicalId: 'U',
          resourceType: TYPE,
          changeType: 'UPDATE',
          physicalId: 'u-1',
          previousState: { physicalId: 'u-1', resourceType: TYPE, properties: { Tag: 'v1' } },
        },
      ],
    } as unknown as RollbackJournalSegment;
    const stateBackend = {
      getState: vi.fn().mockResolvedValue({ state, etag: 'e1' }),
      loadRollbackJournal: vi.fn().mockResolvedValue({ segments: [segment] }),
      saveState: vi.fn(async (_stack: string, _region: string, body: unknown) => {
        const u = (body as StackState).resources['U'];
        if (refuse.unsettled && u?.unsettledProperties !== undefined) throw new Error('AccessDenied');
        saved.push(structuredClone(body));
        return `e${saved.length + 1}`;
      }),
      readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'own', etag: 'e-own' }),
      stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
      loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
      saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
    };
    const ctx = {
      stateBackend,
      lockManager: {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      },
      providerRegistry: {},
      parentStackName: 'Parent',
      parentRegion: REGION,
      accountId: '1',
      awsClients: {},
      stateBucket: 'b',
      exportIndexStore: { updateForStack: vi.fn().mockResolvedValue(undefined) },
    };
    const run: NestedRevertRun = {
      runId: 'run-1',
      settled: new Map(),
      journaled: true,
      warnings: 0,
      restored: new Set(),
      undone: new Set(),
      owing: new Set(),
    };
    await revertNestedChildFromJournal({
      ctx: ctx as never,
      logicalId: 'Child',
      childStackName: CHILD,
      region: REGION,
      run,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    }).catch(() => undefined);
}

describe("a nested child's revert leaves a kill inside a step a record the deploy checks (#9242)", () => {
  beforeEach(() => {
    saved.length = 0;
    refuse.unsettled = false;
    seen.atDelete = undefined;
    seen.atUpdate = undefined;
    seen.revertRefused = false;
  });

  it('marks the record before the delete and the revert keys before the update', async () => {
    await revertChild();
    expect(seen.revertRefused).toBe(false);
    const atUpdate = seen.atUpdate as StackState;
    expect(atUpdate.resources['U']?.properties).toEqual({ Tag: 'v2' });
    expect(atUpdate.resources['U']?.unsettledProperties).toEqual(['Tag']);
    const atDelete = seen.atDelete as StackState;
    expect(atDelete.resources['C']?.physicalId).toBe('c-1');
    expect(atDelete.destroyUnsettled?.inFlight).toEqual(['C']);
    const last = saved.at(-1) as StackState;
    expect(last.resources).not.toHaveProperty('C');
    expect(last.resources['U']).not.toHaveProperty('unsettledProperties');
    expect(last).not.toHaveProperty('destroyUnsettled');
  });

  it('sends no revert whose keys could not be saved unsettled', async () => {
    refuse.unsettled = true;
    await revertChild();
    expect(seen.revertRefused).toBe(true);
    expect(saved.every((b) => (b as StackState).resources['U']?.properties?.['Tag'] === 'v2')).toBe(true);
  });
});
