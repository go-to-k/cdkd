import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: () => Promise.resolve({ Schema: '{}' }) },
  }),
}));

import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import {
  CREATE_CONFLICT_RESEND_DELAYS_MS as DELAYS,
  resendOnConflict,
} from '../../../src/provisioning/cloud-control/update-conflict-resend.js';
import {
  withDeferredReadinessScope,
  type DeferredReadinessScope,
} from '../../../src/provisioning/deferred-readiness.js';

/** go-to-k/cdkd#9927: AppConfig runs one deployment per environment at a time. */
const TYPE = 'AWS::AppConfig::Deployment';
const REFUSAL =
  'Environment e currently has a state of DEPLOYING. The current deployment must finish before a new deployment can be started.';

const failed = (code: string, op = 'CREATE', id?: string, message = REFUSAL) =>
  new CloudControlOperationFailedError(message, TYPE, 'Roll', id, code, op);

describe('a create refused while another operation runs (#9927)', () => {
  let now = 0;
  const sleep = vi.fn((ms: number) => {
    now += ms;
    return Promise.resolve();
  });
  const info = vi.fn();
  const options = { logicalId: 'Roll', sleep, info, create: { resourceType: TYPE } };
  beforeEach(() => {
    now = 0;
    vi.clearAllMocks();
  });

  // Property twin of specs/tla/busy-call/CdkdBusyCall.tla (B-create, B-create-long).
  it('property: succeeds when the other operation ends within the waits, else fails with the refusal', async () => {
    const total = DELAYS.reduce((sum, ms) => sum + ms, 0);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: total * 2 }), async (busyMs) => {
        now = 0;
        let sends = 0;
        const refusal = failed('ResourceConflict');
        const outcome = await resendOnConflict(() => {
          sends++;
          return now < busyMs ? Promise.reject(refusal) : Promise.resolve('ok');
        }, options).catch((error: unknown) => error);
        expect(outcome).toBe(busyMs <= total ? 'ok' : refusal);
        expect(sends).toBeLessThanOrEqual(DELAYS.length + 1);
      })
    );
  });

  it.each([
    ['names a resource, which it may have made', failed('ResourceConflict', 'CREATE', 'a|e|1')],
    ['is an update', failed('ResourceConflict', 'UPDATE')],
    ['has another code', failed('InvalidRequest')],
    ['already exists', failed('AlreadyExists')],
    [
      'the engine retries itself',
      failed('ResourceConflict', 'CREATE', undefined, 'This resource was modified concurrently. Please retry your request.'),
    ],
    [
      'says the name is taken, which a re-create retries itself',
      failed('ResourceConflict', 'CREATE', undefined, 'Resource of this name already exists.'),
    ],
  ])('is sent once when the failure %s', async (_, error) => {
    const attempt = vi.fn().mockRejectedValue(error);
    await expect(resendOnConflict(attempt, options)).rejects.toBe(error);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  const scope = (oldDeleted: boolean): DeferredReadinessScope => ({
    logicalId: 'Roll',
    resourceType: TYPE,
    deferred: new Map(),
    awaitUpstreamReadiness: () => Promise.resolve(),
    awaitUpstreamReadinessRaw: () => Promise.resolve(),
    awaitDeferredResource: () => undefined,
    stoppedBy: () => 'sibling-failure',
    oldDeleted: () => oldDeleted,
  });

  it.each([
    ['is not sent again once the deploy failed', false, 1],
    ['is sent again when it puts back a resource the replacement deleted', true, 2],
  ])('%s', async (_, oldDeleted, sends) => {
    const attempt = vi.fn().mockRejectedValueOnce(failed('ResourceConflict')).mockResolvedValue('ok');
    await withDeferredReadinessScope(scope(oldDeleted), () => resendOnConflict(attempt, options)).catch(
      () => undefined
    );
    expect(attempt).toHaveBeenCalledTimes(sends);
  });

  it('stops waiting as soon as the deploy fails', async () => {
    let waits = 0;
    const stopping = { ...scope(false), stoppedBy: () => (waits >= 2 ? ('sibling-failure' as const) : undefined) };
    const refusal = failed('ResourceConflict');
    const attempt = vi.fn().mockRejectedValue(refusal);
    await expect(
      withDeferredReadinessScope(stopping, () =>
        resendOnConflict(attempt, {
          ...options,
          sleep: () => {
            waits++;
            return Promise.resolve();
          },
        })
      )
    ).rejects.toBe(refusal);
    expect(waits).toBe(2);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it.each([
    [18_000, 0, 1],
    [19_500, 1_500, 1],
    [30_000, 1_500, 2],
  ])('with %i ms left and a wait that runs %i ms over, is sent again only with room to record the request', async (timeoutMs, over, sends) => {
    vi.useFakeTimers();
    try {
      const attempt = vi.fn().mockRejectedValueOnce(failed('ResourceConflict')).mockResolvedValue('ok');
      const slow = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms + over / 4));
      const run = withResourceDeadline(() => resendOnConflict(attempt, { ...options, sleep: slow }), {
        warnAfterMs: timeoutMs / 2,
        timeoutMs,
        onTimeout: () => new Error('timeout'),
      }).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10_000);
      await run;
      expect(attempt).toHaveBeenCalledTimes(sends);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the provider sends the create again with a new token, and records the resource', async () => {
    const tokens: unknown[] = [];
    const statuses = [
      { OperationStatus: 'FAILED', ErrorCode: 'ResourceConflict', StatusMessage: REFUSAL },
      { OperationStatus: 'SUCCESS', Identifier: 'a|e|2' },
    ];
    send.mockImplementation((cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (cmd.constructor.name === 'CreateResourceCommand') {
        tokens.push(cmd.input['ClientToken']);
        return Promise.resolve({ ProgressEvent: { RequestToken: `t${tokens.length}` } });
      }
      if (cmd.constructor.name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: statuses.shift() });
      }
      return Promise.resolve({});
    });
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
    const created = await provider.create('Roll', TYPE, { ApplicationId: 'a', EnvironmentId: 'e' });
    expect(created.physicalId).toBe('a|e|2');
    expect(new Set(tokens).size).toBe(2);
  });

  it.each([
    ['its first answer', 'a|e|1', undefined],
    ['a later event', undefined, 'a|e|1'],
  ])('the provider sends the create once when %s named a resource', async (_when, first, later) => {
    let creates = 0;
    const statuses = [
      { OperationStatus: 'IN_PROGRESS', Identifier: later },
      { OperationStatus: 'FAILED', ErrorCode: 'ResourceConflict', StatusMessage: REFUSAL },
    ];
    send.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'CreateResourceCommand') {
        creates++;
        return Promise.resolve({ ProgressEvent: { RequestToken: 't', Identifier: first } });
      }
      if (cmd.constructor.name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: statuses.shift() ?? { OperationStatus: 'SUCCESS', Identifier: 'a|e|2' } });
      }
      return Promise.resolve({});
    });
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
    await expect(provider.create('Roll', TYPE, { ApplicationId: 'a' })).rejects.toThrow('must finish');
    expect(creates).toBe(1);
  });
});
