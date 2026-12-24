import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateAccessKeyCommand,
  UpdateAccessKeyCommand,
  DeleteAccessKeyCommand,
  ListAccessKeysCommand,
  GetAccessKeyLastUsedCommand,
  GetUserCommand,
  ListUsersCommand,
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
      /** A bucket where another stack records `elsewhere`; `null` binds no reader. */
      const replay = (
        keepRecorded = ['AKIACURRENT'],
        since: number | null = SINCE,
        elsewhere: string[] | null | Error = []
      ) =>
        withStackAccessKeys(
          false,
          () => {
            recordStackAccessKeys({
              resources: Object.fromEntries(
                keepRecorded.map((id, i) => [`K${i}`, { resourceType: TYPE, physicalId: id }])
              ),
            });
            const create = () =>
              provider.create('CiKey', TYPE, { UserName: 'ci-user' }, { replayingState: true } as never);
            return since === null ? create() : withReplaySegmentStart(since, create);
          },
          elsewhere === null
            ? undefined
            : async (ids) => {
                if (elsewhere instanceof Error) throw elsewhere;
                const ref = { key: 'cdkd/Other/us-east-1/state.json', prefix: 'cdkd', stackName: 'Other', region: 'us-east-1', ownPrefix: true };
                return {
                  records: elsewhere
                    .filter((id) => ids.has(id))
                    .map((id) => ({ keyId: id, ref, kind: 'current' as const, logicalId: 'TheirKey', record: { physicalId: id } })),
                };
              }
        );

      it("re-creates beside a newer key another stack records, and never advises deleting it", async () => {
        iam([
          { AccessKeyId: 'AKIACURRENT', CreateDate: new Date(SINCE - 60_000) },
          { AccessKeyId: 'AKIATHEIRS', CreateDate: new Date(SINCE + 60_000) },
        ]);
        await expect(replay(['AKIACURRENT'], SINCE, ['AKIATHEIRS'])).resolves.toMatchObject({ physicalId: 'AKIANEWEST' });
      });

      it('names only the unrecorded key when another stack records the other', async () => {
        iam([
          { AccessKeyId: 'AKIATHEIRS', CreateDate: new Date(SINCE + 60_000) },
          { AccessKeyId: 'AKIALEFTOVER', CreateDate: new Date(SINCE + 60_000) },
        ]);
        const error = String(await replay(['AKIACURRENT'], SINCE, ['AKIATHEIRS']).catch((e: Error) => e));
        expect(error).toContain('--access-key-id AKIALEFTOVER');
        expect(error).not.toContain('AKIATHEIRS');
      });

      it('refuses without advising a delete when the bucket cannot be read or no reader is bound', async () => {
        for (const elsewhere of [new Error('SlowDown'), null]) {
          mockSend.mockReset();
          iam([{ AccessKeyId: 'AKIALEFTOVER', CreateDate: new Date(SINCE + 60_000) }]);
          const error = String(await replay(['AKIACURRENT'], SINCE, elsewhere).catch((e: Error) => e));
          expect(error).toContain('could not read the state bucket');
          expect(error).not.toContain('delete-access-key');
          expect(callsOf(CreateAccessKeyCommand)).toHaveLength(0);
        }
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
        ['a truncated page with no marker', { AccessKeyMetadata: [], IsTruncated: true }],
        ['an entry with no key id', { AccessKeyMetadata: [{ CreateDate: new Date(SINCE + 60_000) }], IsTruncated: false }],
      ])('refuses on an incomplete listing: %s', async (_l, page) => {
        iam([]);
        const base = mockSend.getMockImplementation()!;
        mockSend.mockImplementation(async (command: unknown) => (command instanceof ListAccessKeysCommand ? page : base(command)));
        await expect(replay()).rejects.toThrow('could not list the keys');
        expect(callsOf(CreateAccessKeyCommand)).toHaveLength(0);
      });

      it.each([
        ['src/cli/commands/rollback/replay.ts', 'withReplaySegmentStart(segment.timestamp, () =>\n                inSegmentScope('],
        ['src/deployment/nested-child-journal.ts', 'withReplaySegmentStart(segment.timestamp, () =>\n                withNestedRevertRun('],
        ['src/deployment/deploy-engine/rollback/perform.ts', 'withReplaySegmentStart(Date.now(), () =>\n    outsideEnclosingDeadlines(() => withRegeneratedSecrets(() => performRollbackBody('],
      ])('every rollback driver binds the segment start around its replay: %s', (file, wrap) => {
        expect(readFileSync(file, 'utf8')).toContain(wrap);
      });

      it('the pre-delete hook of a delete-first reversal runs the same check, before any delete', async () => {
        iam([{ AccessKeyId: 'AKIALEFTOVER', CreateDate: new Date(SINCE + 60_000) }]);
        const hook = (context: object) =>
          withStackAccessKeys(false, () =>
            withReplaySegmentStart(SINCE, () =>
              provider.refuseCreateAfterReads('CiKey', TYPE, { UserName: 'ci-user' }, context as never)
            )
          );
        await expect(hook({ replayingState: true })).rejects.toThrow('AKIALEFTOVER');
        await expect(hook({})).resolves.toBeUndefined();
        expect(callsOf(CreateAccessKeyCommand)).toHaveLength(0);
        expect(callsOf(DeleteAccessKeyCommand)).toHaveLength(0);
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

    it('propagates AccessDenied on the id read (drift reports it not compared), whatever is recorded', async () => {
      mockSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE)).rejects.toThrow('denied');
      expect(callsOf(ListAccessKeysCommand)).toHaveLength(0);
    });

    it('answers unknown for a truncated page without a marker, and never reads a later-page NoSuchEntity as gone', async () => {
      mockSend
        .mockResolvedValueOnce({ UserName: 'ci-user' })
        .mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: true });
      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE)).resolves.toBeUndefined();
      mockSend
        .mockResolvedValueOnce({ UserName: 'ci-user' })
        .mockResolvedValueOnce({ AccessKeyMetadata: [], IsTruncated: true, Marker: 'p2' })
        .mockRejectedValueOnce(notFound());
      await expect(provider.readCurrentState(KEY_ID, 'CiKey', TYPE)).rejects.toBeInstanceOf(NoSuchEntityException);
    });

    describe('a held key (its user name may be reused while it is kept)', () => {
      const denied = () => Object.assign(new Error('denied'), { name: 'AccessDenied' });
      type Iam = {
        listed?: Record<string, string[]>;
        users?: Record<string, string | Error>;
        idOwner?: string | Error;
        allUsers?: { UserName: string; UserId: string }[] | Error;
      };
      const iam = (opts: Iam) =>
        mockSend.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
          const name = String(command.input?.['UserName']);
          if (command instanceof GetUserCommand) {
            const user = opts.users?.[name];
            if (user === undefined) throw notFound();
            if (user instanceof Error) throw user;
            return { User: { UserName: name, UserId: user } };
          }
          if (command instanceof GetAccessKeyLastUsedCommand) {
            const owner = opts.idOwner ?? denied();
            if (owner instanceof Error) throw owner;
            return { UserName: owner };
          }
          if (command instanceof ListUsersCommand) {
            if (opts.allUsers instanceof Error) throw opts.allUsers;
            return { Users: opts.allUsers ?? [], IsTruncated: false };
          }
          const keys = opts.listed?.[name];
          if (keys === undefined) throw notFound();
          return { AccessKeyMetadata: keys.map((id) => ({ AccessKeyId: id })), IsTruncated: false };
        });
      const read = (owner: { ownerUserId?: string }) =>
        provider.readHeldKey(KEY_ID, { UserName: 'ci-user' }, owner);

      it('a bound UserId: gone when that same user lacks the key', async () => {
        iam({ users: { 'ci-user': 'AIDAOWNER' }, listed: { 'ci-user': [] } });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBe(RESOURCE_NOT_FOUND);
        expect(callsOf(GetAccessKeyLastUsedCommand)).toHaveLength(0);
      });

      it('a listing entry without an id is unknown, never gone: keys and users alike', async () => {
        mockSend.mockImplementation(async (command: unknown) => {
          if (command instanceof GetUserCommand) return { User: { UserName: 'ci-user', UserId: 'AIDAOWNER' } };
          return { AccessKeyMetadata: [{ Status: 'Active' }], IsTruncated: false };
        });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
        await expect(read({})).resolves.toBeUndefined();
        mockSend.mockReset();
        iam({ allUsers: [{ UserName: 'nameless' } as never, { UserName: 'other', UserId: 'AIDAOTHER' }] });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
      });

      it('a listing response with no list at all is unknown, never gone: keys and users alike', async () => {
        mockSend.mockImplementation(async (command: unknown) => {
          if (command instanceof GetUserCommand) return { User: { UserName: 'ci-user', UserId: 'AIDAOWNER' } };
          return { IsTruncated: false };
        });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
        mockSend.mockReset();
        mockSend.mockImplementation(async (command: unknown) => {
          if (command instanceof GetUserCommand) return { User: { UserName: 'ci-user', UserId: 'AIDAREUSED' } };
          if (command instanceof ListUsersCommand) return { IsTruncated: false };
          return { AccessKeyMetadata: [], IsTruncated: false };
        });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
      });

      it('an unreadable recorded name reads through the owner IAM names, bound or not', async () => {
        const unnamed = (owner: { ownerUserId?: string }) =>
          provider.readHeldKey(KEY_ID, { UserName: '***' }, owner);
        iam({ idOwner: 'ci-user', users: { 'ci-user': 'AIDAOWNER' }, listed: { 'ci-user': [] } });
        await expect(unnamed({})).resolves.toBeUndefined();
        await expect(unnamed({ ownerUserId: 'AIDAOWNER' })).resolves.toBe(RESOURCE_NOT_FOUND);
        mockSend.mockReset();
        iam({ idOwner: notFound() });
        await expect(unnamed({})).resolves.toBe(RESOURCE_NOT_FOUND);
      });

      it('a bound UserId whose user is deleted: gone only on a complete ListUsers naming no such id', async () => {
        iam({ allUsers: [{ UserName: 'other', UserId: 'AIDAOTHER' }] });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBe(RESOURCE_NOT_FOUND);
        mockSend.mockReset();
        iam({ allUsers: denied() });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
        mockSend.mockReset();
        mockSend.mockImplementation(async (command: unknown) => {
          if (command instanceof ListUsersCommand) return { Users: [], IsTruncated: true };
          throw notFound();
        });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
      });

      it('a bound owner renamed (its old name reused or free): read under its new name', async () => {
        const renamed = { allUsers: [{ UserName: 'renamed', UserId: 'AIDAOWNER' }] };
        iam({ ...renamed, users: { 'ci-user': 'AIDAREUSED', renamed: 'AIDAOWNER' }, listed: { 'ci-user': [], renamed: [KEY_ID] } });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toEqual({ UserName: 'renamed' });
        mockSend.mockReset();
        iam({ ...renamed, users: { renamed: 'AIDAOWNER' }, listed: { renamed: [] } });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBe(RESOURCE_NOT_FOUND);
        mockSend.mockReset();
        iam({ ...renamed, users: { 'ci-user': denied() }, listed: { 'ci-user': [] } });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
      });

      it('a name or owner swapped between the reads around a listing miss is unknown', async () => {
        let n = 0;
        iam({ listed: { 'ci-user': [] }, allUsers: denied() });
        const base = mockSend.getMockImplementation()!;
        mockSend.mockImplementation(async (command: { input?: Record<string, unknown> }) =>
          command instanceof GetUserCommand ? { User: { UserId: n++ === 0 ? 'AIDAREUSED' : 'AIDAOWNER' } } : base(command)
        );
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
        mockSend.mockReset();
        iam({
          allUsers: [{ UserName: 'renamed', UserId: 'AIDAOWNER' }],
          users: { 'ci-user': 'AIDAREUSED', renamed: 'AIDAOTHER' },
          listed: { 'ci-user': [], renamed: [] },
        });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toBeUndefined();
      });

      it('no bound UserId: a listing miss or a deleted user is unknown, never gone', async () => {
        iam({ users: { 'ci-user': 'AIDAOWNER' }, listed: { 'ci-user': [] } });
        await expect(read({})).resolves.toBeUndefined();
        mockSend.mockReset();
        iam({});
        await expect(read({})).resolves.toBeUndefined();
        expect(callsOf(ListUsersCommand)).toHaveLength(0);
      });

      it("a present key reports its user's UserId, read on both sides of the listing, until one is bound", async () => {
        iam({ listed: { 'ci-user': [KEY_ID] }, users: { 'ci-user': 'AIDAOWNER' } });
        await expect(read({})).resolves.toEqual({ UserName: 'ci-user', ownerUserId: 'AIDAOWNER' });
        expect(callsOf(GetUserCommand)).toHaveLength(2);
        mockSend.mockReset();
        let n = 0;
        iam({ listed: { 'ci-user': [KEY_ID] } });
        const base = mockSend.getMockImplementation()!;
        mockSend.mockImplementation(async (command: { input?: Record<string, unknown> }) =>
          command instanceof GetUserCommand ? { User: { UserId: n++ === 0 ? 'AIDAOWNER' : 'AIDAREUSED' } } : base(command)
        );
        await expect(read({})).resolves.toEqual({ UserName: 'ci-user' });
        mockSend.mockReset();
        iam({ listed: { 'ci-user': [KEY_ID] }, users: { 'ci-user': 'AIDAOWNER' } });
        await expect(read({ ownerUserId: 'AIDAOWNER' })).resolves.toEqual({ UserName: 'ci-user' });
        expect(callsOf(GetUserCommand)).toHaveLength(1);
      });

      it('readKeyOwnerId binds only a user whose full listing holds the key', async () => {
        iam({ listed: { 'ci-user': [KEY_ID] }, users: { 'ci-user': 'AIDAOWNER' } });
        await expect(provider.readKeyOwnerId('ci-user', KEY_ID)).resolves.toBe('AIDAOWNER');
        mockSend.mockReset();
        iam({ listed: { 'ci-user': [] }, users: { 'ci-user': 'AIDAOWNER' } });
        await expect(provider.readKeyOwnerId('ci-user', KEY_ID)).resolves.toBeUndefined();
      });
    });

    it("lets the held-copy gone check drop a key only from its bound owner's listing, never on AccessDenied", async () => {
      setGoneRereadDelayMs(0);
      const registry = { getProviderFor: () => ({ provider }) } as never;
      const held = {
        logicalId: 'Key',
        resourceType: TYPE,
        physicalId: KEY_ID,
        provisionedBy: 'sdk' as const,
        properties: { UserName: 'ci-user' },
      };
      const iam = (userId: string, ownerByName: Record<string, string[]>, allUsers: { UserName: string; UserId: string }[] = []) =>
        mockSend.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
          if (command instanceof GetUserCommand) return { User: { UserId: command.input?.['UserName'] === 'ci-user' ? userId : 'AIDAOWNER' } };
          if (command instanceof GetAccessKeyLastUsedCommand) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
          if (command instanceof ListUsersCommand) return { Users: allUsers, IsTruncated: false };
          const keys = ownerByName[String(command.input?.['UserName'])] ?? [];
          return { AccessKeyMetadata: keys.map((id) => ({ AccessKeyId: id })), IsTruncated: false };
        });
      iam('AIDAOWNER', {});
      await expect(resourceGone(held, { providerRegistry: registry }, { ownerUserId: 'AIDAOWNER' })).resolves.toBe(true);
      mockSend.mockReset();
      iam('AIDAREUSED', { renamed: [KEY_ID] }, [{ UserName: 'renamed', UserId: 'AIDAOWNER' }]);
      await expect(resourceGone(held, { providerRegistry: registry }, { ownerUserId: 'AIDAOWNER' })).resolves.toBe(false);
      mockSend.mockReset();
      iam('AIDAOWNER', {});
      await expect(resourceGone(held, { providerRegistry: registry })).resolves.toBe(false);
    });
  });

  describe('getDriftUnknownPaths', () => {
    it('declares Serial unreadable (no read API)', () => {
      expect(provider.getDriftUnknownPaths('AWS::IAM::AccessKey')).toEqual(['Serial']);
      expect(provider.getDriftUnknownPaths('AWS::Other::Type')).toEqual([]);
    });
  });

  describe('import', () => {
    it('imports on a readable id without listing keys; AccessDenied stays an error', async () => {
      mockSend.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      await expect(
        provider.import({ logicalId: 'CiKey', resourceType: TYPE, stackName: 'S', region: 'us-east-1', properties: { UserName: 'ci-user' }, knownPhysicalId: KEY_ID })
      ).rejects.toThrow('denied');
      expect(callsOf(ListAccessKeysCommand)).toHaveLength(0);
    });

    it('verifies an explicit override via GetAccessKeyLastUsed', async () => {
      mockSend.mockResolvedValueOnce({ UserName: 'ci-user' });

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
