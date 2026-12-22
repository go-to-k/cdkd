import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  applyDefaultNameForFallback,
  withStackScope,
} from '../../../src/provisioning/resource-name.js';
import { awsSdkError } from '../_aws-sdk-error.js';

// Every type reports what follows its delete here; only the inline-parent types do otherwise.
vi.mock('../../../src/provisioning/inline-parent-holders.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recreatedAsContext: (_type: string, recreatedAs: Record<string, unknown>) => ({ recreatedAs }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const COLLISION_MESSAGE = "Resource of type 'AWS::SQS::Queue' already exists.";

const STACK = 'MyStack';
const NAMED_TYPE = 'AWS::SQS::Queue';
const UNRULED_TYPE = 'AWS::EC2::VPC';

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
    resourceType: NAMED_TYPE,
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

function reverseReplacementOp(
  resourceType = NAMED_TYPE,
  prevProperties: Record<string, unknown> = {}
): CompletedOperation {
  return {
    logicalId: 'Q',
    changeType: 'UPDATE',
    resourceType,
    physicalId: 'new-q',
    previousState: res({ physicalId: 'old-q', resourceType, properties: prevProperties }),
  };
}

function makeCtx(
  provider: { delete?: unknown; create?: unknown },
  provisionedBy: 'sdk' | 'cc-api' = 'cc-api'
): { ctx: RollbackExecutorContext; routingInputs: Record<string, unknown>[] } {
  const routingInputs: Record<string, unknown>[] = [];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: (input: Record<string, unknown>) => {
        routingInputs.push(input);
        return { provider, provisionedBy };
      },
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  return { ctx, routingInputs };
}

function capturingCreate(physicalId = 'old-q') {
  const bags: Record<string, unknown>[] = [];
  const create = vi.fn(async (_id: string, _type: string, props: Record<string, unknown>) => {
    bags.push(props);
    return { physicalId, attributes: {} };
  });
  return { create, bags };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the Cloud Control replay-CREATE receives a generated name (#3199)', () => {
  it('create-first arm: a recorded bag naming nothing gets the generated name', async () => {
    const { create, bags } = capturingCreate();
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = { Q: res({ physicalId: 'new-q' }) };

    const result = await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      replayRollback([reverseReplacementOp()], state, STACK, ctx)
    );

    expect(result.failures).toBe(0);
    expect(bags[0]).toEqual({ QueueName: `${STACK}-Q` });
    expect(state['Q']?.physicalId).toBe('old-q');
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0]![4]).toHaveProperty('stackHoldersStillAttached', true);
  });

  it('delete-new-first arm: the post-delete re-create gets it too', async () => {
    const bags: Record<string, unknown>[] = [];
    let seen = 0;
    const create = vi.fn(async (_id: string, _type: string, props: Record<string, unknown>) => {
      bags.push(props);
      if (seen++ === 0) throw awsSdkError(COLLISION_MESSAGE);
      return { physicalId: 'old-q', attributes: {} };
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    // The live queue URL must name `MyStack-Q`, so the collision reaches delete-new-first.
    const newUrl = `https://sqs.us-east-1.amazonaws.com/123456789012/${STACK}-Q`;
    const state: Record<string, ResourceState> = { Q: res({ physicalId: newUrl }) };

    const result = await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      replayRollback([{ ...reverseReplacementOp(), physicalId: newUrl }], state, STACK, ctx)
    );

    expect(result.failures).toBe(0);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0]![4]).toHaveProperty('stackHoldersStillAttached', true);
    expect(create).toHaveBeenCalledTimes(2);
    expect(del.mock.calls[0]![4]).toHaveProperty('recreatedAs', { QueueName: `${STACK}-Q` });
    expect(bags).toEqual([{ QueueName: `${STACK}-Q` }, { QueueName: `${STACK}-Q` }]);
    expect(state['Q']?.physicalId).toBe('old-q');
  });
});

describe('the fill must NOT fire (#3199)', () => {
  it('an SDK-routed replay is left alone — its provider mints the name itself', async () => {
    // The record's `cc-api` hint must disagree with the SDK registry route, to pin which one the
    // gate reads.
    const { create, bags } = capturingCreate();
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del }, 'sdk');
    const op = reverseReplacementOp();
    op.previousState!.provisionedBy = 'cc-api';
    const state: Record<string, ResourceState> = { Q: res({ physicalId: 'new-q' }) };

    const result = await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () => replayRollback([op], state, STACK, ctx));

    expect(result.failures).toBe(0);
    expect(bags[0]).toEqual({});
  });

  it('a type with no FALLBACK_NAME_RULES entry gets nothing, even on Cloud Control', async () => {
    const { create, bags } = capturingCreate();
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = {
      Q: res({ physicalId: 'new-q', resourceType: UNRULED_TYPE }),
    };

    const result = await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      replayRollback([reverseReplacementOp(UNRULED_TYPE)], state, STACK, ctx)
    );

    expect(result.failures).toBe(0);
    expect(bags[0]).toEqual({});
  });

  it('a recorded bag that already names the resource keeps ITS name', async () => {
    const { create, bags } = capturingCreate();
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = { Q: res({ physicalId: 'new-q' }) };

    const result = await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      replayRollback(
        [reverseReplacementOp(NAMED_TYPE, { QueueName: 'user-chosen' })],
        state,
        STACK,
        ctx
      )
    );

    expect(result.failures).toBe(0);
    expect(bags[0]).toEqual({ QueueName: 'user-chosen' });
  });
});

describe('the properties that make the fill CORRECT, not merely present (#3199)', () => {
  it('the replayed name is byte-identical to what the forward create would mint', async () => {
    const { create, bags } = capturingCreate();
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = { Q: res({ physicalId: 'new-q' }) };

    const forward = withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () => applyDefaultNameForFallback('Q', NAMED_TYPE, {}));

    await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () => replayRollback([reverseReplacementOp()], state, STACK, ctx));

    expect(bags[0]).toEqual(forward);
    expect(bags[0]?.['QueueName']).toBe(`${STACK}-Q`);
  });

  it('the re-create is routed by the OLD record, not by the new resource', async () => {
    const { create } = capturingCreate();
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, routingInputs } = makeCtx({ create, delete: del });
    const op = reverseReplacementOp();
    op.previousState!.provisionedBy = 'cc-api';
    const state: Record<string, ResourceState> = {
      Q: res({ physicalId: 'new-q', provisionedBy: 'sdk' }),
    };

    const result = await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () => replayRollback([op], state, STACK, ctx));

    expect(result.failures).toBe(0);
    expect(routingInputs[0]).toEqual({
      resourceType: NAMED_TYPE,
      provisionedBy: 'cc-api',
    });
  });

  it('the generated name does NOT leak into the rebuilt state record', async () => {
    const { create } = capturingCreate();
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = { Q: res({ physicalId: 'new-q' }) };

    const result = await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      replayRollback([reverseReplacementOp()], state, STACK, ctx)
    );

    expect(result.failures).toBe(0);
    expect(state['Q']?.properties).toEqual({});
    expect(state['Q']?.properties).not.toHaveProperty('QueueName');
  });
});

describe('the holder proof never throws for a name only Cloud Control needs (#5095)', () => {
  it('an SDK-routed directory bucket with an AZ-name LocationName reaches the reverse-replacement refusal', async () => {
    const TYPE = 'AWS::S3Express::DirectoryBucket';
    const create = vi.fn(async () => {
      throw awsSdkError(COLLISION_MESSAGE);
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del }, 'sdk');
    const state: Record<string, ResourceState> = {
      Q: res({ physicalId: 'new-q', resourceType: TYPE }),
    };
    const warn = vi.mocked(silentLogger.warn);
    warn.mockClear();

    const result = await withStackScope(
      { stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() },
      () =>
        replayRollback(
          [reverseReplacementOp(TYPE, { LocationName: 'us-east-1a' })],
          state,
          STACK,
          ctx
        )
    );

    expect(result.failures).toBe(1);
    expect(del).not.toHaveBeenCalled();
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toMatch(/Cannot reverse the replacement of/);
    expect(text).not.toMatch(/cannot generate a BucketName/);
  });
});
