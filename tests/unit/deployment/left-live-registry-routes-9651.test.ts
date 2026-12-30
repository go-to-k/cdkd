/**
 * go-to-k/cdkd#9651: the leave-live routes the route file does not drive, each through the real
 * replay with a mocked provider, observed by a later delete the run's shared registry keeps, and
 * the failed-create delete's registry verdict (by physical id).
 *
 * RegistryComplete, NoDeleteUnderReader, NoReaderOnDeletedId (CdkdMovedIdCleanup.tla) -> every row.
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
import type { ResourceUpdateResult, UpdateContext } from '../../../src/types/resource.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const CR = 'Custom::Thing';
const SSM = 'AWS::SSM::Parameter';
const SCHEMA = 'AWS::AppSync::GraphQLSchema';
const RESOLVER = 'AWS::AppSync::Resolver';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';

const rec = (
  physicalId: string,
  properties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState => ({
  physicalId,
  resourceType: SSM,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});

/** X replaced create-first in the failed deploy: its reversal deletes x-new. */
const xOp = (): CompletedOperation => ({
  logicalId: 'X',
  changeType: 'UPDATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: 'x-new',
  properties: { Type: 'String', Value: 'b' },
  previousState: rec('x-old', { Type: 'String', Value: 'a' }),
  previousResourceType: SSM,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: false,
  wasReplaced: true,
});

describe('leave-live routes write the run registry (#9651)', () => {
  let calls: string[];
  let update: (logicalId: string, physicalId: string, context: UpdateContext | undefined) => Promise<ResourceUpdateResult>;
  let create: (logicalId: string, type: string) => Promise<{ physicalId: string; attributes: Record<string, unknown> }>;
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    calls = [];
    update = async (_l, physicalId) => ({ physicalId, wasReplaced: false });
    create = async (logicalId) => ({ physicalId: `${logicalId.toLowerCase()}-old`, attributes: {} });
    const provider = {
      create: vi.fn(async (logicalId: string, type: string) => {
        calls.push(`create ${logicalId}`);
        return await create(logicalId, type);
      }),
      update: vi.fn(async (logicalId: string, physicalId: string, _t: string, _p: unknown, _o: unknown, context?: UpdateContext) => {
        calls.push(`update ${logicalId} ${physicalId}`);
        return await update(logicalId, physicalId, context);
      }),
      delete: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`delete ${logicalId} ${physicalId}`);
        if (physicalId.endsWith('-made')) throw new Error('InternalFailure');
      }),
      readCurrentState: vi.fn(async (physicalId: string, _id: string, type: string) =>
        type === RESOLVER ? RESOURCE_NOT_FOUND : { physicalId }
      ),
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: vi.fn(),
    };
  });

  it('an in-update re-point that UpdateReplacePolicy: Retain keeps holds the id it reads', async () => {
    const res: CompletedOperation = {
      logicalId: 'Res',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'name-2',
      properties: { ServiceToken: TOKEN, Name: 'name-2' },
      previousState: rec('name-1', { ServiceToken: TOKEN, Name: 'name-1' }, { resourceType: CR }),
      previousResourceType: CR,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
      wasReplaced: true,
      oldPhysicalIdLeftForCleanup: true,
    };
    const forward = rec('p-2', { Value: 'name-2' }, { dependencies: ['Res'], updateReplacePolicy: 'Retain' });
    const p: CompletedOperation = {
      logicalId: 'P',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'p-2',
      properties: forward.properties,
      previousState: rec('p-2', { Value: 'name-1' }, { dependencies: ['Res'], updateReplacePolicy: 'Retain' }),
      previousResourceType: SSM,
      oldResourceRetained: false,
    };
    update = async (logicalId, physicalId, context) => {
      if (logicalId === 'Res') return { physicalId: 'name-1', wasReplaced: true, oldPhysicalIdLeftForCleanup: true };
      // The revert replaces P create-first; Retain keeps p-2, which still reads name-2.
      await context?.beforeReplace?.('create-first');
      return { physicalId: 'p-3', wasReplaced: true, oldRetained: true };
    };
    const state: Record<string, ResourceState> = {
      Res: rec('name-2', { ServiceToken: TOKEN, Name: 'name-2' }, { resourceType: CR }),
      P: forward,
    };
    const host: Pick<StackState, 'supersededResources'> = {};
    await replayRollback([res, p], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(calls).toContain('update P p-2');
    // The Retain keep answers `partial`, a leave-live note of its own: the copy is not a policy's
    // alone, so it holds (the over-hold the PR body states).
    const kept = leftLiveReadersOf(host).filter((r) => r.logicalId === 'P' && r.attempt === undefined);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every((r) => r.byPolicy === undefined)).toBe(true);
    expect(calls).not.toContain('delete Res name-2');
  });

  it("a --revert-failed revert answering partial leaves its old copy noted, which holds a new copy it reads", async () => {
    const f: FailedOperation = {
      logicalId: 'F',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'f-1',
      previousState: rec('f-0', { Value: 'x-old' }, { dependencies: ['X'] }),
      attemptedProperties: { Value: 'x-new' },
    };
    update = async (logicalId, physicalId) =>
      logicalId === 'F'
        ? { physicalId: 'f-0', wasReplaced: true, outcome: 'partial' as const, reason: 'old copy not deleted' }
        : { physicalId, wasReplaced: false };
    const state: Record<string, ResourceState> = {
      F: rec('f-1', { Value: 'x-new' }, { dependencies: ['X'] }),
      X: rec('x-new', { Type: 'String', Value: 'b' }),
    };
    const host: Pick<StackState, 'supersededResources'> = {};
    await replayFailedOperations([f], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(leftLiveReadersOf(host)).toContainEqual(
      expect.objectContaining({ logicalId: 'F', record: expect.objectContaining({ physicalId: 'f-1' }) })
    );
    await replayRollback([xOp()], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(calls).toContain('create X');
    expect(calls).not.toContain('delete X x-new');
  });

  it("a completed-op revert answering partial leaves its old copy noted, which holds a new copy it reads", async () => {
    const f: CompletedOperation = {
      logicalId: 'F',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'f-1',
      properties: { Value: 'x-new' },
      // Reverted in place; the provider replaces inside update() and could not delete f-1.
      previousState: rec('f-1', { Value: 'x-old' }, { dependencies: ['X'] }),
      previousResourceType: SSM,
      oldResourceRetained: false,
    };
    update = async (logicalId, physicalId) =>
      logicalId === 'F'
        ? { physicalId: 'f-2', wasReplaced: true, outcome: 'partial' as const, reason: 'old copy not deleted' }
        : { physicalId, wasReplaced: false };
    const state: Record<string, ResourceState> = {
      F: rec('f-1', { Value: 'x-new' }, { dependencies: ['X'] }),
      X: rec('x-new', { Type: 'String', Value: 'b' }),
    };
    const host: Pick<StackState, 'supersededResources'> = {};
    await replayRollback([f], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(leftLiveReadersOf(host)).toContainEqual(
      expect.objectContaining({ logicalId: 'F', record: expect.objectContaining({ physicalId: 'f-1' }) })
    );
    await replayRollback([xOp()], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(calls).not.toContain('delete X x-new');
  });

  it("a failed-op re-create's leftover of a non-key type is noted, and holds a new copy it reads", async () => {
    const w: FailedOperation = {
      logicalId: 'W',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'w-old',
      previousState: rec('w-old', { Value: 'x-old' }, { dependencies: ['X'] }),
      attemptedProperties: { Value: 'x-new' },
      oldDeletedBeforeCreate: true,
    };
    create = async (logicalId, type) => {
      if (logicalId === 'W') {
        throw markCreatedBeforeFailure(new Error('ThrottlingException'), 'W', type, 'w-made');
      }
      return { physicalId: `${logicalId.toLowerCase()}-old`, attributes: {} };
    };
    const state: Record<string, ResourceState> = {
      W: rec('w-old', { Value: 'x-old' }, { dependencies: ['X'] }),
      X: rec('x-new', { Type: 'String', Value: 'b' }),
    };
    const host: Pick<StackState, 'supersededResources'> = {};
    await replayFailedOperations([w], state, 'S', ctx, segmentCleanupOptions(true, host)).catch(() => undefined);
    expect(calls).toContain('create W');
    expect(leftLiveReadersOf(host)).toContainEqual(
      expect.objectContaining({ logicalId: 'W', record: expect.objectContaining({ physicalId: 'w-made' }) })
    );
    await replayRollback([xOp()], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(calls).not.toContain('delete X x-new');
  });

  for (const path of ['completed', 'failed'] as const) {
    it(`a lost resolver's failed re-create leftover is noted in the run registry (${path} schema update)`, async () => {
      const schema = (definition: string): ResourceState =>
        rec('api1', { ApiId: 'api1', Definition: definition }, { resourceType: SCHEMA });
      const resolver = rec(
        'api1|Query|old',
        { ApiId: 'api1', TypeName: 'Query', FieldName: 'old', Code: 'c' },
        { resourceType: RESOLVER }
      );
      create = async (logicalId, type) => {
        throw markCreatedBeforeFailure(new Error('ThrottlingException'), logicalId, type, 'old-made');
      };
      const state: Record<string, ResourceState> = { Schema: schema('v2'), Old: resolver };
      const host: Pick<StackState, 'supersededResources'> = {};
      const options = segmentCleanupOptions(true, host);
      if (path === 'completed') {
        const op: CompletedOperation = {
          logicalId: 'Schema',
          changeType: 'UPDATE',
          resourceType: SCHEMA,
          physicalId: 'api1',
          previousState: schema('v1'),
          properties: { ApiId: 'api1', Definition: 'v2' },
        };
        await replayRollback([op], state, 'S', ctx, options).catch(() => undefined);
      } else {
        const op: FailedOperation = {
          logicalId: 'Schema',
          changeType: 'UPDATE',
          resourceType: SCHEMA,
          provisionedBy: 'sdk',
          physicalId: 'api1',
          previousState: schema('v1'),
          attemptedProperties: { ApiId: 'api1', Definition: 'v2' },
        };
        await replayFailedOperations([op], state, 'S', ctx, options).catch(() => undefined);
      }
      expect(calls).toContain('create Old');
      expect(leftLiveReadersOf(host)).toContainEqual(
        expect.objectContaining({ logicalId: 'Old', record: expect.objectContaining({ physicalId: 'old-made' }) })
      );
    });
  }

  it("a failed CREATE whose delete fails holds a created resource its attempt names (Codex round 3, 4)", async () => {
    const c: FailedOperation = {
      logicalId: 'C',
      changeType: 'CREATE',
      resourceType: 'AWS::SQS::Queue',
      provisionedBy: 'sdk',
      physicalId: 'c-made',
      physicalIdRecoveredFromError: true,
      attemptedProperties: { KmsMasterKeyId: 'k-1' },
    };
    const k: CompletedOperation = {
      logicalId: 'K',
      changeType: 'CREATE',
      resourceType: 'AWS::KMS::Key',
      provisionedBy: 'sdk',
      physicalId: 'k-1',
      properties: {},
    };
    const state: Record<string, ResourceState> = { K: rec('k-1', {}, { resourceType: 'AWS::KMS::Key' }) };
    const host: Pick<StackState, 'supersededResources'> = {};
    await replayFailedOperations([c], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(calls).toContain('delete C c-made');
    await replayRollback([k], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(calls).not.toContain('delete K k-1');
  });

  it('#9641: a failed custom-resource revert that moves off its id holds, in the same pass, the failed create its record reads', async () => {
    const old = rec('f-1', { ServiceToken: TOKEN, Name: 'f-1' }, { resourceType: CR, dependencies: ['R'] });
    const f: FailedOperation = {
      logicalId: 'F',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'f-1',
      previousState: old,
      attemptedProperties: { ServiceToken: TOKEN, Name: 'f-1', Target: 'n-new' },
      acceptedWrite: true,
    } as FailedOperation;
    const r: FailedOperation = {
      logicalId: 'R',
      changeType: 'CREATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'n-new',
      physicalIdRecoveredFromError: true,
      attemptedProperties: { Type: 'String', Value: 'v' },
    };
    update = async (logicalId, physicalId) =>
      logicalId === 'F'
        ? { physicalId: 'f-2', wasReplaced: true, oldPhysicalIdLeftForCleanup: true }
        : { physicalId, wasReplaced: false };
    const state: Record<string, ResourceState> = { F: structuredClone(old) };
    const host: Pick<StackState, 'supersededResources'> = {};
    // Newest first: F's revert queues f-1, which depends on R, before R's failed create is deleted.
    const result = await replayFailedOperations([r, f], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(calls).toContain('update F f-1');
    expect(calls).not.toContain('delete R n-new');
    expect(result.remainingFailedOps.map((op) => op.logicalId)).toContain('R');
  });

  it("a failed re-create's leftover a copy left live names is kept, not deleted, by the gate", async () => {
    const w: FailedOperation = {
      logicalId: 'W',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::AccessKey',
      provisionedBy: 'sdk',
      physicalId: 'w-old',
      previousState: rec('w-old', { UserName: 'u' }, { resourceType: 'AWS::IAM::AccessKey' }),
      attemptedProperties: { UserName: 'u2' },
      oldDeletedBeforeCreate: true,
    };
    create = async (logicalId, type) => {
      throw markCreatedBeforeFailure(new Error('ThrottlingException'), logicalId, type, 'w-ok');
    };
    const host: Pick<StackState, 'supersededResources'> = {};
    leftLiveReadersOf(host).push({
      logicalId: 'L',
      record: rec('l-1', { Key: 'w-ok' }, { dependencies: ['W'] }),
    });
    const state: Record<string, ResourceState> = { W: rec('w-old', { UserName: 'u' }, { resourceType: 'AWS::IAM::AccessKey' }) };
    await replayFailedOperations([w], state, 'S', ctx, segmentCleanupOptions(true, host)).catch(() => undefined);
    expect(calls).toContain('create W');
    expect(calls).not.toContain('delete W w-ok');
    expect(leftLiveReadersOf(host)).toContainEqual(
      expect.objectContaining({ logicalId: 'W', record: expect.objectContaining({ physicalId: 'w-ok' }) })
    );
  });

  it('a failed create naming a queue by its ARN holds the queue its delete failed to free (Codex round 4)', async () => {
    const queueUrl = 'https://sqs.us-east-1.amazonaws.com/123456789012/q';
    const queueArn = 'arn:aws:sqs:us-east-1:123456789012:q';
    const m: FailedOperation = {
      logicalId: 'M',
      changeType: 'CREATE',
      resourceType: 'AWS::Lambda::EventSourceMapping',
      provisionedBy: 'sdk',
      physicalId: 'm-made',
      physicalIdRecoveredFromError: true,
      attemptedProperties: { EventSourceArn: queueArn, FunctionName: 'fn' },
    };
    const q: CompletedOperation = {
      logicalId: 'Q',
      changeType: 'CREATE',
      resourceType: 'AWS::SQS::Queue',
      provisionedBy: 'sdk',
      physicalId: queueUrl,
      properties: {},
    };
    const state: Record<string, ResourceState> = {
      Q: { ...rec(queueUrl, {}, { resourceType: 'AWS::SQS::Queue' }), attributes: { Arn: queueArn } },
    };
    const host: Pick<StackState, 'supersededResources'> = {};
    await replayFailedOperations([m], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(calls).toContain('delete M m-made');
    await replayRollback([q], state, 'S', ctx, segmentCleanupOptions(true, host));
    expect(calls).not.toContain(`delete Q ${queueUrl}`);
  });

  it("a re-run seeds a new copy with the reads its own bag shows, not only its old record's (Codex round 4)", async () => {
    // An earlier, interrupted pass re-created B's old copy; b-new's delete never landed a stamp.
    const b: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      provisionedBy: 'sdk',
      physicalId: 'b-new',
      properties: { LoggingConfiguration: { DestinationBucketName: 'dest-bucket-1' } },
      previousState: rec('b-old', {}, { resourceType: 'AWS::S3::Bucket' }),
      previousResourceType: 'AWS::S3::Bucket',
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
      wasReplaced: true,
    };
    const d: CompletedOperation = {
      logicalId: 'D',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      provisionedBy: 'sdk',
      physicalId: 'dest-bucket-1',
      properties: {},
    };
    const state2: Record<string, ResourceState> = {
      B: rec('b-old', {}, { resourceType: 'AWS::S3::Bucket' }),
      D: rec('dest-bucket-1', {}, { resourceType: 'AWS::S3::Bucket' }),
    };
    const host2: Pick<StackState, 'supersededResources'> = {};
    const { seedMayBeLive } = await import('../../../src/deployment/rollback-executor/left-live-seed.js');
    const opts2 = segmentCleanupOptions(true, host2);
    // The re-run's journal still holds B's op; its own replay of D seeds the rest.
    seedMayBeLive(opts2.movedIdCleanups!, state2, { completed: [b] });
    await replayRollback([d], state2, 'S', ctx, opts2);
    expect(calls).not.toContain('delete D dest-bucket-1');
  });

  it('a failed CREATE a Retain policy keeps is a policy copy even with no record', async () => {
    const c: FailedOperation = {
      logicalId: 'C',
      changeType: 'CREATE',
      resourceType: 'AWS::SQS::Queue',
      provisionedBy: 'sdk',
      physicalId: 'c-1',
      physicalIdRecoveredFromError: true,
      deletionPolicy: 'Retain',
      attemptedProperties: {},
    };
    const host: Pick<StackState, 'supersededResources'> = {};
    await replayFailedOperations([c], {}, 'S', ctx, segmentCleanupOptions(true, host));
    expect(calls).not.toContain('delete C c-1');
    expect(leftLiveReadersOf(host)).toContainEqual(
      expect.objectContaining({ logicalId: 'C', byPolicy: true, record: expect.objectContaining({ physicalId: 'c-1' }) })
    );
  });

  it('a completed CREATE whose record never landed is seeded, and holds the new copy it reads once its delete fails', async () => {
    const c: CompletedOperation = {
      logicalId: 'C',
      changeType: 'CREATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'c-made',
      properties: { Value: 'x-new' },
    };
    const state: Record<string, ResourceState> = { X: rec('x-new', { Type: 'String', Value: 'b' }) };
    const host: Pick<StackState, 'supersededResources'> = {};
    await replayRollback([xOp(), c], state, 'S', ctx, segmentCleanupOptions(true, host)).catch(() => undefined);
    expect(leftLiveReadersOf(host)).toContainEqual(
      expect.objectContaining({ logicalId: 'C', record: expect.objectContaining({ physicalId: 'c-made' }) })
    );
    expect(calls).not.toContain('delete X x-new');
  });

  for (const names of [false, true]) {
    it(`a failed CREATE's partial resource is kept while a copy left live depends on its logical id (${names ? 'naming' : 'not naming'} its id)`, async () => {
      const c: FailedOperation = {
        logicalId: 'C',
        changeType: 'CREATE',
        resourceType: 'AWS::SQS::Queue',
        provisionedBy: 'sdk',
        physicalId: 'c-1',
        physicalIdRecoveredFromError: true,
        attemptedProperties: {},
      };
      const host: Pick<StackState, 'supersededResources'> = {};
      leftLiveReadersOf(host).push({
        logicalId: 'L',
        record: rec('l-1', { Up: names ? 'c-1' : 'other' }, { dependencies: ['C'] }),
      });
      await replayFailedOperations([c], {}, 'S', ctx, segmentCleanupOptions(true, host));
      expect(calls).not.toContain('delete C c-1');
    });
  }
});
