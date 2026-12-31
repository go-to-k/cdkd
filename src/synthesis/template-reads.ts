export type Bag = Record<string, unknown>;

export function isBag(value: unknown): value is Bag {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export const isLoopKey = (key: string): boolean => key.startsWith('Fn::ForEach::');

export function intrinsicOf(node: unknown): [string, unknown] | undefined {
  if (!isBag(node)) return undefined;
  const keys = Object.keys(node);
  const name = keys[0];
  if (keys.length !== 1 || name === undefined || isLoopKey(name)) return undefined;
  return name === 'Ref' || name === 'Condition' || name.startsWith('Fn::')
    ? [name, node[name]]
    : undefined;
}

export function subNames(text: string): string[] {
  return [...text.matchAll(/\$\{([^!}][^}]*)\}/g)].map((m) => m[1]!.trim());
}

/** In `namesReadBy`: a name `AWS::LanguageExtensions` computes, which can be any parameter's. */
export const ANY_NAME = '*';

/** Whether `name` is computed: a function, or text that holds a loop variable. */
export const isComputedName = (name: unknown): boolean =>
  typeof name !== 'string' || /[$&]\{/.test(name);

/** The parameters and pseudo parameters `node` reads, through the conditions it names. */
export function namesReadBy(
  node: unknown,
  conditions: Bag,
  found = new Set<string>(),
  seen = new Set<string>()
): Set<string> {
  const condition = (name: unknown): void => {
    if (typeof name !== 'string' || seen.has(name)) return;
    seen.add(name);
    if (Object.hasOwn(conditions, name)) namesReadBy(conditions[name], conditions, found, seen);
    // A name a loop writes, on either side.
    else {
      for (const [key, loop] of Object.entries(conditions)) {
        if (isLoopKey(key)) namesReadBy(loop, conditions, found, seen);
      }
    }
  };
  if (Array.isArray(node)) node.forEach((n) => namesReadBy(n, conditions, found, seen));
  else if (isBag(node)) {
    const [name, args] = intrinsicOf(node) ?? [];
    if (name === 'Ref') found.add(isComputedName(args) ? ANY_NAME : String(args));
    if (name === 'Condition') condition(args);
    if (name === 'Fn::If' && Array.isArray(args)) condition(args[0]);
    if (name === 'Fn::Sub') {
      const [text, own] = Array.isArray(args) ? (args as unknown[]) : [args];
      for (const read of subNames(String(text))) {
        if (Object.hasOwn(isBag(own) ? own : {}, read)) continue;
        found.add(isComputedName(read) ? ANY_NAME : read);
      }
    }
    Object.values(node).forEach((n) => namesReadBy(n, conditions, found, seen));
  }
  return found;
}
