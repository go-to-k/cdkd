import type {
  UpdateUserPoolCommandInput,
  UserPoolPolicyType,
} from '@aws-sdk/client-cognito-identity-provider';
import { isUnusedAccountValidityRefusal } from './shared.js';

type Bag = Record<string, unknown>;

/**
 * A read returns one value as both TemporaryPasswordValidityDays and the deprecated
 * UnusedAccountValidityDays, and an update that changes it is refused while it carries both.
 * Which one a pool takes is not readable, and only a pool never given the first takes the second.
 */
export async function sendWithOnePasswordValidity(
  params: UpdateUserPoolCommandInput,
  live: Bag,
  send: (params: UpdateUserPoolCommandInput) => Promise<void>,
  readPolicies: () => Promise<UserPoolPolicyType | undefined>
): Promise<void> {
  const current = params.Policies?.PasswordPolicy?.TemporaryPasswordValidityDays;
  const deprecated = params.AdminCreateUserConfig?.UnusedAccountValidityDays;
  try {
    await send(params);
    return;
  } catch (error) {
    if (deprecated === undefined || !isUnusedAccountValidityRefusal(error)) throw error;
  }
  if (current === undefined) {
    // AWS keeps an omitted password policy, but refuses one that holds the validity alone.
    if (params.Policies?.PasswordPolicy) return send(withValidity(params, deprecated, undefined));
    const held = await readPolicies();
    const Policies = { ...held, ...params.Policies, PasswordPolicy: held?.PasswordPolicy };
    return send(withValidity({ ...params, Policies }, deprecated, undefined));
  }
  const days = current === liveValidityOf(live) ? deprecated : current;
  try {
    await send(withValidity(params, undefined, days));
  } catch (error) {
    if (!isUnusedAccountValidityRefusal(error)) throw error;
    await send(withValidity(params, days, undefined));
  }
}

function withValidity(
  params: UpdateUserPoolCommandInput,
  TemporaryPasswordValidityDays: number | undefined,
  UnusedAccountValidityDays: number | undefined
): UpdateUserPoolCommandInput {
  return {
    ...params,
    Policies: {
      ...params.Policies,
      PasswordPolicy: { ...params.Policies?.PasswordPolicy, TemporaryPasswordValidityDays },
    },
    AdminCreateUserConfig: { ...params.AdminCreateUserConfig, UnusedAccountValidityDays },
  };
}

function liveValidityOf(live: Bag): unknown {
  const policies = live['Policies'] as { PasswordPolicy?: Bag } | undefined;
  return policies?.PasswordPolicy?.['TemporaryPasswordValidityDays'];
}
