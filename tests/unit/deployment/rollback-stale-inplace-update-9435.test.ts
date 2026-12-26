/**
 * go-to-k/cdkd#9435: an older segment's in-place UPDATE whose record a newer
 * attempt left on a different copy (a create-first replacement whose new copy
 * that segment's rollback held) is skipped as a later attempt's, so the newer
 * copy keeps its record. A copy this replay moved the op's id to still reverts.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  classifyRollbackOp,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TOPIC = 'AWS::SNS::Topic';
const T0 = 'arn:aws:sns:us-east-1:123456789012:t-0';
const T_NEW = 'arn:aws:sns:us-east-1:123456789012:t-new';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

function record(physicalId: string, displayName: string): ResourceState {
  return {
    physicalId,
    resourceType: TOPIC,
    properties: { DisplayName: displayName },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };
}

/** Deploy 1 (`--no-rollback`, failed): T updated in place on t-0, v1 -> v2. */
const olderUpdate: CompletedOperation = {
  logicalId: 'T',
  changeType: 'UPDATE',
  resourceType: TOPIC,
  provisionedBy: 'sdk',
  physicalId: T0,
  properties: { DisplayName: 'v2' },
  previousState: record(T0, 'v1'),
  wasReplaced: false,
};

describe('classifyRollbackOp: an in-place UPDATE needs id evidence for its record (#9435)', () => {
  it('a record a later attempt left on another copy: skip-mismatch', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v3') }, new Set())).toBe(
      'skip-mismatch'
    );
  });

  it('the same id: revert', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T0, 'v2') }, new Set())).toBe('revert');
  });

  it("a copy this replay moved the op's id to: revert", () => {
    const moves = {
      withMoves: (r: ResourceState) => r.properties,
      movedTo: (id: string) => (id === T0 ? T_NEW : undefined),
      isMoveTarget: (id: string) => id === T_NEW,
    };
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v3') }, new Set(), moves)).toBe(
      'revert'
    );
  });

  it("a copy holding exactly what the op wrote, its move not carried (a newer segment's reversal re-created it): revert", () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v2') }, new Set())).toBe('revert');
    const otherType = { ...record(T_NEW, 'v2'), resourceType: 'AWS::SNS::TopicPolicy' };
    expect(classifyRollbackOp(olderUpdate, { T: otherType }, new Set())).toBe('skip-mismatch');
  });

  it('properties already equal to the previous state stay done whatever the id', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v1') }, new Set())).toBe(
      'skip-already-done'
    );
  });

  it('an op that journaled no physical id has no evidence either way: revert', () => {
    const op = { ...olderUpdate, physicalId: undefined };
    expect(classifyRollbackOp(op, { T: record(T_NEW, 'v3') }, new Set())).toBe('revert');
  });
});

describe('replaying the older segment leaves the newer copy recorded (#9435)', () => {
  let provider: { create: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    provider = {
      create: vi.fn(),
      update: vi.fn(async (_logicalId: string, physicalId: string) => ({
        physicalId,
        wasReplaced: false,
        attributes: {},
      })),
      delete: vi.fn(),
    };
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  it('sends nothing and keeps the record on t-new', async () => {
    const held = record(T_NEW, 'v3');
    const state: Record<string, ResourceState> = { T: structuredClone(held) };
    await replayRollback([olderUpdate], state, 'S', ctx);
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    expect(state['T']).toEqual(held);
  });

  it('the same id is reverted in place', async () => {
    const state: Record<string, ResourceState> = { T: record(T0, 'v2') };
    await replayRollback([olderUpdate], state, 'S', ctx);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(provider.update.mock.calls[0]![1]).toBe(T0);
    expect(state['T']!.physicalId).toBe(T0);
    expect(state['T']!.properties).toEqual({ DisplayName: 'v1' });
  });

  it('a copy this replay moved t-0 to is reverted and keeps its own id and attributes', async () => {
    const state: Record<string, ResourceState> = {
      T: { ...record(T_NEW, 'v3'), attributes: { TopicArn: T_NEW } },
    };
    const op = {
      ...olderUpdate,
      previousState: { ...record(T0, 'v1'), attributes: { TopicArn: T0 } },
    };
    await replayRollback([op], state, 'S', ctx, {
      revisionMoves: new Map([['T', new Map([[T0, T_NEW]])]]),
    });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(provider.update.mock.calls[0]![1]).toBe(T_NEW);
    expect(state['T']!.physicalId).toBe(T_NEW);
    expect(state['T']!.attributes).toEqual({ TopicArn: T_NEW });
    expect(state['T']!.properties).toEqual({ DisplayName: 'v1' });
  });
});
