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

const INTEGRATION_RESPONSE_MEMBERS: Readonly<Record<string, string>> = {
  statusCode: 'StatusCode',
  selectionPattern: 'SelectionPattern',
  responseParameters: 'ResponseParameters',
  responseTemplates: 'ResponseTemplates',
  contentHandling: 'ContentHandling',
};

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

function hasSdkSpelledMember(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((key) => /^[a-z]/.test(key));
}

/**
 * A non-response map (e.g. unresolved `Fn::If`) must not be converted, or the update would plan
 * deleting the method's responses.
 */
function isSdkResponseMap(value: Record<string, unknown>): boolean {
  return Object.entries(value).every(
    ([code, entry]) =>
      /^[1-5]\d{2}$/.test(code) &&
      isPlainObject(entry) &&
      (entry['statusCode'] === undefined || entry['statusCode'] === code)
  );
}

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

export function cfnMethodResponses(value: unknown): unknown {
  if (!isPlainObject(value) || !isSdkResponseMap(value)) return value;
  return responseMapToList(value, METHOD_RESPONSE_MEMBERS);
}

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

function listIndexOf(map: unknown, code: string | number | undefined): number | undefined {
  if (!isPlainObject(map) || !isSdkResponseMap(map)) return undefined;
  const index = Object.keys(map)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .indexOf(String(code));
  return index < 0 ? undefined : index;
}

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
