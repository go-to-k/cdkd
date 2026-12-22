import {
  buildMfaConfigRequest,
  hasAnyMfaFactorBlock,
  MFA_CONFIGURATION_PATH,
  readAllowedFirstAuthFactors,
  MFA_INCOMPATIBLE_FIRST_AUTH_FACTORS,
  WEB_AUTHN_MULTI_FACTOR,
  readDeclaredMfaConfiguration,
  resolveSentMfaConfiguration,
} from './mfa-request.js';

/** Must list exactly the sub-keys toSdkUserPoolPolicies forwards. */
export const POLICIES_SUB_KEYS = ['PasswordPolicy', 'SignInPolicy'] as const;

type PoliciesSubKey = (typeof POLICIES_SUB_KEYS)[number];

/**
 * Must use the same truthiness gates as the wire (create/update and toSdkUserPoolPolicies), not a
 * presence test.
 */
export function sendsPoliciesSubKey(bag: Record<string, unknown>, subKey: PoliciesSubKey): boolean {
  const policies = bag['Policies'];
  if (!policies) return false;
  return Boolean((policies as Record<string, unknown>)[subKey]);
}

export const POLICIES_SUB_KEY_ANNOUNCEMENT: Record<
  PoliciesSubKey,
  { label: string; reset: string }
> = {
  PasswordPolicy: {
    label: 'password policy',
    reset:
      'the AWS default is MinimumLength: 8 with every character-class requirement enabled ' +
      'and TemporaryPasswordValidityDays: 7',
  },
  SignInPolicy: {
    label: 'sign-in policy',
    reset: 'the AWS default is AllowedFirstAuthFactors: [PASSWORD]',
  },
};

/**
 * No replayingState downgrade on purpose: AWS rejects these anyway. Do not widen ON to !== OFF:
 * AWS accepts EMAIL_OTP/SMS_OTP with OPTIONAL.
 * cfn-verdict: cognito-mfa-configuration-combos (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function describeUnsupportedMfaCombination(
  properties: Record<string, unknown>,
  declaredMfaConfiguration: string,
  liveFirstAuthFactors?: readonly string[]
): string | undefined {
  const request = buildMfaConfigRequest('', properties, undefined, declaredMfaConfiguration);

  if (request && request.MfaConfiguration === 'OFF' && hasAnyMfaFactorBlock(request)) {
    const blocks = [
      ...(request.SmsMfaConfiguration !== undefined ? ['SmsMfaConfiguration'] : []),
      ...(request.SoftwareTokenMfaConfiguration !== undefined
        ? ['SoftwareTokenMfaConfiguration']
        : []),
      ...(request.EmailMfaConfiguration !== undefined ? ['EmailMfaConfiguration'] : []),
    ];
    return (
      `${MFA_CONFIGURATION_PATH} is OFF while an MFA factor is configured ` +
      `(SetUserPoolMfaConfig would carry ${blocks.join(', ')}, built from EnabledMfas). AWS ` +
      `rejects that combination ("Invalid MFA configuration given, can't turn off MFA and ` +
      `configure an MFA together"), so cdkd refuses it before sending anything rather than ` +
      `leaving a partly-applied update behind. Set MfaConfiguration to ON or OPTIONAL (or ` +
      `remove it) to enable the declared factor. (If MFA is genuinely not wanted, remove ` +
      `EnabledMfas instead.)`
    );
  }

  if (!request || request.MfaConfiguration !== 'ON') return undefined;

  const fromTemplate = sendsFirstAuthFactorList(properties);
  const factors = fromTemplate
    ? readAllowedFirstAuthFactors(properties)
    : (liveFirstAuthFactors ?? []);
  const where = fromTemplate
    ? `Policies.SignInPolicy.AllowedFirstAuthFactors allows`
    : `the pool's LIVE Policies.SignInPolicy.AllowedFirstAuthFactors allows`;
  const liveNote = fromTemplate
    ? ''
    : ` (this template does not declare Policies.SignInPolicy.AllowedFirstAuthFactors, and ` +
      `UpdateUserPool PRESERVES an omitted sub-key, so the live list is what ` +
      `SetUserPoolMfaConfig meets)`;
  const partialApply =
    `and on an update the rest of the change has already been applied by the time it does, ` +
    `so cdkd refuses it before sending anything rather than leaving a partly-applied update ` +
    `behind.`;

  const denied: readonly string[] = MFA_INCOMPATIBLE_FIRST_AUTH_FACTORS;
  const offending = factors.filter((factor) => denied.includes(factor));
  if (offending.length > 0) {
    return fromTemplate
      ? `${MFA_CONFIGURATION_PATH} is ON while ` +
          `Policies.SignInPolicy.AllowedFirstAuthFactors allows ` +
          `${offending.join(', ')}. AWS rejects that combination ("Only PASSWORD and WEB_AUTHN ` +
          `(if configured) can be enabled as an auth factor if MFA is enabled"), and on an ` +
          `update the sign-in policy has already been applied by the time it does, so cdkd ` +
          `refuses it before sending anything rather than leaving a partly-applied update ` +
          `behind. Remove ${offending.join(', ')} from ` +
          `Policies.SignInPolicy.AllowedFirstAuthFactors, leaving PASSWORD. (Setting ` +
          `MfaConfiguration to OPTIONAL or OFF also clears the conflict, but weakens MFA.)`
      : `${MFA_CONFIGURATION_PATH} is ON while ${where} ${offending.join(', ')}${liveNote}. ` +
          `AWS rejects that combination ("Only PASSWORD and WEB_AUTHN (if configured) can be ` +
          `enabled as an auth factor if MFA is enabled"), ${partialApply} Declare ` +
          `Policies.SignInPolicy with AllowedFirstAuthFactors that leave out ` +
          `${offending.join(', ')} (for example [PASSWORD]) -- removing the block cannot remove ` +
          `a factor. (Setting MfaConfiguration to OPTIONAL or OFF also clears the conflict, but ` +
          `weakens MFA.)`;
  }

  if (
    factors.includes('WEB_AUTHN') &&
    request.WebAuthnConfiguration?.FactorConfiguration !== WEB_AUTHN_MULTI_FACTOR
  ) {
    return (
      `${MFA_CONFIGURATION_PATH} is ON while ${where} WEB_AUTHN${liveNote} and ` +
      `WebAuthnFactorConfiguration is not ${WEB_AUTHN_MULTI_FACTOR}. AWS rejects that ` +
      `combination ("Cannot set WebAuthn factor configuration to SINGLE_FACTOR if MFA is ` +
      `required and WebAuthn is an allowed first auth factor"), ${partialApply} Set ` +
      `WebAuthnFactorConfiguration to ${WEB_AUTHN_MULTI_FACTOR}, which is the only value AWS ` +
      `accepts beside MFA ON, or ${
        fromTemplate
          ? 'remove WEB_AUTHN from Policies.SignInPolicy.AllowedFirstAuthFactors'
          : 'declare Policies.SignInPolicy with AllowedFirstAuthFactors that leave out WEB_AUTHN'
      }. (Setting MfaConfiguration to OPTIONAL also clears the conflict, but weakens MFA.)`
    );
  }

  return undefined;
}

/**
 * UpdateUserPool keeps the live factor list when SignInPolicy omits AllowedFirstAuthFactors (even
 * SignInPolicy: {}).
 */
function sendsFirstAuthFactorList(properties: Record<string, unknown>): boolean {
  if (!sendsPoliciesSubKey(properties, 'SignInPolicy')) return false;
  const signInPolicy = (properties['Policies'] as Record<string, unknown>)[
    'SignInPolicy'
  ] as Record<string, unknown>;
  return Array.isArray(signInPolicy['AllowedFirstAuthFactors']);
}

export function mfaPreflightNeedsLiveSignInPolicy(
  properties: Record<string, unknown>,
  declaredMfaConfiguration: string
): boolean {
  const request = buildMfaConfigRequest('', properties, undefined, declaredMfaConfiguration);
  return request?.MfaConfiguration === 'ON' && !sendsFirstAuthFactorList(properties);
}

/**
 * Lowering MFA from ON while adding EMAIL_OTP/SMS_OTP keeps the usual order on purpose:
 * CloudFormation rolls that edit back too.
 */
export function mfaMayNeedToPrecedeUpdateUserPool(
  properties: Record<string, unknown>,
  declaredMfaConfiguration: string
): boolean {
  const request = buildMfaConfigRequest('', properties, undefined, declaredMfaConfiguration);
  return (
    request?.MfaConfiguration === 'ON' &&
    request.WebAuthnConfiguration?.FactorConfiguration === WEB_AUTHN_MULTI_FACTOR &&
    readAllowedFirstAuthFactors(properties).includes('WEB_AUTHN')
  );
}

/**
 * Must feed both effectiveProperties and canonicalizeDesiredProperties, else phantom drift. Do not
 * fill in an absent value.
 */
export function narrowMfaConfiguration(
  properties: Record<string, unknown>
): Record<string, unknown> {
  const raw = properties['MfaConfiguration'];
  if (raw === undefined) return properties;
  const declared = readDeclaredMfaConfiguration(raw, { onUnusable: () => {} });
  const sent = resolveSentMfaConfiguration(properties, declared);
  if (sent === raw) return properties;
  if (sent === undefined) {
    const withoutMfaConfiguration = { ...properties };
    delete withoutMfaConfiguration['MfaConfiguration'];
    return withoutMfaConfiguration;
  }
  return { ...properties, MfaConfiguration: sent };
}
