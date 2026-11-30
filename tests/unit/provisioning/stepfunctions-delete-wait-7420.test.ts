import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// Issue #7420: a state machine with a running execution stays DELETING, holding
// its name, until the execution ends. delete() must not report it deleted (and
// so let the engine delete its role) before then; with no execution it must not
// wait at all.

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-sfn', async () => {
  const actual = await vi.importActual('@aws-sdk/client-sfn');
  return {
    ...actual,
    SFNClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

const childLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(function (this: unknown) {
    return this;
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import {
  DeleteStateMachineCommand,
  DescribeStateMachineCommand,
  ListExecutionsCommand,
  StateMachineDoesNotExist,
  StateMachineTypeNotSupported,
} from '@aws-sdk/client-sfn';
import { StepFunctionsProvider } from '../../../src/provisioning/providers/stepfunctions-provider.js';
import {
  SFN_DELETE_MAX_WAIT_MS,
  SFN_DELETE_POLL_INTERVAL_MS,
} from '../../../src/provisioning/providers/stepfunctions/delete-wait.js';

const ARN = 'arn:aws:states:us-east-1:123456789012:stateMachine:my-sm';
const TYPE = 'AWS::StepFunctions::StateMachine';

const notExist = () =>
  new StateMachineDoesNotExist({ message: 'State Machine Does Not Exist', $metadata: {} });

/** Route each command class to a queue of answers (an Error rejects). */
function answer(routes: {
  list?: unknown[];
  del?: unknown[];
  describe?: unknown[];
}): void {
  const queues = new Map<unknown, unknown[]>([
    [ListExecutionsCommand, [...(routes.list ?? [])]],
    [DeleteStateMachineCommand, [...(routes.del ?? [])]],
    [DescribeStateMachineCommand, [...(routes.describe ?? [])]],
  ]);
  mockSend.mockImplementation(async (command: object) => {
    const queue = queues.get(command.constructor);
    if (!queue || queue.length === 0) {
      throw new Error(`unexpected ${command.constructor.name}`);
    }
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next instanceof Error) throw next;
    return next;
  });
}

const sent = () => mockSend.mock.calls.map((c) => (c[0] as object).constructor.name);

describe('StepFunctionsProvider.delete waits out a running execution (#7420)', () => {
  let provider: StepFunctionsProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    vi.useFakeTimers();
    provider = new StepFunctionsProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('with no running execution, returns right after the delete (no status read)', async () => {
    answer({ list: [{ executions: [] }], del: [{}] });

    await provider.delete('Sm', ARN, TYPE);

    expect(sent()).toEqual(['ListExecutionsCommand', 'DeleteStateMachineCommand']);
    const list = mockSend.mock.calls[0][0] as ListExecutionsCommand;
    expect(list.input).toEqual({ stateMachineArn: ARN, statusFilter: 'RUNNING', maxResults: 1 });
    expect(childLogger.info).not.toHaveBeenCalled();
  });

  it('with a running execution, returns only once the state machine is gone', async () => {
    answer({
      list: [{ executions: [{ executionArn: `${ARN}:ex1`, status: 'RUNNING' }] }],
      del: [{}],
      describe: [{ status: 'DELETING' }, { status: 'DELETING' }, notExist()],
    });

    let settled = false;
    const done = provider.delete('Sm', ARN, TYPE).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(SFN_DELETE_POLL_INTERVAL_MS);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(SFN_DELETE_POLL_INTERVAL_MS);
    await done;

    expect(sent()).toEqual([
      'ListExecutionsCommand',
      'DeleteStateMachineCommand',
      'DescribeStateMachineCommand',
      'DescribeStateMachineCommand',
      'DescribeStateMachineCommand',
    ]);
    expect(childLogger.info).toHaveBeenCalledWith(
      expect.stringContaining('has running executions')
    );
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('when the execution check cannot answer, waits as for a running one', async () => {
    const denied = Object.assign(new Error('not authorized to perform states:ListExecutions'), {
      name: 'AccessDeniedException',
    });
    answer({ list: [denied], del: [{}], describe: [{ status: 'DELETING' }, notExist()] });

    const done = provider.delete('Sm', ARN, TYPE);
    await vi.advanceTimersByTimeAsync(SFN_DELETE_POLL_INTERVAL_MS);
    await done;

    expect(sent()).toEqual([
      'ListExecutionsCommand',
      'DeleteStateMachineCommand',
      'DescribeStateMachineCommand',
      'DescribeStateMachineCommand',
    ]);
    expect(childLogger.info).toHaveBeenCalledWith(
      expect.stringContaining('could not be checked for running executions')
    );
  });

  it('an EXPRESS state machine (ListExecutions unsupported) is deleted with no wait', async () => {
    const unsupported = new StateMachineTypeNotSupported({
      message: 'This operation is not supported by this type of state machine',
      $metadata: {},
    });
    answer({ list: [unsupported], del: [{}] });

    await provider.delete('Sm', ARN, TYPE);

    expect(sent()).toEqual(['ListExecutionsCommand', 'DeleteStateMachineCommand']);
    expect(childLogger.info).not.toHaveBeenCalled();
  });

  it('a status read that is denied warns and returns, never reading it as gone silently', async () => {
    const denied = Object.assign(new Error('not authorized to perform states:DescribeStateMachine'), {
      name: 'AccessDeniedException',
    });
    answer({
      list: [{ executions: [{ executionArn: `${ARN}:ex1` }] }],
      del: [{}],
      describe: [denied],
    });

    await provider.delete('Sm', ARN, TYPE);

    expect(childLogger.warn).toHaveBeenCalledTimes(1);
    expect(String(childLogger.warn.mock.calls[0][0])).toContain('could not be read');
    expect(childLogger.debug).not.toHaveBeenCalledWith(expect.stringContaining('is gone'));
  });

  it('a state machine already gone is an idempotent delete, with no wait', async () => {
    answer({ list: [notExist()], del: [notExist()] });

    await provider.delete('Sm', ARN, TYPE);

    expect(sent()).toEqual(['ListExecutionsCommand', 'DeleteStateMachineCommand']);
  });

  it('a refused delete throws and does not wait', async () => {
    const refused = Object.assign(new Error('boom'), { name: 'ValidationException' });
    answer({ list: [{ executions: [{ executionArn: `${ARN}:ex1` }] }], del: [refused] });

    await expect(provider.delete('Sm', ARN, TYPE)).rejects.toThrow(/Failed to delete/);
    expect(sent()).toEqual(['ListExecutionsCommand', 'DeleteStateMachineCommand']);
  });

  it('stops at the cap with a warning naming the remedy, and reports the delete done', async () => {
    answer({
      list: [{ executions: [{ executionArn: `${ARN}:ex1` }] }],
      del: [{}],
      describe: [{ status: 'DELETING' }],
    });

    const done = provider.delete('Sm', ARN, TYPE);
    await vi.advanceTimersByTimeAsync(SFN_DELETE_MAX_WAIT_MS + SFN_DELETE_POLL_INTERVAL_MS);
    await done;

    expect(childLogger.warn).toHaveBeenCalledTimes(1);
    const warning = String(childLogger.warn.mock.calls[0][0]);
    expect(warning).toContain('StateMachineDeleting');
    expect(warning).toContain('aws stepfunctions stop-execution');
  });
});
