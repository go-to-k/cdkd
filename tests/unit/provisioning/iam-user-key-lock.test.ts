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
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { DeleteResourceCommand, GetResourceRequestStatusCommand } from '@aws-sdk/client-cloudcontrol';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

const providerClasses = await loadProviderClasses();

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

  it('a delete failing otherwise leaves key creates alone', async () => {
    const cc = new CloudControlProvider();
    vi.spyOn(cc, 'deleteInIdLogScope').mockRejectedValue(new Error('AccessDenied'));
    await expect(cc.delete('User', 'denied-user', 'AWS::IAM::User', {})).rejects.toThrow('AccessDenied');
    expect(userDeleteUnsettled('denied-user')).toBe(false);
  });
});

describe('a Cloud Control user delete through its real polling path', () => {
  const ccSend = vi.fn();
  const ccWithClient = (): CloudControlProvider => {
    const cc = new CloudControlProvider();
    cc.cloudControlClient = {
      send: ccSend,
      config: { region: () => Promise.resolve('us-east-1') },
    } as unknown as CloudControlProvider['cloudControlClient'];
    return cc;
  };
  const answer = (onDelete: () => unknown, onStatus: () => unknown) =>
    ccSend.mockImplementation((cmd: unknown) =>
      cmd instanceof DeleteResourceCommand
        ? onDelete()
        : cmd instanceof GetResourceRequestStatusCommand
          ? onStatus()
          : Promise.resolve({})
    );
  const accepted = () => Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
  const status = (event: object) => () => Promise.resolve({ ProgressEvent: event });
  const deleteUnder = (user: string, timeoutMs = 60_000) =>
    withResourceDeadline(() => ccWithClient().delete('User', user, 'AWS::IAM::User', {}), {
      warnAfterMs: timeoutMs - 1,
      timeoutMs,
      onTimeout: () => new Error('resource timeout'),
    });

  beforeEach(() => {
    mockSend.mockReset();
    ccSend.mockReset();
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof ListAccessKeysCommand
        ? Promise.resolve({ AccessKeyMetadata: [], IsTruncated: false })
        : Promise.resolve({})
    );
  });

  it('refuses a later key create when --resource-timeout expires while the delete is IN_PROGRESS', async () => {
    answer(accepted, status({ OperationStatus: 'IN_PROGRESS' }));
    await expect(deleteUnder('Deadline-User', 50)).rejects.toThrow();
    expect(ccSend.mock.calls.some(([c]) => c instanceof GetResourceRequestStatusCommand)).toBe(true);
    mockSend.mockResolvedValue({});
    // The create queues on the user's lock, which the abandoned poll holds until it notes the delete.
    await expect(
      withStackAccessKeys(false, () =>
        new IAMAccessKeyProvider().create('Key', 'AWS::IAM::AccessKey', { UserName: 'DEADLINE-user' })
      )
    ).rejects.toThrow(/^Not creating IAM access key Key: .*could not confirm the delete ended/);
    expect(userDeleteUnsettled('deadline-user')).toBe(true);
    expect(mockSend.mock.calls.some(([c]) => c instanceof CreateAccessKeyCommand)).toBe(false);
  });

  it.each([
    ['a DeleteResource response without a request token', 'no-token-user', () => Promise.resolve({}), status({})],
    [
      'a lost DeleteResource response',
      'lost-response-user',
      () => Promise.reject(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' })),
      status({}),
    ],
    ['a status read without a ProgressEvent', 'no-event-user', accepted, () => Promise.resolve({})],
    [
      'a refusal of an SDK retry, after an attempt whose answer was lost',
      'retried-refusal-user',
      () =>
        Promise.reject(
          Object.assign(new Error('Rate exceeded'), {
            name: 'ThrottlingException',
            $metadata: { httpStatusCode: 400, attempts: 2 },
          })
        ),
      status({}),
    ],
    [
      'a refusal that does not say how many attempts it took',
      'uncounted-refusal-user',
      () =>
        Promise.reject(
          Object.assign(new Error('denied'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 400 } })
        ),
      status({}),
    ],
    [
      'a conflict naming another delete still running',
      'conflict-user',
      accepted,
      status({ OperationStatus: 'FAILED', ErrorCode: 'ResourceConflict', StatusMessage: 'busy' }),
    ],
  ])('notes the delete unsettled on %s', async (_what, user, onDelete, onStatus) => {
    answer(onDelete, onStatus);
    await expect(deleteUnder(user)).rejects.toThrow();
    expect(userDeleteUnsettled(user)).toBe(true);
  });

  it.each([
    ['SUCCESS', 'settled-user', accepted, status({ OperationStatus: 'SUCCESS' }), false],
    [
      'a terminal FAILED',
      'failed-user',
      accepted,
      status({ OperationStatus: 'FAILED', ErrorCode: 'InvalidRequest', StatusMessage: 'bad' }),
      true,
    ],
    [
      'a DeleteResource call Cloud Control refused',
      'refused-user',
      () =>
        Promise.reject(
          Object.assign(new Error('denied'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 400, attempts: 1 },
          })
        ),
      status({}),
      true,
    ],
  ])('leaves key creates alone after %s', async (_what, user, onDelete, onStatus, throws) => {
    answer(onDelete, onStatus);
    const run = deleteUnder(user);
    await (throws ? expect(run).rejects.toThrow() : expect(run).resolves.toBeUndefined());
    expect(userDeleteUnsettled(user)).toBe(false);
  });

  it('never hands a user with a run-created key to Cloud Control when its listing answers NoSuchEntity', async () => {
    noteCreatedAccessKey(keyId(11), 'nosuch-user');
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof ListAccessKeysCommand
        ? Promise.reject(new NoSuchEntityException({ message: 'gone', $metadata: {} }))
        : cmd instanceof GetUserCommand
          ? Promise.resolve({ User: { UserName: 'nosuch-user', UserId: 'AIDAEXAMPLEUSERID' } })
          : Promise.resolve({})
    );
    answer(accepted, status({ OperationStatus: 'SUCCESS' }));
    // Skipped, so the engine keeps the user's record: the user may still exist.
    expect(await withStackAccessKeys(false, () => deleteUnder('nosuch-user'))).toMatchObject({
      outcome: 'skipped',
    });
    expect(ccSend.mock.calls.some(([c]) => c instanceof DeleteResourceCommand)).toBe(false);
    expect(mockSend.mock.calls.some(([c]) => c instanceof DeleteUserCommand)).toBe(false);
    forgetCreatedAccessKey(keyId(11));
  });

  it('the SDK user delete keeps the record when the listing answers NoSuchEntity over a run-created key', async () => {
    noteCreatedAccessKey(keyId(12), 'sdk-nosuch-user');
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof ListAccessKeysCommand
        ? Promise.reject(new NoSuchEntityException({ message: 'gone', $metadata: {} }))
        : cmd instanceof GetUserCommand
          ? Promise.resolve({ User: { UserName: 'sdk-nosuch-user', UserId: 'AIDAEXAMPLEUSERID' } })
          : Promise.resolve({})
    );
    const result = await withStackAccessKeys(false, () =>
      new IAMUserGroupProvider().delete('User', 'sdk-nosuch-user', 'AWS::IAM::User', {})
    );
    expect(result).toMatchObject({ outcome: 'skipped' });
    expect(mockSend.mock.calls.some(([c]) => c instanceof DeleteUserCommand)).toBe(false);
    forgetCreatedAccessKey(keyId(12));
    // With no run-created key the same listing still reads as a user already gone.
    mockSend.mockClear();
    expect(
      await withStackAccessKeys(false, () =>
        new IAMUserGroupProvider().delete('User', 'sdk-nosuch-user', 'AWS::IAM::User', {})
      )
    ).toBeUndefined();
  });
});

describe('a user delete whose first GetUser answers NoSuchEntity over a run-created key', () => {
  const gone = () => Promise.reject(new NoSuchEntityException({ message: 'gone', $metadata: {} }));
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof GetUserCommand || cmd instanceof ListAccessKeysCommand ? gone() : Promise.resolve({})
    );
  });

  it('the SDK user delete keeps the record, and reads as gone with no run-created key', async () => {
    const del = () =>
      withStackAccessKeys(false, () =>
        new IAMUserGroupProvider().delete('User', 'getuser-gone', 'AWS::IAM::User', {})
      );
    noteCreatedAccessKey(keyId(21), 'getuser-gone');
    expect(await del()).toMatchObject({ outcome: 'skipped' });
    expect(mockSend.mock.calls.some(([c]) => c instanceof DeleteUserCommand)).toBe(false);
    forgetCreatedAccessKey(keyId(21));
    expect(await del()).toBeUndefined();
  });

  it('the Cloud Control route keeps the record too', async () => {
    const ccSend = vi.fn((..._args: unknown[]) => Promise.resolve({ ProgressEvent: { RequestToken: 't', OperationStatus: 'SUCCESS' } }));
    const cc = new CloudControlProvider();
    cc.cloudControlClient = {
      send: ccSend,
      config: { region: () => Promise.resolve('us-east-1') },
    } as unknown as CloudControlProvider['cloudControlClient'];
    noteCreatedAccessKey(keyId(22), 'cc-getuser-gone');
    expect(
      await withStackAccessKeys(false, () => cc.delete('User', 'cc-getuser-gone', 'AWS::IAM::User', {}))
    ).toMatchObject({ outcome: 'skipped' });
    expect(ccSend.mock.calls.some(([c]) => c instanceof DeleteResourceCommand)).toBe(false);
    forgetCreatedAccessKey(keyId(22));
  });
});

describe('a Cloud Control user delete routed through the provider registry', () => {
  it('runs under the lock and request tracking, so a timed-out delete refuses a later key create', async () => {
    const registry = new ProviderRegistry();
    registerAllProviders(registry, providerClasses);
    const { provider } = registry.getProviderFor({
      resourceType: 'AWS::IAM::User',
      provisionedBy: 'cc-api',
      previousProperties: {},
      quiet: true,
    });
    expect(provider).toBe(registry.getCloudControlProvider());
    const ccSend = vi.fn((cmd: unknown) =>
      cmd instanceof DeleteResourceCommand
        ? Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } })
        : Promise.resolve({ ProgressEvent: { OperationStatus: 'IN_PROGRESS' } })
    );
    registry.getCloudControlProvider().cloudControlClient = {
      send: ccSend,
      config: { region: () => Promise.resolve('us-east-1') },
    } as unknown as CloudControlProvider['cloudControlClient'];
    mockSend.mockReset();
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof ListAccessKeysCommand
        ? Promise.resolve({ AccessKeyMetadata: [], IsTruncated: false })
        : Promise.resolve({})
    );
    await expect(
      withResourceDeadline(() => provider.delete('User', 'registry-user', 'AWS::IAM::User', {}), {
        warnAfterMs: 49,
        timeoutMs: 50,
        onTimeout: () => new Error('resource timeout'),
      })
    ).rejects.toThrow();
    await vi.waitFor(() => expect(userDeleteUnsettled('registry-user')).toBe(true));
    expect(ccSend.mock.calls.some(([c]) => c instanceof DeleteResourceCommand)).toBe(true);
  });

  it('refuses to send a Cloud Control user delete outside the lock', async () => {
    const ccSend = vi.fn((..._args: unknown[]) => Promise.resolve({ ProgressEvent: { RequestToken: 'tok', OperationStatus: 'SUCCESS' } }));
    const cc = new CloudControlProvider();
    cc.cloudControlClient = {
      send: ccSend,
      config: { region: () => Promise.resolve('us-east-1') },
    } as unknown as CloudControlProvider['cloudControlClient'];
    await expect(
      cc.deleteThroughCloudControl('User', 'untracked-user', 'AWS::IAM::User', undefined, undefined, undefined, undefined, {})
    ).rejects.toThrow(/outside the lock/);
    expect(ccSend).not.toHaveBeenCalled();
    // Other types never needed the lock.
    await cc.deleteThroughCloudControl('Q', 'q', 'AWS::SQS::Queue', undefined, undefined, undefined, undefined, {});
    expect(ccSend.mock.calls.some(([c]) => c instanceof DeleteResourceCommand)).toBe(true);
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
