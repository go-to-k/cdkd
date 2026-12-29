import { mentionsDynamicReference } from '../secret-redaction/recorded-secrecy.js';
/**
 * A {{resolve:}} token does not say which value it stood for, so read versions decide whether it
 * moved.
 */
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import type { ResolverContext } from '../intrinsic-resolver/context.js';
import { isDeliberateResolutionRefusal } from '../intrinsic-resolver/context.js';
import { resolveDynamicReferences } from '../intrinsic-resolver/dynamic-refs.js';
import type { ReferenceProvenance, ResourceState } from '../../types/state.js';
import {
  referenceProvenanceOf,
  validateReferenceProvenance,
  withReferenceProvenance,
} from '../reference-provenance-record.js';
import { MAX_REFERENCE_VERSIONS } from '../secret-redaction/reference-provenance.js';
import { passReadVersionsFor } from '../secret-redaction/reference-provenance.js';
import type { RecordedSecretValues } from '../secret-redaction/pairs.js';

function occurrences(value: unknown, token: string): number {
  if (typeof value === 'string') {
    return value.includes(token) ? value.split(token).length - 1 : 0;
  }
  if (Array.isArray(value)) {
    let n = 0;
    for (const item of value) n += occurrences(item, token);
    return n;
  }
  if (value !== null && typeof value === 'object') {
    let n = 0;
    for (const item of Object.values(value as Record<string, unknown>)) {
      n += occurrences(item, token);
    }
    return n;
  }
  return 0;
}

export interface MovedToken {
  token: string;
  paths: Set<string>;
  recorded: readonly string[];
  served: ReadonlySet<string>;
  region: string | undefined;
}

export interface ReadProvenanceMoved {
  paths: Set<string>;
  tokens: MovedToken[];
}

export function readProvenanceMovedPaths(args: {
  record: unknown;
  templateProperties: Record<string, unknown>;
  desiredRedacted: Record<string, unknown>;
  secrets: RecordedSecretValues | undefined;
}): ReadProvenanceMoved {
  const paths = new Set<string>();
  const tokens: MovedToken[] = [];
  const field = referenceProvenanceOf(args.record);
  if (field === undefined) return { paths, tokens };
  for (const [token, entry] of Object.entries(field)) {
    const recorded = entry.readVersions;
    if (recorded === undefined || recorded.length === 0) continue;
    const served = passReadVersionsFor(args.secrets, token);
    if (served === undefined) continue;
    if ([...served].every((version) => recorded.includes(version))) continue;
    const held = new Set<string>();
    for (const key of Object.keys(args.desiredRedacted)) {
      const count = occurrences(args.desiredRedacted[key], token);
      if (count === 0) continue;
      const spelled = Object.hasOwn(args.templateProperties, key)
        ? occurrences(args.templateProperties[key], token)
        : 0;
      if (count > spelled) held.add(key);
    }
    if (held.size === 0) continue;
    for (const key of held) paths.add(key);
    tokens.push({ token, paths: held, recorded, served, region: entry.region });
  }
  return { paths, tokens };
}

/**
 * A secret VersionId changes when any JSON key does, so compare values; undefined (cannot tell)
 * counts as moved.
 */
export async function confirmValueMoves(
  moved: ReadProvenanceMoved,
  sameValue: (token: MovedToken, recorded: string, served: string) => Promise<boolean | undefined>
): Promise<{ moved: ReadProvenanceMoved; unchanged: MovedToken[] }> {
  const kept: MovedToken[] = [];
  const unchanged: MovedToken[] = [];
  for (const entry of moved.tokens) {
    let equal: boolean | undefined = entry.recorded.length === 1 ? true : undefined;
    for (const served of entry.served) {
      if (equal !== true) break;
      equal = await sameValue(entry, entry.recorded[0]!, served);
    }
    if (equal === true) unchanged.push(entry);
    else kept.push(entry);
  }
  const paths = new Set<string>();
  for (const entry of kept) for (const key of entry.paths) paths.add(key);
  return { moved: { paths, tokens: kept }, unchanged };
}

/** Throwaway bag, no provenance: nothing read here may reach state, a log or the pass. */
export async function sameValueAtVersions(
  resolver: IntrinsicFunctionResolver,
  entry: MovedToken,
  recorded: string,
  served: string,
  base: Pick<ResolverContext, 'template' | 'resources'>
): Promise<boolean | undefined> {
  const context = (pin: string): ResolverContext => ({
    template: base.template,
    resources: base.resources,
    recordedSecretValues: new Map(),
    provenanceSuppressed: true,
    referencePins: new Map([[entry.token, pin]]),
  });
  // A version id (SSM Version) names a different value in another region, so no recorded region
  // means no verdict.
  if (entry.region === undefined) return undefined;
  const reader = resolver.resolverForRecordedRegion(entry.region);
  try {
    const now = await resolveDynamicReferences(reader, entry.token, context(served));
    const then = await resolveDynamicReferences(reader, entry.token, context(recorded));
    if (mentionsDynamicReference(now) || mentionsDynamicReference(then)) return undefined;
    return now === then;
  } catch (err) {
    if (isDeliberateResolutionRefusal(err)) throw err;
    return undefined;
  }
}

export function withRefreshedReadVersions(
  record: ResourceState,
  unchanged: readonly MovedToken[]
): ResourceState {
  const field = referenceProvenanceOf(record);
  if (field === undefined) return record;
  const out: Record<string, ReferenceProvenance> = { ...field };
  for (const { token, served } of unchanged) {
    const before = Object.hasOwn(field, token) ? field[token] : undefined;
    // Replace old read versions, never union them (the cap would stop refreshes); keep
    // literal-route versions.
    const previousRead = new Set(before?.readVersions ?? []);
    const versions = [
      ...new Set([
        ...(before?.versions ?? []).filter((version) => !previousRead.has(version)),
        ...served,
      ]),
    ].sort();
    if (versions.length > MAX_REFERENCE_VERSIONS) continue;
    const next = validateReferenceProvenance(token, {
      ...(before?.region !== undefined && { region: before.region }),
      versions,
      readVersions: [...served].sort(),
      ...(before?.trimmedAt !== undefined && { trimmedAt: before.trimmedAt }),
    });
    if (next !== undefined) out[token] = next;
  }
  return withReferenceProvenance(record, out);
}
