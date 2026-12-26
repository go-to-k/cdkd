import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import type { PatchOperation } from '@aws-sdk/client-api-gateway';
import {
  ENDPOINT_CHANGE_POLL_MS,
  ENDPOINT_CHANGE_WAIT_MS,
  sendRestApiPatch,
} from '../../../src/provisioning/providers/apigateway/rest-api-endpoint-change.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  InterruptedWaitError,
  startInterruptWatch,
} from '../../../src/provisioning/interrupt-watch.js';

const NAME: PatchOperation = { op: 'replace', path: '/name', value: 'a' };
const TYPE: PatchOperation = {
  op: 'replace',
  path: '/endpointConfiguration/types/EDGE',
  value: 'REGIONAL',
};
const busy = (what = 'the endpoint type'): Error =>
  Object.assign(
    new Error(`Unable to change ${what} while the previous endpoint type update is still in progress.`),
    { name: 'BadRequestException', $metadata: { httpStatusCode: 400 } }
  );

/** An API whose endpoint configuration AWS refuses to change until `freeAt`, all or nothing. */
function world(freeAt: number, refuseWithout?: string) {
  let clock = 0;
  const sent: string[][] = [];
  const applied = new Set<string>();
  return {
    sent,
    applied,
    input: (operations: PatchOperation[], restoring: boolean) => ({
      logicalId: 'Api',
      resourceType: 'AWS::ApiGateway::RestApi',
      physicalId: 'abc',
      operations,
      restoring,
      now: () => clock,
      sleep: (ms: number) => {
        clock += ms;
        return Promise.resolve();
      },
      warn: vi.fn(),
      send: (ops: PatchOperation[]) => {
        const paths = ops.map((op) => op.path!);
        sent.push(paths);
        if (paths.some((p) => p.startsWith('/endpointConfiguration/')) && clock < freeAt) {
          return Promise.reject(busy());
        }
        if (refuseWithout !== undefined && !paths.includes(refuseWithout)) {
          return Promise.reject(
            Object.assign(new Error('Invalid security policy for the endpoint type'), {
              name: 'BadRequestException',
            })
          );
        }
        paths.forEach((p) => applied.add(p));
        return Promise.resolve({});
      },
    }),
  };
}

describe('an endpoint change AWS refuses while it applies the previous one (#9367)', () => {
  it('sends an accepted patch once, whole, and says nothing', async () => {
    const w = world(0);
    const input = w.input([NAME, TYPE], true);
    await sendRestApiPatch(input);
    expect(w.sent).toEqual([[NAME.path, TYPE.path]]);
    expect(input.warn).not.toHaveBeenCalled();
  });

  it('a deploy re-sends the whole patch until AWS takes it', async () => {
    const w = world(188_000);
    await sendRestApiPatch(w.input([NAME, TYPE], false));
    expect(w.sent.every((paths) => paths.length === 2)).toBe(true);
    expect([...w.applied]).toEqual([NAME.path, TYPE.path]);
  });

  it('a rollback restores the other settings before it waits', async () => {
    const w = world(188_000);
    await sendRestApiPatch(w.input([NAME, TYPE], true));
    expect(w.sent[1]).toEqual([NAME.path]);
    expect(w.sent.slice(2).every((paths) => paths.join() === TYPE.path)).toBe(true);
    expect([...w.applied]).toEqual([NAME.path, TYPE.path]);
  });

  it.each([
    [true, [NAME.path]],
    [false, []],
  ])('gives up after the bound, restoring=%s', async (restoring, applied) => {
    const w = world(Number.POSITIVE_INFINITY);
    const error = await sendRestApiPatch(w.input([NAME, TYPE], restoring)).catch((e: unknown) => e);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect((error as Error).message).toContain('still applying the previous endpoint type change');
    expect((error as Error).message.includes('Not restored: endpointConfiguration.')).toBe(restoring);
    expect([...w.applied]).toEqual(applied);
    expect(w.sent.length).toBeLessThanOrEqual(ENDPOINT_CHANGE_WAIT_MS / ENDPOINT_CHANGE_POLL_MS + 2);
  });

  it('keeps a setting that needs the endpoint type with it', async () => {
    const w = world(30_000, TYPE.path);
    await sendRestApiPatch(w.input([NAME, TYPE], true));
    expect([...w.applied]).toEqual([NAME.path, TYPE.path]);
  });

  it('waits half of an explicit --resource-timeout', async () => {
    setResolvedResourceTimeouts({ globalMs: 40 * 60_000, perTypeMs: {} });
    try {
      const w = world(15 * 60_000);
      await sendRestApiPatch(w.input([NAME, TYPE], true));
      expect(w.applied.has(TYPE.path!)).toBe(true);
    } finally {
      clearResolvedResourceTimeouts();
    }
  });

  it.each([
    '/policy',
    '/disableExecuteApiEndpoint',
    '/securityPolicy',
    '/endpointAccessMode',
  ])('restores %s of a private API only with its endpoint type', async (path) => {
    const PRIVATE: PatchOperation = { ...TYPE, value: 'PRIVATE' };
    const POLICY: PatchOperation = { op: 'replace', path, value: 'x' };
    const w = world(30_000);
    await sendRestApiPatch(w.input([NAME, POLICY, PRIVATE], true));
    expect(w.sent[1]).toEqual([NAME.path]);
    expect(w.sent.slice(2).every((p) => p.join() === [POLICY.path, PRIVATE.path].join())).toBe(true);
    const open = world(30_000);
    await sendRestApiPatch(open.input([NAME, POLICY, TYPE], true));
    expect(open.sent[1]).toEqual([NAME.path, POLICY.path]);
  });

  it('puts the rest back before it waits, in a rollback only', async () => {
    for (const restoring of [true, false]) {
      const w = world(Number.POSITIVE_INFINITY);
      const restoreRest = vi.fn(async () => {});
      const input = { ...w.input([NAME, TYPE], restoring), restoreRest };
      await expect(sendRestApiPatch(input)).rejects.toThrow('still applying');
      expect(restoreRest.mock.calls).toEqual(restoring ? [[[TYPE]]] : []);
    }
  });

  it('does not send a restore again whose outcome is unknown', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(busy())
      .mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }));
    await expect(
      sendRestApiPatch({ ...world(0).input([NAME, TYPE], true), send })
    ).rejects.toThrow('socket hang up');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('passes another refusal on during the wait', async () => {
    const send = vi.fn().mockRejectedValueOnce(busy()).mockRejectedValue(new Error('Not allowed'));
    await expect(
      sendRestApiPatch({ ...world(0).input([TYPE], false), send })
    ).rejects.toThrow('Not allowed');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('never sends past its own bound', async () => {
    setResolvedResourceTimeouts({ globalMs: 30_000, perTypeMs: {} });
    try {
      const w = world(Number.POSITIVE_INFINITY);
      let slept = 0;
      const sleep = async (ms: number): Promise<void> => {
        slept += ms;
        await w.input([], false).sleep(ms);
      };
      await expect(
        sendRestApiPatch({ ...w.input([TYPE], false), sleep })
      ).rejects.toThrow('still applying');
      expect(slept).toBeLessThanOrEqual(15_000);
    } finally {
      clearResolvedResourceTimeouts();
    }
  });

  it('sends nothing more once the operation deadline has passed', async () => {
    const send = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw busy();
    });
    let inner: Promise<unknown> = Promise.resolve();
    await withResourceDeadline(
      () => (inner = sendRestApiPatch({ ...world(0).input([NAME, TYPE], true), send })),
      { warnAfterMs: 10, timeoutMs: 20, onTimeout: () => new Error('deadline') }
    ).catch(() => undefined);
    await inner.catch(() => undefined);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends nothing after a sleep that overshot the bound', async () => {
    const w = world(0);
    let clock = 0;
    const send = vi.fn().mockRejectedValue(busy());
    const sleep = async (ms: number): Promise<void> => {
      clock += ms + 100;
      if (clock > ENDPOINT_CHANGE_WAIT_MS) send.mockResolvedValue({});
    };
    await expect(
      sendRestApiPatch({ ...w.input([TYPE], false), send, sleep, now: () => clock })
    ).rejects.toThrow('still applying');
  });

  it('puts back no tags after a Ctrl-C during the split call', async () => {
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    interruptWatchTestSeam.forceQuit = () => undefined;
    try {
      const outer = startInterruptWatch('test');
      const send = vi
        .fn()
        .mockRejectedValueOnce(busy())
        .mockImplementation(async () => process.emit('SIGINT'));
      const restoreRest = vi.fn(async () => {});
      await expect(
        sendRestApiPatch({ ...world(0).input([NAME, TYPE], true), send, restoreRest })
      ).rejects.toBeInstanceOf(InterruptedWaitError);
      expect(restoreRest).not.toHaveBeenCalled();
      outer.dispose();
    } finally {
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      delete interruptWatchTestSeam.forceQuit;
    }
  });

  it('sends nothing once the operation deadline passed during a wait', async () => {
    const send = vi.fn().mockRejectedValue(busy());
    const sleep = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));
    let inner: Promise<unknown> = Promise.resolve();
    await withResourceDeadline(
      () => (inner = sendRestApiPatch({ ...world(0).input([TYPE], false), send, sleep })),
      { warnAfterMs: 10, timeoutMs: 20, onTimeout: () => new Error('deadline') }
    ).catch(() => undefined);
    await inner.catch(() => undefined);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('stops at a Ctrl-C during the refused call, before the other settings', async () => {
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    interruptWatchTestSeam.forceQuit = () => undefined;
    try {
      const outer = startInterruptWatch('test');
      const send = vi.fn(async () => {
        process.emit('SIGINT');
        throw busy();
      });
      await expect(
        sendRestApiPatch({ ...world(0).input([NAME, TYPE], true), send })
      ).rejects.toBeInstanceOf(InterruptedWaitError);
      expect(send).toHaveBeenCalledTimes(1);
      outer.dispose();
    } finally {
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      delete interruptWatchTestSeam.forceQuit;
    }
  });

  // The property twin of the invariants in specs/tla/endpoint-change.
  it('restores the other settings in a rollback, and sends a deploy whole or not at all', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 2 * ENDPOINT_CHANGE_WAIT_MS }),
        fc.boolean(),
        async (freeAt, restoring) => {
          const w = world(freeAt);
          const failed = await sendRestApiPatch(w.input([NAME, TYPE], restoring)).then(
            () => false,
            () => true
          );
          if (restoring) expect(w.applied.has(NAME.path!)).toBe(true);
          else expect(w.applied.has(NAME.path!)).toBe(w.applied.has(TYPE.path!));
          expect(w.applied.has(TYPE.path!)).toBe(!failed);
          if (freeAt <= ENDPOINT_CHANGE_WAIT_MS) expect(failed).toBe(false);
        }
      ),
      { numRuns: 200 }
    );
  });

  it('passes any other refusal on at once', async () => {
    const send = vi.fn().mockRejectedValue(new Error('Invalid patch path'));
    await expect(
      sendRestApiPatch({ ...world(0).input([NAME, TYPE], true), send })
    ).rejects.toThrow('Invalid patch path');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('recognizes the address type wording', async () => {
    const send = vi.fn().mockRejectedValueOnce(busy('ipAddressType')).mockResolvedValue({});
    await sendRestApiPatch({ ...world(0).input([TYPE], false), send });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('stops at Ctrl-C, without another call', async () => {
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    interruptWatchTestSeam.forceQuit = () => undefined;
    try {
      const w = world(Number.POSITIVE_INFINITY);
      const sleep = (): Promise<void> => {
        process.emit('SIGINT');
        return Promise.resolve();
      };
      const run = sendRestApiPatch({ ...w.input([NAME, TYPE], false), sleep });
      await expect(run).rejects.toBeInstanceOf(InterruptedWaitError);
      expect(w.sent).toHaveLength(1);
    } finally {
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      delete interruptWatchTestSeam.forceQuit;
    }
  });
});
