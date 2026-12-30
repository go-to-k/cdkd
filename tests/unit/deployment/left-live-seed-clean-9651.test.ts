/**
 * go-to-k/cdkd#9651: the registry is seeded with every copy that may be live, so an over-hold is
 * its failure mode. A rollback in which nothing fails gains none: over every chain of three
 * resources, each created, replaced (create-first or delete-first) or re-adopted, reading the one
 * before it, every copy is deleted and nothing is held.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  leftLiveReadersOf,
  segmentCleanupOptions,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const SSM = 'AWS::SSM::Parameter';
const CR = 'Custom::Thing';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const KINDS = ['create', 'replace', 'delete-first', 'readopt', 'moved'] as const;
type Kind = (typeof KINDS)[number];

interface Built {
  op: CompletedOperation;
  record: ResourceState;
  /** The physical id the replay must delete. */
  deletes: string;
}

/** `reads`: the logical id before it; `up`: the id it read before and after the deploy. */
function build(kind: Kind, id: string, reads: string | undefined, up: { old: string; neu: string }): Built {
  const deps = reads === undefined ? [] : [reads];
  const ref = (v: string, readsId: string): Record<string, unknown> => ({ Type: 'String', Value: v, Up: readsId });
  const type = kind === 'moved' ? CR : SSM;
  const record = (physicalId: string, value: string, readsId = up.neu): ResourceState => ({
    physicalId,
    resourceType: type,
    properties:
      kind === 'moved' ? { ServiceToken: TOKEN, Name: physicalId, Up: readsId } : ref(value, readsId),
    attributes: {},
    dependencies: deps,
    provisionedBy: 'sdk',
  });
  const neu = `${id.toLowerCase()}-new`;
  const old = `${id.toLowerCase()}-old`;
  if (kind === 'create') {
    return {
      record: record(neu, 'v'),
      deletes: neu,
      op: { logicalId: id, changeType: 'CREATE', resourceType: SSM, provisionedBy: 'sdk', physicalId: neu, properties: ref('v', up.neu) },
    };
  }
  return {
    record: record(neu, 'b'),
    deletes: neu,
    op: {
      logicalId: id,
      changeType: 'UPDATE',
      resourceType: type,
      provisionedBy: 'sdk',
      physicalId: neu,
      properties: record(neu, 'b').properties,
      previousState: record(old, 'a', up.old),
      previousResourceType: type,
      oldResourceRetained: kind === 'readopt',
      oldDeletedBeforeCreate: kind === 'delete-first',
      wasReplaced: true,
      ...(kind === 'moved' && { oldPhysicalIdLeftForCleanup: true }),
    },
  };
}

describe('a rollback where nothing fails holds nothing (#9651 seeded registry)', () => {
  let calls: string[];
  let warns: string[];
  let ctx: RollbackExecutorContext;
  beforeEach(() => {
    calls = [];
    warns = [];
    const provider = {
      create: vi.fn(async (logicalId: string) => ({ physicalId: `${logicalId.toLowerCase()}-old`, attributes: {} })),
      update: vi.fn(async (logicalId: string, physicalId: string, _t: string, props: Record<string, unknown>) =>
        typeof props['ServiceToken'] === 'string'
          ? { physicalId: `${logicalId.toLowerCase()}-old`, wasReplaced: true, oldPhysicalIdLeftForCleanup: true }
          : { physicalId, wasReplaced: false }
      ),
      delete: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`delete ${logicalId} ${physicalId}`);
      }),
      readCurrentState: vi.fn(async (physicalId: string) => ({ physicalId })),
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((m: unknown) => warns.push(String(m))),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: vi.fn(),
    };
  });

  // A moved-off id is decided at the cleanup, after the created and replaced copies it reads, which
  // wait for it by design (main does the same); it is driven by the moved-id route tests.
  const plain = KINDS.filter((k) => k !== 'moved');
  const chains = plain.flatMap((a) => plain.flatMap((b) => plain.map((c) => [a, b, c] as const)));

  it.each(chains)('%s <- %s <- %s', async (...kinds) => {
    const built: Built[] = [];
    kinds.forEach((kind, i) => {
      const prev = built[i - 1];
      built.push(
        build(kind, `R${i}`, prev?.op.logicalId, {
          old: prev?.op.previousState?.physicalId ?? prev?.record.physicalId ?? 'none',
          neu: prev?.record.physicalId ?? 'none',
        })
      );
    });
    const state: Record<string, ResourceState> = Object.fromEntries(built.map((b) => [b.op.logicalId, { ...b.record }]));
    const host: Pick<StackState, 'supersededResources'> = {};
    await replayRollback(built.map((b) => b.op), state, 'S', ctx, segmentCleanupOptions(true, host));
    for (const b of built) expect(calls, b.op.logicalId).toContain(`delete ${b.op.logicalId} ${b.deletes}`);
    expect(warns.filter((w) => /did not send the Delete|left in AWS by this rollback|is not sent a Delete/.test(w))).toEqual([]);
    // Every copy the replay deleted left the registry with it.
    const ids = new Set(built.map((b) => b.deletes));
    expect(leftLiveReadersOf(host).filter((r) => ids.has(r.record.physicalId))).toEqual([]);
  });

  // A failed in-place update reading the chain's last copy, reverted first, holds nothing after.
  it.each(chains)('a reverted failed update reading %s <- %s <- %s holds nothing', async (...kinds) => {
    const built: Built[] = [];
    kinds.forEach((kind, i) => {
      const prev = built[i - 1];
      built.push(
        build(kind, `R${i}`, prev?.op.logicalId, {
          old: prev?.op.previousState?.physicalId ?? prev?.record.physicalId ?? 'none',
          neu: prev?.record.physicalId ?? 'none',
        })
      );
    });
    const last = built[built.length - 1]!;
    const x = (value: string, up: string): ResourceState => ({
      physicalId: 'x-1',
      resourceType: SSM,
      properties: { Type: 'String', Value: value, Up: up },
      attributes: {},
      dependencies: [last.op.logicalId],
      provisionedBy: 'sdk',
    });
    const failed: FailedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'x-1',
      previousState: x('a', last.op.previousState?.physicalId ?? 'none'),
      attemptedProperties: x('b', last.record.physicalId).properties,
      acceptedWrite: true,
      reads: [last.op.logicalId],
    };
    const state: Record<string, ResourceState> = {
      ...Object.fromEntries(built.map((b) => [b.op.logicalId, { ...b.record }])),
      X: x('a', last.op.previousState?.physicalId ?? 'none'),
    };
    const host: Pick<StackState, 'supersededResources'> = {};
    const cleanup = segmentCleanupOptions(true, host, undefined, { failedOperations: [failed] });
    await replayFailedOperations([failed], state, 'S', ctx, cleanup);
    expect(cleanup.leftLiveReaders.filter((r) => r.revertOf !== undefined)).toEqual([]);
    await replayRollback(built.map((b) => b.op), state, 'S', ctx, cleanup);
    for (const b of built) expect(calls, b.op.logicalId).toContain(`delete ${b.op.logicalId} ${b.deletes}`);
    expect(warns.filter((w) => /did not send the Delete|left in AWS by this rollback|is not sent a Delete|may still use it/.test(w))).toEqual([]);
  });

  it('a re-run after an earlier pass deleted a new copy holds nothing for it', async () => {
    const y = build('replace', 'Y', undefined, { old: 'none', neu: 'none' });
    const x = build('replace', 'X', 'Y', { old: 'y-old', neu: 'y-new' });
    // The earlier pass reversed X: its step save stamped the delete of x-new as landed.
    const xDone: CompletedOperation = {
      ...x.op,
      reversal: { newCopy: 'deleted', newCopyId: 'x-new', oldCopy: 'recreated', newCopyDeleted: 'after' },
    };
    const state: Record<string, ResourceState> = {
      Y: { ...y.record },
      X: { ...x.op.previousState!, physicalId: 'x-old' },
    };
    await replayRollback([y.op, xDone], state, 'S', ctx, segmentCleanupOptions(true, {}));
    expect(calls).toContain('delete Y y-new');
    expect(warns.filter((w) => /left in AWS by this rollback/.test(w))).toEqual([]);
  });
});
