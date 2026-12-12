/**
 * go-to-k/cdkd#8111: an `AWS::IAM::User` is kept on its SDK provider, since
 * Cloud Control's handler re-sends the login profile's password on every
 * update (resetting `PasswordResetRequired`), so the provider sends
 * `LoginProfile.MaxSigninSessionDuration` itself, and an update re-sends the
 * password only when `LoginProfile` changed as written.
 *
 * Measured (us-east-1): a CloudFormation stack update removing the member
 * (the profile kept) took a user at 7200 to 43200, what `GetLoginProfile`
 * reads for a profile that never set it and after
 * `ResetMaxSigninSessionDuration`. A CloudFormation update changing only the
 * member sent the declared `PasswordResetRequired` along with it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateLoginProfileCommand,
  GetLoginProfileCommand,
  GetUserCommand,
  UpdateLoginProfileCommand,
} from '@aws-sdk/client-iam';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import type { UpdateContext } from '../../../src/types/resource.js';
import { clearOwnWriteRemovals } from '../../../src/provisioning/own-write-removals.js';

const TYPE = 'AWS::IAM::User';
const PW = 'pw-1';
const REF = '{{resolve:secretsmanager:user-password:SecretString:password::}}';

beforeEach(() => {
  mockSend.mockReset();
  clearOwnWriteRemovals(TYPE, 'alice');
  mockSend.mockImplementation(async (command: unknown) => {
    if (command instanceof GetUserCommand) {
      return { User: { UserName: 'alice', Arn: 'arn:aws:iam::123456789012:user/alice' } };
    }
    return {};
  });
});

const update = (
  next: Record<string, unknown> | undefined,
  prev: Record<string, unknown> | undefined,
  context?: UpdateContext,
  extra: Record<string, unknown> = {}
) =>
  new IAMUserGroupProvider().update(
    'User',
    'alice',
    TYPE,
    { UserName: 'alice', ...extra, ...(next && { LoginProfile: next }) },
    { UserName: 'alice', ...(prev && { LoginProfile: prev }) },
    context
  );

/** Every login profile write, as `[command, input]`. */
function profileWrites(): Array<[string, Record<string, unknown>]> {
  return mockSend.mock.calls
    .map((c) => c[0] as object)
    .filter((c) => c instanceof UpdateLoginProfileCommand || c instanceof CreateLoginProfileCommand)
    .map((c) => [
      c.constructor.name,
      (c as UpdateLoginProfileCommand | CreateLoginProfileCommand).input as Record<string, unknown>,
    ]);
}

describe('LoginProfile.MaxSigninSessionDuration on create', () => {
  it.each([
    ['a number', 7200, { MaxSigninSessionDuration: 7200 }],
    ['a numeric string', '7200', { MaxSigninSessionDuration: 7200 }],
    ['absent', undefined, {}],
    ['null', null, {}],
  ])('sends %s as declared', async (_label, declared, members) => {
    await new IAMUserGroupProvider().create('User', TYPE, {
      UserName: 'alice',
      LoginProfile: { Password: PW, MaxSigninSessionDuration: declared },
    });
    expect(profileWrites()).toEqual([
      [
        'CreateLoginProfileCommand',
        { UserName: 'alice', Password: PW, PasswordResetRequired: false, ...members },
      ],
    ]);
  });

  it('sends it when an update creates the profile', async () => {
    await update({ Password: PW, MaxSigninSessionDuration: 3600 }, undefined);
    expect(profileWrites()).toEqual([
      [
        'CreateLoginProfileCommand',
        { UserName: 'alice', Password: PW, PasswordResetRequired: false, MaxSigninSessionDuration: 3600 },
      ],
    ]);
  });
});

describe('LoginProfile.MaxSigninSessionDuration on a template update', () => {
  it('sends a changed value alone, without the password', async () => {
    await update(
      { Password: PW, MaxSigninSessionDuration: 3600 },
      { Password: PW, MaxSigninSessionDuration: 7200 }
    );
    expect(profileWrites()).toEqual([
      ['UpdateLoginProfileCommand', { UserName: 'alice', MaxSigninSessionDuration: 3600 }],
    ]);
  });

  // CloudFormation sent the declared flag along with a duration change (measured).
  it('carries the declared flag with it', async () => {
    await update(
      { Password: PW, PasswordResetRequired: false, MaxSigninSessionDuration: 3600 },
      { Password: PW, PasswordResetRequired: false }
    );
    expect(profileWrites()).toEqual([
      [
        'UpdateLoginProfileCommand',
        { UserName: 'alice', PasswordResetRequired: false, MaxSigninSessionDuration: 3600 },
      ],
    ]);
  });

  it('resets a removed value to the default, as CloudFormation does', async () => {
    await update({ Password: PW }, { Password: PW, MaxSigninSessionDuration: 7200 });
    expect(profileWrites()).toEqual([
      ['UpdateLoginProfileCommand', { UserName: 'alice', ResetMaxSigninSessionDuration: true }],
    ]);
  });

  it.each([
    ['the same number', 7200, 7200],
    ['a number against its string spelling', 7200, '7200'],
    ['neither side declaring it', undefined, undefined],
  ])('sends nothing for %s', async (_label, next, prev) => {
    await update(
      { Password: PW, MaxSigninSessionDuration: next },
      { Password: PW, MaxSigninSessionDuration: prev }
    );
    expect(profileWrites()).toEqual([]);
  });

  // The first SDK update of a user Cloud Control recorded: the record is the
  // same template bag, so nothing about the profile is sent.
  it('sends nothing for a Cloud Control record returning with the profile unchanged', async () => {
    const profile = { Password: PW, PasswordResetRequired: true, MaxSigninSessionDuration: 7200 };
    await update(profile, profile, { sdkMigration: true, changedProperties: new Set(['Tags']) } as UpdateContext, {
      Tags: [{ Key: 'k', Value: 'v' }],
    });
    expect(profileWrites()).toEqual([]);
  });
});

describe('a secret-derived password (recorded as its reference)', () => {
  const next = { Password: 'resolved-secret', PasswordResetRequired: true };
  const prev = { Password: REF, PasswordResetRequired: true };

  it('is not re-sent by an update that leaves LoginProfile unchanged as written', async () => {
    await update(next, prev, { changedProperties: new Set(['Tags']) });
    expect(profileWrites()).toEqual([]);
  });

  it('is sent when LoginProfile changed as written (a new reference, or a newer secret version)', async () => {
    await update(next, prev, { changedProperties: new Set(['LoginProfile']) });
    expect(profileWrites()).toEqual([
      [
        'UpdateLoginProfileCommand',
        { UserName: 'alice', Password: 'resolved-secret', PasswordResetRequired: true },
      ],
    ]);
  });

  it('a duration-only change as written sends no password when the values match', async () => {
    await update(
      { Password: PW, MaxSigninSessionDuration: 3600 },
      { Password: PW },
      { changedProperties: new Set(['LoginProfile']) }
    );
    expect(profileWrites()).toEqual([
      ['UpdateLoginProfileCommand', { UserName: 'alice', MaxSigninSessionDuration: 3600 }],
    ]);
  });

  // A rollback revert or a direct call carries no set: both bags are compared.
  it('is compared value to value without the set', async () => {
    await update(next, prev);
    expect(profileWrites()).toEqual([
      [
        'UpdateLoginProfileCommand',
        { UserName: 'alice', Password: 'resolved-secret', PasswordResetRequired: true },
      ],
    ]);
  });
});

describe('readCurrentState', () => {
  const read = async (
    live: number | 'none',
    properties: Record<string, unknown>,
    afterOwnWrite = false
  ) => {
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof GetUserCommand) {
        return { User: { UserName: 'alice', Path: '/' } };
      }
      if (command instanceof GetLoginProfileCommand) {
        if (live === 'none') {
          const { NoSuchEntityException } = await import('@aws-sdk/client-iam');
          throw new NoSuchEntityException({ message: 'none', $metadata: {} });
        }
        return {
          LoginProfile: { UserName: 'alice', PasswordResetRequired: false, MaxSigninSessionDuration: live },
        };
      }
      return {};
    });
    const provider = new IAMUserGroupProvider();
    (provider as unknown as { ownWriteRereadDelaysMs: number[] }).ownWriteRereadDelaysMs = [];
    return (await provider.readCurrentState(
      'alice',
      'L',
      TYPE,
      properties,
      afterOwnWrite ? { afterOwnWrite: true } : undefined
    )) as Record<string, unknown>;
  };

  it('reads the live value where the record declares it', async () => {
    const result = await read(3600, {
      LoginProfile: { Password: PW, PasswordResetRequired: false, MaxSigninSessionDuration: 7200 },
    });
    expect(result['LoginProfile']).toEqual({
      PasswordResetRequired: false,
      MaxSigninSessionDuration: 3600,
    });
  });

  it("leaves out IAM's default where the record declares none", async () => {
    const result = await read(43200, { LoginProfile: { Password: PW, PasswordResetRequired: false } });
    expect(result['LoginProfile']).toEqual({ PasswordResetRequired: false });
  });

  it.each([
    ['a declared flag', { PasswordResetRequired: false }],
    ['no declared flag', {}],
  ])(
    'records the declared value over a lagging read right after its own write, with %s',
    async (_label, flag) => {
      const result = await read(
        43200,
        { LoginProfile: { Password: PW, ...flag, MaxSigninSessionDuration: '7200' } },
        true
      );
      expect(result['LoginProfile']).toEqual({
        PasswordResetRequired: false,
        MaxSigninSessionDuration: 7200,
      });
    }
  );

  it('records the settled read right after its own write', async () => {
    const result = await read(
      7200,
      { LoginProfile: { Password: PW, PasswordResetRequired: false, MaxSigninSessionDuration: 7200 } },
      true
    );
    expect(result['LoginProfile']).toEqual({
      PasswordResetRequired: false,
      MaxSigninSessionDuration: 7200,
    });
  });
});
