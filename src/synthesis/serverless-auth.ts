import { type Bag, intrinsicOf, isBag, isLoopKey } from './template-reads.js';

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

/** Each place of `template` that sets the authorization `AWS::Serverless` generates. */
export function serverlessAuth(template: Bag): { path: string; value: unknown }[] {
  const { Resources, Globals } = template;
  const places = (node: unknown, under: string, paths: readonly string[][]) =>
    paths.flatMap((path) =>
      valuesAt(node, path).map((value) => ({ path: `${under}.${path.at(-1)}`, value }))
    );
  const resources = entriesOf(isBag(Resources) ? Resources : {}).flatMap(([id, resource]) =>
    isBag(resource) && String(resource['Type']).startsWith('AWS::Serverless::')
      ? places(resource, `Resources.${id}`, RESOURCE_PATHS)
      : []
  );
  return [...resources, ...places(Globals, 'Globals', GLOBALS_PATHS)];
}
