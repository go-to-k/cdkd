import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand } from './masking-display.js';
import { resolveDynamicReferences } from './dynamic-refs.js';
import { reresolveCrossStackValue } from './cross-stack.js';
import type { ReferenceProvenance } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  hasReferenceProvenanceField,
  recordedProvenanceOf,
} from '../reference-provenance-record.js';
import {
  MIN_NEEDLE_LENGTH,
  dynamicReferenceTokens,
  wholeStringLeavesOf,
} from '../secret-redaction.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../secret-redaction/nested-stack/parameter-tables.js';
import { injectiveKey } from '../../state/record-keys.js';
import { noteGivenNow } from '../secret-redaction/reference-provenance.js';
import { isThrottlingError } from '../retryable-errors.js';
import {
  type ResolverContext,
  isDeliberateResolutionRefusal,
  withoutProducerRegions,
} from './context.js';

export interface RecordedTokenRoute {
  region: string | undefined;
  pin: string | undefined;
  versions?: readonly string[];
  /** No version is recorded for it: each read gives the value of today. */
  givenNow?: boolean;
}

function tokensOf(value: unknown): string[] {
  const out = new Set<string>();
  for (const leaf of wholeStringLeavesOf(value)) {
    for (const token of dynamicReferenceTokens(leaf)) out.add(token);
  }
  return [...out];
}

export function recordedTokenRoutes(
  value: unknown,
  record: unknown
): Map<string, RecordedTokenRoute> | undefined {
  if (!hasReferenceProvenanceField(record)) return undefined;
  const row = record as { resourceType?: unknown };
  return routesOf(tokensOf(value), (token) => {
    const entry = recordedProvenanceOf(record, token);
    return row.resourceType === NESTED_STACK_RESOURCE_TYPE ? asGivenNow(entry) : entry;
  });
}

export function provenanceTokenRoutes(
  value: unknown,
  bag: Readonly<Record<string, ReferenceProvenance>> | undefined
): Map<string, RecordedTokenRoute> | undefined {
  if (bag === undefined) return undefined;
  return routesOf(tokensOf(value), (token) =>
    asGivenNow(Object.hasOwn(bag, token) ? bag[token] : undefined)
  );
}

/** An output of a reference that a parameter holds is the value the reference has now. */
export function asGivenNow(
  entry: ReferenceProvenance | undefined
): ReferenceProvenance | undefined {
  if (entry?.throughParameter !== true) return entry;
  return entry.region === undefined ? {} : { region: entry.region };
}

function routesOf(
  tokens: string[],
  entryOf: (token: string) => ReferenceProvenance | undefined
): Map<string, RecordedTokenRoute> | undefined {
  const routes = new Map<string, RecordedTokenRoute>();
  let recorded = false;
  for (const token of tokens) {
    const entry = entryOf(token);
    const region = entry?.region;
    const pin = entry?.versions?.length === 1 ? entry.versions[0] : undefined;
    if (region !== undefined || pin !== undefined) recorded = true;
    routes.set(token, {
      givenNow: entry !== undefined && entry.versions === undefined,
      region,
      pin,
      ...(entry?.versions !== undefined && { versions: entry.versions }),
    });
  }
  return recorded ? routes : undefined;
}

export function recordedTokenVersions(
  value: unknown,
  record: unknown
): Map<string, readonly string[]> | undefined {
  if (!hasReferenceProvenanceField(record)) return undefined;
  let out: Map<string, readonly string[]> | undefined;
  for (const token of tokensOf(value)) {
    const versions = recordedProvenanceOf(record, token)?.versions;
    if (versions !== undefined && versions.length > 0) (out ??= new Map()).set(token, versions);
  }
  return out;
}

export interface RecordedRouteDefaults {
  region: string | undefined;
  proofs?: {
    regionProven: (tokens: string[]) => boolean;
    onRegionUnproven: () => void;
    generationProven: (
      tokens: string[],
      routeOf: (token: string) => TokenResolution
    ) => Promise<boolean>;
    onGenerationUnproven: () => void;
  };
}

export interface TokenResolution {
  resolver: IntrinsicFunctionResolver;
  context: ResolverContext;
}

export async function reresolveByRecordedRoutes(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  logicalId: string,
  context: ResolverContext,
  origin: string,
  sourceKey: string | undefined,
  routes: Map<string, RecordedTokenRoute>,
  defaults: RecordedRouteDefaults
): Promise<unknown> {
  const tokens = [...routes.keys()];
  for (const [token, { givenNow }] of context.recordedSecretValues ? routes : []) {
    noteGivenNow(context.recordedSecretValues!, token, givenNow === true);
  }
  const regionOf = (token: string): string | undefined =>
    routes.get(token)?.region ?? defaults.region;
  const unrouted = tokens.filter((token) => routes.get(token)?.region === undefined);
  if (defaults.proofs !== undefined && unrouted.length > 0) {
    if (!defaults.proofs.regionProven(unrouted)) {
      defaults.proofs.onRegionUnproven();
      return value;
    }
  }
  const routeOf = (token: string): TokenResolution => {
    const region = regionOf(token);
    return region
      ? {
          resolver: resolver.resolverForProducerRegion(region, context),
          context: withoutProducerRegions(context)!,
        }
      : { resolver, context };
  };

  const pins = new Map<string, string>();
  for (const token of tokens) {
    const pin = routes.get(token)?.pin;
    if (pin === undefined) continue;
    const route = routeOf(token);
    const read = await readsPinnedVersion(token, pin, route);
    const warning = injectiveKey(token, pin, origin);
    if (read === 'read') {
      pins.set(token, pin);
    } else if (
      context.provenanceCapture !== true &&
      (read === 'failed' ||
        (read === 'known' && defaults.proofs === undefined && !warnedPins(resolver).has(warning)))
    ) {
      warnedPins(resolver).add(warning);
      resolver.logger.warn(
        safeMsg`Could not read the secret version ${displayMasked(resolver, logicalId, context)} was deployed with for ${displayMasked(resolver, origin, context)} (it may have been deprecated or deleted); ${defaults.proofs === undefined ? 'serving its current value instead' : 'checking its current value against the physical id instead'}.`
      );
    }
    if (read === 'short' && defaults.proofs === undefined && context.provenanceCapture !== true) {
      resolver.logger.warn(
        safeMsg`Not serving ${displayMasked(resolver, origin, context)} at the secret version ${displayMasked(resolver, logicalId, context)} was deployed with: that value is shorter than four characters, so cdkd could not keep it out of state; serving its current value instead.`
      );
    }
    // Never serve a pinned plaintext under the needle floor: it cannot be redacted and would
    // persist in plaintext.
  }
  if (defaults.proofs !== undefined) {
    const unpinned = tokens.filter((token) => !pins.has(token));
    if (unpinned.length > 0 && !(await defaults.proofs.generationProven(unpinned, routeOf))) {
      defaults.proofs.onGenerationUnproven();
      return value;
    }
  }

  const readVersions = new Map<string, readonly string[]>();
  for (const [token, route] of routes) {
    if (route.versions !== undefined && route.versions.length > 0) {
      readVersions.set(token, route.versions);
    }
  }
  const walkContext: ResolverContext =
    pins.size > 0 || readVersions.size > 0
      ? {
          ...context,
          ...(pins.size > 0 && { referencePins: pins }),
          ...(readVersions.size > 0 && { recordedReadVersions: readVersions }),
        }
      : context;
  const regions = new Set(tokens.map((token) => regionOf(token) ?? ''));
  if (regions.size <= 1) {
    const [only] = regions;
    return await reresolveCrossStackValue(
      resolver,
      value,
      only || undefined,
      walkContext,
      origin,
      sourceKey
    );
  }
  return await rebuildByToken(value, async (token) =>
    String(
      await reresolveCrossStackValue(
        resolver,
        token,
        regionOf(token),
        walkContext,
        origin,
        undefined
      )
    )
  );
}

const warnedReads = new WeakMap<IntrinsicFunctionResolver, Set<string>>();

/** Each read served today's value instead is named, not only the first of a secret. */
function warnedPins(resolver: IntrinsicFunctionResolver): Set<string> {
  let warned = warnedReads.get(resolver);
  if (warned === undefined) warnedReads.set(resolver, (warned = new Set()));
  return warned;
}

const failedPins = new WeakMap<IntrinsicFunctionResolver, Set<string>>();

async function readsPinnedVersion(
  token: string,
  pin: string,
  { resolver, context }: TokenResolution
): Promise<'read' | 'failed' | 'known' | 'short'> {
  const key = injectiveKey(token, pin);
  let failed = failedPins.get(resolver);
  if (failed?.has(key) === true) return 'known';
  const { abandonedResolutions: _collected, ...throwing } = context;
  const quiet: ResolverContext = { ...throwing, provenanceSuppressed: true };
  try {
    await resolveDynamicReferences(resolver, token, quiet);
  } catch (err) {
    if (isDeliberateResolutionRefusal(err)) throw err;
  }
  try {
    const served = await resolveDynamicReferences(resolver, token, {
      ...quiet,
      referencePins: new Map([[token, pin]]),
    });
    return !served.includes('{{resolve:') && served.length < MIN_NEEDLE_LENGTH ? 'short' : 'read';
  } catch (err) {
    if (isDeliberateResolutionRefusal(err)) throw err;
    resolver.logger.debug(
      safeMsg`Pinned read of ${logOperand(resolver, token, context, { render: 'plain' })} failed: ${logOperand(resolver, describeAwsFailure(err).detail, context, { render: 'plain' })}`
    );
    if (!isThrottlingError(err)) {
      if (failed === undefined) {
        failed = new Set();
        failedPins.set(resolver, failed);
      }
      failed.add(key);
    }
    return 'failed';
  }
}

async function rebuildByToken(
  value: unknown,
  resolveToken: (token: string) => Promise<string>
): Promise<unknown> {
  if (typeof value === 'string') {
    let out = '';
    let cursor = 0;
    for (const token of dynamicReferenceTokens(value)) {
      const at = value.indexOf(token, cursor);
      if (at < 0) {
        throw new Error(
          'Internal invariant: a scanned dynamic reference was not found in the value it was scanned from'
        );
      }
      out += value.slice(cursor, at) + (await resolveToken(token));
      cursor = at + token.length;
    }
    return out + value.slice(cursor);
  }
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length) as unknown[];
    for (let i = 0; i < value.length; i++) out[i] = await rebuildByToken(value[i], resolveToken);
    return out;
  }
  if (value !== null && typeof value === 'object') {
    // Null prototype: a JSON-parsed record can hold an own __proto__ key.
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(value)) out[k] = await rebuildByToken(v, resolveToken);
    return out;
  }
  return value;
}
