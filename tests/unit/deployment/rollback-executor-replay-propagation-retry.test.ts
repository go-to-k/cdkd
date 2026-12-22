import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  isNameCollisionError,
  isNameCooldownError,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import { IAM_PROPAGATION_INITIAL_DELAY_MS } from '../../../src/deployment/retry.js';
import { awsSdkError } from '../_aws-sdk-error.js';

/**
 * Delays are recorded because call counts cannot tell the dense IAM-propagation schedule from the
 * generic one.
 */
type RetryCallRecord = { outer: boolean; delays: number[] };

const { retryCalls } = vi.hoisted(() => ({ retryCalls: [] as RetryCallRecord[] }));

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return {
    ...actual,
    withRetry: (
      operation: () => Promise<unknown>,
      logicalId: string,
      opts: Record<string, unknown> = {}
    ) => {
      // Only the outer loop passes a classifier; the inner must pass no knobs, or `retry.ts`
      // disables its dense schedule.
      const record: RetryCallRecord = { outer: opts['isRetryable'] !== undefined, delays: [] };
      retryCalls.push(record);
      return actual.withRetry(operation, logicalId, {
        ...opts,
        sleep: async (ms: number) => {
          record.delays.push(ms);
        },
      });
    },
  };
});

function firstInnerDelays(): number[] {
  return retryCalls.find((c) => !c.outer)?.delays ?? [];
}

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const PROPAGATION_MESSAGE =
  'InvalidParameterValueException: The role defined for the function cannot be assumed by Lambda.';
const COLLISION_MESSAGE = "Resource of type 'AWS::S3::Bucket' already exists.";
const COOLDOWN_MESSAGE =
  'AWS.SimpleQueueService.QueueDeletedRecently: You must wait 60 seconds after deleting a queue before you can create another with the same name.';

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: 'AWS::Lambda::Function',
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

function reverseReplacementOp(resourceType = 'AWS::Lambda::Function'): CompletedOperation {
  return {
    logicalId: 'Fn',
    changeType: 'UPDATE',
    resourceType,
    physicalId: 'new-fn',
    previousState: res({
      physicalId: 'old-fn',
      resourceType,
      properties: { Role: 'arn:role', ...sharedName(resourceType) },
    }),
  };
}

/**
 * Both halves share this name, so a collision proves the NEW resource holds it and
 * delete-new-first is reached.
 */
function sharedName(resourceType: string): Record<string, string> {
  if (resourceType === 'AWS::Lambda::Function') return { FunctionName: 'fn' };
  if (resourceType === 'AWS::SQS::Queue') return { QueueName: 'fn' };
  return {};
}

function newRecord(resourceType = 'AWS::Lambda::Function'): ResourceState {
  return res({ physicalId: 'new-fn', resourceType, properties: sharedName(resourceType) });
}

function makeCtx(provider: {
  delete?: unknown;
  create?: unknown;
  disableOuterRetry?: boolean;
}): {
  ctx: RollbackExecutorContext;
  events: string[];
} {
  const events: string[] = [];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: (e) => events.push(e.eventType),
  };
  return { ctx, events };
}

function createFailingTimes(failures: number, message: string, physicalId = 'old-fn') {
  let seen = 0;
  return vi.fn(async () => {
    if (seen++ < failures) throw new Error(message);
    return { physicalId, attributes: {} };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  retryCalls.length = 0;
});

describe('acceptance item 2 — MEASURED: what the inner default classifier matches', () => {
  it('the inner classifier does NOT match a name collision, so the fallback is untouched', () => {
    expect(isNameCollisionError(COLLISION_MESSAGE)).toBe(true);
    expect(isRetryableTransientError(awsSdkError(COLLISION_MESSAGE), COLLISION_MESSAGE)).toBe(false);
  });

  it('the inner classifier DOES match the SQS cooldown (the generic table carries "wait 60 seconds")', () => {
    expect(isNameCooldownError(COOLDOWN_MESSAGE)).toBe(true);
    expect(isRetryableTransientError(new Error(COOLDOWN_MESSAGE), COOLDOWN_MESSAGE)).toBe(true);
  });

  it('the propagation sentence is retryable but NOT matched by either custom classifier', () => {
    expect(isRetryableTransientError(new Error(PROPAGATION_MESSAGE), PROPAGATION_MESSAGE)).toBe(
      true
    );
    expect(isNameCooldownError(PROPAGATION_MESSAGE)).toBe(false);
    expect(isNameCollisionError(PROPAGATION_MESSAGE)).toBe(false);
  });
});

describe('reverse-replacement replay-CREATE retries IAM propagation (#2032)', () => {
  it('create-first arm: a propagation error is retried instead of rethrown on attempt 0', async () => {
    const create = createFailingTimes(3, PROPAGATION_MESSAGE);
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = { Fn: res({ physicalId: 'new-fn' }) };

    const result = await replayRollback([reverseReplacementOp()], state, 'S', ctx);

    expect(create).toHaveBeenCalledTimes(4);
    expect(result.failures).toBe(0);
    expect(events).toContain('ROLLBACK_RESOURCE_SUCCEEDED');
    expect(state['Fn']?.physicalId).toBe('old-fn');
    expect(del).toHaveBeenCalledOnce();
  });

  it('create-first arm: the dense budget is live, not the outer 8-retry one', async () => {
    // 9 failures exceeds the outer schedule's 8 retries, so merely widening the outer schedule
    // cannot pass.
    const create = createFailingTimes(9, PROPAGATION_MESSAGE);
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = { Fn: res({ physicalId: 'new-fn' }) };

    const result = await replayRollback([reverseReplacementOp()], state, 'S', ctx);

    expect(create).toHaveBeenCalledTimes(10);
    expect(result.failures).toBe(0);
  });

  it('create-first arm: the inner CADENCE is the dense 250ms one, not the generic 1s', async () => {
    const create = createFailingTimes(4, PROPAGATION_MESSAGE);
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = { Fn: res({ physicalId: 'new-fn' }) };

    const result = await replayRollback([reverseReplacementOp()], state, 'S', ctx);
    expect(result.failures).toBe(0);

    // `retry.ts` sleeps in <=1s chunks; the first two delays (250, 500) are impossible on the
    // generic 1s schedule.
    const delays = firstInnerDelays();
    expect(delays[0]).toBe(IAM_PROPAGATION_INITIAL_DELAY_MS);
    expect(delays.slice(0, 4)).toEqual([250, 500, 1000, 1000]);
    expect(delays.reduce((a, b) => a + b, 0)).toBe(3750);
  });

  it('delete-new-first arm: a propagation error on the RETRY create is retried too', async () => {
    const calls: string[] = [];
    let seen = 0;
    const create = vi.fn(async () => {
      calls.push('create');
      seen++;
      if (seen === 1) throw awsSdkError(COLLISION_MESSAGE);
      if (seen <= 4) throw new Error(PROPAGATION_MESSAGE);
      return { physicalId: 'old-fn', attributes: {} };
    });
    const del = vi.fn(async () => {
      calls.push('delete');
      return undefined;
    });
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = { Fn: newRecord() };

    const result = await replayRollback([reverseReplacementOp()], state, 'S', ctx);

    expect(create).toHaveBeenCalledTimes(5);
    expect(result.failures).toBe(0);
    expect(state['Fn']?.physicalId).toBe('old-fn');
    expect(calls).toEqual(['create', 'delete', 'create', 'create', 'create', 'create']);
  });
});

describe('the inner wrapper must not swallow the name-collision fallback (#2032 item 2)', () => {
  it('a collision still reaches the delete-new-first fallback on the FIRST outer attempt', async () => {
    const calls: string[] = [];
    let seen = 0;
    const create = vi.fn(async () => {
      calls.push('create');
      if (seen++ === 0) throw awsSdkError(COLLISION_MESSAGE);
      return { physicalId: 'old-fn', attributes: {} };
    });
    const del = vi.fn(async () => {
      calls.push('delete');
      return undefined;
    });
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = { Fn: newRecord() };

    const result = await replayRollback([reverseReplacementOp()], state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(calls).toEqual(['create', 'delete', 'create']);
    expect(state['Fn']?.physicalId).toBe('old-fn');
  });

  it('a name cooldown is still retried, and the outer loop still owns that cadence', async () => {
    // 12 failures exceeds the inner default's 8 retries, so only the outer loop can clear it.
    const create = createFailingTimes(12, COOLDOWN_MESSAGE);
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const op = reverseReplacementOp('AWS::SQS::Queue');
    const state: Record<string, ResourceState> = {
      Fn: res({ physicalId: 'new-fn', resourceType: 'AWS::SQS::Queue' }),
    };

    const result = await replayRollback([op], state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(create).toHaveBeenCalledTimes(13);
    expect(del).toHaveBeenCalledOnce();
  });
});

describe('a disableOuterRetry provider is single-shot on BOTH loops (#2032)', () => {
  const CR_TYPE = 'AWS::CloudFormation::CustomResource';

  function optOutCtx(provider: { create?: unknown; delete?: unknown }) {
    return makeCtx({ ...provider, disableOuterRetry: true });
  }

  function optOutOp(): { op: CompletedOperation; state: Record<string, ResourceState> } {
    return {
      op: reverseReplacementOp(CR_TYPE),
      state: { Fn: res({ physicalId: 'new-fn', resourceType: CR_TYPE }) },
    };
  }

  it('a propagation error yields exactly one create() call — no loop re-enters', async () => {
    const create = createFailingTimes(3, PROPAGATION_MESSAGE);
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = optOutCtx({ create, delete: del });
    const { op, state } = optOutOp();

    const result = await replayRollback([op], state, 'S', ctx);

    expect(create).toHaveBeenCalledTimes(1);
    expect(result.failures).toBe(1);
    expect(retryCalls).toHaveLength(0);
  });

  it('a COOLDOWN yields one create() call — the outer loop is guarded too', async () => {
    const create = createFailingTimes(12, COOLDOWN_MESSAGE);
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = optOutCtx({ create, delete: del });
    const { op, state } = optOutOp();

    const result = await replayRollback([op], state, 'S', ctx);

    expect(create).toHaveBeenCalledTimes(1);
    expect(retryCalls).toHaveLength(0);
    expect(result.failures).toBe(1);
  });

  it('a COLLISION still reaches the delete-new-first fallback on attempt 0', async () => {
    const calls: string[] = [];
    let seen = 0;
    const create = vi.fn(async () => {
      calls.push('create');
      if (seen++ === 0) throw awsSdkError(COLLISION_MESSAGE);
      return { physicalId: 'old-fn', attributes: {} };
    });
    const del = vi.fn(async () => {
      calls.push('delete');
      return undefined;
    });
    const { ctx } = optOutCtx({ create, delete: del });
    const op = reverseReplacementOp('AWS::SQS::Queue');
    const state = { Fn: newRecord('AWS::SQS::Queue') };

    const result = await replayRollback([op], state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(calls).toEqual(['create', 'delete', 'create']);
    expect(state['Fn']?.physicalId).toBe('old-fn');
    expect(retryCalls).toHaveLength(0);
  });
});
