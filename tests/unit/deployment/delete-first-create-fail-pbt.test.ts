/**
 * Property twin of `specs/tla/in-update-replace`'s FailedRollbackRestores (go-to-k/cdkd#9437):
 * whatever the template's `UpdateReplacePolicy`, how a provider's own delete-first `update()`
 * fails (its create after the delete, or the delete itself, with the old resource gone or not),
 * and which rollback driver runs (the automatic one, `cdkd rollback --revert-failed` after it, or
 * that command alone after `--no-rollback`), the record ends on a live resource and nothing is
 * reported deleted outside cdkd; no revert sends `update()` to a resource AWS no longer has, nor to
 * one whose delete was sent and is unproven. Replay a failure with the `{ seed, path, endOnFailure: true }`
 * fast-check prints.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { replacementHarness, type Harness } from './_replacement-delete-harness.js';
import {
  replayFailedOperations,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { parseRollbackJournal, ROLLBACK_JOURNAL_VERSION } from '../../../src/types/rollback-journal.js';

const printed = vi.hoisted(() => ({ warn: [] as string[] }));
vi.mock('../../../src/utils/logger.js', async () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((message: unknown) => {
      printed.warn.push(String(message));
    }),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

const FAILURES = [
  'create after the delete',
  'delete, resource gone',
  'delete, resource kept',
  'delete refused, nothing changed',
  'delete skipped',
] as const;

function arrange(h: Harness, failure: (typeof FAILURES)[number]): void {
  if (failure === 'create after the delete') h.createFailsOnce = true;
  if (failure === 'delete skipped') h.skip.add('Link-a');
  if (failure === 'delete refused, nothing changed') {
    h.deleteFails.set('Link-a', () =>
      Object.assign(new Error('the rule is in use'), { name: 'DependencyViolation' })
    );
  }
  if (failure === 'delete, resource gone' || failure === 'delete, resource kept') {
    h.deleteFails.set('Link-a', () => {
      if (failure === 'delete, resource gone') h.live.delete('Link-a');
      return new Error('InternalError: the delete timed out');
    });
  }
}

function lastJournaledFailure(h: Harness): FailedOperation | undefined {
  const ops = h.journals.flatMap((j) =>
    j.segments.flatMap(
      (s) => (s as { failedOperations?: FailedOperation[] }).failedOperations ?? []
    )
  );
  const op = ops.filter((o) => o.logicalId === 'Link').at(-1);
  if (op === undefined) return undefined;
  const body = JSON.stringify({
    journalVersion: ROLLBACK_JOURNAL_VERSION,
    segments: [
      {
        timestamp: 1,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [],
        failedOperations: [op],
      },
    ],
  });
  return parseRollbackJournal(body, 'MyStack').segments[0]!.failedOperations![0]!;
}

function commandContext(h: Harness): RollbackExecutorContext {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: unknown) => printed.warn.push(String(m))),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  return {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider: h.provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
}

describe('FailedRollbackRestores: a failed delete-first re-create ends on a live record (#9437)', () => {
  it('holds for every policy, failure point and rollback driver', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(undefined, 'Delete', 'Retain'),
        fc.constantFrom(...FAILURES),
        fc.constantFrom('automatic rollback', 'cdkd rollback'),
        async (policy, failure, driver) => {
          printed.warn.length = 0;
          const h = replacementHarness();
          if (policy === 'Retain') h.deleteFirstCfnInPlace = true;
          arrange(h, failure);
          const sentToGone: string[] = [];
          const update = h.provider.update.bind(h.provider);
          h.provider.update = vi.fn(async (...args: Parameters<typeof update>) => {
            if (!h.live.has(args[1])) sentToGone.push(args[1]);
            return update(...args);
          });
          await expect(
            h.deploy({
              entry: 'provider-delete-first',
              noRollback: driver === 'cdkd rollback',
              ...(policy !== undefined && { updateReplacePolicy: policy }),
            })
          ).rejects.toThrow();
          h.deleteFails.clear();
          h.skip.clear();
          const state = structuredClone(h.store.state!.resources);
          if (driver === 'automatic rollback' && failure === 'create after the delete') {
            expect(h.live.has(state['Link']!.physicalId)).toBe(true);
          }
          const op = lastJournaledFailure(h);
          // What the journal still holds after the automatic rollback, and every op after --no-rollback.
          if (
            op !== undefined &&
            (driver === 'cdkd rollback' ||
              !h.live.has(state['Link']!.physicalId) ||
              op.replacementAttempt === 'old-delete-sent')
          ) {
            const unprovenOverLive =
              op.replacementAttempt === 'old-delete-sent' && h.live.has(op.physicalId!);
            const sentBefore = h.order.length;
            const replay = await replayFailedOperations([op], state, 'MyStack', commandContext(h));
            if (unprovenOverLive) {
              // An unproven delete over a live resource is refused, never reverted over.
              expect(h.order.slice(sentBefore)).toEqual([]);
              expect(replay.failures).toBe(1);
              expect(replay.remainingFailedOps).toContain(op);
            }
          }
          expect(h.live.has(state['Link']!.physicalId)).toBe(true);
          expect(sentToGone).toEqual([]);
          expect(printed.warn.join('\n')).not.toContain('deleted outside cdkd');
        }
      ),
      { numRuns: 60 }
    );
  });
});
