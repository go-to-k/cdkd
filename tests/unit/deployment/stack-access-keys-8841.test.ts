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
  ACCESS_KEY_HELD_SKIP_REASON,
  ACCESS_KEY_REFUSED_SKIP_REASON,
  accessKeyDeleteRefusal,
  noteAccessKeyLetGo,
  noteHeldAccessKey,
  noteJournaledAccessKeyCreates,
  noteOwnAccessKey,
  recordStackAccessKeys,
  userAccessKeysRefusal,
  stackRecordsAccessKey,
  strippableAccessKey,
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
  it('own: current and superseded keys; kept ones only on an explicit destroy; none without a scope', async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(true);
      expect(strippableAccessKey('AKIAOLDEXAMPLE')).toBe(true);
      expect(strippableAccessKey('AKIAHELDEXAMPLE')).toBe(false);
      expect(strippableAccessKey('AKIAFOREIGNEXAMPLE')).toBe(false);
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')?.message).toContain(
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
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')).toBeUndefined();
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
    ['a kept key', 'AKIAHELDEXAMPLE', HELD],
    ["another stack's or an out-of-band key", 'AKIAFOREIGNEXAMPLE', REFUSED],
  ])('%s refuses the delete before any strip', async (_l, id, skipped) => {
    const calls = iam([{ ids: ['AKIAOWNEXAMPLE', id] }]);
    expect(await deleteUser()).toEqual(skipped);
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
    expect(await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User')).toEqual(REFUSED);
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
    expect(await deleteUser()).toEqual(HELD);
    expect(calls.some((c) => c.startsWith('DeleteAccessKey') || c.startsWith('Remove') || c.startsWith('Detach'))).toBe(false);
    calls = iam([{ ids: ['AKIAOWNEXAMPLE'], truncated: true }]);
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
      const name = command.constructor.name;
      calls.push(name);
      if (command instanceof GetUserCommand) return { User: { UserName: 'Owner', UserId: 'AIDA1' } };
      if (command instanceof ListAccessKeysCommand) {
        if (page++ === 0) {
          return { AccessKeyMetadata: [{ AccessKeyId: 'AKIAOWNEXAMPLE' }], IsTruncated: true, Marker: 'm' };
        }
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
    // Deploy and destroy must not read the failure as an already-deleted user.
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
      expect(await new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).toEqual(REFUSED);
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
    expect(result).toEqual(HELD);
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

describe('ownership is not permission', () => {
  const retained = (policy: Record<string, string>) =>
    ({
      resources: {
        Key: { ...key('AKIARETAINEXAMPLE'), ...policy },
        User: { physicalId: 'Owner', resourceType: 'AWS::IAM::User', properties: {} },
      },
    }) as unknown as StackState;

  it('a Retain key is kept even by the explicit destroy; RetainExceptOnCreate only once created', async () => {
    for (const explicitDestroy of [false, true]) {
      await withStackAccessKeys(explicitDestroy, async () => {
        recordStackAccessKeys(retained({ deletionPolicy: 'Retain' }));
        expect(strippableAccessKey('AKIARETAINEXAMPLE')).toBe(false);
        expect(accessKeyDeleteRefusal('AKIARETAINEXAMPLE', 'Owner')?.reason).toBe(
          ACCESS_KEY_REFUSED_SKIP_REASON
        );
      });
    }
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(retained({ deletionPolicy: 'RetainExceptOnCreate' }));
      expect(strippableAccessKey('AKIARETAINEXAMPLE')).toBe(false);
      noteOwnAccessKey('AKIARETAINEXAMPLE');
      expect(strippableAccessKey('AKIARETAINEXAMPLE')).toBe(true);
    });
  });

  it("a current record's UpdateReplacePolicy does not keep it; an old copy's does", async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(retained({ updateReplacePolicy: 'Retain' }));
      expect(strippableAccessKey('AKIARETAINEXAMPLE')).toBe(true);
    });
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys({
        resources: {},
        supersededResources: [
          { logicalId: 'Key', supersededAt: 1, state: { ...key('AKIARETAINEXAMPLE'), updateReplacePolicy: 'Retain' } },
        ],
      } as unknown as StackState);
      expect(strippableAccessKey('AKIARETAINEXAMPLE')).toBe(false);
    });
  });

  it('a key the run let go is revoked at once, its record still loaded', async () => {
    await withStackAccessKeys(true, async () => {
      recordStackAccessKeys(STATE);
      noteAccessKeyLetGo('AWS::IAM::User', 'AKIAOWNEXAMPLE');
      expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(true);
      noteAccessKeyLetGo('AWS::IAM::AccessKey', 'AKIAOWNEXAMPLE');
      expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(false);
    });
  });

  it('a record dropped since the scope began counts as gone (the state is read at the delete)', async () => {
    const state = structuredClone(STATE) as unknown as { resources: Record<string, unknown> };
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(state as unknown as StackState);
      expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(true);
      delete state.resources['Key'];
      expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(false);
    });
  });

  it('a user refusal is the intended hold only when every blocking key is held', async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      expect(userAccessKeysRefusal('Owner', ['AKIAHELDEXAMPLE'])?.reason).toBe(ACCESS_KEY_HELD_SKIP_REASON);
      expect(userAccessKeysRefusal('Owner', ['AKIAHELDEXAMPLE', 'AKIAFOREIGNEXAMPLE'])?.reason).toBe(
        ACCESS_KEY_REFUSED_SKIP_REASON
      );
      expect(userAccessKeysRefusal('Owner', ['AKIAOWNEXAMPLE'])).toBeUndefined();
    });
  });

  it("a hold on another stack's key never grants it, even to an explicit destroy", async () => {
    await withStackAccessKeys(true, async () => {
      recordStackAccessKeys(STATE);
      noteHeldAccessKey('AKIAFOREIGNEXAMPLE');
      expect(strippableAccessKey('AKIAFOREIGNEXAMPLE')).toBe(false);
    });
  });

  it('a current key follows DeletionPolicy, an old copy UpdateReplacePolicy alone', async () => {
    const policies = (deletionPolicy?: string, updateReplacePolicy?: string) => ({
      ...key('AKIAOLDEXAMPLE'),
      ...(deletionPolicy !== undefined && { deletionPolicy }),
      ...(updateReplacePolicy !== undefined && { updateReplacePolicy }),
    });
    const cases: [ReturnType<typeof policies>, boolean, boolean][] = [
      // record, strippable while current, strippable once a later source moved the id on
      [policies('Retain', 'Delete'), false, true],
      [policies('Delete', 'Retain'), true, false],
      [policies('RetainExceptOnCreate'), false, true],
      [policies(undefined, 'RetainExceptOnCreate'), true, false],
      [policies(), true, true],
    ];
    for (const [record, current, moved] of cases) {
      await withStackAccessKeys(false, async () => {
        recordStackAccessKeys({ resources: { Key: record } } as unknown as StackState);
        expect(strippableAccessKey('AKIAOLDEXAMPLE'), JSON.stringify(record)).toBe(current);
        recordStackAccessKeys({ resources: { Key: key('AKIANEWEXAMPLE') } } as unknown as StackState);
        expect(strippableAccessKey('AKIAOLDEXAMPLE'), JSON.stringify(record)).toBe(moved);
        expect(strippableAccessKey('AKIANEWEXAMPLE')).toBe(true);
      });
    }
  });

  it("a superseded row follows its UpdateReplacePolicy, never its record's DeletionPolicy", async () => {
    const row = (extra: Record<string, unknown>, state: Record<string, unknown> = {}) =>
      ({
        resources: {},
        supersededResources: [{ logicalId: 'Key', supersededAt: 1, state: { ...key('AKIAOLDEXAMPLE'), ...state }, ...extra }],
      }) as unknown as StackState;
    for (const [state, strippable] of [
      [row({}, { deletionPolicy: 'Retain' }), true],
      [row({ updateReplacePolicy: 'Retain' }), false],
      [row({}, { updateReplacePolicy: 'Retain' }), false],
      [row({ updateReplacePolicy: 'Delete' }, { updateReplacePolicy: 'Retain' }), true],
    ] as const) {
      await withStackAccessKeys(false, async () => {
        recordStackAccessKeys(state);
        expect(strippableAccessKey('AKIAOLDEXAMPLE'), JSON.stringify(state)).toBe(strippable);
      });
    }
  });

  it('RetainExceptOnCreate deletes a current key only this attempt created', async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys({
        resources: { Key: { ...key('AKIAOWNEXAMPLE'), deletionPolicy: 'RetainExceptOnCreate' } },
      } as unknown as StackState);
      expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(false);
      noteJournaledAccessKeyCreates([
        { changeType: 'UPDATE', resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAOWNEXAMPLE' },
        { changeType: 'CREATE', resourceType: 'AWS::IAM::User', physicalId: 'AKIAOWNEXAMPLE' },
      ]);
      expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(false);
      noteJournaledAccessKeyCreates([
        { changeType: 'CREATE', resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAOWNEXAMPLE' },
      ]);
      expect(strippableAccessKey('AKIAOWNEXAMPLE')).toBe(true);
    });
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
