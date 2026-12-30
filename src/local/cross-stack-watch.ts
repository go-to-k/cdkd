import { dynamicReferenceTokens, SECRET_MASK } from '../deployment/secret-redaction.js';
import { applyReferenceTrim, type ReferenceTrims } from '../deployment/trimmed-references.js';
import { defineOwnKey } from '../utils/own-keys.js';
import {
  producerSecretCheckOf,
  strongerJudgement,
  type Judgement,
  type JudgedValue,
  type ProducerSecretCheck,
} from './cross-stack-secrets.js';
import {
  substituteEnvVarsFromStateAsync,
  type CrossStackResolver,
  type StateEnvSubstitutionAudit,
  type SubstitutionContext,
} from './state-resolver.js';

export interface ResolvedSeen {
  masked: boolean;
  producerSecret: Judgement | undefined;
}

async function resolveTrimmed(
  value: string,
  trims: ReferenceTrims | undefined,
  resolve: (text: string) => Promise<string>
): Promise<string> {
  if (trims === undefined) return resolve(value);
  let out = '';
  let cursor = 0;
  for (const token of dynamicReferenceTokens(value)) {
    const at = value.indexOf(token, cursor);
    out += value.slice(cursor, at);
    out += applyReferenceTrim(trims, token, await resolve(token), undefined);
    cursor = at + token.length;
  }
  return out + value.slice(cursor);
}

export function watchResolved(
  context: SubstitutionContext,
  producerSecrets: ProducerSecretCheck | undefined
): { context: SubstitutionContext; seen: ResolvedSeen } {
  const seen: ResolvedSeen = { masked: false, producerSecret: undefined };
  const inner = context.crossStackResolver;
  if (!inner) return { context, seen };
  const trimsByValue = new Map<string, ReferenceTrims | undefined>();
  const watch = ({ value, verdict, source, detail, trims }: JudgedValue): string | undefined => {
    if (value === undefined) return value;
    trimsByValue.set(value, trims);
    if (value === SECRET_MASK) seen.masked = true;
    seen.producerSecret = strongerJudgement(
      seen.producerSecret,
      verdict === undefined ? undefined : { verdict, source, detail }
    );
    return value;
  };
  const resolver: CrossStackResolver = producerSecrets
    ? {
        resolveImport: async (exportName) =>
          watch(await producerSecrets.resolveImportJudged(exportName)),
        resolveGetStackOutput: async (stack, region, output) =>
          watch(await producerSecrets.resolveGetStackOutputJudged(stack, region, output)),
      }
    : {
        resolveImport: async (exportName) =>
          watch({ value: await inner.resolveImport(exportName) }),
        resolveGetStackOutput: async (stack, region, output) =>
          watch({ value: await inner.resolveGetStackOutput(stack, region, output) }),
      };
  const hook = context.resolveDynamicReferences;
  return {
    context: {
      ...context,
      crossStackResolver: resolver,
      ...(hook !== undefined && {
        resolveDynamicReferences: (value, ...rest) =>
          resolveTrimmed(value, trimsByValue.get(value), (text) => hook(text, ...rest)),
      }),
    },
    seen,
  };
}

/**
 * The watcher resolver must carry no judged variants, or cdk-local judges each value a second
 * time.
 */
export async function substituteEnvVarsJudgedAsync(
  templateEnv: Record<string, unknown> | undefined,
  context: SubstitutionContext
): Promise<{ env: Record<string, unknown>; audit: StateEnvSubstitutionAudit }> {
  const producerSecrets = producerSecretCheckOf(context.crossStackResolver);
  if (!producerSecrets || !templateEnv) {
    return substituteEnvVarsFromStateAsync(templateEnv, context);
  }
  const env: Record<string, unknown> = {};
  const audit: StateEnvSubstitutionAudit = { resolvedKeys: [], unresolved: [], sensitiveKeys: [] };
  for (const [key, value] of Object.entries(templateEnv)) {
    const watched = watchResolved(context, producerSecrets);
    const one: Record<string, unknown> = {};
    defineOwnKey(one, key, value);
    const sub = await substituteEnvVarsFromStateAsync(one, watched.context);
    for (const [k, v] of Object.entries(sub.env)) defineOwnKey(env, k, v);
    audit.resolvedKeys.push(...sub.audit.resolvedKeys);
    audit.unresolved.push(...sub.audit.unresolved);
    audit.sensitiveKeys.push(...sub.audit.sensitiveKeys);
    if (
      watched.seen.producerSecret !== undefined &&
      sub.audit.resolvedKeys.includes(key) &&
      !audit.sensitiveKeys.includes(key)
    ) {
      audit.sensitiveKeys.push(key);
    }
  }
  return { env, audit };
}
