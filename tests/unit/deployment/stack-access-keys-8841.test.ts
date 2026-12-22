/**
 * go-to-k/cdkd#8841, #8902: an IAM user delete strips only the access keys the operating stack
 * records as its own (kept ones too only on its explicit destroy), from one full listing, and
 * refuses any other key before any strip, like CloudFormation's DeleteConflict.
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
  ACCESS_KEY_SKIP_REASON,
  heldAccessKeyRefusal,
  noteHeldAccessKey,
  noteOwnAccessKey,
  recordStackAccessKeys,
  stackRecordsAccessKey,
  strippableAccessKey,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { StackState } from '../../../src/types/state.js';

const SKIPPED = { outcome: 'skipped', reason: ACCESS_KEY_SKIP_REASON };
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
  it('own: current and superseded keys; kept ones only on an explicit destroy; none without a scope', async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(true);
      expect(strippableAccessKey('AKIAOLDEXAMPLE')).toBe(true);
      expect(strippableAccessKey('AKIAHELDEXAMPLE')).toBe(false);
      expect(strippableAccessKey('AKIAFOREIGNEXAMPLE')).toBe(false);
      expect(heldAccessKeyRefusal('AKIAHELDEXAMPLE', 'Owner')).toContain(
        'aws iam delete-access-key --user-name Owner --access-key-id AKIAHELDEXAMPLE'
      );
      noteOwnAccessKey('AKIANEWEXAMPLE');
      expect(strippableAccessKey('AKIANEWEXAMPLE')).toBe(true);
      noteHeldAccessKey('AKIANEWEXAMPLE');
      expect(strippableAccessKey('AKIANEWEXAMPLE')).toBe(false);
    });
    await withStackAccessKeys(true, async () => {
      recordStackAccessKeys(STATE);
      expect(strippableAccessKey('AKIAHELDEXAMPLE')).toBe(true);
      expect(heldAccessKeyRefusal('AKIAHELDEXAMPLE', 'Owner')).toBeUndefined();
    });
    expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(false);
    expect(stackRecordsAccessKey('AKIAOWNEXAMPLE')).toBe(false);
  });

  it('a nested scope sees only its own stack', async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      await withStackAccessKeys(false, async () => {
        expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(false);
      });
    });
  });
});

describe('the IAM user delete (SDK)', () => {
  it("strips the stack's own keys and deletes the user, as before", async () => {
    const calls = iam([{ ids: ['AKIAOWNEXAMPLE', 'AKIAOLDEXAMPLE'] }]);
    expect(await deleteUser()).toBeUndefined();
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAOWNEXAMPLE');
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAOLDEXAMPLE');
    expect(calls).toContain('DeleteUserCommand');
    expect(calls.filter((c) => c === 'ListAccessKeysCommand')).toHaveLength(1);
  });

  it.each([
    ['a kept key', 'AKIAHELDEXAMPLE'],
    ["another stack's or an out-of-band key", 'AKIAFOREIGNEXAMPLE'],
  ])('%s refuses the delete before any strip', async (_l, id) => {
    const calls = iam([{ ids: ['AKIAOWNEXAMPLE', id] }]);
    expect(await deleteUser()).toEqual(SKIPPED);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
  });

  it('the strip loop itself refuses an id the stack does not own, before its delete', async () => {
    const calls = iam([]);
    const provider = new IAMUserGroupProvider();
    const log = { value: (v: string) => v, debug: () => undefined, warn: () => undefined };
    await expect(
      withStackAccessKeys(false, () => {
        recordStackAccessKeys(STATE);
        return provider.deleteAllAccessKeys('Owner', ['AKIAOWNEXAMPLE', 'AKIAFOREIGNEXAMPLE'], log as never);
      })
    ).rejects.toThrow(/AKIAFOREIGNEXAMPLE/);
    expect(calls).toEqual(['DeleteAccessKeyCommand:AKIAOWNEXAMPLE']);
  });

  it('with no scope every key refuses', async () => {
    const calls = iam([{ ids: ['AKIAOWNEXAMPLE'] }]);
    expect(await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User')).toEqual(SKIPPED);
    expect(calls).not.toContain('DeleteUserCommand');
  });

  it("the stack's explicit destroy strips its kept key", async () => {
    const calls = iam([{ ids: ['AKIAHELDEXAMPLE'] }]);
    expect(await deleteUser(true)).toBeUndefined();
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAHELDEXAMPLE');
  });

  // Codex M32: the check and the strip read one full listing.
  it('a key on a later page refuses; a truncated page with no marker or a failed listing refuses before any strip', async () => {
    let calls = iam([{ ids: ['AKIAOWNEXAMPLE'], truncated: true, marker: 'm' }, { ids: ['AKIAHELDEXAMPLE'] }]);
    expect(await deleteUser()).toEqual(SKIPPED);
    expect(calls.some((c) => c.startsWith('DeleteAccessKey') || c.startsWith('Remove') || c.startsWith('Detach'))).toBe(false);
    calls = iam([{ ids: ['AKIAOWNEXAMPLE'], truncated: true }]);
    await expect(deleteUser()).rejects.toThrow(/truncated/);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
    calls = iam(new Error('AccessDenied'));
    await expect(deleteUser()).rejects.toThrow();
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
  });

  it('a user IAM reports gone between the reads strips nothing', async () => {
    const calls = iam(new NoSuchEntityException({ message: 'gone', $metadata: {} }));
    await deleteUser().catch(() => undefined);
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
  });
});

describe('the IAM user delete on the Cloud Control route', () => {
  it('goes to the SDK delete, which strips own keys and refuses a foreign one', async () => {
    let calls = iam([{ ids: ['AKIAOWNEXAMPLE'] }]);
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      expect(await new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).toBeUndefined();
    });
    expect(calls).toContain('DeleteUserCommand');
    calls = iam([{ ids: ['AKIAFOREIGNEXAMPLE'] }]);
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      expect(await new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).toEqual(SKIPPED);
    });
    expect(calls).not.toContain('DeleteUserCommand');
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
    expect(result).toEqual(SKIPPED);
    expect(sends.iam).not.toHaveBeenCalledWith(expect.any(DeleteAccessKeyCommand));
    expect(sends.cc).not.toHaveBeenCalled();
  });

  it('the explicit destroy deletes it', async () => {
    const calls = iam([]);
    await withStackAccessKeys(true, () => {
      recordStackAccessKeys(STATE);
      return new IAMAccessKeyProvider().delete('Key', 'AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey', {
        UserName: 'Owner',
      });
    });
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAHELDEXAMPLE');
  });
});
