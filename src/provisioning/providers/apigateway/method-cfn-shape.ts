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

/**
 * Whether `value` is an SDK response map: every key a status code, every entry
 * an object whose `statusCode`, when present, is its key. Anything else (an
 * unresolved `Fn::If` an import recorded, say) is left as it is, never read as
 * a map that would plan deleting the method's responses.
 */
function isSdkResponseMap(value: Record<string, unknown>): boolean {
  return Object.entries(value).every(
    ([code, entry]) =>
      /^[1-5]\d{2}$/.test(code) &&
      isPlainObject(entry) &&
      (entry['statusCode'] === undefined || entry['statusCode'] === code)
  );
}

/** A status-code-keyed SDK response map as a CloudFormation list, by status code. */
function responseMapToList(
  value: Record<string, unknown>,
  names: Readonly<Record<string, string>>
): unknown[] {
  return Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([code, entry]) => {
      const renamed = renameMembers(entry as Record<string, unknown>, names);
      return 'StatusCode' in renamed ? renamed : { StatusCode: code, ...renamed };
    });
}

/** A CloudFormation-shaped `Integration` from either shape. */
export function cfnMethodIntegration(value: unknown): unknown {
  if (!isPlainObject(value) || !hasSdkSpelledMember(value)) return value;
  const out = renameMembers(value, INTEGRATION_MEMBERS);
  const responses = out['IntegrationResponses'];
  if (isPlainObject(responses) && isSdkResponseMap(responses)) {
    out['IntegrationResponses'] = responseMapToList(responses, INTEGRATION_RESPONSE_MEMBERS);
  }
  const tls = out['TlsConfig'];
  if (isPlainObject(tls)) out['TlsConfig'] = renameMembers(tls, {});
  return out;
}

/** CloudFormation-shaped `MethodResponses` from either shape. */
export function cfnMethodResponses(value: unknown): unknown {
  if (!isPlainObject(value) || !isSdkResponseMap(value)) return value;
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

/** Index of `code` in a status-code-keyed map read as a status-ordered list. */
function listIndexOf(map: unknown, code: string | number | undefined): number | undefined {
  if (!isPlainObject(map) || !isSdkResponseMap(map)) return undefined;
  const index = Object.keys(map)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .indexOf(String(code));
  return index < 0 ? undefined : index;
}

/**
 * A masked-leaf coordinate (`observedMaskedLeaves`) of an SDK-shaped baseline,
 * re-pointed at the same leaf after {@link withCfnMethodChildShape}. A
 * coordinate it cannot follow is returned as it is: it then points nowhere,
 * which the mask walk skips while the leaf itself still holds the mask.
 */
function cfnMethodCoordinate(
  coordinate: (string | number)[],
  observed: Record<string, unknown>
): (string | number)[] {
  const [head, second, third, fourth, ...rest] = coordinate;
  const rename = (key: string | number | undefined, names: Readonly<Record<string, string>>) =>
    typeof key === 'string' ? (names[key] ?? `${key.charAt(0).toUpperCase()}${key.slice(1)}`) : key;
  if (head === 'MethodResponses' && coordinate.length >= 2) {
    const index = listIndexOf(observed['MethodResponses'], second);
    if (index === undefined) return coordinate;
    const tail = coordinate.slice(2);
    return tail.length === 0
      ? [head, index]
      : [head, index, rename(tail[0], METHOD_RESPONSE_MEMBERS)!, ...tail.slice(1)];
  }
  if (head !== 'Integration' || coordinate.length < 2) return coordinate;
  const integration = observed['Integration'];
  if (!isPlainObject(integration) || !hasSdkSpelledMember(integration)) return coordinate;
  if (second === 'integrationResponses' && coordinate.length >= 3) {
    const index = listIndexOf(integration['integrationResponses'], third);
    // Not a response map: the conversion renamed the key and kept the value.
    if (index === undefined) return [head, 'IntegrationResponses', ...coordinate.slice(2)];
    return fourth === undefined
      ? [head, 'IntegrationResponses', index]
      : [
          head,
          'IntegrationResponses',
          index,
          rename(fourth, INTEGRATION_RESPONSE_MEMBERS)!,
          ...rest,
        ];
  }
  const member = rename(second, INTEGRATION_MEMBERS)!;
  if (member === 'TlsConfig' && third !== undefined) {
    return [head, member, rename(third, {})!, ...coordinate.slice(3)];
  }
  return [head, member, ...coordinate.slice(2)];
}

/**
 * `state` with every `AWS::ApiGateway::Method` record's `observedProperties`
 * in CloudFormation's shape. A baseline an older cdkd captured holds the SDK's
 * shape; `cdkd drift` applies this on load, so `--accept` patches its CFn-named
 * change paths into a CFn-shaped bag (patching them into the SDK-shaped one
 * would leave a stale `credentials` beside them, or replace a whole
 * `requestTemplates` map with one key), and `--revert` matches its masked
 * leaves against the CFn-shaped read-back. Rename only: no value is added or
 * dropped. Identity when nothing applies.
 */
export function withCfnShapedMethodBaselines<S extends object>(state: S): S {
  const resources = (state as Record<string, unknown>)['resources'];
  if (!isPlainObject(resources)) return state;
  let healed: Record<string, unknown> | undefined;
  for (const [logicalId, record] of Object.entries(resources)) {
    if (!isPlainObject(record) || record['resourceType'] !== 'AWS::ApiGateway::Method') continue;
    const observed = record['observedProperties'];
    if (!isPlainObject(observed)) continue;
    const shaped = withCfnMethodChildShape(observed);
    if (shaped === observed) continue;
    healed ??= { ...resources };
    const next: Record<string, unknown> = { ...record, ['observedProperties']: shaped };
    const leaves = record['observedMaskedLeaves'];
    if (Array.isArray(leaves)) {
      next['observedMaskedLeaves'] = leaves.map((c: unknown) =>
        Array.isArray(c) ? cfnMethodCoordinate(c as (string | number)[], observed) : c
      );
    }
    healed[logicalId] = next;
  }
  return healed === undefined ? state : ({ ...state, ['resources']: healed } as S);
}
