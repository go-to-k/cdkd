import type { ResolverContext } from '../../../deployment/intrinsic-resolver/context.js';
import type { IntrinsicFunctionResolver } from '../../../deployment/intrinsic-function-resolver.js';
import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import { maskDiffValue } from './printing.js';

const READS: ReadonlySet<string> = new Set([
  'Ref',
  'Fn::GetAtt',
  'Fn::ImportValue',
  'Fn::GetStackOutput',
]);

interface ReferenceNode {
  node: object;
  reads: unknown;
}

function* referenceNodes(value: unknown): Generator<ReferenceNode> {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) yield* referenceNodes(item);
    return;
  }
  const keys = Object.keys(value);
  if (keys.length === 1 && READS.has(keys[0]!)) {
    yield { node: value, reads: value };
    return;
  }
  const sub = (value as Record<string, unknown>)['Fn::Sub'];
  const text: unknown = Array.isArray(sub) ? sub[0] : sub;
  if (keys.length === 1 && typeof text === 'string') {
    const variables = (Array.isArray(sub) ? (sub[1] as unknown) : undefined) ?? {};
    for (const [, name = ''] of text.matchAll(/\$\{([^!}][^}]*)\}/g)) {
      if (Object.hasOwn(variables, name)) continue;
      const dot = name.indexOf('.');
      yield {
        node: value,
        reads:
          dot > 0
            ? { 'Fn::GetAtt': [name.slice(0, dot), name.slice(dot + 1)] }
            : { Ref: name.trim() },
      };
    }
  }
  for (const item of Object.values(value)) yield* referenceNodes(item);
}

function soleValue(value: unknown): unknown {
  let sole = value;
  while (sole !== null && typeof sole === 'object') {
    const [key, ...others] = Object.keys(sole);
    if (key === undefined || others.length > 0 || key === 'Ref' || key.startsWith('Fn::')) break;
    sole = (sole as Record<string, unknown>)[key];
  }
  return sole;
}

export interface SecretReaders {
  /** Judge every reference of a value the diff could not resolve, from the record. */
  note: (unresolved: unknown, context: ResolverContext, hiddenFromDiff: boolean) => Promise<void>;
  /** Whether a displayed value holds a reference judged to read a secret. */
  holds: (shown: unknown) => boolean;
}

/**
 * An unresolved new value holds no needle, so masking cannot see that the recorded side was built
 * from a secret, in whatever encoding.
 */
export function createSecretReaders(
  resolver: IntrinsicFunctionResolver,
  mask: MaskerFn,
  takenArms: (value: unknown) => unknown,
  /** Parameters fed by a secret whose value the parent could not resolve. */
  secretParameters: ReadonlySet<string> = new Set()
): SecretReaders {
  const logger = resolver.logger;
  const quiet = (message: string): void => logger.debug(message);
  // The recorded value is not the one this diff shows.
  resolver.logger = Object.create(logger, {
    info: { value: quiet },
    warn: { value: quiet },
  }) as typeof logger;
  const verdicts = new Map<string, Promise<boolean>>();
  const secretNodes = new Set<string>();
  const readsSecret = async (reads: unknown, context: ResolverContext): Promise<boolean> => {
    if (secretParameters.has(String((reads as Record<string, unknown>)['Ref']))) return true;
    const key = JSON.stringify(reads);
    let verdict = verdicts.get(key);
    if (verdict === undefined) {
      verdict = resolver.resolve(reads, context).then(
        (value) => maskDiffValue(value, mask) !== value,
        () => false
      );
      verdicts.set(key, verdict);
    }
    return verdict;
  };
  return {
    note: async (unresolved, context, hiddenFromDiff) => {
      const taken = takenArms(unresolved);
      const nodes = [...referenceNodes(taken)];
      // The one reference is what failed, so the record has no value for it either.
      if (!hiddenFromDiff && nodes[0]?.node === soleValue(taken)) return;
      await Promise.all(
        nodes.map(async ({ node, reads }) => {
          if (await readsSecret(reads, context)) secretNodes.add(JSON.stringify(node));
        })
      );
    },
    holds: (shown) => {
      if (secretNodes.size === 0) return false;
      for (const { node } of referenceNodes(takenArms(shown))) {
        if (secretNodes.has(JSON.stringify(node))) return true;
      }
      return false;
    },
  };
}
