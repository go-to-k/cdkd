/**
 * go-to-k/cdkd#7376: the rollback's three re-create sites wait for a Lambda
 * function this process left `Pending` before the create, as the deploy
 * engine's create and update sites do: the reverse replacement's create-first
 * attempt, its delete-new-first arm, and the failed-op re-create of a
 * delete-first replacement (#6958). Each passes the OLD type and the bag it
 * creates from.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const order = vi.hoisted(() => [] as string[]);
const waits = vi.hoisted(() => [] as Array<[string, string, unknown]>);

vi.mock('../../../src/provisioning/lambda-pending-functions.js', () => ({
  awaitPendingLambdaFunctionsReferencedBy: vi.fn(
    async (logicalId: string, type: string, props: unknown) => {
      waits.push([logicalId, type, props]);
      order.push('wait');
    }
  ),
}));

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { replayReplacedDeleted } from '../../../src/deployment/rollback-executor/replay-failed-replaced-deleted.js';
import type { ReplacedDeletedScope } from '../../../src/deployment/rollback-executor/replay-failed-replaced-deleted.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::Lambda::Version';
const OLD_PROPS = { FunctionName: 'vpc-fn', Description: 'old' };

describe('rollback re-creates wait for a Pending Lambda function (#7376)', () => {
  let live: Set<string>;
  let provider: Record<string, unknown> & { create: ReturnType<typeof vi.fn> };
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    order.length = 0;
    waits.length = 0;
    live = new Set(['ver-new']);
    provider = {
      create: vi.fn(async () => {
        order.push('create');
        return { physicalId: 'ver-old-2', attributes: {} };
      }),
      delete: vi.fn(async (_l: string, physicalId: string) => {
        live.delete(physicalId);
      }),
      readCurrentState: vi.fn(async (physicalId: string) =>
        live.has(physicalId) ? { Description: 'x' } : RESOURCE_NOT_FOUND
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
        getProviderFor: (r: { provisionedBy?: string }) => ({
          provider,
          provisionedBy: r.provisionedBy ?? 'sdk',
        }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  const rec = (physicalId: string, properties: Record<string, unknown>): ResourceState => ({
    physicalId,
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  });

  const op = (extra: Partial<CompletedOperation>): CompletedOperation => ({
    logicalId: 'Ver',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: 'ver-new',
    previousState: rec('ver-old', OLD_PROPS),
    oldResourceRetained: false,
    ...extra,
  });

  it('the create-first re-create of a replaced old resource waits first', async () => {
    const s = { Ver: rec('ver-new', { FunctionName: 'vpc-fn', Description: 'new' }) };
    const result = await replayRollback([op({})], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(order).toEqual(['wait', 'create']);
    expect(waits[0]![0]).toBe('Ver');
    expect(waits[0]![1]).toBe(TYPE);
    expect(waits[0]![2]).toMatchObject({ FunctionName: 'vpc-fn' });
  });

  it('the delete-new-first re-create (the forward deleted the old first) waits first', async () => {
    const s = { Ver: rec('ver-new', { FunctionName: 'vpc-fn', Description: 'new' }) };
    const result = await replayRollback([op({ oldDeletedBeforeCreate: true })], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(order).toEqual(['wait', 'create']);
    expect(waits[0]![2]).toMatchObject({ FunctionName: 'vpc-fn' });
  });

  it('the failed-op re-create of a delete-first replacement waits first', async () => {
    const failed = {
      logicalId: 'Ver',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'ver-old',
      oldDeletedBeforeCreate: true,
      previousState: rec('ver-old', OLD_PROPS),
    } as unknown as FailedOperation;
    const s = {
      op: failed,
      stateResources: { Ver: rec('ver-old', OLD_PROPS) },
      stackName: 'S',
      ctx: { ...ctx, recordEvent: vi.fn() },
      result: { failures: 0, warnings: 0, skipped: 0 },
      mask: (t: string) => t,
      secrets: new Map(),
      resolver: { resolve: async (v: unknown) => v },
      options: { forDestroy: false },
    } as unknown as ReplacedDeletedScope;
    await replayReplacedDeleted('recreate-failed-replaced-deleted', s).catch(() => undefined);
    expect(order.slice(0, 2)).toEqual(['wait', 'create']);
    expect(waits[0]![0]).toBe('Ver');
    expect(waits[0]![2]).toMatchObject({ FunctionName: 'vpc-fn' });
  });
});
