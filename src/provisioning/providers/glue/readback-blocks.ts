/**
 * Keep only named members so credentials never enter a baseline or revert; a revert sends
 * SecretArn, never template credentials.
 */
import { asRecord } from './shared.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

type Bag = Record<string, unknown>;

function pick(value: unknown, keys: readonly string[]): Bag | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const out: Bag = {};
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) out[key] = record[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** UpdateConnection refuses a block without AuthenticationType. */
export function authenticationConfigurationAsCfn(value: unknown): Bag | undefined {
  const auth = pick(value, ['AuthenticationType', 'SecretArn', 'KmsKeyArn']);
  if (auth === undefined || auth['AuthenticationType'] === undefined) return undefined;
  const oauthIn = asRecord(asRecord(value)?.['OAuth2Properties']);
  // TokenUrlParametersMap is left out: it can carry a client secret.
  const oauth: Bag = pick(oauthIn, ['OAuth2GrantType', 'TokenUrl']) ?? {};
  const app = pick(oauthIn?.['OAuth2ClientApplication'], [
    'AWSManagedClientApplicationReference',
    'UserManagedClientApplicationClientId',
  ]);
  if (app !== undefined) oauth['OAuth2ClientApplication'] = app;
  if (Object.keys(oauth).length > 0) auth['OAuth2Properties'] = oauth;
  return auth;
}

const CREDENTIAL_MEMBERS = ['BasicAuthenticationCredentials', 'CustomAuthenticationCredentials'];
const OAUTH2_CREDENTIAL_MEMBERS = [
  'AuthorizationCodeProperties',
  'OAuth2Credentials',
  'TokenUrlParametersMap',
];

export function withoutConnectionCredentials(properties: Bag): Bag {
  const input = asRecord(properties['ConnectionInput']);
  const auth = asRecord(input?.['AuthenticationConfiguration']);
  if (input === undefined || auth === undefined) return properties;
  const oauth = asRecord(auth['OAuth2Properties']);
  const holds =
    CREDENTIAL_MEMBERS.some((key) => key in auth) ||
    (oauth !== undefined && OAUTH2_CREDENTIAL_MEMBERS.some((key) => key in oauth));
  if (!holds) return properties;
  const nextAuth: Bag = { ...auth };
  for (const key of CREDENTIAL_MEMBERS) delete nextAuth[key];
  if (oauth !== undefined) {
    const nextOauth: Bag = { ...oauth };
    for (const key of OAUTH2_CREDENTIAL_MEMBERS) delete nextOauth[key];
    // AWS reports no OAuth2Properties when it is empty.
    if (Object.keys(nextOauth).length > 0) nextAuth['OAuth2Properties'] = nextOauth;
    else delete nextAuth['OAuth2Properties'];
  }
  return { ...properties, ConnectionInput: { ...input, AuthenticationConfiguration: nextAuth } };
}

/**
 * UpdateConnection refuses a missing auth block where one exists; re-sending without credentials
 * is measured only for BASIC with SecretArn.
 */
export function connectionRevertRefusal(desired: unknown, previous: unknown): string | undefined {
  const desiredAuth = asRecord(asRecord(desired)?.['AuthenticationConfiguration']);
  const liveAuth = asRecord(asRecord(previous)?.['AuthenticationConfiguration']);
  const deploy = proseQuoted(cdkdRemedy('cdkd deploy'));
  if (desiredAuth === undefined) {
    return liveAuth === undefined
      ? undefined
      : `the desired input has no AuthenticationConfiguration while the live connection holds one, ` +
          `which AWS refuses to update without. Record the live block with ` +
          `${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} or ` +
          `${proseQuoted(cdkdRemedy('cdkd state refresh-observed'))}, or apply the template with ${deploy}`;
  }
  for (const [side, auth] of [
    ['desired', desiredAuth],
    ['live', liveAuth],
  ] as const) {
    const type = auth?.['AuthenticationType'];
    if (auth !== undefined && type !== 'BASIC') {
      return (
        `cdkd re-sends a connection's AuthenticationConfiguration only for BASIC authentication ` +
        `(the ${side} one is ${typeof type === 'string' ? type : 'of no readable type'}): its ` +
        `credentials sit in a secret no read returns. Apply the template with ${deploy}`
      );
    }
  }
  return typeof desiredAuth['SecretArn'] === 'string' && desiredAuth['SecretArn'] !== ''
    ? undefined
    : `the desired BASIC AuthenticationConfiguration names no SecretArn, and cdkd never re-sends ` +
        `a template credential. Apply the template with ${deploy}`;
}

/**
 * UpdateConnection refuses even an empty PhysicalConnectionRequirements on a connection that has
 * none.
 */
export function withoutEmptyPhysicalRequirements(properties: Bag): Bag {
  const input = asRecord(properties['ConnectionInput']);
  const requirements = asRecord(input?.['PhysicalConnectionRequirements']);
  if (input === undefined || requirements === undefined || Object.keys(requirements).length > 0) {
    return properties;
  }
  const { PhysicalConnectionRequirements: _empty, ...rest } = input;
  return { ...properties, ConnectionInput: rest };
}
