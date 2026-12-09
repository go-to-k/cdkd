/**
 * go-to-k/cdkd#7898: an `AWS::IAM::User` template that removes
 * `LoginProfile.PasswordResetRequired` (the profile kept) sent
 * `UpdateLoginProfile { PasswordResetRequired: false }`, lifting a forced
 * password reset. CloudFormation keeps the live flag (measured: `true` stayed
 * `true`), and IAM's `UpdateLoginProfile` keeps it when the member is omitted
 * (measured on a throwaway user: a password-only update left `true`).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateLoginProfileCommand,
  GetLoginProfileCommand,
  GetUserCommand,
  UpdateLoginProfileCommand,
} from '@aws-sdk/client-iam';

const mockSend = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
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
import {
  clearOwnWriteRemovals,
  recordOwnWriteRemoval,
} from '../../../src/provisioning/own-write-removals.js';

const TYPE = 'AWS::IAM::User';
const PW = 'pw-1';

beforeEach(() => {
  mockSend.mockReset();
  warn.mockReset();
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
  context?: UpdateContext
) =>
  new IAMUserGroupProvider().update(
    'User',
    'alice',
    TYPE,
    { UserName: 'alice', ...(next && { LoginProfile: next }) },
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

describe('LoginProfile.PasswordResetRequired on a template update', () => {
  it('sends nothing when the template removes it, as CloudFormation keeps the live flag', async () => {
    await update({ Password: PW }, { Password: PW, PasswordResetRequired: true });
    expect(profileWrites()).toEqual([]);
  });

  it('leaves it out of a password change when the template declares none', async () => {
    await update({ Password: 'pw-2' }, { Password: PW, PasswordResetRequired: true });
    expect(profileWrites()).toEqual([
      ['UpdateLoginProfileCommand', { UserName: 'alice', Password: 'pw-2' }],
    ]);
  });

  // A record without the flag may follow a kept removal (IAM still `true`),
  // so an explicit `false` is sent rather than assumed.
  it.each([false, 'false', true])(
    'sends a declared %s against a record that declares none',
    async (flag) => {
      await update({ Password: PW, PasswordResetRequired: flag }, { Password: PW });
      expect(profileWrites()).toEqual([
        [
          'UpdateLoginProfileCommand',
          { UserName: 'alice', PasswordResetRequired: flag === true },
        ],
      ]);
    }
  );

  it('sends a changed declared flag', async () => {
    await update(
      { Password: PW, PasswordResetRequired: false },
      { Password: PW, PasswordResetRequired: true }
    );
    expect(profileWrites()).toEqual([
      ['UpdateLoginProfileCommand', { UserName: 'alice', PasswordResetRequired: false }],
    ]);
  });

  it.each([
    ['the same flag', { PasswordResetRequired: true }, { PasswordResetRequired: true }],
    ['the same flag spelled as a string', { PasswordResetRequired: 'true' }, { PasswordResetRequired: true }],
    ['no flag on either side', {}, {}],
  ])('sends nothing for %s', async (_label, next, prev) => {
    await update({ Password: PW, ...next }, { Password: PW, ...prev });
    expect(profileWrites()).toEqual([]);
  });

  it("still creates a new profile at IAM's default when the template declares no flag", async () => {
    await update({ Password: PW }, undefined);
    expect(profileWrites()).toEqual([
      [
        'CreateLoginProfileCommand',
        { UserName: 'alice', Password: PW, PasswordResetRequired: false },
      ],
    ]);
  });

  it('a template update never reads a snapshot for a removed flag', async () => {
    await update({ Password: PW }, { Password: PW, PasswordResetRequired: true }, {
      restoredObservedProperties: { LoginProfile: { PasswordResetRequired: false } },
    });
    expect(profileWrites()).toEqual([]);
  });
});

/**
 * The class over its input space: whatever the recorded side holds and
 * whether the password changes, a template that omits the flag never sends
 * one on update, and the call is made only for a password change.
 */
describe('generated: an omitted flag is never written on a template update', () => {
  const recordedFlags: Array<unknown> = [undefined, true, false, 'true', 'false', null];
  const cases = recordedFlags.flatMap((recorded) =>
    [false, true].flatMap((passwordChanged) =>
      [undefined, null].map((nextFlag) => ({ recorded, passwordChanged, nextFlag }))
    )
  );
  it.each(cases)(
    'recorded $recorded, password changed $passwordChanged, desired $nextFlag',
    async ({ recorded, passwordChanged, nextFlag }) => {
      await update(
        {
          Password: passwordChanged ? 'pw-2' : PW,
          ...(nextFlag !== undefined && { PasswordResetRequired: nextFlag }),
        },
        { Password: PW, ...(recorded !== undefined && { PasswordResetRequired: recorded }) }
      );
      const writes = profileWrites();
      expect(writes.every(([, input]) => !('PasswordResetRequired' in input))).toBe(true);
      expect(writes.length).toBe(passwordChanged ? 1 : 0);
      expect(warn).not.toHaveBeenCalled();
    }
  );
});

describe('rollback revert (replayingState) to a record without the flag', () => {
  const replay = (restoredObservedProperties?: Record<string, unknown>): UpdateContext => ({
    replayingState: true,
    ...(restoredObservedProperties && { restoredObservedProperties }),
  });

  it.each([true, false])(
    'puts back the observed %s the failed deploy changed',
    async (observed) => {
      await update(
        { Password: PW },
        { Password: PW, PasswordResetRequired: !observed },
        replay({ LoginProfile: { PasswordResetRequired: observed } })
      );
      expect(profileWrites()).toEqual([
        ['UpdateLoginProfileCommand', { UserName: 'alice', PasswordResetRequired: observed }],
      ]);
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it('sends nothing when the failed deploy declared no flag either', async () => {
    await update(
      { Password: PW },
      { Password: PW },
      replay({ LoginProfile: { PasswordResetRequired: true } })
    );
    expect(profileWrites()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['no snapshot', undefined],
    ['a snapshot without LoginProfile', {}],
    ['a snapshot LoginProfile without the flag', { LoginProfile: {} }],
    ['a null LoginProfile', { LoginProfile: null }],
    ['a redacted LoginProfile', { LoginProfile: '***' }],
    ['a redacted flag', { LoginProfile: { PasswordResetRequired: '***' } }],
    ['a non-boolean flag', { LoginProfile: { PasswordResetRequired: 'yes' } }],
  ])('keeps the live flag and warns on %s', async (_label, observed) => {
    await update(
      { Password: PW },
      { Password: PW, PasswordResetRequired: true },
      replay(observed)
    );
    expect(profileWrites()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toMatch(/declares no PasswordResetRequired .* no usable pre-deploy/);
    expect(message).not.toContain(PW);
  });

  it('re-creates a profile the failed deploy deleted with the observed flag', async () => {
    await update(
      { Password: PW },
      undefined,
      replay({ LoginProfile: { PasswordResetRequired: true } })
    );
    expect(profileWrites()).toEqual([
      [
        'CreateLoginProfileCommand',
        { UserName: 'alice', Password: PW, PasswordResetRequired: true },
      ],
    ]);
  });

  it("re-creates it at IAM's default, and says so, without a usable reading", async () => {
    await update({ Password: PW }, undefined, replay(undefined));
    expect(profileWrites()).toEqual([
      [
        'CreateLoginProfileCommand',
        { UserName: 'alice', Password: PW, PasswordResetRequired: false },
      ],
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain(PW);
  });

  it('sends a declared restored flag as written, whatever the snapshot says', async () => {
    await update(
      { Password: PW, PasswordResetRequired: false },
      { Password: PW, PasswordResetRequired: true },
      replay({ LoginProfile: { PasswordResetRequired: true } })
    );
    expect(profileWrites()).toEqual([
      ['UpdateLoginProfileCommand', { UserName: 'alice', PasswordResetRequired: false }],
    ]);
  });
});

describe('readback and drift for a record without the flag', () => {
  const read = async (live: boolean | 'none', properties: Record<string, unknown>) => {
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof GetUserCommand) {
        return { User: { UserName: 'alice', Path: '/' } };
      }
      if (command instanceof GetLoginProfileCommand) {
        if (live === 'none') {
          const { NoSuchEntityException } = await import('@aws-sdk/client-iam');
          throw new NoSuchEntityException({ message: 'none', $metadata: {} });
        }
        return { LoginProfile: { UserName: 'alice', PasswordResetRequired: live } };
      }
      return {};
    });
    const provider = new IAMUserGroupProvider();
    (provider as unknown as { ownWriteRereadDelaysMs: number[] }).ownWriteRereadDelaysMs = [];
    return (await provider.readCurrentState('alice', 'L', TYPE, properties, {
      afterOwnWrite: true,
    })) as Record<string, unknown>;
  };

  it('captures the kept live flag right after its own write (the rollback snapshot)', async () => {
    const result = await read(true, { LoginProfile: { Password: PW } });
    expect(result['LoginProfile']).toEqual({ PasswordResetRequired: true });
  });

  it("captures IAM's default for a profile not visible yet", async () => {
    const result = await read('none', { LoginProfile: { Password: PW } });
    expect(result['LoginProfile']).toEqual({ PasswordResetRequired: false });
  });

  // Security review: a rollback revert DOES send the flag for a record that
  // declares none; a capture still reading the old flag must not freeze it
  // into the snapshot the next rollback restores.
  it.each([
    [true, false],
    [false, true],
  ])(
    'records the %s a rollback revert sent, over a capture still reading %s',
    async (sent, stale) => {
      await update(
        { Password: PW },
        { Password: PW, PasswordResetRequired: !sent },
        {
          replayingState: true,
          restoredObservedProperties: { LoginProfile: { PasswordResetRequired: sent } },
        }
      );
      const result = await read(stale, { LoginProfile: { Password: PW } });
      expect(result['LoginProfile']).toEqual({ PasswordResetRequired: sent });
    }
  );

  it('records the flag a re-created profile was sent while it is not visible yet', async () => {
    await update({ Password: PW }, undefined, {
      replayingState: true,
      restoredObservedProperties: { LoginProfile: { PasswordResetRequired: true } },
    });
    const result = await read('none', { LoginProfile: { Password: PW } });
    expect(result['LoginProfile']).toEqual({ PasswordResetRequired: true });
  });

  it("a create drops a note a same-named user's earlier update left behind", async () => {
    recordOwnWriteRemoval(TYPE, 'alice', 'LoginProfile.PasswordResetRequired', 'false');
    await new IAMUserGroupProvider().create('User', TYPE, {
      UserName: 'alice',
      LoginProfile: { Password: PW },
    });
    const result = await read(true, { LoginProfile: { Password: PW } });
    expect(result['LoginProfile']).toEqual({ PasswordResetRequired: true });
  });

  it('a note never rewrites a record that declares the flag', async () => {
    recordOwnWriteRemoval(TYPE, 'alice', 'LoginProfile.PasswordResetRequired', 'true');
    const result = await read(false, {
      LoginProfile: { Password: PW, PasswordResetRequired: false },
    });
    expect(result['LoginProfile']).toEqual({ PasswordResetRequired: false });
  });

  it('a template update notes nothing, so the capture keeps the live flag', async () => {
    await update({ Password: 'pw-2' }, { Password: PW, PasswordResetRequired: true });
    const result = await read(true, { LoginProfile: { Password: PW } });
    expect(result['LoginProfile']).toEqual({ PasswordResetRequired: true });
  });

  it('a declared flag still keeps the declared shape on that capture', async () => {
    const result = await read(true, { LoginProfile: { Password: PW, PasswordResetRequired: false } });
    expect(result['LoginProfile']).toEqual({ PasswordResetRequired: false });
  });

  it.each([
    ['a profile without the flag', { LoginProfile: { Password: PW } }, true],
    ['a null flag', { LoginProfile: { Password: PW, PasswordResetRequired: null } }, true],
    ['a declared flag', { LoginProfile: { Password: PW, PasswordResetRequired: true } }, false],
    ['no profile', {}, false],
    ['no record', undefined, false],
  ])('drift skips the flag only for %s', (_label, properties, skipped) => {
    const paths = new IAMUserGroupProvider().getDriftUnknownPaths(TYPE, properties);
    expect(paths).toContain('LoginProfile.Password');
    expect(paths.includes('LoginProfile.PasswordResetRequired')).toBe(skipped);
  });
});
