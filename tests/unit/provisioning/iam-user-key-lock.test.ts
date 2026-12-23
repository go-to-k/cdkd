import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

import { DeleteAccessKeyCommand, NoSuchEntityException } from '@aws-sdk/client-iam';
import {
  createdAccessKeyHere,
  forgetCreatedAccessKey,
  noteCreatedAccessKey,
  withIamUserKeyLock,
} from '../../../src/provisioning/iam-user-key-lock.js';
import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';
import { withStackAccessKeys } from '../../../src/deployment/stack-access-keys.js';

const deleteKey = (id: string) =>
  withStackAccessKeys(false, () =>
    new IAMAccessKeyProvider().delete('Key', id, 'AWS::IAM::AccessKey', { UserName: 'u' })
  );

// Assembled at runtime: a literal 20-character key id trips git-secrets.
const keyId = (n: number): string => `AKIA${String(n).padStart(16, '0')}`;
const tick = () => new Promise<void>((r) => setImmediate(r));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('withIamUserKeyLock', () => {
  it('re-enters within one async chain', async () => {
    const result = await withIamUserKeyLock('u-reenter', () =>
      withIamUserKeyLock('U-REENTER', async () => 'inner')
    );
    expect(result).toBe('inner');
  });

  it('runs one user name FIFO, whatever its case', async () => {
    const order: string[] = [];
    const gate = deferred();
    const first = withIamUserKeyLock('Fifo-User', async () => {
      order.push('first:start');
      await gate.promise;
      order.push('first:end');
    });
    const second = withIamUserKeyLock('fifo-user', async () => {
      order.push('second');
    });
    const third = withIamUserKeyLock('FIFO-USER', async () => {
      order.push('third');
    });
    await tick();
    expect(order).toEqual(['first:start']);
    gate.resolve();
    await Promise.all([first, second, third]);
    expect(order).toEqual(['first:start', 'first:end', 'second', 'third']);
  });

  it('releases the next waiter when fn throws', async () => {
    const failed = withIamUserKeyLock('throws', async () => {
      throw new Error('boom');
    });
    const next = withIamUserKeyLock('throws', async () => 'ran');
    await expect(failed).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ran');
  });

  it('frees the queue entry once nothing waits, so a later call runs at once', async () => {
    await withIamUserKeyLock('cleanup', async () => undefined);
    let ran = false;
    const later = withIamUserKeyLock('cleanup', async () => {
      ran = true;
    });
    await tick();
    expect(ran).toBe(true);
    await later;
  });

  it('runs two different user names concurrently', async () => {
    const gate = deferred();
    const order: string[] = [];
    const a = withIamUserKeyLock('user-a', async () => {
      order.push('a:start');
      await gate.promise;
      order.push('a:end');
    });
    const b = withIamUserKeyLock('user-b', async () => {
      order.push('b');
    });
    await b;
    expect(order).toEqual(['a:start', 'b']);
    gate.resolve();
    await a;
  });
});

describe('a run-created access key', () => {
  beforeEach(() => mockSend.mockReset());

  it('stops counting as recorded once forgotten', () => {
    noteCreatedAccessKey(keyId(1));
    expect(createdAccessKeyHere(keyId(1))).toBe(true);
    forgetCreatedAccessKey(keyId(1));
    expect(createdAccessKeyHere(keyId(1))).toBe(false);
  });

  it.each([
    ['deleted', () => Promise.resolve({})],
    [
      'already gone',
      () => Promise.reject(new NoSuchEntityException({ message: 'gone', $metadata: {} })),
    ],
  ])('is forgotten when its delete finds it %s', async (_l, answer) => {
    const id = keyId(_l === 'deleted' ? 2 : 3);
    noteCreatedAccessKey(id);
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof DeleteAccessKeyCommand ? answer() : Promise.resolve({})
    );
    expect(await deleteKey(id)).toBeUndefined();
    expect(createdAccessKeyHere(id)).toBe(false);
  });

  it('stays recorded when its delete fails', async () => {
    const id = keyId(4);
    noteCreatedAccessKey(id);
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof DeleteAccessKeyCommand
        ? Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDenied' }))
        : Promise.resolve({})
    );
    await expect(deleteKey(id)).rejects.toThrow();
    expect(createdAccessKeyHere(id)).toBe(true);
  });
});
