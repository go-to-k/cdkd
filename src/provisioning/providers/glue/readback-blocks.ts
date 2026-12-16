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
import { carriesDynamicReference } from '../../../deployment/intrinsic-resolver/context/log-twins.js';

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

/**
 * `declared` laid over `live`: plain objects member by member, a list item by
 * item, a view's representations paired by `Dialect` (AWS may return them in
 * another order) and other items by position. A declared leaf holding a
 * dynamic reference yields the live value: the record's `properties` hold the
 * reference unresolved, and laid into the baseline it would compare as drift
 * and a revert would send the literal reference. With no live partner such a
 * leaf is left out, and a declared item no live item pairs with stays, so a
 * representation added or removed out of band is still drift. (A redaction
 * mask there is the drift baseline's usual mask, which the comparison's mask
 * rules already handle.)
 */
function declaredOverLive(live: unknown, declared: unknown): unknown {
  if (Array.isArray(declared)) {
    const partners = pairedItems(Array.isArray(live) ? live : [], declared);
    return declared
      .map((item, i) => declaredOverLive(partners[i], item))
      .filter((item) => item !== undefined);
  }
  const declaredRecord = asRecord(declared);
  if (declaredRecord !== undefined) {
    const liveRecord = asRecord(live);
    const out: Bag = { ...liveRecord };
    for (const [key, value] of Object.entries(declaredRecord)) {
      const merged = declaredOverLive(liveRecord?.[key], value);
      if (merged === undefined) delete out[key];
      else out[key] = merged;
    }
    return out;
  }
  return carriesDynamicReference(declared) ? live : declared;
}

/** Each declared item's live partner: the one item of the same `Dialect`, else the item at its position when the lengths agree. */
function pairedItems(live: readonly unknown[], declared: readonly unknown[]): unknown[] {
  return declared.map((item, i) => {
    const dialect = asRecord(item)?.['Dialect'];
    if (typeof dialect === 'string') {
      const same = live.filter((candidate) => asRecord(candidate)?.['Dialect'] === dialect);
      return same.length === 1 ? same[0] : undefined;
    }
    return live.length === declared.length ? live[i] : undefined;
  });
}

const LEGACY_BLOCKS: ReadonlyMap<
  string,
  { container: string; key: string; readable: (value: unknown) => Bag | undefined }
> = new Map([
  [
    'AWS::Glue::Table',
    { container: 'TableInput', key: 'ViewDefinition', readable: viewDefinitionAsCfn },
  ],
  [
    'AWS::Glue::Connection',
    {
      container: 'ConnectionInput',
      key: 'AuthenticationConfiguration',
      readable: authenticationConfigurationAsCfn,
    },
  ],
]);

/**
 * The provider's `canonicalizeDriftPair` for the two blocks: an
 * `observedProperties` baseline captured before the read mapped the block
 * lacks it, so the first drift after upgrading would report it added and a
 * revert would send its absence. Such a baseline (its container held, the
 * block missing, while the read holds one and the template declares one) is
 * completed with the template's readable members laid over the live block,
 * so a declared member changed out of band stays drift; a member the
 * template leaves out is taken as live, as nothing recorded it. The readback
 * is never changed, and both come back by identity when nothing applies.
 *
 * Keyed on the baseline's shape, it cannot tell a legacy baseline from one
 * `drift --accept` wrote after the block was removed out of band (a view or
 * an authenticating connection replaced under its name by a plain one): when
 * the block comes back as the template declares it, that compares clean,
 * which is what a comparison against the template reports too.
 */
export function completeLegacyGlueBaseline(
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag = {}
): Promise<{ baseline: Bag; aws: Bag }> {
  const block = LEGACY_BLOCKS.get(resourceType);
  const container = block && asRecord(baseline[block.container]);
  const liveBlock = block && asRecord(aws[block.container])?.[block.key];
  const declared = block && block.readable(asRecord(properties[block.container])?.[block.key]);
  if (
    block === undefined ||
    container === undefined ||
    container[block.key] !== undefined ||
    asRecord(liveBlock) === undefined ||
    declared === undefined
  ) {
    return Promise.resolve({ baseline, aws });
  }
  return Promise.resolve({
    baseline: {
      ...baseline,
      [block.container]: { ...container, [block.key]: declaredOverLive(liveBlock, declared) },
    },
    aws,
  });
}
