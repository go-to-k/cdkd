/**
 * go-to-k/cdkd#8632: a create-first replacement whose old copy's delete the
 * deploy deferred (`oldResourceMaySurvive: 'deferred'`) is re-created when
 * AWS reports that copy gone at the rollback (deleted out of band). The
 * replay used to order the op as a re-adopt, which writes nothing, so the
 * reverts of the resources naming the old copy ran first and AWS refused
 * them. The op now splits like a renamed reversal: its first step re-creates
 * a gone old copy ahead of those reverts, or, for a survivor, leaves the whole
 * re-adopt to its delete step.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TOPIC = 'AWS::SNS::Topic';
const QUEUE = 'AWS::SQS::Queue';

function rec(
  physicalId: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  resourceType = QUEUE
): ResourceState {
  return { physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' };
}

/** B: a topic replaced create-first under a new name, its old delete deferred. */
const deferredB = (): CompletedOperation => ({
  logicalId: 'B',
  changeType: 'UPDATE',
  resourceType: TOPIC,
  provisionedBy: 'sdk',
  physicalId: 'B-new',
  previousState: rec('B', { TopicName: 'B' }, [], TOPIC),
  properties: { TopicName: 'B-new' },
  oldResourceRetained: false,
  oldResourceMaySurvive: 'deferred',
});
/** A: updated in place, its old record naming B's old copy. */
const readerA = (): CompletedOperation => ({
  logicalId: 'A',
  changeType: 'UPDATE',
  resourceType: QUEUE,
  provisionedBy: 'sdk',
  physicalId: 'A',
  previousState: rec('A', { v: 'old', Topic: 'B' }, ['B']),
  properties: { v: 'new', Topic: 'B-new' },
  oldResourceRetained: false,
});
/** Z: created by the deploy, naming B's new copy. */
const createdZ = (): CompletedOperation => ({
  logicalId: 'Z',
  changeType: 'CREATE',
  resourceType: QUEUE,
  provisionedBy: 'sdk',
  physicalId: 'Z',
});

describe('a deferred old delete whose old copy is gone at the rollback (#8632)', () => {
  let live: Set<string>;
  let calls: string[];
  let ctx: RollbackExecutorContext;
  let read: ReturnType<typeof vi.fn>;
  let sent: Array<{ logicalId: string; properties: Record<string, unknown> }>;
  let warns: string[];

  beforeEach(() => {
    live = new Set(['B-new', 'A']);
    calls = [];
    sent = [];
    warns = [];
    // AWS's trait: A's old configuration names B's old copy, so its revert is
    // refused while that copy does not exist; B's new copy cannot be deleted
    // while A or Z still names it.
    const refuse = (call: string): string | undefined => {
      if (call === 'update A' && !live.has('B')) return 'NotFound: topic B does not exist';
      if (call === 'delete B B-new' && (!calls.includes('update A') || live.has('Z'))) {
        return 'ResourceInUse: B-new';
      }
      return undefined;
    };
    const run = (call: string): void => {
      const reason = refuse(call);
      calls.push(call);
      if (reason !== undefined) throw new Error(reason);
    };
    read = vi.fn(async (physicalId: string) =>
      live.has(physicalId) ? { TopicName: physicalId } : RESOURCE_NOT_FOUND
    );
    const provider = {
      create: vi.fn(async (logicalId: string, _t: string, props: Record<string, unknown>) => {
        run(`create ${logicalId}`);
        const id = String(props['TopicName'] ?? logicalId);
        live.add(id);
        return { physicalId: id, attributes: {} };
      }),
      update: vi.fn(
        async (logicalId: string, physicalId: string, _t: string, properties: Record<string, unknown>) => {
        sent.push({ logicalId, properties });
        run(`update ${logicalId}`);
        return { physicalId, wasReplaced: false, attributes: {} };
      }
      ),
      delete: vi.fn(async (logicalId: string, physicalId: string) => {
        run(`delete ${logicalId} ${physicalId}`);
        live.delete(physicalId);
      }),
      readCurrentState: read,
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((m: string) => warns.push(m)),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getProvider: () => provider,
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  const state = (): Record<string, ResourceState> => ({
    B: rec('B-new', { TopicName: 'B-new' }, [], TOPIC),
    A: rec('A', { v: 'new', Topic: 'B-new' }, ['B']),
  });

  it('re-creates the gone old copy before the revert of the resource naming it', async () => {
    const s = state();
    // Deploy order: B replaced, then A updated.
    const result = await replayRollback([deferredB(), readerA()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual(['create B', 'update A', 'delete B B-new']);
    expect(s['B']!.physicalId).toBe('B');
    expect([...live].sort()).toEqual(['A', 'B']);
  });

  it('deletes the new copy only after a created resource naming it is gone', async () => {
    live.add('Z');
    const s = { ...state(), Z: rec('Z', {}, ['B']) };
    const result = await replayRollback([deferredB(), readerA(), createdZ()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls.indexOf('create B')).toBeLessThan(calls.indexOf('update A'));
    expect(calls.indexOf('delete Z Z')).toBeLessThan(calls.indexOf('delete B B-new'));
    expect(calls.filter((c) => c.startsWith('create '))).toEqual(['create B']);
  });

  it('re-adopts a surviving old copy at the delete step, after the revert, with no create', async () => {
    live.add('B');
    const s = state();
    const result = await replayRollback([deferredB(), readerA()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual(['update A', 'delete B B-new']);
    expect(s['B']!.physicalId).toBe('B');
    // Read once: the postponed first step's verdict is reused at the delete step.
    expect(read.mock.calls.filter((c) => c[0] === 'B')).toHaveLength(1);
  });

  it('re-creates the gone old copy first although a resource of another type has its name', async () => {
    // An instance profile named after the role it holds: not a holder of the
    // role's old id, so the reversal still splits.
    const s = { ...state(), P: rec('B', {}, [], 'AWS::IAM::InstanceProfile') };
    const result = await replayRollback([deferredB(), readerA()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual(['create B', 'update A', 'delete B B-new']);
  });

  it('records no moved value for a postponed survivor: its reader is sent the old copy, once', async () => {
    // B is a table replaced create-first whose old copy survived; A reads its
    // stream ARN, which a replacement moves. Postponing B's first step must
    // not note a move from the old stream to the new one (the record still
    // names the new copy then), or A would be sent the copy deleted next.
    live.add('B');
    const TABLE = 'AWS::DynamoDB::Table';
    const OLD_STREAM = 'arn:aws:dynamodb:us-east-1:123456789012:table/B/stream/OLD-1';
    const NEW_STREAM = 'arn:aws:dynamodb:us-east-1:123456789012:table/B-new/stream/NEW-2';
    const b: CompletedOperation = {
      ...deferredB(),
      resourceType: TABLE,
      previousState: {
        ...rec('B', { TableName: 'B' }, [], TABLE),
        attributes: { StreamArn: OLD_STREAM },
      },
      properties: { TableName: 'B-new' },
    };
    const a: CompletedOperation = {
      ...readerA(),
      previousState: rec('A', { v: 'old', Src: OLD_STREAM }, ['B']),
      properties: { v: 'new', Src: NEW_STREAM },
    };
    const s: Record<string, ResourceState> = {
      B: { ...rec('B-new', { TableName: 'B-new' }, [], TABLE), attributes: { StreamArn: NEW_STREAM } },
      A: rec('A', { v: 'new', Src: NEW_STREAM }, ['B']),
    };
    const result = await replayRollback([b, a], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual(['update A', 'delete B B-new']);
    expect(sent.map((u) => u.properties['Src'])).toEqual([OLD_STREAM]);
    expect(warns.join('\n')).not.toContain('still reference the one it replaced');
  });
});
