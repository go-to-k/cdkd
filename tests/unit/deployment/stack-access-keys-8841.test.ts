/**
 * go-to-k/cdkd#8841, #8902: an IAM user delete never deletes an access key. Any key on one full
 * listing refuses it before any strip, like CloudFormation's DeleteConflict; a key the stack keeps
 * for readers is deleted only by its own delete under the stack's explicit destroy.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DeleteAccessKeyCommand,
  GetUserCommand,
  ListAccessKeysCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';

const sends = vi.hoisted(() => ({ iam: vi.fn(), cc: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: sends.iam, config: { region: () => Promise.resolve('us-east-1') } },
    cloudControl: { send: sends.cc, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

import {
  ACCESS_KEY_HELD_SKIP_REASON,
  ACCESS_KEY_REFUSED_SKIP_REASON,
  accessKeyDeleteRefusal,
  noteHeldAccessKey,
  recordStackAccessKeys,
  userAccessKeysRefusal,
  stackRecordsAccessKey,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import { isAlreadyDeletedFailure } from '../../../src/deployment/already-deleted.js';
import { describeAwsFailure } from '../../../src/utils/aws-failure-text.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { StackState } from '../../../src/types/state.js';

const HELD = { outcome: 'skipped', reason: ACCESS_KEY_HELD_SKIP_REASON };
const REFUSED = { outcome: 'skipped', reason: ACCESS_KEY_REFUSED_SKIP_REASON };
const key = (id: string) => ({ physicalId: id, resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'Owner' } });
const STATE = {
  resources: { Key: key('AKIAOWNEXAMPLE'), User: { physicalId: 'Owner', resourceType: 'AWS::IAM::User', properties: {} } },
  supersededResources: [
    { logicalId: 'Key', supersededAt: 1, state: key('AKIAOLDEXAMPLE') },
    { logicalId: 'Key', supersededAt: 2, state: key('AKIAHELDEXAMPLE'), heldForCredentialReaders: { holders: [] } },
  ],
} as unknown as StackState;

/** IAM with `pages` of key listings for user Owner; records every call. */
function iam(pages: Array<{ ids: string[]; truncated?: boolean; marker?: string }> | Error): string[] {
  const calls: string[] = [];
  let page = 0;
  sends.iam.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
    const name = command.constructor.name;
    calls.push(name === 'DeleteAccessKeyCommand' ? `${name}:${String(command.input?.['AccessKeyId'])}` : name);
    if (command instanceof GetUserCommand) return { User: { UserName: 'Owner', UserId: 'AIDA1' } };
    if (command instanceof ListAccessKeysCommand) {
      if (pages instanceof Error) throw pages;
      const p = pages[page++]!;
      return {
        AccessKeyMetadata: p.ids.map((id) => ({ AccessKeyId: id })),
        IsTruncated: p.truncated === true,
        ...(p.marker !== undefined && { Marker: p.marker }),
      };
    }
    if (name.startsWith('List')) return {};
    return {};
  });
  return calls;
}

const deleteUser = (explicitDestroy = false, state: StackState | undefined = STATE) =>
  withStackAccessKeys(explicitDestroy, () => {
    recordStackAccessKeys(state);
    return new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User');
  });

beforeEach(() => {
  sends.cc.mockRejectedValue(new Error('no Cloud Control call expected'));
});

describe('the stack scope', () => {
  it('holds a held row or a noted key; records any key; none without a scope', async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      expect(accessKeyDeleteRefusal('AKIAOWNEXAMPLE', 'Owner')).toBeUndefined();
      expect(accessKeyDeleteRefusal('AKIAOLDEXAMPLE', 'Owner')).toBeUndefined();
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')?.reason).toBe(ACCESS_KEY_HELD_SKIP_REASON);
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')?.message).toContain(
        'aws iam delete-access-key --user-name Owner --access-key-id AKIAHELDEXAMPLE'
      );
      expect(stackRecordsAccessKey('AKIAOLDEXAMPLE')).toBe(true);
      expect(stackRecordsAccessKey('AKIAFOREIGNEXAMPLE')).toBe(false);
      noteHeldAccessKey('AKIANEWEXAMPLE');
      expect(accessKeyDeleteRefusal('AKIANEWEXAMPLE', 'Owner')?.reason).toBe(ACCESS_KEY_HELD_SKIP_REASON);
    });
    await withStackAccessKeys(true, async () => {
      recordStackAccessKeys(STATE);
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')).toBeUndefined();
    });
    expect(accessKeyDeleteRefusal('AKIAOWNEXAMPLE', 'Owner')?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
    expect(stackRecordsAccessKey('AKIAOWNEXAMPLE')).toBe(false);
  });

  it('a nested scope sees only its own stack', async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      await withStackAccessKeys(false, async () => {
        expect(stackRecordsAccessKey('AKIAOWNEXAMPLE')).toBe(false);
        expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')).toBeUndefined();
      });
    });
  });

  it('a record dropped since the scope began is read live', async () => {
    const state = structuredClone(STATE) as unknown as { supersededResources: unknown[] };
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(state as unknown as StackState);
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')).toBeDefined();
      state.supersededResources.pop();
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')).toBeUndefined();
    });
  });

  it('a user refusal is the intended hold only when every key is held', async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      expect(userAccessKeysRefusal('Owner', [])).toBeUndefined();
      expect(userAccessKeysRefusal('Owner', ['AKIAHELDEXAMPLE'])?.reason).toBe(ACCESS_KEY_HELD_SKIP_REASON);
      for (const ids of [['AKIAOWNEXAMPLE'], ['AKIAHELDEXAMPLE', 'AKIAFOREIGNEXAMPLE']]) {
        expect(userAccessKeysRefusal('Owner', ids)?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
      }
      const message = userAccessKeysRefusal('Owner', ['AKIAOWNEXAMPLE', 'AKIAHELDEXAMPLE'])?.message;
      expect(message).toContain('DeleteConflict');
      expect(message).toContain('aws iam delete-access-key --user-name Owner --access-key-id AKIAOWNEXAMPLE');
      expect(message).toContain('aws iam delete-access-key --user-name Owner --access-key-id AKIAHELDEXAMPLE');
    });
  });
});

describe('the IAM user delete (SDK)', () => {
  it.each([
    ["the stack's own key", 'AKIAOWNEXAMPLE', REFUSED, false],
    ['a kept key', 'AKIAHELDEXAMPLE', HELD, false],
    ["another stack's or an out-of-band key", 'AKIAFOREIGNEXAMPLE', REFUSED, false],
    ["a kept key, on the stack's explicit destroy", 'AKIAHELDEXAMPLE', HELD, true],
  ] as const)('%s refuses the delete before any strip, deleting no key', async (_l, id, skipped, destroy) => {
    const calls = iam([{ ids: [id] }]);
    expect(await deleteUser(destroy)).toEqual(skipped);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
  });

  it('with no key the user goes, after its policies, groups and login profile', async () => {
    const calls = iam([{ ids: [] }]);
    expect(await deleteUser()).toBeUndefined();
    expect(calls.at(-1)).toBe('DeleteUserCommand');
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    expect(calls.indexOf('ListAccessKeysCommand')).toBeLessThan(calls.indexOf('DeleteLoginProfileCommand'));
  });

  it('with no scope a key still refuses, and no key lets the user go', async () => {
    let calls = iam([{ ids: ['AKIAOWNEXAMPLE'] }]);
    expect(await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User')).toEqual(REFUSED);
    expect(calls).not.toContain('DeleteUserCommand');
    calls = iam([{ ids: [] }]);
    expect(await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User')).toBeUndefined();
    expect(calls).toContain('DeleteUserCommand');
  });

  it('a key on a later page refuses; a truncated page with no marker or a failed listing refuses before any strip', async () => {
    let calls = iam([{ ids: [], truncated: true, marker: 'm' }, { ids: ['AKIAHELDEXAMPLE'] }]);
    expect(await deleteUser()).toEqual(HELD);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand', 'ListAccessKeysCommand']);
    calls = iam([{ ids: [], truncated: true }]);
    await expect(deleteUser()).rejects.toThrow(/truncated/);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
    calls = iam(new Error('AccessDenied'));
    await expect(deleteUser()).rejects.toThrow();
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
  });

  it('a NoSuchEntity on a later page aborts before any strip; only a first-page one reads as gone', async () => {
    const calls: string[] = [];
    let page = 0;
    sends.iam.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
      calls.push(command.constructor.name);
      if (command instanceof GetUserCommand) return { User: { UserName: 'Owner', UserId: 'AIDA1' } };
      if (command instanceof ListAccessKeysCommand) {
        if (page++ === 0) return { AccessKeyMetadata: [], IsTruncated: true, Marker: 'm' };
        throw new NoSuchEntityException({ message: 'gone', $metadata: {} });
      }
      return {};
    });
    const error = await deleteUser().then(
      () => undefined,
      (e: unknown) => e
    );
    expect(String(error)).toMatch(/NoSuch/);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand', 'ListAccessKeysCommand']);
    const msg = describeAwsFailure(error).detail;
    expect(msg).toMatch(/NoSuchEntity/);
    expect(isAlreadyDeletedFailure(error, msg)).toBe(false);
  });

  it('a user IAM reports gone between the reads ends the delete as gone, sending nothing more', async () => {
    const calls = iam(new NoSuchEntityException({ message: 'gone', $metadata: {} }));
    await expect(deleteUser()).resolves.toBeUndefined();
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
  });
});

describe('the IAM user delete on the Cloud Control route', () => {
  it('goes to the SDK delete, which refuses any key and deletes a keyless user', async () => {
    let calls = iam([{ ids: ['AKIAOWNEXAMPLE'] }]);
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      expect(await new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).toEqual(REFUSED);
    });
    expect(calls).not.toContain('DeleteUserCommand');
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    calls = iam([{ ids: [] }]);
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      expect(await new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).toBeUndefined();
    });
    expect(calls).toContain('DeleteUserCommand');
    expect(sends.cc).not.toHaveBeenCalled();
  });
});

describe('the access key delete', () => {
  it.each([
    ['SDK', () => new IAMAccessKeyProvider()],
    ['Cloud Control', () => new CloudControlProvider()],
  ])('%s: a kept key is skipped outside the explicit destroy', async (_l, make) => {
    iam([]);
    const result = await withStackAccessKeys(false, () => {
      recordStackAccessKeys(STATE);
      return make().delete('Key', 'AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey', { UserName: 'Owner' });
    });
    expect(result).toEqual(HELD);
    expect(sends.iam).not.toHaveBeenCalledWith(expect.any(DeleteAccessKeyCommand));
    expect(sends.cc).not.toHaveBeenCalled();
  });

  it("the explicit destroy deletes it; any operation deletes a key it does not hold", async () => {
    let calls = iam([]);
    await withStackAccessKeys(true, () => {
      recordStackAccessKeys(STATE);
      return new IAMAccessKeyProvider().delete('Key', 'AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey', {
        UserName: 'Owner',
      });
    });
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAHELDEXAMPLE');
    calls = iam([]);
    await withStackAccessKeys(false, () => {
      recordStackAccessKeys(STATE);
      return new IAMAccessKeyProvider().delete('Key', 'AKIAOWNEXAMPLE', 'AWS::IAM::AccessKey', {
        UserName: 'Owner',
      });
    });
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAOWNEXAMPLE');
  });

  it('an access key delete with no scope refuses, on both routes', async () => {
    const calls = iam([]);
    expect(
      await new IAMAccessKeyProvider().delete('Key', 'AKIAOWNEXAMPLE', 'AWS::IAM::AccessKey', {
        UserName: 'Owner',
      })
    ).toEqual(REFUSED);
    expect(
      await new CloudControlProvider().delete('Key', 'AKIAOWNEXAMPLE', 'AWS::IAM::AccessKey', {
        UserName: 'Owner',
      })
    ).toEqual(REFUSED);
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    expect(sends.cc).not.toHaveBeenCalled();
  });
});
