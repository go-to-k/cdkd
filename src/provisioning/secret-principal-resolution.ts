import { IntrinsicFunctionResolver } from '../deployment/intrinsic-function-resolver.js';
import type { ResolverContext } from '../deployment/intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../deployment/intrinsic-resolver/dynamic-refs.js';
import {
  classifyRecordedSecretRegion,
  producerRegionsFromState,
  regionLessSecretName,
  type RecordedSecretRegionVerdict,
} from '../deployment/secret-region-classification.js';
import type { ProducerRegionEvidence } from '../deployment/producer-regions-scope.js';
import { recordedReferenceRegions } from '../deployment/reference-provenance-record.js';
import {
  createSecretMasker,
  dynamicReferenceTokens,
  maskSecretsInError,
  SECRET_MASK,
  type RecordedSecretValues,
  type SecretMasker,
} from '../deployment/secret-redaction.js';
import type { ReferenceTrims } from '../deployment/trimmed-references.js';
import { isThrottlingError, isTransientServerError } from '../deployment/retryable-errors.js';
import { readRecordedPrincipals, RESOLVED_PREVIOUS_PRINCIPAL_KEYS } from './iam-policy-targets.js';

/**
 * Fixed text: AWS error text in this message could match the destroy runner's "already deleted"
 * substring test.
 */
export const TRANSIENT_RESOLUTION_MESSAGE =
  'Resolving a secret-derived IAM principal list was throttled or hit a server error';

export interface ResolvedSecretPrincipals<K extends string> {
  lists: Record<K, string[]>;
  mask: SecretMasker;
  maskError: <T>(error: T) => T;
  resolvedNames: Record<K, ReadonlySet<string>>;
}

export interface SecretPrincipalRetryMemo {
  /** Reused by every retry, so a secret rotation between attempts cannot move the targets. */
  resolved?: ResolvedSecretPrincipals<string>;
  readonly detached: Set<string>;
}

export type SecretPrincipalResolver = IntrinsicFunctionResolver;

function resolvableVerdict(verdict: RecordedSecretRegionVerdict): boolean {
  return verdict.kind === 'local' || verdict.kind === 'recorded-region';
}

/**
 * A region-less token may be the parent's region when a nested child's parent regions are unknown,
 * so it is never resolved.
 */
function unprovenRegionLessToken(
  token: string,
  recordedRegions: ReadonlyMap<string, string> | undefined
): boolean {
  return regionLessSecretName(token) !== undefined && recordedRegions?.get(token) === undefined;
}

export async function resolveSecretDerivedPrincipals<K extends string>(
  values: Record<K, unknown>,
  region: string | undefined,
  producerRegions: readonly string[] | ProducerRegionEvidence,
  recordedRegions: ReadonlyMap<string, string> | undefined,
  makeResolver: (region: string) => SecretPrincipalResolver = (r) =>
    new IntrinsicFunctionResolver(r),
  trims?: ReferenceTrims
): Promise<ResolvedSecretPrincipals<K> | undefined> {
  if (!region) return undefined;
  const stackRegion = region;
  const evidence: ProducerRegionEvidence =
    'complete' in producerRegions
      ? producerRegions
      : { regions: producerRegions as readonly string[], complete: true };
  const verdictOf = (token: string): RecordedSecretRegionVerdict =>
    classifyRecordedSecretRegion(token, stackRegion, evidence.regions, recordedRegions);
  const resolvable = (token: string): boolean =>
    resolvableVerdict(verdictOf(token)) &&
    (evidence.complete || !unprovenRegionLessToken(token, recordedRegions));
  const entries = {} as Record<K, string[]>;
  for (const key of Object.keys(values) as K[]) {
    const value = values[key];
    if (
      !Array.isArray(value) ||
      !value.every(
        (entry): entry is string =>
          typeof entry === 'string' &&
          !entry.includes(SECRET_MASK) &&
          (!entry.includes('{{resolve:') ||
            (dynamicReferenceTokens(entry).length > 0 &&
              dynamicReferenceTokens(entry).every(resolvable)))
      )
    ) {
      return undefined;
    }
    entries[key] = value;
  }
  const secrets: RecordedSecretValues = new Map();
  const context: ResolverContext = {
    template: { Resources: {} },
    resources: {},
    recordedSecretValues: secrets,
    ...(trims !== undefined && { referenceTrims: trims }),
  };
  let resolver: SecretPrincipalResolver | undefined;
  const lists = {} as Record<K, string[]>;
  const resolvedNames = {} as Record<K, Set<string>>;
  for (const key of Object.keys(entries) as K[]) {
    const names: string[] = [];
    const fromSecret = new Set<string>();
    for (const entry of entries[key]) {
      if (!entry.includes('{{resolve:')) {
        names.push(entry);
        continue;
      }
      let resolved: string;
      try {
        resolver ??= makeResolver(region);
        resolved = await resolveEntry(entry, resolver, verdictOf, context);
      } catch (error) {
        // Never match on message patterns or put AWS text in the message: the destroy runner reads
        // `does not exist` as "already deleted" and drops the record.
        if (isThrottlingError(error) || isTransientServerError(error)) {
          throw new Error(TRANSIENT_RESOLUTION_MESSAGE, {
            cause: maskSecretsInError(error, secrets),
          });
        }
        return undefined;
      }
      secrets.set(resolved, entry);
      fromSecret.add(resolved);
      names.push(resolved);
    }
    if (readRecordedPrincipals(names).kind !== 'names') return undefined;
    lists[key] = names;
    resolvedNames[key] = fromSecret;
  }
  return {
    lists,
    mask: createSecretMasker(secrets),
    maskError: (error) => maskSecretsInError(error, secrets),
    resolvedNames,
  };
}

async function resolveEntry(
  entry: string,
  primary: SecretPrincipalResolver,
  verdictOf: (token: string) => RecordedSecretRegionVerdict,
  context: ResolverContext
): Promise<string> {
  const tokens = dynamicReferenceTokens(entry).map((t) => [t, verdictOf(t)] as const);
  if (!tokens.some(([, v]) => v.kind === 'recorded-region')) {
    return await resolveDynamicReferences(primary, entry, context);
  }
  let out = '';
  let cursor = 0;
  for (const [token, verdict] of tokens) {
    const at = entry.indexOf(token, cursor);
    if (at < 0)
      throw new Error('A scanned dynamic reference is not in the entry it was scanned from');
    out += entry.slice(cursor, at);
    const resolver =
      verdict.kind === 'recorded-region'
        ? primary.resolverForRecordedRegion(verdict.region)
        : primary;
    out += await resolveDynamicReferences(resolver, token, context);
    cursor = at + token.length;
  }
  return out + entry.slice(cursor);
}

export function isResolvableSecretPrincipalList(value: unknown): boolean {
  if (!Array.isArray(value) || !value.every((e) => typeof e === 'string')) return false;
  const entries = value as string[];
  const plain = entries.filter((e) => !e.includes('{{resolve:'));
  return (
    plain.length < entries.length &&
    !entries.some((e) => e.includes(SECRET_MASK)) &&
    readRecordedPrincipals(plain).kind === 'names'
  );
}

export function destroyProducerRegions(
  state: { imports?: unknown; outputReads?: unknown },
  inherited: readonly string[] = []
): string[] {
  const entries = (value: unknown): Array<{ sourceRegion: string }> =>
    Array.isArray(value)
      ? value.filter(
          (e): e is { sourceRegion: string } =>
            typeof e === 'object' &&
            e !== null &&
            typeof (e as { sourceRegion?: unknown }).sourceRegion === 'string'
        )
      : [];
  const own = producerRegionsFromState({
    imports: entries(state.imports) as never,
    outputReads: entries(state.outputReads) as never,
  });
  return [...new Set([...own, ...inherited])];
}

/**
 * A persisted partial-destroy snapshot must keep producer-region evidence while any such record
 * remains, or a re-run reads `local` instead of `ambiguous`.
 */
export function holdsSecretDerivedPrincipalRecord(resource: unknown): boolean {
  return resolvablePrincipalLists(resource).length > 0;
}

export function holdsUnprovenSecretPrincipalRecord(resource: unknown): boolean {
  const lists = resolvablePrincipalLists(resource);
  if (lists.length === 0) return false;
  const recorded = recordedReferenceRegions(resource);
  return lists.some((list) =>
    list.some((entry) =>
      dynamicReferenceTokens(entry).some((t) => unprovenRegionLessToken(t, recorded))
    )
  );
}

export function holdsUnprovenSecretPrincipalToken(
  value: unknown,
  recordedRegions: ReadonlyMap<string, string> | undefined
): boolean {
  return (
    Array.isArray(value) &&
    value.some(
      (entry) =>
        typeof entry === 'string' &&
        dynamicReferenceTokens(entry).some((t) => unprovenRegionLessToken(t, recordedRegions))
    )
  );
}

function resolvablePrincipalLists(resource: unknown): string[][] {
  if (typeof resource !== 'object' || resource === null) return [];
  const { resourceType, properties } = resource as { resourceType?: unknown; properties?: unknown };
  const keys =
    typeof resourceType === 'string' &&
    Object.prototype.hasOwnProperty.call(RESOLVED_PREVIOUS_PRINCIPAL_KEYS, resourceType)
      ? RESOLVED_PREVIOUS_PRINCIPAL_KEYS[resourceType]!
      : [];
  const props =
    typeof properties === 'object' && properties !== null
      ? (properties as Record<string, unknown>)
      : {};
  return keys
    .map((key) => props[key])
    .filter((value): value is string[] => isResolvableSecretPrincipalList(value));
}
