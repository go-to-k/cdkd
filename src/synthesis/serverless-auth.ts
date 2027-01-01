import { type Bag, intrinsicOf, isBag, isComputedName, isLoopKey } from './template-reads.js';
import { mappedAre, WRITES_TEXT } from './yields-text.js';

/** What `AWS::Serverless` reads to decide who may call, and leaves open where it reads a function. */
const RESOURCE_PATHS = [
  ['Properties', 'Auth'],
  ['Properties', 'Events', '*', 'Properties', 'Auth'],
  ['Properties', 'FunctionUrlConfig', 'AuthType'],
];
/** Types nothing can call, so that they take no such setting. */
const NOT_CALLED = new Set([
  ...['SimpleTable', 'LayerVersion', 'Application', 'Connector'],
  ...['CapacityProvider', 'NetworkConnector', 'MicrovmImage'],
]);
const GLOBALS_PATHS = [
  ['*', 'Auth'],
  ['Function', 'FunctionUrlConfig', 'AuthType'],
];

const ADDRESS_LISTS = ['IpRange', 'AwsAccount', 'IntrinsicVpc', 'IntrinsicVpce'].flatMap((name) => [
  `ResourcePolicy.${name}Whitelist`,
  `ResourcePolicy.${name}Blacklist`,
]);
const SCOPES = ['Authorizers.*.AuthorizationScopes', 'AuthorizationScopes'];
const GRAPHQL = [
  'UserPool.UserPoolId',
  'UserPool.AwsRegion',
  'UserPool.AppIdClientRegex',
  'OpenIDConnect.Issuer',
  'OpenIDConnect.ClientId',
  'LambdaAuthorizer.AuthorizerUri',
];
const segments = (paths: readonly string[]): string[][] => paths.map((path) => path.split('.'));
/**
 * Members of `Auth` whose value `AWS::Serverless` writes as it stands, measured with its translator:
 * none can leave an endpoint open. `[]` is an element of a list, a last `**` any place below.
 */
const COPIED = segments([
  ...['UserPoolArn', 'UserPoolArn.[]', 'FunctionArn', 'FunctionInvokeRole', 'IdentitySource'].map(
    (member) => `Authorizers.*.${member}`
  ),
  'Authorizers.*.Identity.Header',
  'Authorizers.*.Identity.ValidationExpression',
  'Authorizers.*.Identity.ReauthorizeEvery',
  'Authorizers.*.JwtConfiguration.issuer',
  'Authorizers.*.JwtConfiguration.audience.[]',
  ...[...SCOPES, ...ADDRESS_LISTS].map((path) => `${path}.[]`),
  // A value that is no role ARN makes API Gateway refuse the API, or leaves the method on IAM.
  'InvokeRole',
  'UsagePlan.Tags.[].Value',
  'UsagePlan.UsagePlanName',
  'UsagePlan.Description',
  'UsagePlan.Quota.Limit',
  'UsagePlan.Quota.Period',
  'UsagePlan.Throttle.RateLimit',
  'UsagePlan.Throttle.BurstLimit',
  ...GRAPHQL,
  ...GRAPHQL.map((path) => `Additional.[].${path}`),
]);
/** Those it also writes as they stand where the value is a list. */
const COPIED_LISTS = segments([
  'Authorizers.*.JwtConfiguration.audience',
  'ResourcePolicy.CustomStatements.[].**',
]);
/** Those it copies only where it runs first, and reads the parameter itself. */
const COPIED_FIRST = segments([
  ...SCOPES,
  ...ADDRESS_LISTS,
  ...['Headers', 'QueryStrings', 'StageVariables', 'Context'].flatMap((name) => [
    `Authorizers.*.Identity.${name}`,
    `Authorizers.*.Identity.${name}.[]`,
  ]),
]);

const matches = (path: readonly string[], patterns: readonly string[][]): boolean =>
  patterns.some((pattern) => {
    const open = pattern.at(-1) === '**';
    const fixed = open ? pattern.slice(0, -1) : pattern;
    return (
      (open ? path.length > fixed.length : path.length === fixed.length) &&
      fixed.every((segment, i) => segment === '*' || segment === path[i])
    );
  });

export interface AuthReads {
  /** `AWS::Serverless` runs first, so nothing has settled or renamed what it reads. */
  first: boolean;
  isList: (parameter: string) => boolean;
}

export interface Found {
  path: readonly string[];
  value: unknown;
}

export const SNIPPET = 'Fn::Transform';
/** What a snippet beside `node` can bring in reads any parameter. */
const snippetIn = (node: Bag, path: readonly string[]): Found[] =>
  Object.hasOwn(node, SNIPPET) ? [{ path: [...path, SNIPPET], value: { Ref: {} } }] : [];

/** The parts of the `Auth` value `node` that decide something beyond the text they write. */
function decisionsIn(
  node: unknown,
  path: readonly string[],
  reads: AuthReads,
  mappings: Bag
): Found[] {
  if (isBag(node) && Object.hasOwn(node, SNIPPET)) {
    const { [SNIPPET]: _snippet, ...others } = node;
    return [...snippetIn(node, path), ...decisionsIn(others, path, reads, mappings)];
  }
  const at = (value: unknown, ...more: string[]) =>
    decisionsIn(value, [...path, ...more], reads, mappings);
  if (Array.isArray(node)) return node.flatMap((value) => at(value, '[]'));
  const [name, args] = intrinsicOf(node) ?? [];
  if (isBag(node) && name === undefined) {
    return Object.entries(node).flatMap(([key, value]) =>
      isLoopKey(key) && Array.isArray(value)
        ? [{ path, value: value[1] as unknown }, ...at(value[2])]
        : at(value, key)
    );
  }
  if (name === 'Ref' && isComputedName(args)) return [{ path, value: node }];
  const plain = name !== 'Fn::If';
  const copied =
    matches(path, COPIED_LISTS) || matches(path, COPIED)
      ? isOneValue(node, reads, mappings) ||
        (plain && (reads.first || (name === 'Ref' && matches(path, COPIED_LISTS))))
      : plain && reads.first && matches(path, COPIED_FIRST);
  return copied ? [] : [{ path, value: node }];
}

/** Whether `node` is one value on every branch: neither a list nor nothing. */
function isOneValue(node: unknown, reads: AuthReads, mappings: Bag): boolean {
  if (!isBag(node)) return !Array.isArray(node);
  const [name, args] = intrinsicOf(node) ?? [''];
  const every = (nodes: readonly unknown[]): boolean =>
    nodes.every((value) => isOneValue(value, reads, mappings));
  if (name === 'Ref') return args !== 'AWS::NoValue' && !reads.isList(String(args));
  if (Array.isArray(args)) {
    if (name === 'Fn::If') return every(args.slice(1));
    if (name === 'Fn::Select') return !Array.isArray(args[1]) || every(args[1]);
    if (name === 'Fn::FindInMap') {
      return mappedAre(
        args,
        mappings,
        (value) => !Array.isArray(value),
        (value) => every([value])
      );
    }
  }
  return WRITES_TEXT.has(name);
}

/** The entries of `bag`, those a loop writes included, with every name each can get. */
const entriesOf = (bag: Bag): [string, unknown, readonly string[]][] =>
  Object.entries(bag).flatMap(([key, value]): [string, unknown, readonly string[]][] => {
    if (!isLoopKey(key) || !Array.isArray(value) || !isBag(value[2])) return [[key, value, [key]]];
    const [variable, items] = value as unknown[];
    const literal = Array.isArray(items) && items.every((item) => typeof item === 'string');
    const written = (name: string): string[] =>
      literal && name.includes(`{${String(variable)}}`)
        ? items.map((item: string) =>
            name
              .replaceAll(`\${${String(variable)}}`, () => item)
              .replaceAll(`&{${String(variable)}}`, () => item.replace(/[^A-Za-z0-9]/g, ''))
          )
        : [name];
    return entriesOf(value[2]).map(([name, held, names]) => [name, held, names.flatMap(written)]);
  });

/**
 * What stands at `path` on every branch, with the conditions that choose the branch, and any other
 * function above it. A segment `*:Type` is an entry of that `Type`.
 */
export function valuesAt(
  node: unknown,
  path: readonly string[],
  under: readonly string[] = []
): Found[] {
  const [head, ...rest] = path;
  if (head === undefined) return [{ path: under, value: node }];
  if (!isBag(node)) return [];
  if (Object.hasOwn(node, SNIPPET)) {
    const { [SNIPPET]: _snippet, ...others } = node;
    return [...snippetIn(node, under), ...valuesAt(others, path, under)];
  }
  const [name, args] = intrinsicOf(node) ?? [];
  if (name === 'Fn::If' && Array.isArray(args)) {
    const found = args.slice(1).flatMap((branch) => valuesAt(branch, path, under));
    const condition = { path: under, value: { Condition: args[0] as unknown } };
    return found.length === 0 ? [] : [condition, ...found];
  }
  if (name !== undefined) return args === 'AWS::NoValue' ? [] : [{ path: under, value: node }];
  const [any, type] = head.split(':');
  return entriesOf(node).flatMap(([key, value, names]) =>
    names.some((written) => written === head || isComputedName(written)) ||
    (any === '*' && (type === undefined || (isBag(value) && value['Type'] === type)))
      ? valuesAt(value, rest, [...under, key])
      : []
  );
}

/** Each `AWS::Serverless` resource, by the part of its type that names it, `*` for one a loop writes. */
export function serverlessPlaces(template: Bag): { type: string; id: string; resource: Bag }[] {
  const { Resources } = template;
  return entriesOf(isBag(Resources) ? Resources : {}).flatMap(([id, resource]) => {
    const Type = isBag(resource) ? resource['Type'] : undefined;
    if (typeof Type !== 'string') return [];
    const type = isComputedName(Type) ? '*' : /^AWS::Serverless::(\w+)$/.exec(Type)?.[1];
    return type === undefined ? [] : [{ type, id, resource: resource as Bag }];
  });
}

/** What sets the authorization `AWS::Serverless` generates, but for the values it only copies. */
export function serverlessAuth(template: Bag, reads: AuthReads): Found[] {
  const mappings = isBag(template['Mappings']) ? template['Mappings'] : {};
  return [
    ...serverlessPlaces(template).flatMap(({ type, id, resource }) =>
      (NOT_CALLED.has(type) ? [] : RESOURCE_PATHS).flatMap((path) =>
        valuesAt(resource, path, ['Resources', id])
      )
    ),
    ...GLOBALS_PATHS.flatMap((path) => valuesAt(template['Globals'], path, ['Globals'])).filter(
      ({ path }) => !NOT_CALLED.has(path[1] ?? '')
    ),
  ].flatMap(({ path, value }) =>
    decisionsIn(value, [], reads, mappings).map((found) => ({
      path: [...path, ...found.path],
      value: found.value,
    }))
  );
}
