import type {
  WebAuthnFactorConfigurationType,
  SetUserPoolMfaConfigCommandInput,
  UserVerificationType,
  SmsConfigurationType,
  UserPoolMfaType,
  AuthFactorType,
} from '@aws-sdk/client-cognito-identity-provider';
import { type ConfigStringOptions, requireConfigString } from '../../config-shape.js';
import type { SecretMasker } from '../../../types/resource.js';
import { maskDeep } from '../../masked-retry-logger.js';

/** EmailMfaConfiguration has no Enabled flag: the block's presence enables EMAIL_OTP. */
export const MFA_FACTOR_SMS = 'SMS_MFA';

export const MFA_FACTOR_SOFTWARE_TOKEN = 'SOFTWARE_TOKEN_MFA';

export const MFA_FACTOR_EMAIL_OTP = 'EMAIL_OTP';

export const WEB_AUTHN_MULTI_FACTOR =
  'MULTI_FACTOR_WITH_USER_VERIFICATION' satisfies WebAuthnFactorConfigurationType;

export const MFA_CONFIGURATION_PATH = 'AWS::Cognito::UserPool MfaConfiguration';

export type DeclaredMfaConfigurationKind = 'absent' | 'blank' | 'refused' | 'usable';

export function classifyDeclaredMfaConfiguration(raw: unknown): DeclaredMfaConfigurationKind {
  if (raw === undefined) return 'absent';
  if (typeof raw !== 'string') return 'refused';
  return raw.trim() === '' ? 'blank' : 'usable';
}

/**
 * requireConfigString with a '' fallback returns blank strings verbatim; every MfaConfiguration
 * read must go through this fold.
 */
export function readDeclaredMfaConfiguration(raw: unknown, options: ConfigStringOptions): string {
  const value = requireConfigString(raw, '', MFA_CONFIGURATION_PATH, options);
  return value.trim() === '' ? '' : value;
}

/**
 * A mis-shaped EnabledMfas still declares a factor; treating it as absent defaults MFA to OFF,
 * which AWS silently accepts.
 */
export function readEnabledMfas(properties: Record<string, unknown>): {
  factors: string[] | undefined;
  declaresFactor: boolean;
  malformed: boolean;
  blank: boolean;
} {
  const raw = properties['EnabledMfas'];
  if (Array.isArray(raw)) {
    const factors = raw as string[];
    return { factors, declaresFactor: factors.length > 0, malformed: false, blank: false };
  }
  // null and '' declare no factor; treating them as intent sends a SetUserPoolMfaConfig that AWS
  // rejects.
  const malformed = raw !== undefined && raw !== null && raw !== '';
  return { factors: undefined, declaresFactor: malformed, malformed, blank: raw === '' };
}

/**
 * When true, create() must not send MfaConfiguration to CreateUserPool: AWS rejects ON/OPTIONAL
 * before the factor is enabled.
 */
export function hasMfaConfigProps(properties: Record<string, unknown>): boolean {
  return (
    readEnabledMfas(properties).declaresFactor ||
    !!(properties['WebAuthnRelyingPartyID'] as string | undefined) ||
    !!(properties['WebAuthnUserVerification'] as string | undefined) ||
    !!(properties['WebAuthnFactorConfiguration'] as string | undefined)
  );
}

const EMAIL_OTP_MESSAGE_KEYS = ['EmailAuthenticationMessage', 'EmailAuthenticationSubject'];

export function declaresEmailOtpFactor(properties: Record<string, unknown>): boolean {
  return readEnabledMfas(properties).factors?.includes(MFA_FACTOR_EMAIL_OTP) === true;
}

function declaresEmailOtpMessage(properties: Record<string, unknown>): boolean {
  return EMAIL_OTP_MESSAGE_KEYS.some((key) => !!properties[key]);
}

export function ignoredEmailOtpMessageKeys(properties: Record<string, unknown>): string[] {
  if (declaresEmailOtpFactor(properties)) return [];
  return EMAIL_OTP_MESSAGE_KEYS.filter((key) => !!properties[key]);
}

export function withoutIgnoredEmailOtpMessage(
  properties: Record<string, unknown>
): Record<string, unknown> {
  const ignored = ignoredEmailOtpMessageKeys(properties);
  if (ignored.length === 0) return properties;
  return Object.fromEntries(Object.entries(properties).filter(([key]) => !ignored.includes(key)));
}

/**
 * Under OFF, SMS_MFA and EMAIL_OTP readbacks are echoes AWS rejects if sent back. Keep EMAIL_OTP
 * on the previous side so the OFF reset is sent.
 */
export function withoutOffFactorEchoes(
  properties: Record<string, unknown>,
  { keepEmailOtp = false }: { keepEmailOtp?: boolean } = {}
): Record<string, unknown> {
  if (properties['MfaConfiguration'] !== 'OFF') return properties;
  const enabled = properties['EnabledMfas'];
  const isEcho = (factor: unknown): boolean =>
    factor === MFA_FACTOR_SMS || (!keepEmailOtp && factor === MFA_FACTOR_EMAIL_OTP);
  const dropsFactor = Array.isArray(enabled) && enabled.some(isEcho);
  const dropsMessage = !keepEmailOtp && EMAIL_OTP_MESSAGE_KEYS.some((key) => !!properties[key]);
  if (!dropsFactor && !dropsMessage) return properties;
  const kept = Object.fromEntries(
    Object.entries(properties).filter(
      ([key]) => keepEmailOtp || !EMAIL_OTP_MESSAGE_KEYS.includes(key)
    )
  );
  if (dropsFactor) kept['EnabledMfas'] = (enabled as unknown[]).filter((f) => !isEcho(f));
  return kept;
}

export function withOffEmailOtpCleared(
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (properties['MfaConfiguration'] !== 'OFF') return properties;
  const enabled = properties['EnabledMfas'];
  const listsEmail = Array.isArray(enabled) && enabled.includes(MFA_FACTOR_EMAIL_OTP);
  if (!listsEmail && !EMAIL_OTP_MESSAGE_KEYS.some((key) => !!properties[key])) return properties;
  const cleared: Record<string, unknown> = { ...properties };
  if (listsEmail) {
    cleared['EnabledMfas'] = (enabled as unknown[]).filter((f) => f !== MFA_FACTOR_EMAIL_OTP);
  }
  for (const key of EMAIL_OTP_MESSAGE_KEYS) if (key in cleared) cleared[key] = '';
  return cleared;
}

/**
 * UpdateUserPool OFF leaves the software-token and email-OTP blocks in place; a bare
 * SetUserPoolMfaConfig OFF clears them (the SMS block stays).
 */
export function clearsRemovedMfaConfig(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  declaredMfaConfiguration: string
): boolean {
  const resolvesOff =
    declaredMfaConfiguration === 'OFF' ||
    classifyDeclaredMfaConfiguration(properties['MfaConfiguration']) === 'absent';
  // A pool may hold the email factor from a message without EMAIL_OTP, so removing the message or
  // declaring OFF must still reset.
  const previousMessage = declaresEmailOtpMessage(previousProperties);
  const previousDeclaresFactor =
    readEnabledMfas(previousProperties).declaresFactor ||
    (previousMessage && !declaresEmailOtpMessage(properties)) ||
    (previousMessage &&
      declaredMfaConfiguration === 'OFF' &&
      previousProperties['MfaConfiguration'] !== 'OFF');
  return resolvesOff && !hasMfaConfigProps(properties) && previousDeclaresFactor;
}

export function buildMfaConfigRequest(
  physicalId: string,
  properties: Record<string, unknown>,
  logger?: { warn: (message: string) => void },
  declaredMfaConfiguration = '',
  maskSecrets: SecretMasker = (text) => text
): SetUserPoolMfaConfigCommandInput | undefined {
  const {
    factors: enabledMfas,
    declaresFactor,
    malformed: enabledMfasMalformed,
    blank: enabledMfasBlank,
  } = readEnabledMfas(properties);
  const warn = (message: string): void => logger?.warn(maskSecrets(message));
  // Gate on truthiness, not !== undefined: readCurrentState emits '' / [] placeholders.
  const emailMessage =
    (properties['EmailAuthenticationMessage'] as string | undefined) || undefined;
  const emailSubject =
    (properties['EmailAuthenticationSubject'] as string | undefined) || undefined;
  const webAuthnRpId = (properties['WebAuthnRelyingPartyID'] as string | undefined) || undefined;
  const webAuthnUserVerification =
    (properties['WebAuthnUserVerification'] as UserVerificationType | undefined) || undefined;
  const webAuthnFactorConfiguration =
    (properties['WebAuthnFactorConfiguration'] as WebAuthnFactorConfigurationType | undefined) ||
    undefined;

  // Must precede the early return so a message-only bag is still warned.
  const ignoredEmailKeys = ignoredEmailOtpMessageKeys(properties);
  if (ignoredEmailKeys.length > 0 && !enabledMfasMalformed) {
    warn(
      `UserPool ${physicalId}: ${ignoredEmailKeys.join(' and ')} ${
        ignoredEmailKeys.length > 1 ? 'are' : 'is'
      } ignored because EnabledMfas does not list ${MFA_FACTOR_EMAIL_OTP}, as CloudFormation ` +
        `ignores it: it is not sent and enables no email-OTP MFA factor (a pool an earlier cdkd ` +
        `release deployed with it keeps that factor until the message is removed or ` +
        `MfaConfiguration is set to OFF). Add ` +
        `${MFA_FACTOR_EMAIL_OTP} to EnabledMfas (it needs a DEVELOPER EmailConfiguration) to ` +
        `use it, or remove it.`
    );
  }

  if (!hasMfaConfigProps(properties)) return undefined;

  const request: SetUserPoolMfaConfigCommandInput = { UserPoolId: physicalId };

  const factors = new Set(enabledMfas ?? []);

  const unrecognizedFactors = [...factors].filter(
    (factor) =>
      factor !== MFA_FACTOR_SMS &&
      factor !== MFA_FACTOR_SOFTWARE_TOKEN &&
      factor !== MFA_FACTOR_EMAIL_OTP
  );

  if (factors.has(MFA_FACTOR_SOFTWARE_TOKEN)) {
    request.SoftwareTokenMfaConfiguration = { Enabled: true };
  }
  if (factors.has(MFA_FACTOR_SMS)) {
    request.SmsMfaConfiguration = {
      ...(properties['SmsConfiguration']
        ? { SmsConfiguration: properties['SmsConfiguration'] as SmsConfigurationType }
        : {}),
    };
  }
  if (declaresEmailOtpFactor(properties)) {
    request.EmailMfaConfiguration = {
      ...(emailMessage !== undefined ? { Message: emailMessage } : {}),
      ...(emailSubject !== undefined ? { Subject: emailSubject } : {}),
    };
  }
  if (
    webAuthnRpId !== undefined ||
    webAuthnUserVerification !== undefined ||
    webAuthnFactorConfiguration !== undefined
  ) {
    request.WebAuthnConfiguration = {
      ...(webAuthnRpId !== undefined ? { RelyingPartyId: webAuthnRpId } : {}),
      ...(webAuthnUserVerification !== undefined
        ? { UserVerification: webAuthnUserVerification }
        : {}),
      ...(webAuthnFactorConfiguration !== undefined
        ? { FactorConfiguration: webAuthnFactorConfiguration }
        : {}),
    };
  }

  // An omitted MfaConfiguration means OFF. Default on the declared factor, not the sent block, so
  // AWS refuses a bad factor; passkey-only pools need OFF.
  const enablesMfaFactor = declaresFactor;
  // `||`, not `??`: absent and refused values both arrive as ''.
  request.MfaConfiguration =
    (declaredMfaConfiguration as UserPoolMfaType) || (enablesMfaFactor ? 'OPTIONAL' : 'OFF');

  if (enabledMfasBlank) {
    warn(
      `UserPool ${physicalId}: EnabledMfas is an empty string, which declares no MFA factor and ` +
        `is treated as absent — a mangled Fn::Join or an empty String parameter collapses to ` +
        `this shape. Nothing is enabled from it and MfaConfiguration is ` +
        `${request.MfaConfiguration}; declare the factor names as a list (e.g. ` +
        `["${MFA_FACTOR_SOFTWARE_TOKEN}"]) if a factor was intended.`
    );
  }

  const anyFactorBlock = hasAnyMfaFactorBlock(request);

  // Mask before JSON.stringify: escaping hides secrets from the log sink, which also misses those
  // under 4 chars.
  const maskLeaves = (v: unknown): unknown => maskDeep(v, maskSecrets);
  const dropped: string[] = unrecognizedFactors.map(
    (f) => JSON.stringify(maskLeaves(f)) ?? String(f)
  );
  if (enabledMfasMalformed) {
    dropped.push(`${JSON.stringify(maskLeaves(properties['EnabledMfas']))} (not a list)`);
  }
  if (dropped.length > 0) {
    // The OFF message assumes the pre-flight already refused OFF with a factor block: keep the two
    // together.
    const consequence =
      request.MfaConfiguration === 'OFF'
        ? `MfaConfiguration is OFF, so this pool deploys with MFA DISABLED`
        : anyFactorBlock
          ? `MfaConfiguration is ${request.MfaConfiguration} and another factor block IS ` +
            `sent, so these entries are silently ignored rather than failing the call on ` +
            `their own`
          : `MfaConfiguration is ${request.MfaConfiguration} with no factor enabled, so AWS ` +
            `rejects this call rather than deploying the pool with MFA disabled`;
    warn(
      `UserPool ${physicalId}: EnabledMfas entries ${dropped.join(', ')} do not map to an MFA ` +
        `factor block (known: ${MFA_FACTOR_SMS}, ${MFA_FACTOR_SOFTWARE_TOKEN}, ` +
        `${MFA_FACTOR_EMAIL_OTP}); no factor is enabled from them. ${consequence}.`
    );
  }

  return request;
}

export function resolveSentMfaConfiguration(
  properties: Record<string, unknown>,
  declaredMfaConfiguration: string
): string | undefined {
  const request = buildMfaConfigRequest('', properties, undefined, declaredMfaConfiguration);
  if (request) return request.MfaConfiguration;
  return declaredMfaConfiguration || undefined;
}

/**
 * WebAuthnConfiguration is not an MFA factor: passkey-only pools send it with MfaConfiguration
 * OFF.
 */
export function hasAnyMfaFactorBlock(request: SetUserPoolMfaConfigCommandInput): boolean {
  return (
    request.SmsMfaConfiguration !== undefined ||
    request.SoftwareTokenMfaConfiguration !== undefined ||
    request.EmailMfaConfiguration !== undefined
  );
}

/** A deny-list on purpose: an allow-list would refuse factors AWS adds later. */
export const MFA_INCOMPATIBLE_FIRST_AUTH_FACTORS = [
  'EMAIL_OTP',
  'SMS_OTP',
] as const satisfies AuthFactorType[];

export function readAllowedFirstAuthFactors(properties: Record<string, unknown>): string[] {
  const signInPolicy = (properties['Policies'] as Record<string, unknown> | undefined)?.[
    'SignInPolicy'
  ] as Record<string, unknown> | undefined;
  const factors = signInPolicy?.['AllowedFirstAuthFactors'];
  if (!Array.isArray(factors)) return [];
  return factors.filter((factor): factor is string => typeof factor === 'string');
}
