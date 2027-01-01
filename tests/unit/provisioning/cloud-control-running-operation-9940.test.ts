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

const identityCheck = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/cloud-control/delete-identity.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  assertRecordedIdentityBeforeCcDelete: identityCheck,
}));

const interrupted = vi.hoisted(() => ({ value: false }));
vi.mock('../../../src/provisioning/interrupt-watch.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/provisioning/interrupt-watch.js')>();
  return {
    ...real,
    startInterruptWatch: () => ({
      isInterrupted: () => interrupted.value,
      onInterrupted: () => new real.InterruptedWaitError('interrupted'),
      dispose: () => undefined,
    }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ccProtectionProperty } from '../../../src/provisioning/cc-protection-properties.js';
import { MAX_RUNNING_OPERATION_WAITS } from '../../../src/provisioning/cloud-control/running-operation.js';
import { runningOperationToken } from '../../../src/provisioning/running-operation-token.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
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
  {
    polls = 2,
    refusals = 1,
    unreadable = false,
    kind = 'UPDATE',
    onEnd = () => undefined,
  }: {
    polls?: number;
    refusals?: number;
    unreadable?: boolean;
    kind?: string;
    onEnd?: () => void;
  } = {}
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
        if (!running) onEnd();
        return Promise.resolve({
          ProgressEvent: {
            Operation: kind,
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
    identityCheck.mockReset();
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

  it('compares the recorded identity again before the delete it sends after a wait', async () => {
    const calls = wire('SUCCESS');
    identityCheck.mockImplementation(() => void calls.push('identity'));
    await provider.delete('Rg', 'rg-1', TYPE, {});
    expect(calls.slice(-2)).toEqual(['identity', 'DeleteResourceCommand']);
  });

  it('gives up on a delete too when other callers keep the resource busy', async () => {
    const calls = wire('SUCCESS', { refusals: Infinity, polls: 0 });
    await expect(provider.delete('Rg', 'rg-1', TYPE, {})).rejects.toThrow(
      /Concurrent operation found/
    );
    expect(calls.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(
      MAX_RUNNING_OPERATION_WAITS + 1
    );
  });

  it.each([
    ['an update', () => update()],
    ['a protection patch', () => unprotect()],
  ])('sends nothing once the resource deadline passed during the wait of %s', async (_what, send) => {
    let late: Promise<unknown> = Promise.resolve();
    const calls = wire('SUCCESS');
    vi.spyOn(provider, 'waitForOperation').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 40));
      return undefined as never;
    });
    await expect(
      withResourceDeadline<unknown>(() => (late = send()), {
        warnAfterMs: 5,
        timeoutMs: 15,
        onTimeout: () => new Error('deadline'),
      } as never)
    ).rejects.toThrow('deadline');
    await late.catch(() => undefined);
    expect(calls.filter((c) => c === 'UpdateResourceCommand')).toHaveLength(1);
  });

  it('keeps the refusal when a later read of the running operation fails', async () => {
    const calls = wire('SUCCESS');
    vi.spyOn(provider, 'waitForOperation').mockRejectedValue(new Error('no answer'));
    await expect(update()).rejects.toThrow(/Concurrent operation found/);
    expect(calls.filter((c) => c === 'UpdateResourceCommand')).toHaveLength(1);
  });

  it('notes the request once it is accepted, never for the refused one', async () => {
    const calls = wire('SUCCESS');
    const answers: unknown[] = [];
    await update({
      markUnsettled: vi.fn(),
      noteRequest: (accepted: Promise<boolean>) =>
        void accepted.then(
          (ok) => answers.push(ok),
          () => answers.push('refused')
        ),
    });
    expect(calls.at(-1)).toBe('UpdateResourceCommand');
    expect(answers).toEqual(['refused', true]);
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
    await expect(update()).rejects.toThrow(/interrupted/);
    expect(calls).toEqual(['UpdateResourceCommand']);
  });

  it.each(['SUCCESS', 'FAILED'])(
    'sends nothing more when Ctrl-C lands on the poll that ends it (%s)',
    async (end) => {
      const calls = wire(end, { onEnd: () => void (interrupted.value = true) });
      await expect(provider.delete('Rg', 'rg-1', TYPE, {})).rejects.toThrow(
        /interrupted/
      );
      expect(calls.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(1);
    }
  );

  it("never deletes what another caller's create made under the recorded id", async () => {
    const calls = wire('SUCCESS', { kind: 'CREATE' });
    await expect(provider.delete('Rg', 'rg-1', TYPE, {})).rejects.toThrow(
      /Concurrent operation found/
    );
    expect(calls).toEqual(['DeleteResourceCommand', 'poll']);
  });

  it('counts the waits over a conflict re-send of the same update', async () => {
    let sends = 0;
    send.mockImplementation(
      (cmd: { constructor: { name: string }; input: { RequestToken?: string } }) => {
        const name = cmd.constructor.name;
        if (name === 'UpdateResourceCommand') {
          // Three refusals, one accepted update that its handler fails, then refusals again.
          return ++sends === MAX_RUNNING_OPERATION_WAITS + 1
            ? Promise.resolve({ ProgressEvent: { RequestToken: 'own' } })
            : Promise.reject(refusal());
        }
        if (name === 'GetResourceRequestStatusCommand') {
          return Promise.resolve({
            ProgressEvent:
              cmd.input.RequestToken === 'own'
                ? { OperationStatus: 'FAILED', ErrorCode: 'ResourceConflict', StatusMessage: 'x' }
                : { Operation: 'UPDATE', OperationStatus: 'SUCCESS', Identifier: 'rg-1' },
          });
        }
        return Promise.resolve({});
      }
    );
    await expect(update({ markUnsettled: vi.fn() })).rejects.toThrow(/Concurrent operation found/);
    expect(sends).toBe(MAX_RUNNING_OPERATION_WAITS + 2);
  });

  it('counts the waits over every attempt that shares a context', async () => {
    const calls = wire('SUCCESS', { refusals: Infinity, polls: 0 });
    const context = { runningOperationWaits: { count: 0 } };
    await expect(update(context)).rejects.toThrow(/Concurrent operation found/);
    await expect(update(context)).rejects.toThrow(/Concurrent operation found/);
    expect(calls.filter((c) => c === 'UpdateResourceCommand')).toHaveLength(
      MAX_RUNNING_OPERATION_WAITS + 2
    );
  });

  it('takes a delete it waited for as its own, and never deletes again', async () => {
    const calls = wire('SUCCESS', { kind: 'DELETE' });
    await provider.delete('Rg', 'rg-1', TYPE, {});
    expect(calls.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(1);
  });

  it('deletes after a running delete that failed', async () => {
    const calls = wire('FAILED', { kind: 'DELETE' });
    await provider.delete('Rg', 'rg-1', TYPE, {});
    expect(calls.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(2);
  });

  it('never updates what may have taken the identifier after a running delete', async () => {
    const calls = wire('SUCCESS', { kind: 'DELETE' });
    await expect(update()).rejects.toThrow(/Concurrent operation found/);
    expect(calls.filter((c) => c === 'UpdateResourceCommand')).toHaveLength(1);
  });

  const unprotect = () =>
    provider.delete('Db', 'db-1', 'AWS::DSQL::Cluster', {}, { removeProtection: true } as never);

  it('deletes nothing when a create holds the identifier during the protection flip', async () => {
    const calls = wire('SUCCESS', { kind: 'CREATE' });
    await expect(unprotect()).rejects.toThrow(/Concurrent operation found/);
    expect(calls).not.toContain('DeleteResourceCommand');
  });

  it('deletes nothing when the protection flip waited for a delete', async () => {
    const calls = wire('SUCCESS', { kind: 'DELETE' });
    await unprotect();
    expect(calls).not.toContain('DeleteResourceCommand');
  });

  it.each([
    ['turned it on', false, false, true, true],
    ['turned it off', false, true, false, false],
    ['left it unreadable', false, false, undefined, true],
    ['left no model to read', false, false, null, true],
    ['left it off, as an earlier attempt of this delete had', true, false, false, true],
  ])('records the protection the operation it waited for left: %s', async (_, earlier, first, then, off) => {
    const DSQL = 'AWS::DSQL::Cluster';
    let guarded: boolean | null | undefined = first;
    wire('SUCCESS', { onEnd: () => void (guarded = then) });
    vi.spyOn(provider, 'getResourceState').mockImplementation(() =>
      guarded === undefined
        ? Promise.reject(new Error('throttled'))
        : Promise.resolve(guarded === null ? null : { DeletionProtectionEnabled: guarded })
    );
    const flip = { flippedOffByThisRun: earlier };
    await provider.observeThenDisableCcProtection(
      'Db',
      'db-1',
      DSQL,
      ccProtectionProperty(DSQL)!,
      flip as never,
      undefined
    );
    expect(flip.flippedOffByThisRun).toBe(off);
  });

  it('deletes nothing when Ctrl-C lands while the protection flip waits', async () => {
    const calls = wire('SUCCESS', { onEnd: () => void (interrupted.value = true) });
    await expect(unprotect()).rejects.toThrow(/interrupted/);
    expect(calls).not.toContain('DeleteResourceCommand');
  });

  it('compares the recorded identity again after the protection flip waited', async () => {
    const calls = wire('SUCCESS');
    const before = identityCheck.mock.calls.length;
    await unprotect();
    expect(calls.at(-1)).toBe('DeleteResourceCommand');
    // Before the patch is sent again, and before the delete.
    expect(identityCheck.mock.calls.length).toBe(before + 3);
  });

  it('turns off no protection once the identifier names another resource', async () => {
    const calls = wire('SUCCESS');
    vi.spyOn(provider, 'getResourceState').mockResolvedValue({ DeletionProtectionEnabled: true });
    let thrown = false;
    identityCheck.mockImplementation(() => {
      // Once: no later check may be what stops the delete.
      if (calls.includes('poll') && !thrown) {
        thrown = true;
        throw new Error('another resource');
      }
    });
    await expect(unprotect()).rejects.toThrow('another resource');
    expect(calls.filter((c) => c === 'UpdateResourceCommand')).toHaveLength(1);
    expect(calls).not.toContain('DeleteResourceCommand');
  });

  it('reads the token through a wrapping error, and only from this refusal', () => {
    expect(
      runningOperationToken(new ProvisioningError('outer', TYPE, 'Rg', 'rg-1', refusal()))
    ).toBe(RUNNING);
    expect(runningOperationToken(new Error(`RequestToken ${RUNNING} not found`))).toBeUndefined();
    expect(runningOperationToken(undefined)).toBeUndefined();
  });
});
