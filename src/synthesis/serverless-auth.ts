import { type Bag, intrinsicOf, isBag, isLoopKey } from './template-reads.js';
import { mappedAre, WRITES_TEXT } from './yields-text.js';

/** What `AWS::Serverless` reads to decide who may call, and leaves open where it reads a function. */
const RESOURCE_PATHS = [
  ['Properties', 'Auth'],
  ['Properties', 'Events', '*', 'Properties', 'Auth'],
  ['Properties', 'FunctionUrlConfig', 'AuthType'],
];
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

/** The parts of the `Auth` value `node` that decide something beyond the text they write. */
function decisionsIn(
  node: unknown,
  path: readonly string[],
  reads: AuthReads,
  mappings: Bag
): { path: string[]; value: unknown }[] {
  const at = (value: unknown, ...more: string[]) =>
    decisionsIn(value, [...path, ...more], reads, mappings);
  if (Array.isArray(node)) return node.flatMap((value) => at(value, '[]'));
  const [name] = intrinsicOf(node) ?? [];
  if (isBag(node) && name === undefined) {
    return Object.entries(node).flatMap(([key, value]) =>
      isLoopKey(key) && Array.isArray(value)
        ? [{ path: [...path], value: value[1] as unknown }, ...at(value[2])]
        : at(value, key)
    );
  }
  const plain = name !== 'Fn::If' && name !== 'Fn::Transform';
  const copied =
    matches(path, COPIED_LISTS) || matches(path, COPIED)
      ? isOneValue(node, reads, mappings) ||
        (plain && (reads.first || (name === 'Ref' && matches(path, COPIED_LISTS))))
      : plain && reads.first && matches(path, COPIED_FIRST);
  return copied ? [] : [{ path: [...path], value: node }];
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

/** The entries of `bag`, those a loop writes included. */
const entriesOf = (bag: Bag): [string, unknown][] =>
  Object.entries(bag).flatMap(([key, value]): [string, unknown][] =>
    isLoopKey(key) && Array.isArray(value) && isBag(value[2]) ? entriesOf(value[2]) : [[key, value]]
  );

/** What stands at `path`, on every branch, with the conditions that choose the branch. */
function valuesAt(node: unknown, path: readonly string[]): unknown[] {
  const [head, ...rest] = path;
  if (head === undefined) return [node];
  const [name, args] = intrinsicOf(node) ?? [];
  if (name === 'Fn::If' && Array.isArray(args)) {
    const found = args.slice(1).flatMap((branch) => valuesAt(branch, path));
    return found.length === 0 ? [] : [{ Condition: args[0] as unknown }, ...found];
  }
  if (!isBag(node)) return [];
  return entriesOf(node).flatMap(([key, value]) =>
    head === '*' || head === key ? valuesAt(value, rest) : []
  );
}

/** What sets the authorization `AWS::Serverless` generates, but for the values it only copies. */
export function serverlessAuth(
  template: Bag,
  reads: AuthReads
): { path: string; value: unknown }[] {
  const { Resources, Globals } = template;
  const mappings = isBag(template['Mappings']) ? template['Mappings'] : {};
  const places = (node: unknown, under: string, paths: readonly string[][]) =>
    paths.flatMap((path) =>
      valuesAt(node, path)
        .flatMap((value) => decisionsIn(value, [], reads, mappings))
        .map((found) => ({
          path: [under, path.at(-1), ...found.path].join('.'),
          value: found.value,
        }))
    );
  const resources = entriesOf(isBag(Resources) ? Resources : {}).flatMap(([id, resource]) =>
    isBag(resource) && String(resource['Type']).startsWith('AWS::Serverless::')
      ? places(resource, `Resources.${id}`, RESOURCE_PATHS)
      : []
  );
  return [...resources, ...places(Globals, 'Globals', GLOBALS_PATHS)];
}
