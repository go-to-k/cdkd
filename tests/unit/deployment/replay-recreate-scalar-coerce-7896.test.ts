/**
 * go-to-k/cdkd#7896: each rollback replay converts the bag it sends with the
 * skip corpus its op masker reads, `secrets` AND the failed deploy's log-only
 * needles (`ctx.logOnlyNeedlesFor`): the reverse-replacement re-create, the
 * failed-op re-create of a deleted old copy, and the revert update. Driven
 * through each entry point, reading what the provider received.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { replayReplacedDeleted } from '../../../src/deployment/rollback-executor/replay-failed-replaced-deleted.js';
import type { ReplacedDeletedScope } from '../../../src/deployment/rollback-executor/replay-failed-replaced-deleted.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import { updateWithRollbackRetry } from '../../../src/deployment/rollback-executor/replay-retry.js';
import { recordLogOnlyParameterValue } from '../../../src/deployment/secret-redaction.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const QUEUE = 'AWS::SQS::Queue';
const STACK = 'MyStack';
const NEEDLE = '54321';

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

/** The failed deploy's bag holding NEEDLE as a log-only needle (a NoEcho value). */
function deployBag(): Map<string, string> {
  const bag = new Map<string, string>();
  recordLogOnlyParameterValue(bag, NEEDLE);
  return bag;
}

function captureCreate() {
  const bags: Record<string, unknown>[] = [];
  const create = vi.fn(async (_id: string, _type: string, props: Record<string, unknown>) => {
    bags.push(props);
    return { physicalId: 'old-q', attributes: {} };
  });
  return { create, bags };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the reverse-replacement re-create', () => {
  async function replay(previous: Record<string, unknown>, needles?: Map<string, string>) {
    const { create, bags } = captureCreate();
    const ctx = {
      region: 'us-east-1',
      logger: silentLogger,
      providerRegistry: {
        getProviderFor: () => ({
          provider: { create, delete: vi.fn().mockResolvedValue(undefined) },
          provisionedBy: 'sdk',
        }),
      },
      ...(needles && { logOnlyNeedlesFor: () => needles }),
    } as unknown as RollbackExecutorContext;
    const op: CompletedOperation = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: QUEUE,
      physicalId: 'new-q',
      previousState: {
        physicalId: 'old-q',
        resourceType: QUEUE,
        properties: previous,
        attributes: {},
        dependencies: [],
      } as ResourceState,
    };
    const state: Record<string, ResourceState> = {
      Q: { physicalId: 'new-q', resourceType: QUEUE, properties: {}, attributes: {}, dependencies: [] },
    };
    await withStackScope(
      { stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() },
      () => replayRollback([op], state, STACK, ctx)
    );
    return bags;
  }

  it('sends the recorded bag converted', async () => {
    const bags = await replay({ QueueName: 'q', DelaySeconds: '5' });
    expect(bags[0]).toEqual({ QueueName: 'q', DelaySeconds: 5 });
  });

  it("leaves a key the failed deploy's log-only needle served as recorded", async () => {
    const bags = await replay({ QueueName: 'q', DelaySeconds: NEEDLE }, deployBag());
    expect(bags[0]).toEqual({ QueueName: 'q', DelaySeconds: NEEDLE });
  });
});

describe('the failed-op re-create of a deleted old copy', () => {
  async function replay(previous: Record<string, unknown>, needles?: Map<string, string>) {
    const { create, bags } = captureCreate();
    const op = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: QUEUE,
      physicalId: 'old-q',
      oldDeletedBeforeCreate: true,
      previousState: { physicalId: 'old-q', resourceType: QUEUE, properties: previous, attributes: {} },
    } as unknown as FailedOperation;
    const s = {
      op,
      stateResources: { Q: { ...op.previousState! } },
      stackName: STACK,
      ctx: {
        logger: silentLogger,
        recordEvent: vi.fn(),
        providerRegistry: { getProviderFor: () => ({ provider: { create }, provisionedBy: 'sdk' }) },
        region: 'us-east-1',
        ...(needles && { logOnlyNeedlesFor: () => needles }),
      },
      result: { failures: 0, warnings: 0, skipped: 0 },
      mask: (t: string) => t,
      secrets: new Map(),
      resolver: { resolve: async (v: unknown) => v },
      options: { forDestroy: false },
    } as unknown as ReplacedDeletedScope;
    await replayReplacedDeleted('recreate-failed-replaced-deleted', s).catch(() => undefined);
    return bags;
  }

  it('sends the recorded bag converted', async () => {
    const bags = await replay({ QueueName: 'q', DelaySeconds: '5' });
    expect(bags[0]).toEqual({ QueueName: 'q', DelaySeconds: 5 });
  });

  it("leaves a key the failed deploy's log-only needle served as recorded", async () => {
    const bags = await replay({ QueueName: 'q', DelaySeconds: NEEDLE }, deployBag());
    expect(bags[0]).toEqual({ QueueName: 'q', DelaySeconds: NEEDLE });
  });
});

describe('the revert update', () => {
  it("leaves a key the failed deploy's log-only needle served as recorded", async () => {
    const update = vi.fn(async () => ({ physicalId: 'p', wasReplaced: false, attributes: {} }));
    const provider = { update, disableOuterRetry: true } as unknown as ResourceProvider;
    await updateWithRollbackRetry(
      provider,
      ['Q', 'p', QUEUE, { QueueName: 'q', DelaySeconds: NEEDLE, MessageRetentionPeriod: '60' }, {}, undefined],
      'Q',
      silentLogger,
      undefined,
      new Map(),
      (text) => text,
      deployBag()
    );
    expect((update.mock.calls[0] as unknown[])[3]).toEqual({
      QueueName: 'q',
      DelaySeconds: NEEDLE,
      MessageRetentionPeriod: 60,
    });
  });
});
