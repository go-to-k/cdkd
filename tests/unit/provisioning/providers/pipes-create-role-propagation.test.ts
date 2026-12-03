import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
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

import { PipesPipeProvider } from '../../../../src/provisioning/providers/pipes-provider.js';
import { PIPE_ROLE_PROPAGATION_RECREATES } from '../../../../src/provisioning/providers/pipes/shared.js';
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
function pipeAws(outcomes: Array<string | undefined>, opts: { holdAfterDelete?: boolean } = {}) {
  let creates = 0;
  let exists = false;
  let deleting = false;
  mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'CreatePipeCommand':
        if (exists) throw Object.assign(new Error(`Pipe ${NAME} already exists.`), { name: 'ConflictException' });
        creates++;
        exists = true;
        deleting = false;
        return { Name: NAME, Arn: ARN, CreationTime: new Date(creates * 1000) };
      case 'DescribePipeCommand': {
        if (!exists) throw new NotFoundException({ message: 'gone', $metadata: {} });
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
});
