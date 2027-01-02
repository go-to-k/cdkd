import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateDatabaseCommand,
  GetDatabaseCommand,
  UpdateDatabaseCommand,
} from '@aws-sdk/client-glue';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-glue', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-glue')>('@aws-sdk/client-glue');
  return {
    ...actual,
    GlueClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

// The child logger is hoisted out of the factory so the WARNING arms can be
// asserted: without it, replacing `onUnusable: (m) => this.logger.warn(m)` with
// a no-op passes the whole suite, and the shared refusal message would be
// pinned on the throw side only.
const warn = vi.fn();

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (message: string) => warn(message),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: (message: string) => warn(message),
      error: vi.fn(),
    }),
  };
});

import { GlueProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

/**
 * `AWS::Glue::Database` DatabaseInput members that reached NO AWS call before
 * issue #1807 (`TargetDatabase` / `FederatedDatabase` /
 * `CreateTableDefaultPermissions`).
 *
 * Every assertion here is a WHOLE-PAYLOAD `toEqual` rather than a per-key
 * probe, because the regression this fences is a member SILENTLY MISSING from
 * `DatabaseInput` — the SDK serializer drops what the builder never names, so
 * a `toMatchObject` / per-key check would pass against the exact shape the bug
 * produced.
 */
const databaseInputOf = (command: unknown): Record<string, unknown> =>
  (command as { input: { DatabaseInput: Record<string, unknown> } }).input.DatabaseInput;

describe('GlueProvider AWS::Glue::Database — TargetDatabase / FederatedDatabase / CreateTableDefaultPermissions (#1807)', () => {
  let provider: GlueProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    warn.mockClear();
    provider = new GlueProvider();
  });

  describe('create()', () => {
    it('sends a resource-link TargetDatabase with every member', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: {
          Name: 'linkdb',
          TargetDatabase: {
            CatalogId: '123456789012',
            DatabaseName: 'sourcedb',
            Region: 'us-west-2',
          },
        },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(call).toBeDefined();
      // A create issues exactly ONE send; pinning the count is what catches the
      // code path changing which calls it makes (`.claude/rules/testing.md`).
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(databaseInputOf(call![0])).toEqual({
        Name: 'linkdb',
        TargetDatabase: {
          CatalogId: '123456789012',
          DatabaseName: 'sourcedb',
          Region: 'us-west-2',
        },
      });
    });

    it('sends a FederatedDatabase with every member', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: {
          Name: 'feddb',
          FederatedDatabase: {
            ConnectionName: 'my-connection',
            Identifier: 'arn:aws:glue:us-east-1:123456789012:database/external',
          },
        },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toEqual({
        Name: 'feddb',
        FederatedDatabase: {
          ConnectionName: 'my-connection',
          Identifier: 'arn:aws:glue:us-east-1:123456789012:database/external',
        },
      });
    });

    it('sends CreateTableDefaultPermissions including the nested Principal', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: {
          Name: 'lfdb',
          CreateTableDefaultPermissions: [
            {
              Permissions: ['SELECT', 'ALTER'],
              Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
            },
            {
              Permissions: ['ALL'],
              Principal: {
                DataLakePrincipalIdentifier: 'arn:aws:iam::123456789012:role/analyst',
              },
            },
          ],
        },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toEqual({
        Name: 'lfdb',
        CreateTableDefaultPermissions: [
          {
            Permissions: ['SELECT', 'ALTER'],
            Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
          },
          {
            Permissions: ['ALL'],
            Principal: { DataLakePrincipalIdentifier: 'arn:aws:iam::123456789012:role/analyst' },
          },
        ],
      });
    });

    it('carries all three blocks alongside the pre-existing members', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: {
          Name: 'everything',
          Description: 'a db',
          LocationUri: 's3://bucket/path',
          Parameters: { classification: 'parquet' },
          TargetDatabase: { DatabaseName: 'sourcedb' },
          FederatedDatabase: { Identifier: 'ext' },
          CreateTableDefaultPermissions: [{ Permissions: ['ALL'] }],
        },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toEqual({
        Name: 'everything',
        Description: 'a db',
        LocationUri: 's3://bucket/path',
        Parameters: { classification: 'parquet' },
        TargetDatabase: { DatabaseName: 'sourcedb' },
        FederatedDatabase: { Identifier: 'ext' },
        CreateTableDefaultPermissions: [{ Permissions: ['ALL'] }],
      });
    });

    it('omits an absent member instead of sending an empty block', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: { Name: 'plaindb', Description: 'plain' },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      // `toStrictEqual`, not `toEqual`: the latter IGNORES an `undefined`-valued
      // key, so a regression that writes `TargetDatabase: undefined` onto the
      // request would slip past it. The shape that actually reaches AWS is what
      // matters here — an empty `TargetDatabase: {}` is rejected by Glue.
      expect(databaseInputOf(call![0])).toStrictEqual({ Name: 'plaindb', Description: 'plain' });
    });

    it('sends only the members the template declared inside a block', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: {
          Name: 'partial',
          // No CatalogId / Region: a same-account, same-region resource link.
          TargetDatabase: { DatabaseName: 'sourcedb' },
          // A permission entry with no Principal at all.
          CreateTableDefaultPermissions: [{ Permissions: ['SELECT'] }],
        },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toEqual({
        Name: 'partial',
        TargetDatabase: { DatabaseName: 'sourcedb' },
        CreateTableDefaultPermissions: [{ Permissions: ['SELECT'] }],
      });
    });
  });

  describe('update()', () => {
    it('replays all three blocks through UpdateDatabase (shared builder)', async () => {
      // `updateDatabase` reads live Parameters first, then sends the update.
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      const properties = {
        DatabaseInput: {
          Name: 'mydb',
          TargetDatabase: { CatalogId: '123456789012', DatabaseName: 'sourcedb' },
          FederatedDatabase: { ConnectionName: 'conn', Identifier: 'ext' },
          CreateTableDefaultPermissions: [
            {
              Permissions: ['ALL'],
              Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
            },
          ],
        },
      };

      await provider.update('L', 'mydb', 'AWS::Glue::Database', properties, properties);

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(call).toBeDefined();
      // GetDatabase (the AWS-managed Parameters read) then UpdateDatabase.
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(databaseInputOf(call![0])).toEqual({
        Name: 'mydb',
        TargetDatabase: { CatalogId: '123456789012', DatabaseName: 'sourcedb' },
        FederatedDatabase: { ConnectionName: 'conn', Identifier: 'ext' },
        CreateTableDefaultPermissions: [
          {
            Permissions: ['ALL'],
            Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
          },
        ],
      });
    });

    it('drops a block the template removed (UpdateDatabase replaces DatabaseInput wholesale)', async () => {
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      const previous = {
        DatabaseInput: { Name: 'mydb', TargetDatabase: { DatabaseName: 'sourcedb' } },
      };
      const desired = { DatabaseInput: { Name: 'mydb' } };

      await provider.update('L', 'mydb', 'AWS::Glue::Database', desired, previous);

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toEqual({ Name: 'mydb' });
    });
  });

  describe('malformed blocks (shape guards)', () => {
    // The three blocks are read off the DESIRED bag, so they take the repo's
    // standard split: REFUSE on a template-path create or update, WARN on a
    // state-borne update (the rollback revert arms' `replayingState`, which
    // the update cases below pass; the template-path refusal has its own
    // describe block, issue #3740). Before the guards a malformed value did
    // not fail - every member read yielded `undefined` and cdkd SENT an empty
    // `{}` block, or threw a raw TypeError from `.map` on a non-array.
    it.each([
      ['a string', 'linked'],
      ['a number', 7],
      ['null', null],
      ['an array', ['sourcedb']],
    ])('create() refuses a TargetDatabase that is %s, before any AWS call', async (_label, bad) => {
      await expect(
        provider.create('L', 'AWS::Glue::Database', {
          DatabaseInput: { Name: 'db', TargetDatabase: bad },
        })
      ).rejects.toThrow(/TargetDatabase must be an object/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      // The two rows are refused at DIFFERENT layers since issue #3032, and
      // the expected message is per-row for exactly that reason. An
      // unresolved intrinsic no longer reaches this provider's member check:
      // `requireConfigObject` refuses it at the boundary, naming the CAUSE
      // ("nothing substituted it") rather than the symptom. A genuinely empty
      // block is still Glue's own to refuse -- it is a readable container that
      // happens to declare nothing.
      ['an unresolved intrinsic', { Ref: 'SomeDb' }, /got an unresolved Ref intrinsic/],
      ['an empty block', {}, /declares no member cdkd can send/],
    ])(
      'create() refuses a TargetDatabase that is a plain object but UNREADABLE (%s)',
      async (_label, bad, expected) => {
        // A plain object passes the shape guard, so this is the second half of
        // the class: every member read yields `undefined` and the pre-guard code
        // put an empty `TargetDatabase: {}` on the wire.
        await expect(
          provider.create('L', 'AWS::Glue::Database', {
            DatabaseInput: { Name: 'db', TargetDatabase: bad },
          })
        ).rejects.toThrow(expected);
        expect(mockSend).not.toHaveBeenCalled();
      }
    );

    it('create() refuses a non-array CreateTableDefaultPermissions, before any AWS call', async () => {
      await expect(
        provider.create('L', 'AWS::Glue::Database', {
          DatabaseInput: { Name: 'db', CreateTableDefaultPermissions: { Permissions: ['ALL'] } },
        })
      ).rejects.toThrow(/CreateTableDefaultPermissions must be an array/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('create() refuses a permission ENTRY it cannot read, rather than narrowing the grant list', async () => {
      // All-or-nothing on purpose: dropping the unreadable entries would send a
      // SILENTLY NARROWED Lake Formation grant list on one wholesale call.
      await expect(
        provider.create('L', 'AWS::Glue::Database', {
          DatabaseInput: {
            Name: 'db',
            CreateTableDefaultPermissions: [
              { Permissions: ['ALL'], Principal: { DataLakePrincipalIdentifier: 'x' } },
              'IAM_ALLOWED_PRINCIPALS',
            ],
          },
        })
      ).rejects.toThrow(/carries an entry cdkd cannot read/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('create() refuses a Permissions member that is not a list (the SDK would drop it)', async () => {
      await expect(
        provider.create('L', 'AWS::Glue::Database', {
          DatabaseInput: {
            Name: 'db',
            CreateTableDefaultPermissions: [{ Permissions: 'ALL' }],
          },
        })
      ).rejects.toThrow(/carries an entry cdkd cannot read/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('create() DOWNGRADES the refusal to a warning on a state replay', async () => {
      // A reverse-replacement re-create reads a STATE record, which the user
      // cannot edit from the template - refusing would leave the old resource
      // unrestorable (issue #1463).
      mockSend.mockResolvedValueOnce({});

      await provider.create(
        'L',
        'AWS::Glue::Database',
        { DatabaseInput: { Name: 'db', TargetDatabase: 'linked' } },
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({ Name: 'db' });
    });

    it('create() DOWNGRADES an UNRESOLVED INTRINSIC on a state replay too', async () => {
      // Issue #3032: the case above uses a STRING, which fails the shape test.
      // An intrinsic PASSES it, so it reaches the replay downgrade by a
      // different route and needs its own row -- a replayed create must not
      // hard-fail on a record the user cannot edit from the template.
      mockSend.mockResolvedValueOnce({});

      await provider.create(
        'L',
        'AWS::Glue::Database',
        { DatabaseInput: { Name: 'db', TargetDatabase: { Ref: 'LinkedDb' } } },
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({ Name: 'db' });
      // The SENT bag is identical with and without the guard -- both routes
      // reach `{ Name: 'db' }`, because pre-guard `namesSendable` was false and
      // the same skip followed. So asserting it alone is VACUOUS (measured:
      // this case was green under a mutation that deleted the guard). The
      // warning TEXT is the only observable difference, so that is what pins
      // which layer refused.
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('got an unresolved Ref intrinsic')
      );
    });

    it('update() RETAINS the previous block instead of erasing a live resource link', async () => {
      // UpdateDatabase replaces DatabaseInput wholesale, so omitting the block
      // would DELETE the live link on a template whose only fault is one
      // unreadable value (the #1612 "UPDATE retains the previous value" row).
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        { DatabaseInput: { Name: 'mydb', TargetDatabase: 'linked' } },
        { DatabaseInput: { Name: 'mydb', TargetDatabase: { DatabaseName: 'sourcedb' } } },
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({
        Name: 'mydb',
        TargetDatabase: { DatabaseName: 'sourcedb' },
      });
    });

    it('update() DROPS the key when BOTH sides are unusable', async () => {
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        { DatabaseInput: { Name: 'mydb', CreateTableDefaultPermissions: 'ALL' } },
        { DatabaseInput: { Name: 'mydb', CreateTableDefaultPermissions: 'ALL' } },
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({ Name: 'mydb' });
    });

    it('sends an EXPLICIT empty permission list unchanged (a declaration, not a malformed value)', async () => {
      // `[]` disables the Lake Formation default set, so it must reach AWS.
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: { Name: 'db', CreateTableDefaultPermissions: [] },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({
        Name: 'db',
        CreateTableDefaultPermissions: [],
      });
    });

    it('coerces an unquoted-YAML numeric CatalogId to the string the SDK expects', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: {
          Name: 'db',
          TargetDatabase: { CatalogId: 123456789012, DatabaseName: 'sourcedb' },
        },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({
        Name: 'db',
        TargetDatabase: { CatalogId: '123456789012', DatabaseName: 'sourcedb' },
      });
    });

    it('refuses a permission entry whose Principal names no sendable identifier', async () => {
      await expect(
        provider.create('L', 'AWS::Glue::Database', {
          DatabaseInput: {
            Name: 'db',
            CreateTableDefaultPermissions: [{ Principal: { Ref: 'Role' } }],
          },
        })
      ).rejects.toThrow(/carries an entry cdkd cannot read/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('accepts a permission entry with no Principal', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: {
          Name: 'db',
          CreateTableDefaultPermissions: [{ Permissions: ['SELECT'] }],
        },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({
        Name: 'db',
        CreateTableDefaultPermissions: [{ Permissions: ['SELECT'] }],
      });
    });
  });

  describe('malformed blocks — the UPDATE-side ladder (regression round 2)', () => {
    // The first cut of the guards fixed the wrong-SHAPE case and still ERASED a
    // live block for the readable-but-empty one: a bare `{}` / `{Ref: ...}` is a
    // plain object, so `guard(desired) ?? previous` never reached the previous
    // side, the block built empty and UpdateDatabase — a wholesale replace —
    // dropped it. Both re-reviewers found it; these are its fences.
    it.each([
      ['an unresolved intrinsic', { Ref: 'SomeDb' }],
      ['an empty block', {}],
      ['only intrinsic-valued members', { DatabaseName: { Ref: 'SomeDb' } }],
    ])(
      'update() RETAINS the previous TargetDatabase when the desired side is %s',
      async (_label, bad) => {
        mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
        mockSend.mockResolvedValueOnce({});

        await provider.update(
          'L',
          'mydb',
          'AWS::Glue::Database',
          { DatabaseInput: { Name: 'mydb', TargetDatabase: bad } },
          {
            DatabaseInput: {
              Name: 'mydb',
              TargetDatabase: { CatalogId: '123456789012', DatabaseName: 'sourcedb' },
            },
          },
          { replayingState: true }
        );

        const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
        expect(databaseInputOf(call![0])).toStrictEqual({
          Name: 'mydb',
          TargetDatabase: { CatalogId: '123456789012', DatabaseName: 'sourcedb' },
        });
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/TargetDatabase/));
      }
    );

    it('update() DROPS the key when the desired side is unreadable and there is no previous block', async () => {
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        { DatabaseInput: { Name: 'mydb', TargetDatabase: {} } },
        { DatabaseInput: { Name: 'mydb' } },
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({ Name: 'mydb' });
    });

    it('update() WARNS with the shared refusal wording rather than failing', async () => {
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        { DatabaseInput: { Name: 'mydb', TargetDatabase: 'linked' } },
        { DatabaseInput: { Name: 'mydb' } },
        { replayingState: true }
      );

      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/TargetDatabase must be an object/));
    });

    it('update() RETAINS a usable previous permission list when the desired one has a bad entry', async () => {
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        {
          DatabaseInput: {
            Name: 'mydb',
            CreateTableDefaultPermissions: [{ Permissions: 'ALL' }],
          },
        },
        {
          DatabaseInput: {
            Name: 'mydb',
            CreateTableDefaultPermissions: [
              {
                Permissions: ['SELECT'],
                Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
              },
            ],
          },
        },
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({
        Name: 'mydb',
        CreateTableDefaultPermissions: [
          {
            Permissions: ['SELECT'],
            Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
          },
        ],
      });
      // The warning must say what a dropped block MEANS on a wholesale replace.
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/RESET/));
    });

    it('rejects a previous permission list that is itself unusable, silently', async () => {
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        { DatabaseInput: { Name: 'mydb', CreateTableDefaultPermissions: [{ Permissions: 'ALL' }] } },
        {
          DatabaseInput: {
            Name: 'mydb',
            CreateTableDefaultPermissions: [{ Principal: 'IAM_ALLOWED_PRINCIPALS' }],
          },
        },
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({ Name: 'mydb' });
      // The DESIRED side warned; the previous side is validated with the same
      // predicate but must not warn a second time about a historical record.
      expect(warn.mock.calls.filter((c) => /cannot read/.test(String(c[0])))).toHaveLength(1);
    });
  });

  describe('FederatedDatabase — the same ladder, its own arms', () => {
    // The FederatedDatabase arms are a hand-copy of the TargetDatabase ones, so
    // a `previous?.['TargetDatabase']` slip in them would fail no test without
    // these. Each case mirrors its TargetDatabase twin.
    it('create() refuses a non-object FederatedDatabase before any AWS call', async () => {
      await expect(
        provider.create('L', 'AWS::Glue::Database', {
          DatabaseInput: { Name: 'db', FederatedDatabase: 'external' },
        })
      ).rejects.toThrow(/FederatedDatabase must be an object/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('create() refuses an UNRESOLVED INTRINSIC FederatedDatabase at the boundary', async () => {
      // This case carried the name "readable-but-empty" while its fixture was
      // an intrinsic, so it was really testing the intrinsic arm all along.
      // Since issue #3032 that arm is refused by `requireConfigObject` before
      // the member check, with a message naming the cause; the genuinely empty
      // block is the separate case below.
      await expect(
        provider.create('L', 'AWS::Glue::Database', {
          DatabaseInput: { Name: 'db', FederatedDatabase: { Ref: 'Conn' } },
        })
      ).rejects.toThrow(/got an unresolved Ref intrinsic/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('create() refuses a readable-but-empty FederatedDatabase', async () => {
      // The coverage the case above used to be mis-named for: a container that
      // IS readable and simply declares nothing cdkd can send. It stays Glue's
      // own refusal -- the boundary guard has no complaint about it.
      await expect(
        provider.create('L', 'AWS::Glue::Database', {
          DatabaseInput: { Name: 'db', FederatedDatabase: {} },
        })
      ).rejects.toThrow(/FederatedDatabase declares no member cdkd can send/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('create() DOWNGRADES the FederatedDatabase refusal on a state replay', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create(
        'L',
        'AWS::Glue::Database',
        { DatabaseInput: { Name: 'db', FederatedDatabase: 'external' } },
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({ Name: 'db' });
    });

    it('update() retains the previous FederatedDatabase, not the previous TargetDatabase', async () => {
      // The copy-paste fence: a slip that reads the sibling key would produce a
      // FederatedDatabase carrying the LINK's members.
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        { DatabaseInput: { Name: 'mydb', FederatedDatabase: {} } },
        {
          DatabaseInput: {
            Name: 'mydb',
            TargetDatabase: { DatabaseName: 'sourcedb' },
            FederatedDatabase: { ConnectionName: 'conn', Identifier: 'ext' },
          },
        },
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({
        Name: 'mydb',
        FederatedDatabase: { ConnectionName: 'conn', Identifier: 'ext' },
      });
    });
  });

  describe('partial blocks and the member lists (regression round 3)', () => {
    // `namesSendable` used `some`, so ONE literal member licensed the whole
    // block and an intrinsic-valued sibling was dropped with no message: a
    // cross-account link silently retargeted at the caller's own catalog. Both
    // re-reviewers found it independently.
    it('create() refuses a block that MIXES sendable members with unreadable ones', async () => {
      await expect(
        provider.create('L', 'AWS::Glue::Database', {
          DatabaseInput: {
            Name: 'db',
            TargetDatabase: { DatabaseName: 'sourcedb', CatalogId: { Ref: 'Acct' } },
          },
        })
      ).rejects.toThrow(/declares no member cdkd can send|NARROWED/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('update() RETAINS the previous block rather than shipping the narrowed one', async () => {
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        {
          DatabaseInput: {
            Name: 'mydb',
            TargetDatabase: { DatabaseName: 'sourcedb', CatalogId: { Ref: 'Acct' } },
          },
        },
        {
          DatabaseInput: {
            Name: 'mydb',
            TargetDatabase: { DatabaseName: 'sourcedb', CatalogId: '123456789012' },
          },
        },
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({
        Name: 'mydb',
        TargetDatabase: { DatabaseName: 'sourcedb', CatalogId: '123456789012' },
      });
    });

    // The member-name lists (`TARGET_DATABASE_MEMBERS` /
    // `FEDERATED_DATABASE_MEMBERS`) must stay in step with the per-member
    // writes. Asserting each member ALONE fences BOTH directions: dropping a
    // name makes that block unsendable (refused), and adding one the builder
    // never writes makes the block build EMPTY.
    it.each([
      ['CatalogId', '123456789012'],
      ['DatabaseName', 'sourcedb'],
      ['Region', 'us-west-2'],
    ])('a TargetDatabase naming only %s reaches AWS', async (member, value) => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: { Name: 'db', TargetDatabase: { [member]: value } },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({
        Name: 'db',
        TargetDatabase: { [member]: value },
      });
    });

    it.each([
      ['ConnectionName', 'my-connection'],
      ['Identifier', 'ext'],
    ])('a FederatedDatabase naming only %s reaches AWS', async (member, value) => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: { Name: 'db', FederatedDatabase: { [member]: value } },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({
        Name: 'db',
        FederatedDatabase: { [member]: value },
      });
    });

    it('refuses a boolean and a non-finite number as leaf values', async () => {
      // `isSendableLeaf` accepts a string or a FINITE number only — the same
      // rule `catalogIdForApi` applies one indirection over.
      for (const bad of [true, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(
          provider.create('L', 'AWS::Glue::Database', {
            DatabaseInput: { Name: 'db', TargetDatabase: { DatabaseName: bad } },
          })
        ).rejects.toThrow(/declares no member cdkd can send|NARROWED/);
      }
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('coerces a numeric DataLakePrincipalIdentifier like every other leaf', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('L', 'AWS::Glue::Database', {
        DatabaseInput: {
          Name: 'db',
          CreateTableDefaultPermissions: [
            { Permissions: ['ALL'], Principal: { DataLakePrincipalIdentifier: 123456789012 } },
          ],
        },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual({
        Name: 'db',
        CreateTableDefaultPermissions: [
          { Permissions: ['ALL'], Principal: { DataLakePrincipalIdentifier: '123456789012' } },
        ],
      });
    });
  });

  describe('update() splits on the desired bag ORIGIN (issue #3740)', () => {
    // A template-path update (no context, or both flags false) REFUSES a
    // malformed block before ANY AWS call — the `GetDatabase` pre-read
    // included — because the block is template-borne and `DatabaseInput` is
    // mutable in place. The two state-borne callers keep the warn-and-retain
    // ladder the cases above pin.
    const malformed: Array<[string, Record<string, unknown>, RegExp]> = [
      ['a non-object TargetDatabase', { TargetDatabase: 'linked' }, /TargetDatabase must be an object/],
      [
        'an unresolved-intrinsic TargetDatabase',
        { TargetDatabase: { Ref: 'SomeDb' } },
        /got an unresolved Ref intrinsic/,
      ],
      ['an empty TargetDatabase', { TargetDatabase: {} }, /TargetDatabase declares no member/],
      [
        'a TargetDatabase mixing sendable and unreadable members',
        { TargetDatabase: { DatabaseName: 'sourcedb', CatalogId: { Ref: 'Acct' } } },
        /TargetDatabase declares no member/,
      ],
      ['an empty FederatedDatabase', { FederatedDatabase: {} }, /FederatedDatabase declares no member/],
      [
        'a non-array CreateTableDefaultPermissions',
        { CreateTableDefaultPermissions: 'ALL' },
        /CreateTableDefaultPermissions must be an array/,
      ],
      [
        'a CreateTableDefaultPermissions entry cdkd cannot read',
        { CreateTableDefaultPermissions: [{ Permissions: 'ALL' }] },
        /carries an entry cdkd cannot read/,
      ],
      [
        'a null CreateTableDefaultPermissions entry',
        { CreateTableDefaultPermissions: [null] },
        /carries an entry cdkd cannot read/,
      ],
    ];
    const previous = {
      DatabaseInput: {
        Name: 'mydb',
        TargetDatabase: { CatalogId: '123456789012', DatabaseName: 'sourcedb' },
        FederatedDatabase: { ConnectionName: 'conn', Identifier: 'ext' },
        CreateTableDefaultPermissions: [
          {
            Permissions: ['SELECT'],
            Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
          },
        ],
      },
    };
    const templatePaths: Array<[string, Record<string, unknown> | undefined]> = [
      ['no context', undefined],
      ['both flags false', { replayingState: false, desiredFromAwsReadback: false }],
    ];

    for (const [pathLabel, context] of templatePaths) {
      it.each(malformed)(
        `the template path (${pathLabel}) refuses %s before any AWS call`,
        async (_label, block, createMessage) => {
          const error = await provider
            .update(
              'L',
              'mydb',
              'AWS::Glue::Database',
              { DatabaseInput: { Name: 'mydb', ...block } },
              previous,
              context
            )
            .then(
              () => undefined,
              (e: unknown) => e
            );

          expect(error).toBeInstanceOf(ProvisioningError);
          const message = (error as Error).message;
          // The create-path refusal, then the "nothing applied" clause, and
          // NOT re-labelled as an AWS update failure by the call's own catch.
          expect(message).toMatch(createMessage);
          expect(message).toMatch(/\. Nothing was applied to Glue Database L; fix the template value$/);
          expect(message).not.toMatch(/^Failed to update Glue Database/);
          // The builder's own refusal is chained as the cause.
          const cause = (error as { cause?: unknown }).cause;
          expect(cause).toBeInstanceOf(Error);
          expect((cause as Error).message).toMatch(createMessage);
          expect(message.startsWith((cause as Error).message)).toBe(true);
          expect(mockSend).not.toHaveBeenCalled();
          expect(warn).not.toHaveBeenCalled();
        }
      );
    }

    it.each([
      ['replayingState', { replayingState: true }],
      ['desiredFromAwsReadback', { desiredFromAwsReadback: true }],
    ])('a %s update warns and retains the previous block instead', async (_label, context) => {
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        {
          DatabaseInput: {
            Name: 'mydb',
            TargetDatabase: 'linked',
            FederatedDatabase: previous.DatabaseInput.FederatedDatabase,
            CreateTableDefaultPermissions: previous.DatabaseInput.CreateTableDefaultPermissions,
          },
        },
        previous,
        context
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual(previous.DatabaseInput);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/TargetDatabase must be an object/));
    });

    it('a replayingState update warns and retains the previous list over a null permission entry', async () => {
      // A `null` entry used to throw a raw TypeError past the warn ladder, so
      // a rollback revert failed with a "fix the template" remedy.
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        {
          DatabaseInput: {
            ...previous.DatabaseInput,
            CreateTableDefaultPermissions: [null],
          },
        },
        previous,
        { replayingState: true }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual(previous.DatabaseInput);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/carries an entry cdkd cannot read/));
    });

    it('is NOT gated on a change: an unchanged malformed block is refused too', async () => {
      // UpdateDatabase replaces DatabaseInput wholesale, so the block is sent
      // on every update; retaining a previous side that is just as malformed
      // would DROP it and erase the live block.
      const bag = { DatabaseInput: { Name: 'mydb', Description: 'd2', TargetDatabase: {} } };
      await expect(
        provider.update('L', 'mydb', 'AWS::Glue::Database', bag, {
          DatabaseInput: { Name: 'mydb', Description: 'd1', TargetDatabase: {} },
        })
      ).rejects.toThrow(/Nothing was applied to Glue Database L/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a usable block still updates on the template path', async () => {
      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'L',
        'mydb',
        'AWS::Glue::Database',
        previous,
        { DatabaseInput: { Name: 'mydb' } },
        { replayingState: false, desiredFromAwsReadback: false }
      );

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toStrictEqual(previous.DatabaseInput);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('getDriftUnknownPaths()', () => {
    // AWS materializes a Lake Formation DEFAULT for a database that declared no
    // block, and the observedProperties baseline walks the key UNION - so a
    // record written before this member was read would report that default as
    // drift on EVERY existing database. Scoped out PER RESOURCE, the ELBv2
    // `Targets` shape.
    it('ignores CreateTableDefaultPermissions when the template declares none', () => {
      expect(
        provider.getDriftUnknownPaths('AWS::Glue::Database', {
          DatabaseInput: { Name: 'db' },
        })
      ).toEqual(['DatabaseInput.CreateTableDefaultPermissions']);
    });

    it('COMPARES it once the template declares it - including an empty list', () => {
      for (const declared of [[], [{ Permissions: ['ALL'] }]]) {
        expect(
          provider.getDriftUnknownPaths('AWS::Glue::Database', {
            DatabaseInput: { Name: 'db', CreateTableDefaultPermissions: declared },
          })
        ).toEqual([]);
      }
    });

    it('IGNORES it when the bag is absent or unreadable — this one key inverts the default', () => {
      // The usual rule is "default to COMPARING, hiding real drift is worse".
      // This key inverts it for a measured reason: AWS ALWAYS materializes a
      // Lake Formation default here, so a record cdkd cannot read a declaration
      // out of (an older import carrying only the top-level DatabaseName) would
      // report drift on EVERY run with no way to clear it.
      expect(provider.getDriftUnknownPaths('AWS::Glue::Database')).toEqual([
        'DatabaseInput.CreateTableDefaultPermissions',
      ]);
      expect(
        provider.getDriftUnknownPaths('AWS::Glue::Database', { DatabaseInput: 'malformed' })
      ).toEqual(['DatabaseInput.CreateTableDefaultPermissions']);
    });

    it('leaves the Table entry untouched', () => {
      expect(provider.getDriftUnknownPaths('AWS::Glue::Table')).toEqual(['OpenTableFormatInput']);
    });
  });

  describe('readCurrentState()', () => {
    it('surfaces all three blocks so drift can see them', async () => {
      mockSend.mockResolvedValueOnce({
        Database: {
          Name: 'mydb',
          Description: 'a db',
          Parameters: {},
          TargetDatabase: {
            CatalogId: '123456789012',
            DatabaseName: 'sourcedb',
            Region: 'us-west-2',
          },
          FederatedDatabase: { ConnectionName: 'conn', Identifier: 'ext' },
          CreateTableDefaultPermissions: [
            {
              Permissions: ['ALL'],
              Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
            },
          ],
        },
      });

      const result = await provider.readCurrentState('mydb', 'L', 'AWS::Glue::Database');

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetDatabaseCommand);
      expect(result).toEqual({
        DatabaseInput: {
          Name: 'mydb',
          Description: 'a db',
          Parameters: {},
          TargetDatabase: {
            CatalogId: '123456789012',
            DatabaseName: 'sourcedb',
            Region: 'us-west-2',
          },
          FederatedDatabase: { ConnectionName: 'conn', Identifier: 'ext' },
          CreateTableDefaultPermissions: [
            {
              Permissions: ['ALL'],
              Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
            },
          ],
        },
        DatabaseName: 'mydb',
      });
    });

    it('emits no placeholder for a database AWS reports none of them for', async () => {
      // EMIT-WHEN-PRESENT, unlike the always-emitted Description / Parameters:
      // AWS reports a Lake Formation DEFAULT `CreateTableDefaultPermissions`
      // for some catalogs and nothing for others, so a placeholder would have
      // to invent one of the two shapes and be wrong on the other population.
      mockSend.mockResolvedValueOnce({
        Database: { Name: 'plaindb', Description: '', Parameters: {} },
      });

      const result = await provider.readCurrentState('plaindb', 'L', 'AWS::Glue::Database');

      // `toStrictEqual`: `toEqual` ignores an `undefined`-valued key, and such a
      // key SURVIVES the structuredClone into state, where the drift union-walk
      // reads `Object.keys` and would see a key the other side lacks.
      expect(result).toStrictEqual({
        DatabaseInput: { Name: 'plaindb', Description: '', Parameters: {} },
        DatabaseName: 'plaindb',
      });
    });

    it('round-trips a resource link back through update() unchanged', async () => {
      // The `cdkd drift --revert` shape: the readback IS the desired bag, so a
      // member the read surfaces but the builder cannot send would be reported
      // as drift forever and re-issued on every revert.
      mockSend.mockResolvedValueOnce({
        Database: {
          Name: 'linkdb',
          Description: '',
          Parameters: {},
          TargetDatabase: { CatalogId: '123456789012', DatabaseName: 'sourcedb' },
        },
      });

      const observed = (await provider.readCurrentState(
        'linkdb',
        'L',
        'AWS::Glue::Database'
      )) as Record<string, unknown>;

      // Pin the READ side first. Without this the whole case is vacuous: pre-fix
      // the readback emitted no TargetDatabase and the builder sent none, so
      // read-side === write-side held trivially and the test would have passed
      // against the very bug it is named for.
      expect((observed['DatabaseInput'] as Record<string, unknown>)['TargetDatabase']).toEqual({
        CatalogId: '123456789012',
        DatabaseName: 'sourcedb',
      });

      mockSend.mockResolvedValueOnce({ Database: { Parameters: {} } });
      mockSend.mockResolvedValueOnce({});
      await provider.update('L', 'linkdb', 'AWS::Glue::Database', observed, observed);

      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateDatabaseCommand);
      expect(databaseInputOf(call![0])).toEqual(
        (observed['DatabaseInput'] as Record<string, unknown>) ?? {}
      );
    });
  });
});

describe('GlueProvider AWS::Glue::Database — an empty LocationUri is left out (#10022)', () => {
  const bag = (LocationUri?: unknown) => ({
    CatalogId: '123456789012',
    DatabaseInput: { Name: 'db', Description: '', ...(LocationUri !== undefined && { LocationUri }) },
  });
  let provider: GlueProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new GlueProvider();
    mockSend.mockResolvedValue({ Database: { Name: 'db' } });
  });

  const sent = (type: new (...args: never[]) => unknown) =>
    mockSend.mock.calls.map(([command]) => command).filter((command) => command instanceof type);

  it.each([
    ['', undefined],
    ['s3://bucket/path', 's3://bucket/path'],
  ])('create with %j', async (declared, expected) => {
    await provider.create('Db', 'AWS::Glue::Database', bag(declared));
    const input = databaseInputOf(sent(CreateDatabaseCommand)[0]);
    expect(input['LocationUri']).toBe(expected);
    expect('LocationUri' in input).toBe(expected !== undefined);
    expect(input['Description']).toBe('');
  });

  it('an update from a location to an empty one sends the input without it, which clears it', async () => {
    await provider.update('Db', 'db', 'AWS::Glue::Database', bag(''), bag('s3://bucket/path'));
    const input = databaseInputOf(sent(UpdateDatabaseCommand)[0]);
    expect('LocationUri' in input).toBe(false);
    expect(input['Description']).toBe('');
  });
});
