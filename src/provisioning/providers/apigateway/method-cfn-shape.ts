/**
 * A Method's `Integration` and `MethodResponses` in CloudFormation's shape
 * (go-to-k/cdkd#8690). `GetMethod` answers them as the SDK's camelCase
 * `methodIntegration` and a status-code-keyed `methodResponses` map; the
 * template, `updateMethod` and `cdkd drift` all speak CloudFormation's
 * PascalCase and response LISTS. `readCurrentState` emits this shape, and a
 * drift baseline an older cdkd captured in the SDK shape is converted on read
 * by the same helper, so both comparison sides always agree.
 *
 * Pure. A value already in CloudFormation's shape, or one that is neither
 * shape (a malformed record), is returned as it is.
 */

/** SDK `Integration` member -> CloudFormation `Integration` member. */
const INTEGRATION_MEMBERS: Readonly<Record<string, string>> = {
  type: 'Type',
  httpMethod: 'IntegrationHttpMethod',
  uri: 'Uri',
  connectionType: 'ConnectionType',
  connectionId: 'ConnectionId',
  credentials: 'Credentials',
  requestParameters: 'RequestParameters',
  requestTemplates: 'RequestTemplates',
  passthroughBehavior: 'PassthroughBehavior',
  contentHandling: 'ContentHandling',
  timeoutInMillis: 'TimeoutInMillis',
  cacheNamespace: 'CacheNamespace',
  cacheKeyParameters: 'CacheKeyParameters',
  integrationResponses: 'IntegrationResponses',
  tlsConfig: 'TlsConfig',
  responseTransferMode: 'ResponseTransferMode',
  integrationTarget: 'IntegrationTarget',
};

/** SDK `IntegrationResponse` member -> CloudFormation `IntegrationResponse` member. */
const INTEGRATION_RESPONSE_MEMBERS: Readonly<Record<string, string>> = {
  statusCode: 'StatusCode',
  selectionPattern: 'SelectionPattern',
  responseParameters: 'ResponseParameters',
  responseTemplates: 'ResponseTemplates',
  contentHandling: 'ContentHandling',
};

/** SDK `MethodResponse` member -> CloudFormation `MethodResponse` member. */
const METHOD_RESPONSE_MEMBERS: Readonly<Record<string, string>> = {
  statusCode: 'StatusCode',
  responseParameters: 'ResponseParameters',
  responseModels: 'ResponseModels',
};

export const SDK_TO_CFN_METHOD_MEMBERS = {
  integration: INTEGRATION_MEMBERS,
  integrationResponse: INTEGRATION_RESPONSE_MEMBERS,
  methodResponse: METHOD_RESPONSE_MEMBERS,
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Renames an SDK-shaped object's members. A member outside `names` keeps its
 * key with the first letter upper-cased, so a member a newer SDK adds is still
 * compared rather than dropped.
 */
function renameMembers(
  value: Record<string, unknown>,
  names: Readonly<Record<string, string>>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    if (member === undefined) continue;
    const cfnKey = names[key] ?? `${key.charAt(0).toUpperCase()}${key.slice(1)}`;
    out[cfnKey] = member;
  }
  return out;
}

/** Whether an object carries any member spelled the SDK way (lower-case first). */
function hasSdkSpelledMember(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((key) => /^[a-z]/.test(key));
}

/** A status-code-keyed SDK response map as a CloudFormation list, by status code. */
function responseMapToList(
  value: Record<string, unknown>,
  names: Readonly<Record<string, string>>
): unknown[] {
  return Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([code, entry]) => {
      if (!isPlainObject(entry)) return entry;
      const renamed = renameMembers(entry, names);
      return 'StatusCode' in renamed ? renamed : { StatusCode: code, ...renamed };
    });
}

/** A CloudFormation-shaped `Integration` from either shape. */
export function cfnMethodIntegration(value: unknown): unknown {
  if (!isPlainObject(value) || !hasSdkSpelledMember(value)) return value;
  const out = renameMembers(value, INTEGRATION_MEMBERS);
  const responses = out['IntegrationResponses'];
  if (isPlainObject(responses)) {
    out['IntegrationResponses'] = responseMapToList(responses, INTEGRATION_RESPONSE_MEMBERS);
  }
  const tls = out['TlsConfig'];
  if (isPlainObject(tls)) out['TlsConfig'] = renameMembers(tls, {});
  return out;
}

/** CloudFormation-shaped `MethodResponses` from either shape. */
export function cfnMethodResponses(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  return responseMapToList(value, METHOD_RESPONSE_MEMBERS);
}

/**
 * `props` with `Integration` and `MethodResponses` in CloudFormation's shape.
 * Returns `props` itself when neither needed converting.
 */
export function withCfnMethodChildShape(props: Record<string, unknown>): Record<string, unknown> {
  let out = props;
  for (const [key, convert] of [
    ['Integration', cfnMethodIntegration],
    ['MethodResponses', cfnMethodResponses],
  ] as const) {
    if (!(key in props)) continue;
    const converted = convert(props[key]);
    if (converted !== props[key]) out = { ...out, [key]: converted };
  }
  return out;
}

function byStatusCode(list: unknown[]): unknown[] {
  const code = (entry: unknown): string =>
    isPlainObject(entry) ? String(entry['StatusCode']) : '';
  return [...list].sort((a, b) => (code(a) < code(b) ? -1 : code(a) > code(b) ? 1 : 0));
}

/**
 * For drift: {@link withCfnMethodChildShape}, with both response lists in
 * status-code order. API Gateway keys a method's responses by status code and
 * answers them in its own order, so a template listing them in another order
 * is not drift.
 */
export function driftCfnMethodChildShape(props: Record<string, unknown>): Record<string, unknown> {
  let out = withCfnMethodChildShape(props);
  const responses = out['MethodResponses'];
  if (Array.isArray(responses)) out = { ...out, ['MethodResponses']: byStatusCode(responses) };
  const integration = out['Integration'];
  if (isPlainObject(integration) && Array.isArray(integration['IntegrationResponses'])) {
    out = {
      ...out,
      ['Integration']: {
        ...integration,
        ['IntegrationResponses']: byStatusCode(integration['IntegrationResponses']),
      },
    };
  }
  return out;
}
