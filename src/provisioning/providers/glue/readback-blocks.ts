/**
 * go-to-k/cdkd#8439: a Glue connection's `ConnectionInput.AuthenticationConfiguration`,
 * which `GetConnection` returns and the read used to leave out. Without it a
 * revert of any other drift sent `UpdateConnection` without the block, which
 * AWS refuses on a connection holding one ("ConnectionInput.Authentication
 * Configuration is required.", measured us-east-1, 2026-12-16), drift never
 * saw a change to it, and a template baseline reported it removed on every
 * run.
 *
 * The mapper keeps only the CloudFormation members the read returns, by name,
 * so a member AWS adds to the response later (or a credential) is never
 * carried into a baseline or a revert.
 *
 * The credential members a connection takes (`BasicAuthenticationCredentials`,
 * `CustomAuthenticationCredentials`, OAuth2 `AuthorizationCodeProperties` /
 * `OAuth2Credentials`) are in no read: Glue stores them in a secret and
 * returns its `SecretArn`. They are left out of both drift comparison sides
 * ({@link withoutConnectionCredentials}) and never sent back: a revert sends
 * the read's `SecretArn`, which keeps the credential AWS stores (measured for
 * BASIC), and never replays a template credential, which may no longer be the
 * one behind that secret, or a single-use OAuth2 authorization code.
 */
import { asRecord } from './shared.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

type Bag = Record<string, unknown>;

/** Only the named members of `value` that are set; `undefined` when `value` is no object or none is. */
function pick(value: unknown, keys: readonly string[]): Bag | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const out: Bag = {};
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) out[key] = record[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * `GetConnection`'s `AuthenticationConfiguration` as CloudFormation's
 * `AuthenticationConfigurationInput`: `AuthenticationType`, `SecretArn`,
 * `KmsKeyArn` and `OAuth2Properties` without its credential members, its
 * `OAuth2ClientApplication` read whether or not a sibling is set. A template
 * declaring `BasicAuthenticationCredentials` reads back the `SecretArn` of the
 * secret Glue made for them (measured on a MYSQL connection, us-east-1,
 * 2026-12-16). `CredentialBrokerProperties` is no CloudFormation member.
 * `undefined` when the connection holds none, or one without an
 * `AuthenticationType` (the block's one required member: sent back whole, a
 * block without it is one `UpdateConnection` refuses).
 */
export function authenticationConfigurationAsCfn(value: unknown): Bag | undefined {
  const auth = pick(value, ['AuthenticationType', 'SecretArn', 'KmsKeyArn']);
  if (auth === undefined || auth['AuthenticationType'] === undefined) return undefined;
  const oauthIn = asRecord(asRecord(value)?.['OAuth2Properties']);
  const oauth: Bag = pick(oauthIn, ['OAuth2GrantType', 'TokenUrl', 'TokenUrlParametersMap']) ?? {};
  const app = pick(oauthIn?.['OAuth2ClientApplication'], [
    'AWSManagedClientApplicationReference',
    'UserManagedClientApplicationClientId',
  ]);
  if (app !== undefined) oauth['OAuth2ClientApplication'] = app;
  if (Object.keys(oauth).length > 0) auth['OAuth2Properties'] = oauth;
  return auth;
}

const CREDENTIAL_MEMBERS = ['BasicAuthenticationCredentials', 'CustomAuthenticationCredentials'];
const OAUTH2_CREDENTIAL_MEMBERS = ['AuthorizationCodeProperties', 'OAuth2Credentials'];

/**
 * The provider's `canonicalizeDriftProperties` for `AWS::Glue::Connection`:
 * `properties` without the authentication block's credential members, which
 * no read returns. Applied to both comparison sides, so a declared
 * credential is never reported removed; not a drift-unknown path, so a
 * revert never fills one back in. Returns the input by identity when it holds
 * none; never mutates it.
 */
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
    nextAuth['OAuth2Properties'] = nextOauth;
  }
  return { ...properties, ConnectionInput: { ...input, AuthenticationConfiguration: nextAuth } };
}

/**
 * Why a `drift --revert` must not send this connection's `ConnectionInput`
 * (`desired`, built from the read and the baseline) over the live one
 * (`previous`, the read), or `undefined` when it may. Refused before any write,
 * as AWS would refuse it anyway or cdkd cannot vouch for it:
 *
 * - the live connection holds an authentication block the desired input
 *   lacks: a baseline recorded before cdkd read the block (#8456), and AWS
 *   refuses an update without it;
 * - its `AuthenticationType` is not `BASIC`: re-sending an OAuth2 or custom
 *   block without the credentials no read returns is measured for no type
 *   but BASIC, and replaying a template credential is never done.
 */
export function connectionRevertRefusal(desired: unknown, previous: unknown): string | undefined {
  const desiredAuth = asRecord(asRecord(desired)?.['AuthenticationConfiguration']);
  const liveAuth = asRecord(asRecord(previous)?.['AuthenticationConfiguration']);
  if (desiredAuth === undefined) {
    return liveAuth === undefined
      ? undefined
      : `the update would omit the connection's AuthenticationConfiguration, which AWS refuses: ` +
          `its drift baseline was recorded before cdkd read that block. Record the live block with ` +
          `${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} or ` +
          `${proseQuoted(cdkdRemedy('cdkd state refresh-observed'))}, or apply the template with ` +
          `${proseQuoted(cdkdRemedy('cdkd deploy'))}`;
  }
  const type = desiredAuth['AuthenticationType'];
  return type === 'BASIC'
    ? undefined
    : `cdkd re-sends a connection's AuthenticationConfiguration only for BASIC authentication ` +
        `(this one is ${typeof type === 'string' ? type : 'of no readable type'}): its credentials ` +
        `sit in a secret no read returns. Apply the template with ${proseQuoted(cdkdRemedy('cdkd deploy'))}`;
}
