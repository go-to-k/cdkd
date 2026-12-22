/**
 * go-to-k/cdkd#8841, #8902: an IAM user delete deletes its remaining access keys, as
 * CloudFormation's handler does, except a key a cdkd state in the bucket records (or when the bucket
 * cannot be read): that refuses it before any strip. A key the stack keeps for readers is deleted
 * only by its own delete under the stack's explicit destroy.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DeleteAccessKeyCommand,
  GetAccessKeyLastUsedCommand,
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
  bucketKeyRecords,
  noteHeldAccessKey,
  type KeyRecordsReader,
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
import type { KeyRecordsScan } from '../../../src/deployment/access-key-records.js';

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

const OTHER = { key: 'cdkd/Other/us-east-1/state.json', prefix: 'cdkd', stackName: 'Other', region: 'us-east-1', ownPrefix: true };
/** A bucket where stack Other records `hits`; records each id set it is asked about. */
function bucket(
  hits: Array<{ keyId: string; kind: 'current' | 'replaced' | 'kept' }> = [],
  unreadable?: KeyRecordsScan['unreadable']
): KeyRecordsReader & { asked: string[][] } {
  const asked: string[][] = [];
  const read = async (ids: ReadonlySet<string>): Promise<KeyRecordsScan> => {
    asked.push([...ids]);
    return {
      records: hits
        .filter((h) => ids.has(h.keyId))
        .map((h) => ({ ...h, ref: OTHER, logicalId: 'TheirKey', record: key(h.keyId) })),
      ...(unreadable !== undefined && { unreadable }),
    };
  };
  return Object.assign(read, { asked });
}

const deleteUser = (
  explicitDestroy = false,
  state: StackState | undefined = STATE,
  records: KeyRecordsReader | undefined = bucket()
) =>
  withStackAccessKeys(
    explicitDestroy,
    () => {
      recordStackAccessKeys(state);
      return new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User');
    },
    records
  );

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

  it('a user refusal is the intended hold only when every recorded key is one this stack keeps', async () => {
    await withStackAccessKeys(
      false,
      async () => {
        recordStackAccessKeys(STATE);
        expect(await userAccessKeysRefusal('Owner', [])).toBeUndefined();
        expect(await userAccessKeysRefusal('Owner', ['AKIAOOBEXAMPLE'])).toBeUndefined();
        expect((await userAccessKeysRefusal('Owner', ['AKIAHELDEXAMPLE']))?.reason).toBe(ACCESS_KEY_HELD_SKIP_REASON);
        expect((await userAccessKeysRefusal('Owner', ['AKIAHELDEXAMPLE', 'AKIAOOBEXAMPLE']))?.reason).toBe(
          ACCESS_KEY_HELD_SKIP_REASON
        );
        for (const ids of [['AKIAOWNEXAMPLE'], ['AKIAOLDEXAMPLE'], ['AKIAHELDEXAMPLE', 'AKIAFOREIGNEXAMPLE']]) {
          expect((await userAccessKeysRefusal('Owner', ids))?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
        }
        const message = (await userAccessKeysRefusal('Owner', ['AKIAOWNEXAMPLE', 'AKIAHELDEXAMPLE', 'AKIAOOBEXAMPLE']))
          ?.message;
        expect(message).toContain('AKIAOWNEXAMPLE (this stack records it)');
        expect(message).toContain('AKIAHELDEXAMPLE (this stack keeps it for resources that may still use it)');
        expect(message).toContain("CloudFormation deletes a user's remaining access keys");
        expect(message).toContain('aws iam delete-access-key --user-name Owner --access-key-id AKIAOWNEXAMPLE');
        expect(message).toContain('aws iam delete-access-key --user-name Owner --access-key-id AKIAHELDEXAMPLE');
        expect(message).not.toContain('AKIAOOBEXAMPLE');
      },
      bucket([{ keyId: 'AKIAFOREIGNEXAMPLE', kind: 'current' }])
    );
  });

  it.each([
    ['current', "it is TheirKey of stack Other (us-east-1)"],
    ['kept', "stack Other (us-east-1) keeps it for resources that may still read it"],
    ['replaced', "it is a replaced copy stack Other (us-east-1) deletes at its next deploy"],
  ] as const)("another stack's %s record refuses, naming it", async (kind, why) => {
    const refusal = await withStackAccessKeys(
      false,
      () => userAccessKeysRefusal('Owner', ['AKIAFOREIGNEXAMPLE']),
      bucket([{ keyId: 'AKIAFOREIGNEXAMPLE', kind }])
    );
    expect(refusal?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
    expect(refusal?.message).toContain(`AKIAFOREIGNEXAMPLE (${why})`);
  });

  it('an unreadable bucket, a failed read or no reader refuses an unrecorded key', async () => {
    const stuck = { key: 'other/Broken/us-east-1/state.json', prefix: 'other', stackName: 'Broken', region: 'us-east-1', ownPrefix: false };
    const cases: Array<[KeyRecordsReader | undefined, string]> = [
      [bucket([], { stacks: [stuck], detail: 'AccessDenied' }), 'cdkd state show'],
      [bucket([], { stacks: [], detail: 'AccessDenied' }), 'the state bucket listing'],
      [() => Promise.reject(new Error('throttled')), 'throttled'],
      [undefined, 'cannot tell whether a cdkd state records them'],
    ];
    for (const [reader, needle] of cases) {
      const refusal = await withStackAccessKeys(
        false,
        () => userAccessKeysRefusal('Owner', ['AKIAOOBEXAMPLE']),
        reader
      );
      expect(refusal?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
      expect(refusal?.message).toContain(needle);
      expect(refusal?.message).toContain('aws iam delete-access-key --user-name Owner --access-key-id AKIAOOBEXAMPLE');
    }
    expect((await userAccessKeysRefusal('Owner', ['AKIAOOBEXAMPLE']))?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
  });

  it('a nested scope inherits the reader', async () => {
    const reader = bucket([{ keyId: 'AKIAFOREIGNEXAMPLE', kind: 'current' }]);
    await withStackAccessKeys(
      false,
      async () => {
        await withStackAccessKeys(false, async () => {
          expect((await userAccessKeysRefusal('Owner', ['AKIAFOREIGNEXAMPLE']))?.reason).toBe(
            ACCESS_KEY_REFUSED_SKIP_REASON
          );
        });
      },
      reader
    );
    expect(reader.asked).toEqual([['AKIAFOREIGNEXAMPLE']]);
  });

  it("the bucket reader reads every state at any prefix depth, the operating stack's own included", async () => {
    const backend = {
      config: { prefix: 'cdkd' },
      listRawKeys: async () => ['cdkd/Self/us-east-1/state.json', 'team/dev/Other/us-east-1/state.json'],
      getRawObject: async (k: string) => JSON.stringify(k.startsWith('cdkd/') ? STATE : { resources: { K: key('AKIAFOREIGNEXAMPLE') } }),
    };
    const scan = await bucketKeyRecords(backend)(new Set(['AKIAOWNEXAMPLE', 'AKIAHELDEXAMPLE', 'AKIAFOREIGNEXAMPLE']));
    expect(scan.records.map((r) => [r.keyId, r.kind, r.ref.stackName, r.ref.prefix])).toEqual([
      ['AKIAOWNEXAMPLE', 'current', 'Self', 'cdkd'],
      ['AKIAHELDEXAMPLE', 'kept', 'Self', 'cdkd'],
      ['AKIAFOREIGNEXAMPLE', 'current', 'Other', 'team/dev'],
    ]);
  });
});

describe('the IAM user delete (SDK)', () => {
  it.each([
    ["the stack's own key", 'AKIAOWNEXAMPLE', REFUSED, false, []],
    ["the stack's replaced copy", 'AKIAOLDEXAMPLE', REFUSED, false, []],
    ['a kept key', 'AKIAHELDEXAMPLE', HELD, false, []],
    ["a kept key, on the stack's explicit destroy", 'AKIAHELDEXAMPLE', HELD, true, []],
    ["another stack's key", 'AKIAFOREIGNEXAMPLE', REFUSED, false, [{ keyId: 'AKIAFOREIGNEXAMPLE', kind: 'current' }]],
  ] as const)('%s refuses the delete before any strip, deleting no key', async (_l, id, skipped, destroy, hits) => {
    const calls = iam([{ ids: [id] }]);
    expect(await deleteUser(destroy, STATE, bucket([...hits]))).toEqual(skipped);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
  });

  it('a key no cdkd state records is deleted, then the user, as CloudFormation does', async () => {
    const calls = iam([{ ids: ['AKIAOOBEXAMPLE', 'AKIAOOB2EXAMPLE'] }]);
    const reader = bucket();
    expect(await deleteUser(false, STATE, reader)).toBeUndefined();
    expect(reader.asked).toEqual([['AKIAOOBEXAMPLE', 'AKIAOOB2EXAMPLE']]);
    expect(calls.slice(0, 4)).toEqual([
      'GetUserCommand',
      'ListAccessKeysCommand',
      'DeleteAccessKeyCommand:AKIAOOBEXAMPLE',
      'DeleteAccessKeyCommand:AKIAOOB2EXAMPLE',
    ]);
    expect(calls.at(-1)).toBe('DeleteUserCommand');
  });

  it('a listed key IAM reports gone at its delete is skipped; any other failure stops the delete', async () => {
    for (const [failure, outcome] of [
      [new NoSuchEntityException({ message: 'gone', $metadata: {} }), 'deleted'],
      [new Error('AccessDenied'), 'failed'],
    ] as const) {
      const calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
      const answer = sends.iam.getMockImplementation()!;
      sends.iam.mockImplementation(async (command: object) => {
        const reply = await answer(command);
        if (command instanceof DeleteAccessKeyCommand) throw failure;
        return reply;
      });
      if (outcome === 'deleted') {
        expect(await deleteUser()).toBeUndefined();
        expect(calls.at(-1)).toBe('DeleteUserCommand');
      } else {
        await expect(deleteUser()).rejects.toThrow(/AccessDenied/);
        expect(calls).not.toContain('DeleteUserCommand');
      }
    }
  });

  it('with no key the user goes, after its policies, groups and login profile', async () => {
    const calls = iam([{ ids: [] }]);
    const reader = bucket();
    expect(await deleteUser(false, STATE, reader)).toBeUndefined();
    expect(reader.asked).toEqual([]);
    expect(calls.at(-1)).toBe('DeleteUserCommand');
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    expect(calls.indexOf('ListAccessKeysCommand')).toBeLessThan(calls.indexOf('DeleteLoginProfileCommand'));
  });

  it('with no scope a key still refuses, and no key lets the user go', async () => {
    let calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
    expect(await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User')).toEqual(REFUSED);
    expect(calls).not.toContain('DeleteUserCommand');
    calls = iam([{ ids: [] }]);
    expect(await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User')).toBeUndefined();
    expect(calls).toContain('DeleteUserCommand');
  });

  it('a recorded key on a later page refuses; a truncated page with no marker or a failed listing refuses before any strip', async () => {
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
  it('goes to the SDK delete, which refuses a recorded key and deletes an unrecorded one with the user', async () => {
    let calls = iam([{ ids: ['AKIAOWNEXAMPLE'] }]);
    await withStackAccessKeys(
      false,
      async () => {
        recordStackAccessKeys(STATE);
        expect(await new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).toEqual(REFUSED);
      },
      bucket()
    );
    expect(calls).not.toContain('DeleteUserCommand');
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
    await withStackAccessKeys(
      false,
      async () => {
        recordStackAccessKeys(STATE);
        expect(await new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).toBeUndefined();
      },
      bucket()
    );
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAOOBEXAMPLE');
    expect(calls.at(-1)).toBe('DeleteUserCommand');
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

  it("the explicit destroy deletes a kept key under its current owner; an unproven not-found keeps the record", async () => {
    const run = async (lastUsed: string | Error, deleteAnswer: Error | undefined) => {
      const calls: string[] = [];
      sends.iam.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
        calls.push(`${command.constructor.name}:${String(command.input?.['UserName'] ?? '')}`);
        if (command instanceof GetAccessKeyLastUsedCommand) {
          if (lastUsed instanceof Error) throw lastUsed;
          return { UserName: lastUsed };
        }
        if (command instanceof DeleteAccessKeyCommand && deleteAnswer !== undefined) throw deleteAnswer;
        if (command instanceof GetUserCommand) throw new NoSuchEntityException({ message: 'gone', $metadata: {} });
        if (command instanceof ListAccessKeysCommand) throw new NoSuchEntityException({ message: 'gone', $metadata: {} });
        return {};
      });
      const result = await withStackAccessKeys(true, () => {
        recordStackAccessKeys(STATE);
        return new IAMAccessKeyProvider().delete('Key', 'AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey', { UserName: 'Owner' });
      });
      return { result, calls };
    };
    const denied = Object.assign(new Error('denied'), { name: 'AccessDenied' });
    const notFound = new NoSuchEntityException({ message: 'no key', $metadata: {} });
    let out = await run('renamed', undefined);
    expect(out.result).toBeUndefined();
    expect(out.calls).toContain('DeleteAccessKeyCommand:renamed');
    out = await run(new NoSuchEntityException({ message: 'gone', $metadata: {} }), undefined);
    expect(out.result).toBeUndefined();
    expect(out.calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    out = await run(denied, notFound);
    expect(out.result).toEqual(HELD);
    expect(out.calls).toContain('DeleteAccessKeyCommand:Owner');
    // A key the stack does not keep keeps main's reading of its not-found.
    sends.iam.mockImplementation(async (command: object) => {
      if (command instanceof DeleteAccessKeyCommand) throw notFound;
      return {};
    });
    expect(
      await withStackAccessKeys(true, () => {
        recordStackAccessKeys(STATE);
        return new IAMAccessKeyProvider().delete('Key', 'AKIAOWNEXAMPLE', 'AWS::IAM::AccessKey', { UserName: 'Owner' });
      })
    ).toBeUndefined();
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
