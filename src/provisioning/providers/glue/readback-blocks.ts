/**
 * go-to-k/cdkd#8439: two `UpdateTable` / `UpdateConnection` containers whose
 * read used to leave a block out, mapped here in the CloudFormation shape:
 *
 * - `TableInput.ViewDefinition` (a multi-dialect view), from
 *   `GetTable.Table.ViewDefinition`;
 * - `ConnectionInput.AuthenticationConfiguration`, from
 *   `GetConnection.Connection.AuthenticationConfiguration`.
 *
 * Without them a revert of any other drift sent the container without the
 * block, which AWS refused (measured us-east-1, 2026-12-16: an `UpdateTable`
 * of a view with `StorageDescriptor` but no `ViewDefinition`, an
 * `UpdateConnection` of a connection holding one with none), drift never saw
 * a change to the block, and a template baseline reported it removed on every
 * run.
 *
 * Each mapper keeps only the CloudFormation members the read returns, by name,
 * so a member AWS adds to the response later (or a credential) is never
 * carried into a baseline or a revert. The credential members a connection
 * takes (`BasicAuthenticationCredentials`, `CustomAuthenticationCredentials`,
 * OAuth2 `AuthorizationCodeProperties` / `OAuth2Credentials`) are not in the
 * read's model: they are the provider's drift-unknown paths
 * ({@link CONNECTION_UNREADABLE_AUTH_PATHS}), so a revert fills the template's
 * value back in (`write-only-gaps.ts`).
 */
import { asRecord } from './shared.js';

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

const VIEW_REPRESENTATION_KEYS = [
  'Dialect',
  'DialectVersion',
  'ViewOriginalText',
  'ViewExpandedText',
  'ValidationConnection',
] as const;

/**
 * `GetTable`'s `ViewDefinition` as CloudFormation's `ViewDefinitionInput`:
 * `Definer`, `IsProtected`, `SubObjects` and each representation's five
 * members. Measured on a SPARK view (us-east-1, 2026-12-16): every one comes
 * back, `IsProtected` as `true` when not declared; an ATHENA representation's
 * `ValidationConnection` was echoed in the table's requested change.
 * Read-only members (`IsManaged`, `ViewVersionId`, a representation's
 * `IsStale`, ...) are left out: `UpdateTable` takes the input shape.
 * `undefined` when the table holds no view, or an empty block.
 */
export function viewDefinitionAsCfn(value: unknown): Bag | undefined {
  if (asRecord(value) === undefined) return undefined;
  const view: Bag = pick(value, ['Definer', 'IsProtected', 'SubObjects']) ?? {};
  const reps = asRecord(value)?.['Representations'];
  if (Array.isArray(reps)) {
    view['Representations'] = reps.map((rep) => pick(rep, VIEW_REPRESENTATION_KEYS) ?? {});
  }
  // An empty block is no view: sent back, it would be an empty `ViewDefinition`.
  return Object.keys(view).length > 0 ? view : undefined;
}

/**
 * `GetConnection`'s `AuthenticationConfiguration` as CloudFormation's
 * `AuthenticationConfigurationInput`: `AuthenticationType`, `SecretArn`,
 * `KmsKeyArn` and `OAuth2Properties` without its credential members. A
 * template declaring `BasicAuthenticationCredentials` reads back the
 * `SecretArn` of the secret Glue made for them (measured on a MYSQL
 * connection, us-east-1, 2026-12-16). `CredentialBrokerProperties` is no
 * CloudFormation member. `undefined` when the connection holds none, or one
 * without an `AuthenticationType`.
 */
export function authenticationConfigurationAsCfn(value: unknown): Bag | undefined {
  const auth = pick(value, ['AuthenticationType', 'SecretArn', 'KmsKeyArn']);
  // `AuthenticationType` is the block's one required member: a block without
  // it, sent back whole, is one `UpdateConnection` refuses.
  if (auth === undefined || auth['AuthenticationType'] === undefined) return undefined;
  const oauth = pick(asRecord(value)?.['OAuth2Properties'], [
    'OAuth2GrantType',
    'TokenUrl',
    'TokenUrlParametersMap',
  ]);
  if (oauth !== undefined) {
    const app = pick(asRecord(asRecord(value)?.['OAuth2Properties'])?.['OAuth2ClientApplication'], [
      'AWSManagedClientApplicationReference',
      'UserManagedClientApplicationClientId',
    ]);
    if (app !== undefined) oauth['OAuth2ClientApplication'] = app;
    auth['OAuth2Properties'] = oauth;
  }
  return auth;
}

/**
 * The credential members of a connection's `AuthenticationConfiguration`,
 * which `GetConnection` never returns (no member of its response model).
 */
export const CONNECTION_UNREADABLE_AUTH_PATHS = [
  'ConnectionInput.AuthenticationConfiguration.BasicAuthenticationCredentials',
  'ConnectionInput.AuthenticationConfiguration.CustomAuthenticationCredentials',
  'ConnectionInput.AuthenticationConfiguration.OAuth2Properties.AuthorizationCodeProperties',
  'ConnectionInput.AuthenticationConfiguration.OAuth2Properties.OAuth2Credentials',
] as const;
