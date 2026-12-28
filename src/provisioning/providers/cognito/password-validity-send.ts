import type { UpdateUserPoolCommandInput } from '@aws-sdk/client-cognito-identity-provider';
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
  send: (params: UpdateUserPoolCommandInput) => Promise<void>
): Promise<void> {
  const current = params.Policies?.PasswordPolicy?.TemporaryPasswordValidityDays;
  const deprecated = params.AdminCreateUserConfig?.UnusedAccountValidityDays;
  try {
    await send(params);
    return;
  } catch (error) {
    if (deprecated === undefined || !isUnusedAccountValidityRefusal(error)) throw error;
  }
  if (current === undefined) return send(withValidity(params, deprecated, undefined));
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
