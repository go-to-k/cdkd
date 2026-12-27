/**
 * go-to-k/cdkd#9437: a provider re-creating inside its own `update()` delete-first (SNS
 * Subscription, EC2 Route, SG ingress) whose create fails after the old delete journals the old
 * resource as gone, as the engine's delete-first replacement does: the automatic rollback and
 * `cdkd rollback --revert-failed` re-create it, and neither says it was deleted outside cdkd.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { replacementHarness, type Harness } from './_replacement-delete-harness.js';
import {
  replayFailedOperations,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { parseRollbackJournal, ROLLBACK_JOURNAL_VERSION } from '../../../src/types/rollback-journal.js';
import { replayDeleteMarks } from '../../../src/deployment/rollback-executor/replay-delete-marks.js';
import { destroySuspectsOf } from '../../../src/state/destroy-unsettled.js';
import type { StackState } from '../../../src/types/state.js';

const printed = vi.hoisted(() => ({
  info: [] as string[],
  warn: [] as string[],
}));
vi.mock('../../../src/utils/logger.js', async () => {
  const sink = (level: 'info' | 'warn') =>
    vi.fn((message: unknown) => {
      printed[level].push(String(message));
    });
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: sink('info'),
    warn: sink('warn'),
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

const failedLink = (h: Harness): FailedOperation => {
  const ops = h.journals.flatMap((j) =>
    j.segments.flatMap(
      (s) => (s as { failedOperations?: FailedOperation[] }).failedOperations ?? []
    )
  );
  return ops.find((o) => o.logicalId === 'Link')!;
};

function journalRoundTrip(op: FailedOperation): FailedOperation {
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

function rollbackCommandContext(h: Harness): RollbackExecutorContext {
  const logger = {
    debug: vi.fn(),
    info: vi.fn((m: unknown) => printed.info.push(String(m))),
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

describe("a provider's delete-first re-create whose create fails after the delete (#9437)", () => {
  let h: Harness;
  beforeEach(() => {
    printed.info.length = 0;
    printed.warn.length = 0;
    h = replacementHarness();
  });

  it('journals the old resource as deleted before the create', async () => {
    h.createFails = true;
    await expect(h.deploy({ entry: 'provider-delete-first' })).rejects.toThrow();
    const op = failedLink(h);
    expect(op.oldDeletedBeforeCreate).toBe(true);
    expect(op.updatedViaSdk).toBeUndefined();
    expect(op.replacementAttempt).toBeUndefined();
  });

  it.each([undefined, 'Retain'] as const)(
    'the automatic rollback re-creates the old resource (UpdateReplacePolicy %s)',
    async (policy) => {
      h.createFailsOnce = true;
      if (policy === 'Retain') h.deleteFirstCfnInPlace = true;
      await expect(
        h.deploy({
          entry: 'provider-delete-first',
          noRollback: false,
          ...(policy !== undefined && { updateReplacePolicy: policy }),
        })
      ).rejects.toThrow();
      const afterRefusal = h.order.slice(h.order.indexOf('delete Link-a') + 1);
      expect(afterRefusal).toContain('create Link-a');
      expect(afterRefusal).not.toContain('update Link-a');
      expect(h.live.has('Link-a')).toBe(true);
      expect(h.store.state!.resources['Link']!.physicalId).toBe('Link-a');
      expect(printed.warn.join('\n')).not.toContain('deleted outside cdkd');
    }
  );

  it('cdkd rollback --revert-failed re-creates it instead of updating the gone resource', async () => {
    h.createFails = true;
    await expect(h.deploy({ entry: 'provider-delete-first' })).rejects.toThrow();
    h.createFails = false;
    const op = journalRoundTrip(failedLink(h));
    expect(op.oldDeletedBeforeCreate).toBe(true);
    const state = structuredClone(h.store.state!.resources);
    const before = h.order.length;
    const result = await replayFailedOperations([op], state, 'MyStack', rollbackCommandContext(h));
    expect(result.failures).toBe(0);
    expect(h.order.slice(before)).toEqual(['create Link-a']);
    expect(state['Link']!.physicalId).toBe('Link-a');
    expect(printed.warn.join('\n')).not.toContain('deleted outside cdkd');
  });

  it('a delete that throws unproven journals the delete as sent, not as an SDK update', async () => {
    h.deleteFails.set('Link-a', () => new Error('InternalError: the unsubscribe timed out'));
    await expect(h.deploy({ entry: 'provider-delete-first' })).rejects.toThrow();
    const op = failedLink(h);
    expect(op.replacementAttempt).toBe('old-delete-sent');
    expect(op.updatedViaSdk).toBeUndefined();
    expect(op.oldDeletedBeforeCreate).toBeUndefined();
  });

  it.each([true, false])(
    'an unproven delete of a resource now gone is re-created by --revert-failed (automatic rollback first: %s)',
    async (automaticFirst) => {
      h.deleteFails.set('Link-a', () => {
        h.live.delete('Link-a');
        return new Error('InternalError: the unsubscribe timed out');
      });
      await expect(
        h.deploy({ entry: 'provider-delete-first', noRollback: !automaticFirst })
      ).rejects.toThrow();
      expect(printed.warn.join('\n')).not.toContain('deleted outside cdkd');
      const op = journalRoundTrip(failedLink(h));
      const state = structuredClone(h.store.state!.resources);
      const before = h.order.length;
      const result = await replayFailedOperations([op], state, 'MyStack', rollbackCommandContext(h));
      expect(result.failures).toBe(0);
      expect(h.order.slice(before)).toContain('create Link-a');
      expect(state['Link']!.physicalId).toBe('Link-a');
      expect(printed.warn.join('\n')).not.toContain('deleted outside cdkd');
    }
  );

  it.each([
    ['a skipped delete', (x: Harness) => x.skip.add('Link-a')],
    [
      'a delete handed over to its parent, then a failed create',
      (x: Harness) => {
        x.handOver.add('Link-a');
        x.createFails = true;
      },
    ],
    [
      'a delete AWS refused before changing anything',
      (x: Harness) =>
        x.deleteFails.set('Link-a', () =>
          Object.assign(new Error('the rule is in use'), { name: 'DependencyViolation' })
        ),
    ],
  ])('%s keeps the verdict of an SDK update that removed nothing', async (_name, arrange) => {
    arrange(h);
    await expect(h.deploy({ entry: 'provider-delete-first' })).rejects.toThrow();
    const op = failedLink(h);
    expect(op.updatedViaSdk).toBe(true);
    expect(op.replacementAttempt).toBeUndefined();
    expect(op.oldDeletedBeforeCreate).toBeUndefined();
    expect(h.order.includes('create Link-b')).toBe(h.handOver.has('Link-a'));
  });

  it.each([true, false])(
    'an old resource deleted outside cdkd before the update keeps its verdict (automatic rollback: %s)',
    async (automatic) => {
      h.deleteFirstOldGone = true;
      h.createFailsOnce = true;
      await expect(
        h.deploy({ entry: 'provider-delete-first', noRollback: !automatic })
      ).rejects.toThrow();
      const op = failedLink(h);
      expect(op.updatedViaSdk).toBe(true);
      expect(op.oldDeletedBeforeCreate).toBeUndefined();
      expect(op.replacementAttempt).toBeUndefined();
      // The journal keeps the verdict of an update that removed nothing, as before #9437.
      expect(journalRoundTrip(op).updatedViaSdk).toBe(true);
      if (automatic) {
        expect(h.order.slice(h.order.indexOf('create Link-b') + 1)).not.toContain('create Link-a');
        expect(h.live.has('Link-a')).toBe(false);
        expect(printed.warn.join('\n')).toContain('deleted outside cdkd');
      }
    }
  );

  const suspects = (state: Pick<StackState, 'destroyUnsettled'>): string[] => {
    const marked = destroySuspectsOf(state);
    return marked === undefined || marked === 'all' ? [] : [...marked];
  };

  it('a --no-rollback failure leaves the deleted resource marked, as the next deploy reads it', async () => {
    h.createFails = true;
    await expect(h.deploy({ entry: 'provider-delete-first' })).rejects.toThrow();
    expect(suspects(h.store.state!)).toContain('Link');
  });

  it('the automatic rollback that re-creates the old resource leaves it unmarked', async () => {
    h.createFailsOnce = true;
    await expect(h.deploy({ entry: 'provider-delete-first', noRollback: false })).rejects.toThrow();
    expect(h.live.has('Link-a')).toBe(true);
    expect(suspects(h.store.state!)).not.toContain('Link');
  });

  it('cdkd rollback --revert-failed that re-creates it drops it from the marker once clean', async () => {
    h.createFails = true;
    await expect(h.deploy({ entry: 'provider-delete-first' })).rejects.toThrow();
    h.createFails = false;
    const host: Pick<StackState, 'destroyUnsettled'> = {
      destroyUnsettled: structuredClone(h.store.state!.destroyUnsettled),
    };
    expect(suspects(host)).toContain('Link');
    const state = structuredClone(h.store.state!.resources);
    const ctx = {
      ...rollbackCommandContext(h),
      deleteMarks: replayDeleteMarks(host, async (onStart) => onStart(), 'MyStack'),
    };
    const result = await replayFailedOperations([journalRoundTrip(failedLink(h))], state, 'MyStack', ctx);
    expect(result.failures).toBe(0);
    expect(state['Link']!.physicalId).toBe('Link-a');
    // As the automatic rollback, only once the replay is clean (#9227).
    expect(suspects(host)).toContain('Link');
    ctx.deleteMarks.settleRecorded?.();
    expect(suspects(host)).not.toContain('Link');
  });

  it('a successful re-create keeps the verdict its result names', async () => {
    h.deleteFirstResultOmitsFlag = true;
    const omitted = await h.deploy({ entry: 'provider-delete-first' });
    expect(omitted.completedOperations.find((o) => o.logicalId === 'Link')).toMatchObject({
      oldDeletedBeforeCreate: false,
    });
    h = replacementHarness();
    const named = await h.deploy({ entry: 'provider-delete-first' });
    expect(named.completedOperations.find((o) => o.logicalId === 'Link')).toMatchObject({
      oldDeletedBeforeCreate: true,
    });
  });
});
