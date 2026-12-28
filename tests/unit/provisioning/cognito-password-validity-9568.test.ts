import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('@aws-sdk/client-cognito-identity-provider', async () => ({
  ...(await vi.importActual('@aws-sdk/client-cognito-identity-provider')),
  CognitoIdentityProviderClient: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));

import {
  DescribeUserPoolCommand,
  UpdateUserPoolCommand,
  type UpdateUserPoolCommandInput,
} from '@aws-sdk/client-cognito-identity-provider';
import { CognitoUserPoolProvider } from '../../../src/provisioning/providers/cognito-provider.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift.js';

/**
 * go-to-k/cdkd#9568: a pool that answers as measured on AWS, over every way it was set up, every
 * baseline a revert can hold and every value changed outside: the revert always lands.
 */
type Member = 'current' | 'deprecated';
const pool = { mode: 'current' as Member, days: 7, minimum: 8, adminOnly: false, updates: 0 };

const refusal = () =>
  Object.assign(
    new Error(
      'Please use TemporaryPasswordValidityDays in PasswordPolicy instead of UnusedAccountValidityDays'
    ),
    { name: 'InvalidParameterException', $metadata: { httpStatusCode: 400 }, $fault: 'client' }
  );

function update(input: UpdateUserPoolCommandInput): void {
  pool.updates++;
  const current = input.Policies?.PasswordPolicy?.TemporaryPasswordValidityDays;
  const deprecated = input.AdminCreateUserConfig?.UnusedAccountValidityDays;
  if (deprecated !== undefined) {
    const echoed = current === pool.days && deprecated === pool.days;
    if (!echoed && (current !== undefined || pool.mode === 'current')) throw refusal();
  } else if (current !== undefined) {
    pool.mode = 'current';
  }
  const policy = input.Policies?.PasswordPolicy;
  if (policy && policy.MinimumLength === undefined) {
    throw Object.assign(new Error("Value '0' at 'policies.passwordPolicy.minimumLength'"), {
      name: 'InvalidParameterException',
    });
  }
  pool.days = deprecated ?? current ?? 7;
  pool.adminOnly = input.AdminCreateUserConfig?.AllowAdminCreateUserOnly ?? false;
  pool.minimum = policy?.MinimumLength ?? pool.minimum;
}

const read = () => ({
  Policies: { PasswordPolicy: { MinimumLength: pool.minimum, TemporaryPasswordValidityDays: pool.days } },
  AdminCreateUserConfig: { AllowAdminCreateUserOnly: pool.adminOnly, UnusedAccountValidityDays: pool.days },
});

beforeEach(() => {
  pool.updates = 0;
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof UpdateUserPoolCommand) {
      update(command.input);
      return Promise.resolve({});
    }
    if (command instanceof DescribeUserPoolCommand) {
      return Promise.resolve({ UserPool: { Id: 'us-east-1_a', Arn: 'arn:aws:cognito-idp:::a', ...read() } });
    }
    return Promise.resolve({});
  });
});

async function revert(
  baseline: Record<string, unknown>,
  paths: readonly string[],
  preserveUntemplated: boolean
): Promise<void> {
  const live = read();
  const desired = buildRevertNewProperties(paths.map((path) => ({ path })) as never, baseline, live, {
    preserveUntemplated,
  });
  await new CognitoUserPoolProvider().update('Pool', 'us-east-1_a', 'AWS::Cognito::UserPool', desired, live, {
    desiredFromAwsReadback: true,
  });
}

const CURRENT = 'Policies.PasswordPolicy.TemporaryPasswordValidityDays';
const DEPRECATED = 'AdminCreateUserConfig.UnusedAccountValidityDays';
const BASELINES: ReadonlyArray<[string, (days: number) => Record<string, unknown>, string[]]> = [
  [
    'a snapshot of both members',
    (days) => ({
      Policies: { PasswordPolicy: { MinimumLength: 12, TemporaryPasswordValidityDays: days } },
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true, UnusedAccountValidityDays: days },
    }),
    [CURRENT, DEPRECATED],
  ],
  [
    'a template with the current member',
    (days) => ({ Policies: { PasswordPolicy: { MinimumLength: 12, TemporaryPasswordValidityDays: days } } }),
    [CURRENT],
  ],
  [
    'a template with the deprecated member',
    (days) => ({ AdminCreateUserConfig: { AllowAdminCreateUserOnly: true, UnusedAccountValidityDays: days } }),
    [DEPRECATED],
  ],
];

describe('reverting the temporary password validity of a user pool (#9568)', () => {
  for (const [label, baseline, paths] of BASELINES) {
    for (const mode of ['current', 'deprecated'] as const) {
      for (const [before, after] of [[3, 10], [10, 3], [7, 5], [5, 7]] as const) {
        it(`${label}, pool set by the ${mode} member, ${before} changed to ${after}`, async () => {
          Object.assign(pool, { mode, days: after, minimum: 12, adminOnly: true });
          await revert(baseline(before), paths, paths.length === 1);
          expect(pool).toMatchObject({ days: before, minimum: 12, adminOnly: true });
          // The template of such a pool can only ever change the member it was set up with.
          expect(pool.mode).toBe(mode);
        });
      }
      it(`${label}, pool set by the ${mode} member: another change sends once`, async () => {
        Object.assign(pool, { mode, days: 3, minimum: 12, adminOnly: true });
        const own = baseline(3);
        const policies = { PasswordPolicy: { MinimumLength: 8, TemporaryPasswordValidityDays: 3 } };
        await revert({ ...own, Policies: policies }, ['Policies.PasswordPolicy.MinimumLength'], paths.length === 1);
        expect(pool).toMatchObject({ days: 3, minimum: 8, updates: 1 });
      });
    }
  }

  it('rolls a pool back from the current member to a template with only the deprecated one', async () => {
    Object.assign(pool, { mode: 'current', days: 10, minimum: 12, adminOnly: false });
    const from = { Policies: { PasswordPolicy: { MinimumLength: 12, TemporaryPasswordValidityDays: 10 } } };
    const to = { AdminCreateUserConfig: { UnusedAccountValidityDays: 3 } };
    await new CognitoUserPoolProvider().update('Pool', 'us-east-1_a', 'AWS::Cognito::UserPool', to, from, {
      replayingState: true,
    });
    expect(pool).toMatchObject({ days: 3, minimum: 12 });
  });

  for (const tagsFirst of [true, false]) {
    it(`keeps the aws: tags of a pool migrated from CloudFormation, ${tagsFirst ? 'tags' : 'validity'} checked first`, async () => {
      Object.assign(pool, { mode: 'current', days: 10 });
      const held = { 'aws:cloudformation:stack-name': 'Old' };
      let sent: Record<string, string> | undefined;
      const checkTags = (input: UpdateUserPoolCommandInput): void => {
        if (input.UserPoolTags?.['aws:cloudformation:stack-name'] === 'Old') return;
        throw Object.assign(new Error('Caller is not allowed to mutate system tags'), {
          name: 'InvalidParameterException',
        });
      };
      mockSend.mockImplementation(async (command: unknown) => {
        if (!(command instanceof UpdateUserPoolCommand)) {
          return { UserPool: { Id: 'us-east-1_a', ...read(), UserPoolTags: held } };
        }
        if (tagsFirst) checkTags(command.input);
        const before = { ...pool };
        update(command.input);
        try {
          checkTags(command.input);
        } catch (error) {
          Object.assign(pool, before);
          throw error;
        }
        sent = command.input.UserPoolTags;
        return {};
      });
      await revert(BASELINES[0]![1](3), BASELINES[0]![2], false);
      expect(pool).toMatchObject({ days: 3, mode: 'current' });
      expect(sent).toMatchObject(held);
    });
  }

  it('relays any other refusal without a second try', async () => {
    Object.assign(pool, { mode: 'current', days: 10 });
    const other = Object.assign(new Error('Pool is busy'), { name: 'InvalidParameterException' });
    mockSend.mockImplementation((command: unknown) => {
      if (!(command instanceof UpdateUserPoolCommand)) return Promise.resolve({ UserPool: read() });
      pool.updates++;
      return Promise.reject(other);
    });
    await expect(revert(BASELINES[0]![1](3), BASELINES[0]![2], false)).rejects.toThrow();
    expect(pool.updates).toBe(1);
  });

  it('leaves a template that declares both to AWS, as CloudFormation does', async () => {
    Object.assign(pool, { mode: 'current', days: 10 });
    const provider = new CognitoUserPoolProvider();
    const template = BASELINES[0]![1](3);
    await expect(
      provider.update('Pool', 'us-east-1_a', 'AWS::Cognito::UserPool', template, {})
    ).rejects.toThrow();
    expect(pool.updates).toBe(1);
  });
});
