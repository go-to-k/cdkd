import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const send = vi.fn();
const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: vi.fn().mockResolvedValue('us-east-1') } },
    cloudFormation: { send: mockCloudFormationSend },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => child };
});

const interrupted = vi.hoisted(() => ({ value: false }));
vi.mock('../../../src/provisioning/interrupt-watch.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startInterruptWatch: () => ({
    isInterrupted: () => interrupted.value,
    onInterrupted: () => new Error('interrupted'),
    dispose: () => undefined,
  }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  MAX_RUNNING_OPERATION_WAITS,
  runningOperationToken,
} from '../../../src/provisioning/cloud-control/running-operation.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const RUNNING = '68123b24-5f1e-4f6c-9d1b-0a1b2c3d4e5f';
const TYPE = 'AWS::ElastiCache::ReplicationGroup';

const refusal = (): Error =>
  Object.assign(
    new Error(`Concurrent operation found for resource rg-1 of type ${TYPE} with RequestToken ${RUNNING}`),
    { name: 'ConcurrentOperationException', $metadata: { httpStatusCode: 400, attempts: 1 } }
  );

/** The earlier request runs for `polls` status reads, then ends with `end`. */
function wire(
  end: string,
  { polls = 2, refusals = 1, unreadable = false }: { polls?: number; refusals?: number; unreadable?: boolean } = {}
): string[] {
  const calls: string[] = [];
  let left = refusals;
  send.mockImplementation(
    (cmd: { constructor: { name: string }; input: { RequestToken?: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'UpdateResourceCommand' || name === 'DeleteResourceCommand') {
        calls.push(name);
        if (left-- > 0) return Promise.reject(refusal());
        return Promise.resolve({ ProgressEvent: { RequestToken: 'own' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        if (cmd.input.RequestToken !== RUNNING) {
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'rg-1' },
          });
        }
        calls.push('poll');
        if (unreadable) {
          return Promise.reject(Object.assign(new Error('no'), { name: 'RequestTokenNotFoundException' }));
        }
        const running = calls.filter((c) => c === 'poll').length <= polls;
        return Promise.resolve({
          ProgressEvent: {
            OperationStatus: running ? 'IN_PROGRESS' : end,
            Identifier: 'rg-1',
            TypeName: TYPE,
            ...(end === 'FAILED' && !running && { ErrorCode: 'InternalFailure', StatusMessage: 'x' }),
          },
        });
      }
      return Promise.resolve({});
    }
  );
  return calls;
}

describe('a call Cloud Control refuses because an earlier operation still runs (go-to-k/cdkd#9940)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    interrupted.value = false;
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify({}) });
    provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
  });

  const update = (context?: object) =>
    provider.update('Rg', 'rg-1', TYPE, { CacheNodeType: 'a' }, { CacheNodeType: 'b' }, context);

  it.each(['SUCCESS', 'FAILED', 'CANCEL_COMPLETE'])(
    'waits for it to end (%s), then sends the update again',
    async (end) => {
      const calls = wire(end);
      await update();
      expect(calls).toEqual(['UpdateResourceCommand', 'poll', 'poll', 'poll', 'UpdateResourceCommand']);
    }
  );

  it('waits for it on the delete too', async () => {
    const calls = wire('SUCCESS');
    await provider.delete('Rg', 'rg-1', TYPE, {});
    expect(calls).toEqual(['DeleteResourceCommand', 'poll', 'poll', 'poll', 'DeleteResourceCommand']);
  });

  it('notes the request once it is accepted, never for the refused one', async () => {
    const calls = wire('SUCCESS');
    const noteAcceptedRequest = vi.fn(() => void calls.push('noted'));
    await update({ markUnsettled: vi.fn(), noteAcceptedRequest });
    expect(calls.at(-1)).toBe('noted');
    expect(noteAcceptedRequest).toHaveBeenCalledOnce();
  });

  it('gives up with the refusal when other callers keep the resource busy', async () => {
    const calls = wire('SUCCESS', { refusals: Infinity, polls: 0 });
    await expect(update()).rejects.toThrow(/Concurrent operation found/);
    expect(calls.filter((c) => c === 'UpdateResourceCommand')).toHaveLength(
      MAX_RUNNING_OPERATION_WAITS + 1
    );
  });

  it('gives up with the refusal when the running operation cannot be read', async () => {
    const calls = wire('SUCCESS', { unreadable: true });
    await expect(update()).rejects.toThrow(/Concurrent operation found/);
    expect(calls.filter((c) => c === 'UpdateResourceCommand')).toHaveLength(1);
  });

  it('does not wait after Ctrl-C', async () => {
    interrupted.value = true;
    const calls = wire('SUCCESS');
    await expect(update()).rejects.toThrow(/Concurrent operation found/);
    expect(calls).toEqual(['UpdateResourceCommand']);
  });

  it('reads the token through a wrapping error, and only from this refusal', () => {
    expect(
      runningOperationToken(new ProvisioningError('outer', TYPE, 'Rg', 'rg-1', refusal()))
    ).toBe(RUNNING);
    expect(runningOperationToken(new Error(`RequestToken ${RUNNING} not found`))).toBeUndefined();
    expect(runningOperationToken(undefined)).toBeUndefined();
  });
});
