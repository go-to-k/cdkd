import {
  countDynamicReferenceOpenings,
  mentionsDynamicReference,
  opensDynamicReferenceTo,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { CdkdError } from '../../../utils/error-handler.js';
import { IntrinsicFunctionResolver } from '../../../deployment/intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../../../deployment/intrinsic-resolver/dynamic-refs.js';
import {
  dynamicReferenceTokens,
  maskSecretsInText,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { classifyReplaySecretRegion } from '../../../deployment/rollback-executor.js';
import { regionLessSecretName } from '../../../deployment/secret-region-classification.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { displayIdent, displayStackName } from '../../../utils/display-safe.js';
import { ScrubRefusalError } from './errors.js';
import { maskedIdent } from './abandoned-scan.js';

/**
 * Pinned resolvers only take ARN-form references: a region-less one would pin a verdict shared
 * across regions.
 */
export class ScrubResolvers {
  readonly primary: IntrinsicFunctionResolver;
  private readonly pinned = new Map<string, IntrinsicFunctionResolver>();
  private readonly stackRegion: string;

  constructor(stackRegion: string) {
    this.stackRegion = stackRegion;
    this.primary = new IntrinsicFunctionResolver(stackRegion);
  }

  forRegion(region: string): IntrinsicFunctionResolver {
    const target = canonicalizeRegion(region);
    if (target === canonicalizeRegion(this.stackRegion)) return this.primary;
    const cached = this.pinned.get(target);
    if (cached) return cached;
    const scoped = new IntrinsicFunctionResolver(target);
    this.pinned.set(target, scoped);
    return scoped;
  }

  forRecordedRegion(region: string): IntrinsicFunctionResolver {
    return this.primary.resolverForRecordedRegion(region);
  }
}

interface CrossRegionSecretContext {
  stackRegion: string;
  producerRegions: readonly string[];
  resolvers: ScrubResolvers;
  recordedSecretValues: RecordedSecretValues;
  origin: string;
  recordedRegions?: ReadonlyMap<string, string> | undefined;
}

function regionAmbiguousScrubSecretError(
  origin: string,
  stackName: string,
  secretName: string,
  foreignProducerRegions: readonly string[],
  stackRegion: string,
  secrets: RecordedSecretValues
): CdkdError {
  return new ScrubRefusalError(
    `Scrub of ${displayStackName(stackName)} cannot re-resolve the secret reference ${maskedIdent(secretName, secrets)} in ${origin}: ` +
      `the reference carries no region of its own, and this stack read across a region boundary ` +
      `(producer region(s) on record: ${foreignProducerRegions.map((r) => displayIdent(r)).join(', ')}), so it may have been ` +
      `resolved in one of those rather than in ${displayIdent(stackRegion)}. A secret of the same name in two ` +
      `regions is two independent values, so scrub would look for the WRONG plaintext — leaving ` +
      `the real one in state while reporting the stack clean, and using the foreign value as a ` +
      `needle that can rewrite an unrelated literal. Refusing instead. Spell the reference as a ` +
      `full ARN, which names its region and is resolved there, then re-run ${proseQuoted(cdkdRemedy('cdkd scrub'))}.`,
    'SCRUB_SECRET_REGION_AMBIGUOUS'
  );
}

function unresolvableForeignScrubSecretError(
  origin: string,
  stackName: string,
  secretName: string,
  region: string,
  cause: unknown,
  secrets: RecordedSecretValues,
  recorded = false
): CdkdError {
  return new ScrubRefusalError(
    `Scrub of ${displayStackName(stackName)} could not resolve the secret reference ${maskedIdent(secretName, secrets)} in ${origin} ` +
      `in ${recorded ? 'the region its state record names' : 'the region its ARN names'} (${displayIdent(region)}): ` +
      `${maskSecretsInText(describeAwsFailure(cause).detail, secrets)}. ` +
      `Refusing rather than resolving ` +
      `it in the stack's own region, which would look for a different secret's value and report ` +
      `the stack clean over state that still holds the plaintext.`,
    'SCRUB_CROSS_REGION_SECRET_UNRESOLVED'
  );
}

/**
 * Count openings with the service name, not bare `{{resolve:`, or prose mentioning the syntax is
 * flagged.
 */
const SECRET_REFERENCE_SERVICES = ['secretsmanager', 'ssm', 'ssm-secure'] as const;

const SUB_PLACEHOLDER_OPENING = '${';

function countSecretReferenceOpenings(leaf: string): number {
  let count = 0;
  for (const service of SECRET_REFERENCE_SERVICES)
    count += countDynamicReferenceOpenings(leaf, service);
  return count;
}

function isSecretReferenceToken(token: string): boolean {
  return SECRET_REFERENCE_SERVICES.some((service) => opensDynamicReferenceTo(token, service));
}

/** `[^}]+` can match a token one brace short on a trailing `${...}`, so the count alone misses it. */
function isAssembledSecretReference(leaf: string, secretTokens: readonly string[]): boolean {
  return (
    countSecretReferenceOpenings(leaf) !== secretTokens.length ||
    secretTokens.some((token) => token.includes(SUB_PLACEHOLDER_OPENING))
  );
}

async function resolveForeignRegionTokens(
  leaf: string,
  stackName: string,
  ctx: CrossRegionSecretContext
): Promise<string> {
  const shownStackName = displayStackName(stackName);
  const tokens = dynamicReferenceTokens(leaf);
  // An assembled reference is returned as is, not refused: the resolver classifies it once
  // `resolveSub`/`resolveJoin` build it.
  const secretTokens = tokens.filter(isSecretReferenceToken);
  if (isAssembledSecretReference(leaf, secretTokens)) return leaf;
  const verdicts = tokens.map((token) => {
    const verdict = classifyReplaySecretRegion(token, ctx.stackRegion, ctx.producerRegions);
    const recorded =
      regionLessSecretName(token) === undefined ? undefined : ctx.recordedRegions?.get(token);
    const takesRecorded =
      recorded !== undefined &&
      (canonicalizeRegion(recorded) !== canonicalizeRegion(ctx.stackRegion) ||
        verdict.kind === 'ambiguous');
    return [
      token,
      !takesRecorded
        ? verdict
        : ({
            kind: 'named-region',
            secretName: regionLessSecretName(token)!,
            region: recorded!,
            recorded: true,
          } as const),
    ] as const;
  });

  // Refuse over the whole leaf before reading any reference, so a refused leaf leaves no
  // credential fetched or cached.
  for (const [, verdict] of verdicts) {
    if (verdict.kind === 'ambiguous') {
      throw regionAmbiguousScrubSecretError(
        ctx.origin,
        stackName,
        verdict.secretName,
        verdict.foreignProducerRegions,
        ctx.stackRegion,
        ctx.recordedSecretValues
      );
    }
  }
  if (!verdicts.some(([, verdict]) => verdict.kind === 'named-region')) return leaf;

  const localTokens: string[] = [];
  let out = '';
  let cursor = 0;
  for (const [token, verdict] of verdicts) {
    const at = leaf.indexOf(token, cursor);
    if (at < 0) {
      throw new ScrubRefusalError(
        `Scrub of ${shownStackName} could not locate a scanned dynamic reference in ${ctx.origin}, ` +
          `in the value it was scanned from. Refusing rather than resolving it in ` +
          `${displayIdent(ctx.stackRegion)}, which would be the wrong region for a reference that names ` +
          `another one. This is an internal invariant failure — please report it with the ` +
          `resource type and property path.`,
        'SCRUB_SECRET_TOKEN_SCAN_MISMATCH'
      );
    }
    out += leaf.slice(cursor, at);
    if (verdict.kind === 'named-region') {
      const resolver =
        'recorded' in verdict
          ? ctx.resolvers.forRecordedRegion(verdict.region)
          : ctx.resolvers.forRegion(verdict.region);
      try {
        out += await resolveDynamicReferences(resolver, token, {
          template: { Resources: {} },
          resources: {},
          recordedSecretValues: ctx.recordedSecretValues,
        });
      } catch (err) {
        throw unresolvableForeignScrubSecretError(
          ctx.origin,
          stackName,
          verdict.secretName,
          verdict.region,
          err,
          ctx.recordedSecretValues,
          'recorded' in verdict
        );
      }
    } else {
      out += token;
      localTokens.push(token);
    }
    cursor = at + token.length;
  }
  out += leaf.slice(cursor);

  const surviving = dynamicReferenceTokens(out);
  if (
    surviving.length !== localTokens.length ||
    surviving.some((token, i) => token !== localTokens[i])
  ) {
    throw new ScrubRefusalError(
      `Scrub of ${shownStackName} refused ${ctx.origin}: resolving a cross-region secret reference ` +
        `produced a value that is itself dynamic-reference shaped, which the stack's own ` +
        `resolver would then resolve as if it were a reference of this stack's. Refusing rather ` +
        `than passing it on.`,
      'SCRUB_SECRET_RESOLUTION_REINTRODUCED_TOKEN'
    );
  }
  return out;
}

/**
 * Callers must keep the original bag as the position source: `redactSecretsForState` reads
 * unresolved expressions off it.
 */
export async function pinCrossRegionSecrets<T>(
  bag: T,
  stackName: string,
  ctx: CrossRegionSecretContext
): Promise<T> {
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === 'string') {
      if (!mentionsDynamicReference(v)) return v;
      return await resolveForeignRegionTokens(v, stackName, ctx);
    }
    if (Array.isArray(v)) {
      const out: unknown[] = new Array(v.length) as unknown[];
      let changed = false;
      for (let i = 0; i < v.length; i++) {
        out[i] = await walk(v[i]);
        if (out[i] !== v[i]) changed = true;
      }
      return changed ? out : v;
    }
    if (v !== null && typeof v === 'object') {
      // Null prototype: a JSON-parsed bag can carry an own `__proto__` key.
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      let changed = false;
      for (const [k, val] of Object.entries(v)) {
        out[k] = await walk(val);
        if (out[k] !== val) changed = true;
      }
      return changed ? out : v;
    }
    return v;
  };
  return (await walk(bag)) as T;
}
