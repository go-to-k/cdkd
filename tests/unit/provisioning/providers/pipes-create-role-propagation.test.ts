import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  CreatePipeCommand,
  DeletePipeCommand,
  NotFoundException,
} from '@aws-sdk/client-pipes';

/**
 * go-to-k/cdkd#7652: a pipe created moments after its role's policy can go
 * CREATE_FAILED with "The provided customer role does not have permissions to
 * call ReceiveMessage on SQS" (IAM propagation). `create()` deletes it and
 * creates it again, a bounded number of times, and only on that reason.
 */

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-pipes', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-pipes')>('@aws-sdk/client-pipes');
  return {
    ...actual,
    PipesClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

const { childLogger } = vi.hoisted(() => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  };
  return { childLogger };
});

vi.mock('../../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const deadline = vi.hoisted(() => ({ expired: false }));
vi.mock('../../../../src/deployment/resource-deadline.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../../src/deployment/resource-deadline.js')
  >('../../../../src/deployment/resource-deadline.js');
  return { ...actual, enclosingDeadlineExpired: () => deadline.expired };
});

const sink = vi.hoisted(() => ({ events: [] as string[] }));
vi.mock('../../../../src/provisioning/created-resource-sink.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../../src/provisioning/created-resource-sink.js')
  >('../../../../src/provisioning/created-resource-sink.js');
  return {
    ...actual,
    reportCreatedResource: (...args: Parameters<typeof actual.reportCreatedResource>) => {
      sink.events.push(`report ${String(args[3])}`);
      return actual.reportCreatedResource(...args);
    },
    retractCreatedResource: (...args: Parameters<typeof actual.retractCreatedResource>) => {
      sink.events.push('retract');
      return actual.retractCreatedResource(...args);
    },
  };
});

import { PipesPipeProvider } from '../../../../src/provisioning/providers/pipes-provider.js';
import {
  PIPE_ROLE_PROPAGATION_RECREATES,
  isRolePermissionCreateFailure,
} from '../../../../src/provisioning/providers/pipes/shared.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../../src/provisioning/interrupt-watch.js';
import {
  isMarkedNonRetryable,
  retryClassificationText,
} from '../../../../src/deployment/retryable-errors.js';
import { VERBOSE_POINTER } from '../../../../src/utils/aws-failure-text.js';

const TYPE = 'AWS::Pipes::Pipe';
const NAME = 'my-pipe';
const ARN = `arn:aws:pipes:us-east-1:123456789012:pipe/${NAME}`;
// AWS's StateReason, verbatim from the go-to-k/cdkd#7652 probe.
const PROPAGATION_REASON =
  'Input parameter is invalid from the request due to : The provided customer role does not have permissions to call ReceiveMessage on SQS';
const PROPS = { Name: NAME, RoleArn: 'arn:aws:iam::123456789012:role/r', Source: 's', Target: 't' };

/**
 * A pipe whose Nth create settles per `outcomes[N]`: a `StateReason` string
 * for CREATE_FAILED, or `undefined` for RUNNING. A delete makes it NotFound
 * until the next CreatePipe, unless `holdAfterDelete` keeps it DELETING.
 */
function pipeAws(
  outcomes: Array<string | undefined>,
  opts: {
    holdAfterDelete?: boolean;
    /** Runs when a read answers NotFound (the cleanup's gone read). */
    onGoneRead?: () => void;
    /** Refuses the Nth CreatePipe (1-based). */
    refuseCreate?: number;
  } = {}
) {
  let creates = 0;
  let exists = false;
  let deleting = false;
  mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'CreatePipeCommand':
        if (exists || opts.refuseCreate === creates + 1) {
          throw Object.assign(new Error(`Pipe ${NAME} already exists.`), { name: 'ConflictException' });
        }
        creates++;
        exists = true;
        deleting = false;
        return { Name: NAME, Arn: ARN, CreationTime: new Date(creates * 1000) };
      case 'DescribePipeCommand': {
        if (!exists) {
          opts.onGoneRead?.();
          throw new NotFoundException({ message: 'gone', $metadata: {} });
        }
        if (deleting) return { Name: NAME, Arn: ARN, CurrentState: 'DELETING' };
        const reason = outcomes[creates - 1];
        return reason === undefined
          ? { Name: NAME, Arn: ARN, CurrentState: 'RUNNING', StateReason: 'USER_INITIATED' }
          : { Name: NAME, Arn: ARN, CurrentState: 'CREATE_FAILED', StateReason: reason };
      }
      case 'DeletePipeCommand':
        if (opts.holdAfterDelete) deleting = true;
        else exists = false;
        return {};
      default:
        throw new Error(`unexpected ${command.constructor.name}`);
    }
  });
}

function sent(cls: new (...args: any[]) => unknown): number {
  return mockSend.mock.calls.filter((c) => c[0] instanceof cls).length;
}

function provider(): PipesPipeProvider {
  // A clock that jumps on each sleep, so a gone wait that never ends reaches its cap.
  let clock = 0;
  return new PipesPipeProvider({
    sleep: (ms: number) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
  });
}

async function failure(p: Promise<unknown>): Promise<Error> {
  return p.then(
    () => {
      throw new Error('expected the create to fail');
    },
    (e: Error) => e
  );
}

beforeEach(() => {
  mockSend.mockReset();
  childLogger.info.mockReset();
  deadline.expired = false;
  sink.events = [];
});

describe('PipesPipeProvider.create: role-permission CREATE_FAILED (go-to-k/cdkd#7652)', () => {
  it('deletes the failed pipe and creates it again once the permission propagated', async () => {
    pipeAws([PROPAGATION_REASON, undefined]);
    const result = await provider().create('Pipe', TYPE, PROPS);
    expect(result.physicalId).toBe(NAME);
    expect(result.attributes?.['CurrentState']).toBe('RUNNING');
    expect(sent(CreatePipeCommand)).toBe(2);
    expect(sent(DeletePipeCommand)).toBe(1);
    expect(childLogger.info.mock.calls.flat().join('\n')).toMatch(/re-creating the pipe \(1\/2\)/);
  });

  it('fails after the bounded re-creates when the role genuinely lacks the permission', async () => {
    pipeAws(Array(PIPE_ROLE_PROPAGATION_RECREATES + 2).fill(PROPAGATION_REASON));
    const error = await failure(provider().create('Pipe', TYPE, PROPS));
    expect(sent(CreatePipeCommand)).toBe(PIPE_ROLE_PROPAGATION_RECREATES + 1);
    expect(sent(DeletePipeCommand)).toBe(PIPE_ROLE_PROPAGATION_RECREATES + 1);
    expect(error.message).toContain(`AWS reports CREATE_FAILED. ${VERBOSE_POINTER}`);
    expect(error.message).toContain(
      `cdkd re-created the pipe ${PIPE_ROLE_PROPAGATION_RECREATES} time(s)`
    );
    expect(error.message).toMatch(/cdkd deleted the pipe it had created/);
    // AWS's reason stays off the message (go-to-k/cdkd#2319) but rides the cause.
    expect(error.message).not.toContain('ReceiveMessage');
    expect(retryClassificationText(error)).toContain(PROPAGATION_REASON);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('re-creates a stream-source pipe on its measured wording (Kinesis / DynamoDB)', async () => {
    pipeAws([
      'Input parameter is invalid from the request due to : Cannot access stream arn:aws:kinesis:us-east-1:123456789012:stream/s. Please ensure the customer role can perform actions on source stream',
      undefined,
    ]);
    await expect(provider().create('Pipe', TYPE, PROPS)).resolves.toMatchObject({ physicalId: NAME });
    expect(sent(CreatePipeCommand)).toBe(2);
  });

  it('does not re-create on any other CREATE_FAILED reason', async () => {
    pipeAws(['Target is unreachable', undefined]);
    const error = await failure(provider().create('Pipe', TYPE, PROPS));
    expect(sent(CreatePipeCommand)).toBe(1);
    expect(error.message).not.toContain('re-created');
  });

  it('does not re-create while the failed pipe is not confirmed gone', async () => {
    pipeAws([PROPAGATION_REASON, undefined], { holdAfterDelete: true });
    const error = await failure(provider().create('Pipe', TYPE, PROPS));
    expect(sent(CreatePipeCommand)).toBe(1);
    expect(error.message).toMatch(/cdkd started deleting the pipe it had created/);
  });
  it('reports the pipe of each attempt and retracts the failed one before the next create', async () => {
    pipeAws([PROPAGATION_REASON, undefined]);
    await provider().create('Pipe', TYPE, PROPS);
    expect(sink.events).toHaveLength(3);
    expect(sink.events[0]).toMatch(/^report /);
    expect(sink.events[1]).toBe('retract');
    expect(sink.events[2]).toMatch(/^report /);
    // Each report carries its own CreatePipe's identity (its CreationTime).
    expect(sink.events[2]).not.toBe(sink.events[0]);
  });

  it('names the re-create when the CreatePipe of a re-create fails', async () => {
    pipeAws([PROPAGATION_REASON, undefined], { refuseCreate: 2 });
    const error = await failure(provider().create('Pipe', TYPE, PROPS));
    expect(sent(CreatePipeCommand)).toBe(2);
    expect(error.message).toMatch(/^Failed to create Pipe Pipe: /);
    expect(error.message).toContain('while re-creating it, attempt 1 of 2');
  });

  it('sends no re-create once the enclosing resource deadline has expired', async () => {
    pipeAws([PROPAGATION_REASON, undefined], {
      onGoneRead: () => {
        deadline.expired = true;
      },
    });
    const error = await failure(provider().create('Pipe', TYPE, PROPS));
    expect(sent(CreatePipeCommand)).toBe(1);
    expect(error.message).toContain('AWS reports CREATE_FAILED');
  });

  it('keeps the re-create note when the deadline expires after a re-create', async () => {
    let goneReads = 0;
    pipeAws([PROPAGATION_REASON, PROPAGATION_REASON, undefined], {
      onGoneRead: () => {
        goneReads += 1;
        if (goneReads === 2) deadline.expired = true;
      },
    });
    const error = await failure(provider().create('Pipe', TYPE, PROPS));
    expect(sent(CreatePipeCommand)).toBe(2);
    expect(error.message).toContain('cdkd re-created the pipe 1 time(s)');
  });

  describe('on Ctrl-C', () => {
    let baseline: readonly unknown[] = [];
    beforeEach(() => {
      disarmInterruptWatchForTests();
      interruptWatchTestSeam.commandOwnsInterrupts = () => true;
      baseline = process.listeners('SIGINT');
    });
    afterEach(() => {
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
    });

    it('sends no re-create after a Ctrl-C that landed once the pipe was confirmed gone', async () => {
      pipeAws([PROPAGATION_REASON, undefined], {
        onGoneRead: () => {
          const ours = process.listeners('SIGINT').filter((l) => !baseline.includes(l));
          for (const listener of ours) (listener as unknown as () => void)();
        },
      });
      const error = await failure(provider().create('Pipe', TYPE, PROPS));
      expect(sent(CreatePipeCommand)).toBe(1);
      expect(error.name).toBe('InterruptedWaitError');
      expect(error.message).toContain('before re-creating the pipe, after: Pipe Pipe create failed');
      expect(retryClassificationText(error.cause)).toContain(PROPAGATION_REASON);
    });
  });

  it('marks only a CREATE-phase failure: the same reason on an update is not re-created', async () => {
    mockSend.mockImplementation(async () => ({
      Name: NAME,
      Arn: ARN,
      CurrentState: 'UPDATE_FAILED',
      StateReason: PROPAGATION_REASON,
    }));
    const p = provider();
    const error = await failure(
      p.waitForSettled(NAME, 'Pipe', TYPE, 'update', (s: string) => s, new Date(0))
    );
    expect(error.message).toContain('AWS reports UPDATE_FAILED');
    expect(isRolePermissionCreateFailure(error)).toBe(false);
  });
});
