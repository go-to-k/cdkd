/** A producer's view of the other stacks of its run, for the in-use export check. */
export interface InRunConsumers {
  /**
   * True when the consumer deploys in this run and can neither read the producer's old value nor
   * hold it: it runs after the producer, or its template imports none of `exportNames`.
   */
  exempts(consumerKey: string, exportNames: readonly string[]): boolean;
  /** In this run, though maybe not exempt. */
  has(consumerKey: string): boolean;
  /** Deploys in this run, and only after the producer. */
  runsAfter(consumerKey: string): boolean;
}

export interface InRunImports {
  names: ReadonlySet<string>;
  /** An import whose name cdkd cannot know before the deploy: it may read any export. */
  unresolved: boolean;
}

/**
 * `dependenciesOf` must return the run's own ordering edges (the work graph's): a consumer is
 * exempt for its imports only when every path makes it wait for the producer.
 */
export function inRunConsumersOf<S>(
  stacks: readonly S[],
  opts: {
    keyOf: (stack: S) => string;
    dependenciesOf: (stack: S) => Iterable<S>;
    importsOf: (stack: S) => InRunImports | undefined;
  }
): (producer: S) => InRunConsumers {
  const inRun = new Set(stacks);
  const upstream = new Map<S, Set<S>>();
  const upstreamOf = (stack: S, visiting: Set<S>): Set<S> => {
    const known = upstream.get(stack);
    if (known !== undefined) return known;
    const found = new Set<S>();
    visiting.add(stack);
    for (const dep of opts.dependenciesOf(stack)) {
      if (!inRun.has(dep) || visiting.has(dep)) continue;
      found.add(dep);
      for (const further of upstreamOf(dep, visiting)) found.add(further);
    }
    visiting.delete(stack);
    upstream.set(stack, found);
    return found;
  };
  const byKey = new Map<string, S>();
  for (const stack of stacks) byKey.set(opts.keyOf(stack), stack);
  const importsByStack = new Map<S, InRunImports | undefined>();
  const importsOf = (stack: S): InRunImports | undefined => {
    if (!importsByStack.has(stack)) importsByStack.set(stack, opts.importsOf(stack));
    return importsByStack.get(stack);
  };
  return (producer) => ({
    has: (consumerKey) => byKey.has(consumerKey),
    runsAfter: (consumerKey) => {
      const consumer = byKey.get(consumerKey);
      return consumer !== undefined && upstreamOf(consumer, new Set()).has(producer);
    },
    exempts: (consumerKey, exportNames) => {
      const consumer = byKey.get(consumerKey);
      if (consumer === undefined || consumer === producer) return false;
      if (upstreamOf(consumer, new Set()).has(producer)) return true;
      const imports = importsOf(consumer);
      return (
        imports !== undefined &&
        !imports.unresolved &&
        exportNames.every((name) => !imports.names.has(name))
      );
    },
  });
}
