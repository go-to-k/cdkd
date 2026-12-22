import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateAccessKeyCommand,
  UpdateAccessKeyCommand,
  DeleteAccessKeyCommand,
  ListAccessKeysCommand,
  GetAccessKeyLastUsedCommand,
  GetUserCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';

const mockSend = vi.fn();

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { IAMAccessKeyProvider } from '../../../../src/provisioning/providers/iam-access-key-provider.js';
import { findSdkUnwiredProperties } from '../../../../src/provisioning/property-coverage.js';
import { ProvisioningError } from '../../../../src/utils/error-handler.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';
import { resourceGone, setGoneRereadDelayMs } from '../../../../src/deployment/held-copy-gone.js';
import {
  recordStackAccessKeys,
  withReplaySegmentStart,
  withStackAccessKeys,
} from '../../../../src/deployment/stack-access-keys.js';

const TYPE = 'AWS::IAM::AccessKey';
const KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';

function notFound(): NoSuchEntityException {
  return new NoSuchEntityException({ message: 'not found', $metadata: {} });
}

/**
 * The empty `ListAccessKeys` page (issue #2039).
 *
 * `create()` now reads the user's existing keys BEFORE issuing
 * `CreateAccessKey`, and reads them again from the failure path to reconcile an
 * orphan its own attempt minted. Both are real SDK calls, so every positionally
 * primed queue below has to account for them or each `*Once` serves the wrong
 * call -- which is exactly the shift `.claude/rules/testing.md` documents.
 */
const NO_EXISTING_KEYS = { AccessKeyMetadata: [] };

function callsOf(commandClass: unknown): Array<Record<string, unknown>> {
  return mockSend.mock.calls
    .filter((c) => c[0] instanceof (commandClass as new (...args: never[]) => object))
    .map((c) => c[0].input as Record<string, unknown>);
}

describe('IAMAccessKeyProvider', () => {
  let provider: IAMAccessKeyProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new IAMAccessKeyProvider();
  });

  it('opts out of CC API fallback (NON_PROVISIONABLE type)', () => {
    expect(provider.disableCcApiFallback).toBe(true);
  });

  it('keeps Serial out of the SDK-unwired set (a drop would pre-flight HARD-REJECT serial users)', () => {
    // On a NON_PROVISIONABLE type with disableCcApiFallback, every SDK-unwired
    // property trips the #614 auto-route viability guard and rejects the
    // template pre-flight. Serial's whole CFn semantic (change -> new key) is
    // the registry-schema createOnly replacement classification, so it MUST
    // stay declared handled. A future "more honest" move of Serial to
    // unhandledByDesign would regenerate cleanly and stay green everywhere
    // except here.
    expect(provider.handledProperties.get(TYPE)?.has('Serial')).toBe(true);
    expect(
      findSdkUnwiredProperties(TYPE, { UserName: 'u', Serial: 1, Status: 'Active' })
    ).toEqual([]);
  });

  describe('create', () => {
    describe('a rollback re-create after an attempt that may have left an unsaved key', () => {
      const SINCE = Date.parse('2026-01-01T00:00:00Z');
      const iam = (keys: Array<{ AccessKeyId: string; CreateDate?: Date }> | Error) =>
        mockSend.mockImplementation(async (command: unknown) => {
          if (command instanceof ListAccessKeysCommand) {
            if (keys instanceof Error) throw keys;
            return { AccessKeyMetadata: keys, IsTruncated: false };
          }
          if (command instanceof CreateAccessKeyCommand) {
            return { AccessKey: { AccessKeyId: 'AKIANEWEST', SecretAccessKey: SECRET } };
          }
          return {};
        });
      const replay = (keepRecorded = ['AKIACURRENT'], since: number | null = SINCE) =>
        withStackAccessKeys(false, () => {
          recordStackAccessKeys({
            resources: Object.fromEntries(
              keepRecorded.map((id, i) => [`K${i}`, { resourceType: TYPE, physicalId: id }])
            ),
          });
          const create = () =>
            provider.create('CiKey', TYPE, { UserName: 'ci-user' }, { replayingState: true } as never);
          return since === null ? create() : withReplaySegmentStart(since, create);
        });

      it('refuses, naming the key and its delete command, when an unrecorded key is newer than the segment', async () => {
        iam([
          { AccessKeyId: 'AKIACURRENT', CreateDate: new Date(SINCE - 60_000) },
          { AccessKeyId: 'AKIALEFTOVER', CreateDate: new Date(SINCE + 60_000) },
        ]);
        const error = await replay().catch((e: Error) => e);
        expect(String(error)).toContain('AKIALEFTOVER');
        expect(String(error)).toContain('aws iam delete-access-key --user-name ci-user --access-key-id AKIALEFTOVER');
        expect(String(error)).toContain('another process may have created it');
        expect(String(error).indexOf('aws iam list-access-keys --user-name ci-user')).toBeLessThan(
          String(error).indexOf('aws iam delete-access-key')
        );
        expect(String(error)).toContain('aws iam list-access-keys --user-name ci-user');
        expect(callsOf(CreateAccessKeyCommand)).toHaveLength(0);
      });

      it.each([
        ['an older unrecorded key (another stack or made outside cdkd)', [{ AccessKeyId: 'AKIAOTHER', CreateDate: new Date(SINCE - 3_600_000) }]],
        ['a newer key the stack records', [{ AccessKeyId: 'AKIACURRENT', CreateDate: new Date(SINCE + 60_000) }]],
      ])('re-creates beside %s', async (_l, keys) => {
        iam(keys);
        await expect(replay()).resolves.toMatchObject({ physicalId: 'AKIANEWEST' });
      });

      it('refuses when the listing fails or a key has no creation date', async () => {
        iam(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
        await expect(replay()).rejects.toThrow('could not list the keys');
        mockSend.mockReset();
        iam([{ AccessKeyId: 'AKIAUNDATED' }]);
        await expect(replay()).rejects.toThrow('AKIAUNDATED');
        expect(callsOf(CreateAccessKeyCommand)).toHaveLength(0);
      });

      it.each([
        ['src/cli/commands/rollback/replay.ts', 'withReplaySegmentStart(segment.timestamp, () =>\n                inSegmentScope('],
        ['src/deployment/nested-child-journal.ts', 'withReplaySegmentStart(segment.timestamp, () =>\n                withNestedRevertRun('],
        ['src/deployment/deploy-engine/rollback/perform.ts', 'withReplaySegmentStart(Date.now(), () =>\n    outsideEnclosingDeadlines(() => performRollbackBody('],
      ])('every rollback driver binds the segment start around its replay: %s', (file, wrap) => {
        expect(readFileSync(file, 'utf8')).toContain(wrap);
      });

      it('a key this process created earlier in the replay is not a leftover', async () => {
        iam([]);
        await expect(replay()).resolves.toMatchObject({ physicalId: 'AKIANEWEST' });
        mockSend.mockReset();
        iam([{ AccessKeyId: 'AKIANEWEST', CreateDate: new Date(SINCE + 60_000) }]);
        await expect(replay()).resolves.toMatchObject({ physicalId: 'AKIANEWEST' });
      });

      it('checks nothing outside a replay segment or on a template create', async () => {
        iam([{ AccessKeyId: 'AKIALEFTOVER', CreateDate: new Date(SINCE + 60_000) }]);
        await expect(replay(undefined, null)).resolves.toMatchObject({ physicalId: 'AKIANEWEST' });
        await expect(
          withReplaySegmentStart(SINCE, () => provider.create('CiKey', TYPE, { UserName: 'ci-user' }))
        ).resolves.toMatchObject({ physicalId: 'AKIANEWEST' });
      });
    });

    it('creates the key and caches SecretAccessKey + Id as attributes', async () => {
      mockSend.mockResolvedValueOnce(NO_EXISTING_KEYS).mockResolvedValueOnce({
        AccessKey: { AccessKeyId: KEY_ID, SecretAccessKey: SECRET, Status: 'Active' },
      });

      const result = await provider.create('CiKey', TYPE, { UserName: 'ci-user' });

      const creates = callsOf(CreateAccessKeyCommand);
      expect(creates).toHaveLength(1);
      expect(creates[0]!['UserName']).toBe('ci-user');
      expect(result.physicalId).toBe(KEY_ID);
      expect(result.attributes).toEqual({ SecretAccessKey: SECRET, Id: KEY_ID });
      // Active status needs no follow-up UpdateAccessKey
      expect(callsOf(UpdateAccessKeyCommand)).toHaveLength(0);
    });

    it('applies Status: Inactive with a follow-up UpdateAccessKey', async () => {
      mockSend
        .mockResolvedValueOnce(NO_EXISTING_KEYS)
        .mockResolvedValueOnce({ AccessKey: { AccessKeyId: KEY_ID, SecretAccessKey: SECRET } })
        .mockResolvedValueOnce({});

      const result = await provider.create('CiKey', TYPE, {
        UserName: 'ci-user',
        Status: 'Inactive',
      });

      const updates = callsOf(UpdateAccessKeyCommand);
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        UserName: 'ci-user',
        AccessKeyId: KEY_ID,
        Status: 'Inactive',
      });
      expect(result.physicalId).toBe(KEY_ID);
    });

    it('deletes the just-created key when the Inactive status wiring fails', async () => {
      mockSend
        .mockResolvedValueOnce(NO_EXISTING_KEYS)
        .mockResolvedValueOnce({ AccessKey: { AccessKeyId: KEY_ID, SecretAccessKey: SECRET } })
        .mockRejectedValueOnce(new Error('throttled'))
        .mockResolvedValueOnce({})
        // The reconcile's read: the inner cleanup already deleted the key.
        .mockResolvedValueOnce(NO_EXISTING_KEYS);

      await expect(
        provider.create('CiKey', TYPE, { UserName: 'ci-user', Status: 'Inactive' })
      ).rejects.toThrow(ProvisioningError);

      const deletes = callsOf(DeleteAccessKeyCommand);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]).toMatchObject({ UserName: 'ci-user', AccessKeyId: KEY_ID });
    });

    it('rejects a missing UserName without calling AWS', async () => {
      await expect(provider.create('CiKey', TYPE, {})).rejects.toThrow(ProvisioningError);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('wraps SDK errors in ProvisioningError', async () => {
      mockSend
        .mockResolvedValueOnce(NO_EXISTING_KEYS)
        .mockRejectedValueOnce(new Error('LimitExceeded'))
        .mockResolvedValueOnce(NO_EXISTING_KEYS);
      await expect(provider.create('CiKey', TYPE, { UserName: 'ci-user' })).rejects.toThrow(
        ProvisioningError
      );
    });

    it('wraps a create response missing AccessKeyId/SecretAccessKey and cleans up a minted key', async () => {
      mockSend
        .mockResolvedValueOnce(NO_EXISTING_KEYS)
        .mockResolvedValueOnce({ AccessKey: { AccessKeyId: KEY_ID } })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(NO_EXISTING_KEYS);
      await expect(provider.create('CiKey', TYPE, { UserName: 'ci-user' })).rejects.toThrow(
        /no AccessKeyId\/SecretAccessKey/
      );
      // A key WAS minted (AccessKeyId present) — it must be deleted so the
      // retry / next deploy does not hit the 2-keys-per-user quota.
      const deletes = callsOf(DeleteAccessKeyCommand);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]).toMatchObject({ UserName: 'ci-user', AccessKeyId: KEY_ID });
    });

    it('skips cleanup when the create response carries no AccessKeyId at all', async () => {
      mockSend
        .mockResolvedValueOnce(NO_EXISTING_KEYS)
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(NO_EXISTING_KEYS);
      await expect(provider.create('CiKey', TYPE, { UserName: 'ci-user' })).rejects.toThrow(
        /no AccessKeyId\/SecretAccessKey/
      );
      expect(callsOf(DeleteAccessKeyCommand)).toHaveLength(0);
    });

    it('propagates the ORIGINAL status-wiring error even when the compensating delete also fails', async () => {
      mockSend
        .mockResolvedValueOnce(NO_EXISTING_KEYS)
        .mockResolvedValueOnce({ AccessKey: { AccessKeyId: KEY_ID, SecretAccessKey: SECRET } })
        .mockRejectedValueOnce(new Error('status wiring failed'))
        .mockRejectedValueOnce(new Error('cleanup also failed'))
        .mockResolvedValueOnce(NO_EXISTING_KEYS);

      await expect(
        provider.create('CiKey', TYPE, { UserName: 'ci-user', Status: 'Inactive' })
      ).rejects.toThrow(/status wiring failed/);
    });
  });

  describe('update', () => {
    it('sends the desired status and omits attributes so the cached secret survives', async () => {
      mockSend.mockResolvedValueOnce({});

      const result = await provider.update(
        'CiKey',
        KEY_ID,
        TYPE,
        { UserName: 'ci-user', Status: 'Inactive' },
        { UserName: 'ci-user', Status: 'Active' }
      );

      const updates = callsOf(UpdateAccessKeyCommand);
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        UserName: 'ci-user',
        AccessKeyId: KEY_ID,
        Status: 'Inactive',
      });
      expect(result).toEqual({ physicalId: KEY_ID, wasReplaced: false });
      expect('attributes' in result).toBe(false);
    });

    it('resets a REMOVED Status to the CFn default Active', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'CiKey',
        KEY_ID,
        TYPE,
        { UserName: 'ci-user' },
        { UserName: 'ci-user', Status: 'Inactive' }
      );

      expect(callsOf(UpdateAccessKeyCommand)[0]!['Status']).toBe('Active');
    });

    it('wraps SDK errors in ProvisioningError', async () => {
      mockSend.mockRejectedValueOnce(new Error('boom'));
      await expect(
        provider.update('CiKey', KEY_ID, TYPE, { UserName: 'ci-user' }, { UserName: 'ci-user' })
      ).rejects.toThrow(ProvisioningError);
    });
  });

  describe('delete', () => {
    // A delete runs inside a stack operation's scope (go-to-k/cdkd#8902).
    const del = (...args: Parameters<IAMAccessKeyProvider['delete']>) =>
      withStackAccessKeys(false, () => provider.delete(...args));
    it('deletes with the state-recorded UserName', async () => {
      mockSend.mockResolvedValueOnce({});

      await del('CiKey', KEY_ID, TYPE, { UserName: 'ci-user' });

      const deletes = callsOf(DeleteAccessKeyCommand);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]).toMatchObject({ UserName: 'ci-user', AccessKeyId: KEY_ID });
      expect(callsOf(GetAccessKeyLastUsedCommand)).toHaveLength(0);
    });

    it('recovers UserName via GetAccessKeyLastUsed when properties are absent', async () => {
      mockSend.mockResolvedValueOnce({ UserName: 'recovered-user' }).mockResolvedValueOnce({});

      await del('CiKey', KEY_ID, TYPE);

      expect(callsOf(GetAccessKeyLastUsedCommand)[0]!['AccessKeyId']).toBe(KEY_ID);
      expect(callsOf(DeleteAccessKeyCommand)[0]).toMatchObject({
        UserName: 'recovered-user',
        AccessKeyId: KEY_ID,
      });
    });

    it('never sends DeleteAccessKey without an owning UserName (would target the caller identity)', async () => {
      mockSend.mockResolvedValueOnce({});

      await expect(del('CiKey', KEY_ID, TYPE)).rejects.toThrow(
        /cannot resolve the owning user/
      );
      expect(callsOf(DeleteAccessKeyCommand)).toHaveLength(0);
    });

    it('treats NoSuchEntity as idempotent success', async () => {
      mockSend.mockRejectedValueOnce(notFound());

      await expect(
        del('CiKey', KEY_ID, TYPE, { UserName: 'ci-user' }, { expectedRegion: 'us-east-1' })
      ).resolves.toBeUndefined();
    });

    it('rejects NoSuchEntity when the client region does not match the state-recorded region', async () => {
      mockSend.mockRejectedValueOnce(notFound());

      await expect(
        del(
          'CiKey',
          KEY_ID,
          TYPE,
          { UserName: 'ci-user' },
          { expectedRegion: 'eu-west-1' }
        )
      ).rejects.toThrow(/region/i);
    });

    it('wraps other SDK errors in ProvisioningError', async () => {
      mockSend.mockRejectedValueOnce(new Error('DeleteConflict'));
      await expect(del('CiKey', KEY_ID, TYPE, { UserName: 'ci-user' })).rejects.toThrow(
        ProvisioningError
      );
    });
  });

  describe('getAttribute', () => {
    it('returns the physical id for Id', async () => {
      await expect(provider.getAttribute(KEY_ID, TYPE, 'Id', 'CiKey')).resolves.toBe(KEY_ID);
    });

    it('fails loudly for SecretAccessKey (create-time-only, never readable)', async () => {
      await expect(provider.getAttribute(KEY_ID, TYPE, 'SecretAccessKey', 'CiKey')).rejects.toThrow(
        /cannot be read back/
      );
      // The LOGICAL id in the logical-id slot, the key id as the physical id
      // (go-to-k/cdkd#4222).
      await expect(
        provider.getAttribute(KEY_ID, TYPE, 'SecretAccessKey', 'CiKey')
      ).rejects.toMatchObject({ logicalId: 'CiKey', physicalId: KEY_ID });
    });

    it('rejects unknown attributes', async () => {
      await expect(provider.getAttribute(KEY_ID, TYPE, 'Nope', 'CiKey')).rejects.toThrow(
        ProvisioningError
      );
      await expect(provider.getAttribute(KEY_ID, TYPE, 'Nope', 'CiKey')).rejects.toMatchObject({
        logicalId: 'CiKey',
        physicalId: KEY_ID,
      });
    });
  });

  describe('readCurrentState', () => {
    it('resolves the owning user and returns UserName + Status', async () => {
      mockSend
        .mockResolvedValueOnce({ UserName: 'ci-user' })
        .mockResolvedValueOnce({
          AccessKeyMetadata: [
            { AccessKeyId: 'AKIAOTHER', Status: 'Active' },
            { AccessKeyId: KEY_ID, Status: 'Inactive' },
          ],
          IsTruncated: false,
        });

      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE)).resolves.toEqual({
        UserName: 'ci-user',
        Status: 'Inactive',
      });
    });

    it('follows ListAccessKeys pagination', async () => {
      mockSend
        .mockResolvedValueOnce({ UserName: 'ci-user' })
        .mockResolvedValueOnce({
          AccessKeyMetadata: [{ AccessKeyId: 'AKIAOTHER', Status: 'Active' }],
          IsTruncated: true,
          Marker: 'page2',
        })
        .mockResolvedValueOnce({
          AccessKeyMetadata: [{ AccessKeyId: KEY_ID, Status: 'Active' }],
          IsTruncated: false,
        });

      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE)).resolves.toEqual({
        UserName: 'ci-user',
        Status: 'Active',
      });
      expect(callsOf(ListAccessKeysCommand)[1]!['Marker']).toBe('page2');
    });

    it('returns RESOURCE_NOT_FOUND when the key is gone', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE)).resolves.toBe(RESOURCE_NOT_FOUND);
    });

    it('returns RESOURCE_NOT_FOUND when the key is not in the user listing', async () => {
      mockSend
        .mockResolvedValueOnce({ UserName: 'ci-user' })
        .mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: false });
      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE)).resolves.toBe(RESOURCE_NOT_FOUND);
    });

    it('returns undefined when GetAccessKeyLastUsed carries no UserName', async () => {
      mockSend.mockResolvedValueOnce({});
      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE)).resolves.toBeUndefined();
      expect(callsOf(ListAccessKeysCommand)).toHaveLength(0);
    });

    it('treats NoSuchEntity from ListAccessKeys as gone (user deleted mid-read)', async () => {
      mockSend.mockResolvedValueOnce({ UserName: 'ci-user' }).mockRejectedValueOnce(notFound());
      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE)).resolves.toBe(RESOURCE_NOT_FOUND);
    });

    it("a current record's key absent from its existing user's full listing, the id denied, is deleted", async () => {
      mockSend
        .mockResolvedValueOnce({
          AccessKeyMetadata: [{ AccessKeyId: 'AKIAOTHER', Status: 'Active' }],
          IsTruncated: true,
          Marker: 'page2',
        })
        .mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: false })
        .mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).resolves.toBe(RESOURCE_NOT_FOUND);
      expect(callsOf(ListAccessKeysCommand).map((c) => c['UserName'])).toEqual(['ci-user', 'ci-user']);
    });

    it('a current record with no listing evidence stays unknown on AccessDenied', async () => {
      mockSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE, {})).rejects.toThrow('denied');
      mockSend.mockReset();
      // The recorded user is gone: no listing proves the key's absence.
      mockSend
        .mockRejectedValueOnce(notFound())
        .mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).rejects.toThrow('denied');
    });

    describe('a held key (its user name may be reused while it is kept)', () => {
      const HELD_AT = Date.parse('2026-06-01T00:00:00Z');
      const iam = (opts: {
        listed?: string[];
        user?: { UserId: string; CreateDate?: Date } | Error;
        idOwner?: string | Error;
        ownerListed?: string[];
      }) =>
        mockSend.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
          if (command instanceof GetUserCommand) {
            if (opts.user instanceof Error) throw opts.user;
            return { User: opts.user };
          }
          if (command instanceof GetAccessKeyLastUsedCommand) {
            const owner = opts.idOwner ?? Object.assign(new Error('denied'), { name: 'AccessDenied' });
            if (owner instanceof Error) throw owner;
            return { UserName: owner };
          }
          const keys = command.input?.['UserName'] === 'ci-user' ? (opts.listed ?? []) : (opts.ownerListed ?? []);
          return { AccessKeyMetadata: keys.map((id) => ({ AccessKeyId: id })), IsTruncated: false };
        });
      const read = (owner: { ownerUserId?: string; heldSinceMs?: number }) =>
        provider.readHeldKey(KEY_ID, { UserName: 'ci-user' }, owner);
      const denied = () => Object.assign(new Error('denied'), { name: 'AccessDenied' });

      it('a recorded UserId: gone on that same user, unknown on another or an unreadable user', async () => {
        iam({ user: { UserId: 'AIDAOWNER' } });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBe(RESOURCE_NOT_FOUND);
        expect(callsOf(GetAccessKeyLastUsedCommand)).toHaveLength(0);
        mockSend.mockReset();
        iam({ user: { UserId: 'AIDAREUSED' } });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
        mockSend.mockReset();
        iam({ user: denied() });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
      });

      it('no UserId yet: a user created no later than the hold is the owner, so the id read decides', async () => {
        iam({ user: { UserId: 'AIDAOWNER', CreateDate: new Date(HELD_AT - 1000) } });
        await expect(read({ heldSinceMs: HELD_AT })).resolves.toBe(RESOURCE_NOT_FOUND);
        mockSend.mockReset();
        iam({ user: { UserId: 'AIDAOWNER', CreateDate: new Date(HELD_AT) } });
        await expect(read({ heldSinceMs: HELD_AT })).resolves.toBe(RESOURCE_NOT_FOUND);
        mockSend.mockReset();
        // The id still names another (renamed) owner holding it: never gone.
        iam({ user: { UserId: 'AIDAOWNER', CreateDate: new Date(HELD_AT - 1000) }, idOwner: 'renamed', ownerListed: [KEY_ID] });
        await expect(read({ heldSinceMs: HELD_AT })).resolves.toEqual({ UserName: 'renamed' });
      });

      it.each([
        ['a user created after the hold (the name was reused)', { UserId: 'AIDAREUSED', CreateDate: new Date(HELD_AT + 1000) }, HELD_AT],
        ['a user with no creation date', { UserId: 'AIDAOWNER' }, HELD_AT],
        ['an unreadable user', denied(), HELD_AT],
        ['a row with no hold time', { UserId: 'AIDAOWNER', CreateDate: new Date(HELD_AT - 1000) }, undefined],
      ])('no UserId yet: unknown for %s', async (_l, user, heldSinceMs) => {
        iam({ user: user as never });
        await expect(read({ ...(heldSinceMs !== undefined && { heldSinceMs }) })).resolves.toBeUndefined();
      });

      it("a present key reports its user's UserId until one is recorded", async () => {
        iam({ listed: [KEY_ID], user: { UserId: 'AIDAOWNER' } });
        await expect(read({ heldSinceMs: HELD_AT })).resolves.toEqual({ UserName: 'ci-user', ownerUserId: 'AIDAOWNER' });
        mockSend.mockReset();
        iam({ listed: [KEY_ID], user: { UserId: 'AIDAOWNER' } });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toEqual({ UserName: 'ci-user' });
        expect(callsOf(GetUserCommand)).toHaveLength(0);
      });
    });

    it.each([
      ['renamed', { UserName: 'renamed-user' }, { UserName: 'renamed-user', Status: 'Active' }],
      ['the same user (two reads disagree)', { UserName: 'CI-USER' }, undefined],
      ['no owner name', {}, undefined],
    ])('a key absent from the recorded user that the id names under %s is never gone', async (_l, owner, read) => {
      mockSend
        .mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: false })
        .mockResolvedValueOnce(owner)
        .mockResolvedValueOnce({ AccessKeyMetadata: [{ AccessKeyId: KEY_ID, Status: 'Active' }], IsTruncated: false });
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).resolves.toEqual(read);
    });

    it('a renamed owner whose listing lacks the key is unknown, never gone', async () => {
      mockSend
        .mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: false })
        .mockResolvedValueOnce({ UserName: 'renamed-user' })
        .mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: false });
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).resolves.toBeUndefined();
    });

    it('a throttled owner read after a listing miss is never gone', async () => {
      mockSend
        .mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: false })
        .mockRejectedValueOnce(Object.assign(new Error('slow'), { name: 'Throttling' }));
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).rejects.toThrow('slow');
    });

    it('reads a present key off the recorded user', async () => {
      mockSend.mockResolvedValueOnce({
        AccessKeyMetadata: [{ AccessKeyId: KEY_ID, Status: 'Active' }],
        IsTruncated: false,
      });
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).resolves.toEqual({ UserName: 'ci-user', Status: 'Active' });
    });

    it('treats the recorded user gone as gone only when IAM names no owner for the id', async () => {
      mockSend.mockRejectedValueOnce(notFound()).mockRejectedValueOnce(notFound());
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).resolves.toBe(RESOURCE_NOT_FOUND);
      // AccessDenied backs "gone" only beside a successful full listing: the user may be renamed.
      mockSend
        .mockRejectedValueOnce(notFound())
        .mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).rejects.toThrow('denied');
    });

    it('never reads NoSuchEntity on a later page as gone (the listing is incomplete)', async () => {
      mockSend
        .mockResolvedValueOnce({
          AccessKeyMetadata: [{ AccessKeyId: 'AKIAOTHER', Status: 'Active' }],
          IsTruncated: true,
          Marker: 'page2',
        })
        .mockRejectedValueOnce(notFound());
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).rejects.toBeInstanceOf(NoSuchEntityException);
    });

    it('answers unknown for a truncated page without a marker', async () => {
      mockSend.mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: true });
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).resolves.toBeUndefined();
    });

    it('never reads AccessDenied (an unknown key id) as gone', async () => {
      mockSend
        .mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }))
        .mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE)).rejects.toThrow('denied');
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: 'ci-user' })
      ).rejects.toThrow('denied');
    });

    it.each([
      ['a redaction', '***'],
      ['a dynamic reference', '{{resolve:ssm:/u}}'],
      ['an intrinsic', { Ref: 'User' }],
      ['an invalid name', 'a b'],
    ])('falls back to GetAccessKeyLastUsed when the recorded UserName is %s', async (_l, value) => {
      mockSend
        .mockResolvedValueOnce({ UserName: 'ci-user' })
        .mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: false });
      await expect(
        provider.readCurrentState(KEY_ID, 'CiKey', TYPE, { UserName: value })
      ).resolves.toBe(RESOURCE_NOT_FOUND);
      expect(callsOf(GetAccessKeyLastUsedCommand)).toHaveLength(1);
      expect(callsOf(ListAccessKeysCommand)[0]!['UserName']).toBe('ci-user');
    });

    it("lets the held-copy gone check drop a key only from its owner's listing, never on AccessDenied", async () => {
      setGoneRereadDelayMs(0);
      const registry = { getProviderFor: () => ({ provider }) } as never;
      const held = {
        logicalId: 'Key',
        resourceType: TYPE,
        physicalId: KEY_ID,
        provisionedBy: 'sdk' as const,
        properties: { UserName: 'ci-user' },
      };
      const iam = (userId: string, ownerByName: Record<string, string[]>) =>
        mockSend.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
          if (command instanceof GetUserCommand) return { User: { UserId: userId } };
          if (command instanceof GetAccessKeyLastUsedCommand) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
          const keys = ownerByName[String(command.input?.['UserName'])] ?? [];
          return { AccessKeyMetadata: keys.map((id) => ({ AccessKeyId: id })), IsTruncated: false };
        });
      iam('AIDAOWNER', {});
      await expect(resourceGone(held, { providerRegistry: registry }, { ownerUserId: 'AIDAOWNER' })).resolves.toBe(true);
      // The owner was renamed and another user took its old name: the key lives on.
      mockSend.mockReset();
      iam('AIDAREUSED', { renamed: [KEY_ID] });
      await expect(resourceGone(held, { providerRegistry: registry }, { ownerUserId: 'AIDAOWNER' })).resolves.toBe(false);
      // No recorded owner identity: cannot tell, kept.
      mockSend.mockReset();
      iam('AIDAOWNER', {});
      await expect(resourceGone(held, { providerRegistry: registry })).resolves.toBe(false);
      // A route-independent read: a Cloud Control record of a key is read the same way.
      mockSend.mockReset();
      iam('AIDAREUSED', {});
      await expect(
        resourceGone({ ...held, provisionedBy: 'cc-api' }, { providerRegistry: registry }, { ownerUserId: 'AIDAOWNER' })
      ).resolves.toBe(false);
    });
  });

  describe('getDriftUnknownPaths', () => {
    it('declares Serial unreadable (no read API)', () => {
      expect(provider.getDriftUnknownPaths('AWS::IAM::AccessKey')).toEqual(['Serial']);
      expect(provider.getDriftUnknownPaths('AWS::Other::Type')).toEqual([]);
    });
  });

  describe('import', () => {
    it('returns null for an override absent from the recorded user listing', async () => {
      mockSend
        .mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: false })
        .mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      await expect(
        provider.import({ logicalId: 'CiKey', resourceType: TYPE, stackName: 'S', region: 'us-east-1', properties: { UserName: 'ci-user' }, knownPhysicalId: KEY_ID })
      ).resolves.toBeNull();
      // No recorded owner to list: an AccessDenied id read stays an error, never absent.
      mockSend.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      await expect(
        provider.import({ logicalId: 'CiKey', resourceType: TYPE, stackName: 'S', region: 'us-east-1', properties: {}, knownPhysicalId: KEY_ID })
      ).rejects.toThrow('denied');
    });

    it('returns null when presence is unconfirmed (a truncated listing without a marker)', async () => {
      mockSend.mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: true });
      await expect(
        provider.import({ logicalId: 'CiKey', resourceType: TYPE, stackName: 'S', region: 'us-east-1', properties: { UserName: 'ci-user' }, knownPhysicalId: KEY_ID })
      ).resolves.toBeNull();
    });


    it('verifies an explicit override via GetAccessKeyLastUsed and the owner listing', async () => {
      mockSend
        .mockResolvedValueOnce({ UserName: 'ci-user' })
        .mockResolvedValueOnce({ AccessKeyMetadata: [{ AccessKeyId: KEY_ID }], IsTruncated: false });

      await expect(
        provider.import({ logicalId: 'CiKey', resourceType: TYPE, stackName: 'S', region: 'us-east-1', properties: {}, knownPhysicalId: KEY_ID })
      ).resolves.toEqual({ physicalId: KEY_ID, attributes: { Id: KEY_ID } });
      expect(callsOf(GetAccessKeyLastUsedCommand)[0]!['AccessKeyId']).toBe(KEY_ID);
    });

    it('returns null when the override does not exist', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      await expect(
        provider.import({ logicalId: 'CiKey', resourceType: TYPE, stackName: 'S', region: 'us-east-1', properties: {}, knownPhysicalId: KEY_ID })
      ).resolves.toBeNull();
    });

    it('returns null without an explicit override (no auto-lookup exists)', async () => {
      await expect(
        provider.import({ logicalId: 'CiKey', resourceType: TYPE, stackName: 'S', region: 'us-east-1', properties: { UserName: 'u' } })
      ).resolves.toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
