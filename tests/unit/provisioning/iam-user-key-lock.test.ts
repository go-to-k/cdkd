import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudControl: { send: vi.fn(), config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

import {
  CreateAccessKeyCommand,
  DeleteAccessKeyCommand,
  DeleteUserCommand,
  GetUserCommand,
  ListAccessKeysCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import {
  createdAccessKeyHere,
  createdAccessKeysOf,
  forgetCreatedAccessKey,
  noteCreatedAccessKey,
  userDeleteUnsettled,
  withIamUserKeyLock,
} from '../../../src/provisioning/iam-user-key-lock.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CloudControlWaitAbandonedError } from '../../../src/provisioning/cloud-control/shared.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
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
    noteCreatedAccessKey(keyId(1), 'u');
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
    noteCreatedAccessKey(id, 'u');
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof DeleteAccessKeyCommand ? answer() : Promise.resolve({})
    );
    expect(await deleteKey(id)).toBeUndefined();
    expect(createdAccessKeyHere(id)).toBe(false);
  });

  it('stays recorded when its delete fails', async () => {
    const id = keyId(4);
    noteCreatedAccessKey(id, 'u');
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof DeleteAccessKeyCommand
        ? Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDenied' }))
        : Promise.resolve({})
    );
    await expect(deleteKey(id)).rejects.toThrow();
    expect(createdAccessKeyHere(id)).toBe(true);
  });
});

describe('a key create after a user delete this run could not confirm', () => {
  beforeEach(() => mockSend.mockReset());

  it('refuses without sending CreateAccessKey once a Cloud Control user delete was abandoned', async () => {
    const cc = new CloudControlProvider();
    vi.spyOn(cc, 'deleteInIdLogScope').mockRejectedValue(
      new CloudControlWaitAbandonedError('stopped waiting', 'AWS::IAM::User', 'User', 'tok', 'DELETE', undefined)
    );
    await expect(cc.delete('User', 'Abandoned-User', 'AWS::IAM::User', {})).rejects.toThrow('stopped waiting');
    expect(userDeleteUnsettled('abandoned-user')).toBe(true);
    mockSend.mockResolvedValue({});
    await expect(
      withStackAccessKeys(false, () =>
        new IAMAccessKeyProvider().create('Key', 'AWS::IAM::AccessKey', { UserName: 'ABANDONED-user' })
      )
    ).rejects.toThrow(/^Not creating IAM access key Key: .*stopped waiting before the delete ended/);
    expect(mockSend.mock.calls.some(([c]) => c instanceof CreateAccessKeyCommand)).toBe(false);
  });

  it('a delete failing otherwise leaves key creates alone', async () => {
    const cc = new CloudControlProvider();
    vi.spyOn(cc, 'deleteInIdLogScope').mockRejectedValue(new Error('AccessDenied'));
    await expect(cc.delete('User', 'denied-user', 'AWS::IAM::User', {})).rejects.toThrow('AccessDenied');
    expect(userDeleteUnsettled('denied-user')).toBe(false);
  });
});

describe("a user delete while IAM's listing lags a key this run created", () => {
  beforeEach(() => mockSend.mockReset());

  it('counts the created key though the listing is empty', async () => {
    noteCreatedAccessKey(keyId(9), 'Lagging-User');
    expect(createdAccessKeysOf('lagging-user')).toEqual([keyId(9)]);
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof ListAccessKeysCommand
        ? Promise.resolve({ AccessKeyMetadata: [], IsTruncated: false })
        : Promise.resolve({})
    );
    const users = new IAMUserGroupProvider();
    try {
      expect(await users.mayHoldAccessKeys('lagging-user')).toBe(true);
    } finally {
      users.forgetKeyListing('lagging-user');
    }
    forgetCreatedAccessKey(keyId(9));
    expect(await users.mayHoldAccessKeys('lagging-user')).toBe(false);
  });

  it('the SDK user delete refuses over the created key though the listing is empty', async () => {
    noteCreatedAccessKey(keyId(10), 'sdk-lagging-user');
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof ListAccessKeysCommand) {
        return Promise.resolve({ AccessKeyMetadata: [], IsTruncated: false });
      }
      if (cmd instanceof GetUserCommand) {
        return Promise.resolve({ User: { UserName: 'sdk-lagging-user', UserId: 'AIDAEXAMPLEUSERID' } });
      }
      return Promise.resolve({});
    });
    const result = await withStackAccessKeys(false, () =>
      new IAMUserGroupProvider().delete('User', 'sdk-lagging-user', 'AWS::IAM::User', {})
    );
    expect(result).toMatchObject({ outcome: 'skipped' });
    expect(mockSend.mock.calls.some(([c]) => c instanceof DeleteUserCommand)).toBe(false);
    forgetCreatedAccessKey(keyId(10));
  });
});
