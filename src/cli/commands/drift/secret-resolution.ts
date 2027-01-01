import {
  isMaskLeaf,
  mentionsDynamicReference,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { getLogger } from '../../../utils/logger.js';
import { CdkdError, IntrinsicResolutionRefusalError } from '../../../utils/error-handler.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg, displayIdent } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  classifyReplaySecretRegion,
  producerRegionsFromState,
} from '../../../deployment/rollback-executor.js';
import {
  regionLessSecretName,
  classifyRecordedSecretRegion,
} from '../../../deployment/secret-region-classification.js';
import {
  recordedReferenceRegions,
  referenceProvenanceOf,
} from '../../../deployment/reference-provenance-record.js';
import { pointerTo, trimsOfLeaf } from '../../../deployment/trimmed-references.js';
import {
  type ProducerRegionEvidence,
  inheritProducerRegions,
} from '../../../deployment/producer-regions-scope.js';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../deployment/intrinsic-function-resolver.js';
import {
  refuseUnescapedReference,
  resolveDynamicReferences,
} from '../../../deployment/intrinsic-resolver/dynamic-refs.js';
import {
  MIN_NEEDLE_LENGTH,
  type RecordedSecretValues,
  dynamicReferenceTokens,
  holdsRecordedLiteral,
} from '../../../deployment/secret-redaction.js';
import { passProvenanceFor } from '../../../deployment/secret-redaction/reference-provenance.js';
import type { StackState } from '../../../types/state.js';

function containsDynamicReference(value: unknown): boolean {
  if (typeof value === 'string') return mentionsDynamicReference(value);
  if (Array.isArray(value)) return value.some(containsDynamicReference);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(containsDynamicReference);
  }
  return false;
}

export type SecretPathSet = Set<string>;

const MIN_SECRET_NEEDLE_LENGTH = MIN_NEEDLE_LENGTH;

function carriesRecordedSecret(value: string, secrets: RecordedSecretValues): boolean {
  if (value === '') return false;
  if (secrets.has(value)) return true;
  for (const plaintext of secrets.keys()) {
    if (plaintext.length >= MIN_SECRET_NEEDLE_LENGTH && value.includes(plaintext)) return true;
  }
  return false;
}

/** A value too short to search for is still secret at the leaf that spells its reference. */
function spellsRecordedReference(value: string, secrets: RecordedSecretValues): boolean {
  const recorded = new Set(secrets.values());
  return dynamicReferenceTokens(value).some((token) => recorded.has(token));
}

function recordPropertiesOf(record: unknown): unknown {
  if (record === null || typeof record !== 'object') return {};
  return Object.hasOwn(record, 'properties') ? (record as { properties?: unknown }).properties : {};
}

/** Log only the tokens, never the leaf: it is partly substituted and can hold resolved plaintext. */
function survivingDynamicReferences(value: string): string[] {
  return dynamicReferenceTokens(value);
}

/** Failure-path seed only: it over-masks `ssm` String parameters, which are public. */
export function collectDynamicReferencePaths(value: unknown, into: SecretPathSet, path = ''): void {
  if (typeof value === 'string') {
    if (mentionsDynamicReference(value)) into.add(path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) =>
      collectDynamicReferencePaths(item, into, path === '' ? String(i) : `${path}.${i}`)
    );
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectDynamicReferencePaths(v, into, path === '' ? k : `${path}.${k}`);
    }
  }
}

/**
 * The drift comparator never descends arrays, so a whole-value check misses a nested mask and
 * leaks the live secret.
 */
export function collectSecretMaskPaths(value: unknown, into: SecretPathSet, path = ''): void {
  if (typeof value === 'string') {
    if (isMaskLeaf(value)) into.add(path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) =>
      collectSecretMaskPaths(item, into, path === '' ? String(i) : `${path}.${i}`)
    );
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectSecretMaskPaths(v, into, path === '' ? k : `${path}.${k}`);
    }
  }
}

/**
 * One per stack (caches values). Pinned siblings are safe only for ARN keys: the recorded-secret
 * store is keyed by expression alone.
 */
export class DriftSecretResolvers {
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

class DriftSecretRefusalError extends CdkdError {
  readonly driftSecretRefusal: boolean = true;

  constructor(message: string, code: string) {
    super(message, code);
    this.name = 'DriftSecretRefusalError';
    Object.setPrototypeOf(this, DriftSecretRefusalError.prototype);
  }
}

export function isDriftSecretRefusal(err: unknown): boolean {
  return err instanceof DriftSecretRefusalError || err instanceof IntrinsicResolutionRefusalError;
}

function regionAmbiguousDriftSecretError(
  logicalId: string,
  propertyPath: string,
  secretName: string,
  foreignProducerRegions: readonly string[],
  consumerRegion: string
): DriftSecretRefusalError {
  const where = propertyPath === '' ? '' : ` property '${propertyPath}'`;
  return new DriftSecretRefusalError(
    `${logicalId}${where}: the secret reference '${secretName}' carries no region of its own, ` +
      `and this stack read across a region boundary (producer region(s) on record: ` +
      `${foreignProducerRegions.join(', ')}), so it may have been resolved in one of those ` +
      `rather than in '${consumerRegion}'. A secret of the same name in two regions is two ` +
      `independent values, so cdkd would compare against — and with --revert WRITE — the WRONG ` +
      `secret. Refusing instead. Spell the reference as a full ARN, which names its region and ` +
      `is resolved there, then re-run ${proseQuoted(cdkdRemedy('cdkd drift'))}.`,
    'DRIFT_SECRET_REGION_AMBIGUOUS'
  );
}

export function refuseUnprovenDriftSecret(
  leaf: string,
  propertyPath: string,
  logicalId: string,
  consumerRegion: string,
  evidence: ProducerRegionEvidence,
  recordedRegions?: ReadonlyMap<string, string>
): void {
  if (evidence.complete) return;
  for (const token of dynamicReferenceTokens(leaf)) {
    if (recordedRegions?.has(token) === true) continue;
    const verdict = classifyReplaySecretRegion(token, consumerRegion, evidence.regions);
    const name = verdict.kind === 'local' ? regionLessSecretName(token) : undefined;
    if (name === undefined) continue;
    const where = propertyPath === '' ? '' : ` property '${propertyPath}'`;
    throw new DriftSecretRefusalError(
      `${logicalId}${where}: the secret reference '${name}' carries no region of its own, and ` +
        `this is a nested stack whose parent stacks' cross-region reads could not be established, ` +
        `so a parent may have resolved it in another region than '${consumerRegion}'. A secret of ` +
        `the same name in two regions is two independent values, so cdkd would compare against — ` +
        `and with --revert WRITE — the WRONG secret. Refusing instead. Make the parent stacks' ` +
        `state readable (or repair a record whose parent link disagrees with its key), or spell ` +
        `the reference as a full ARN, then re-run ${proseQuoted(cdkdRemedy('cdkd drift'))}.`,
      'DRIFT_SECRET_REGION_UNKNOWN'
    );
  }
}

function noteUnreadableAncestor(stackName: string, region: string, why: string): void {
  getLogger().debug(
    safeMsg`Producer regions above a nested stack are incomplete: ${displayIdent(stackName)} (${region}): ${why}`
  );
}

const MAX_ANCESTOR_DEPTH = 32;

export async function driftProducerRegionEvidence(
  state: StackState,
  stackName: string,
  region: string,
  stateBackend: Pick<S3StateBackend, 'getState'>,
  depth = 0
): Promise<ProducerRegionEvidence> {
  // Only an ancestor's malformed reads mean incomplete evidence; the stack's own must throw.
  let own: string[];
  if (depth === 0) {
    own = producerRegionsFromState(state);
  } else {
    try {
      own = producerRegionsFromState(state);
    } catch {
      noteUnreadableAncestor(stackName, region, 'its cross-stack read records are malformed');
      return { regions: [], complete: false };
    }
  }
  const cut = stackName.lastIndexOf('~');
  const keyParent = cut >= 0 ? stackName.slice(0, cut) : undefined;
  const recordParent = state.parentStack;
  if (keyParent === undefined && recordParent === undefined) {
    return { regions: own, complete: true };
  }
  if (
    keyParent === '' ||
    (recordParent !== undefined && typeof recordParent !== 'string') ||
    (state.parentRegion !== undefined && typeof state.parentRegion !== 'string') ||
    (keyParent !== undefined && typeof recordParent === 'string' && recordParent !== keyParent)
  ) {
    noteUnreadableAncestor(
      stackName,
      region,
      'its key and its parent link disagree, or the link is malformed'
    );
    return inheritProducerRegions(own, undefined);
  }
  const parentName = (keyParent ?? recordParent) as string;
  if (depth >= MAX_ANCESTOR_DEPTH) {
    noteUnreadableAncestor(
      stackName,
      region,
      `the nesting is deeper than ${MAX_ANCESTOR_DEPTH} levels`
    );
    return inheritProducerRegions(own, undefined);
  }
  const parentRegion = typeof state.parentRegion === 'string' ? state.parentRegion : region;
  let parent: Awaited<ReturnType<S3StateBackend['getState']>>;
  try {
    parent = await stateBackend.getState(parentName, parentRegion, { readOnly: true });
  } catch (error) {
    noteUnreadableAncestor(
      parentName,
      parentRegion,
      `it could not be read (${describeAwsFailure(error).detail})`
    );
    return inheritProducerRegions(own, undefined);
  }
  if (
    !parent ||
    parent.divergentBodyRegion !== undefined ||
    typeof parent.state !== 'object' ||
    parent.state === null
  ) {
    noteUnreadableAncestor(parentName, parentRegion, 'it has no usable state record');
    return inheritProducerRegions(own, undefined);
  }
  const inherited = await driftProducerRegionEvidence(
    parent.state,
    parentName,
    parentRegion,
    stateBackend,
    depth + 1
  );
  return inheritProducerRegions(own, inherited);
}

/**
 * Refuse over the whole leaf before fetching; resolve each token alone so resolved plaintext is
 * never re-scanned.
 */
async function resolveDriftLeafByRegion(
  leaf: string,
  propertyPath: string,
  logicalId: string,
  consumerRegion: string,
  producerRegions: readonly string[] | undefined,
  resolvers: DriftSecretResolvers,
  ctx: ResolverContext,
  recordedRegions?: ReadonlyMap<string, string>
): Promise<string> {
  const tokens = dynamicReferenceTokens(leaf);
  const verdicts = tokens.map(
    (token) =>
      [
        token,
        classifyRecordedSecretRegion(token, consumerRegion, producerRegions, recordedRegions),
      ] as const
  );

  for (const [, verdict] of verdicts) {
    if (verdict.kind === 'ambiguous') {
      throw regionAmbiguousDriftSecretError(
        logicalId,
        propertyPath,
        verdict.secretName,
        verdict.foreignProducerRegions,
        consumerRegion
      );
    }
  }

  if (
    !verdicts.some(
      ([, verdict]) => verdict.kind === 'named-region' || verdict.kind === 'recorded-region'
    )
  ) {
    return await resolveDynamicReferences(resolvers.primary, leaf, ctx);
  }

  let out = '';
  let cursor = 0;
  for (const [token, verdict] of verdicts) {
    const at = leaf.indexOf(token, cursor);
    if (at < 0) {
      throw new DriftSecretRefusalError(
        `${logicalId}${propertyPath === '' ? '' : ` property '${propertyPath}'`}: could not ` +
          `locate a scanned dynamic reference in the value it was scanned from. Refusing rather ` +
          `than resolving it in '${consumerRegion}', which would be the wrong region for a ` +
          `reference that names another one. This is an internal invariant failure — please ` +
          `report it with the resource type and property path.`,
        'DRIFT_SECRET_TOKEN_SCAN_MISMATCH'
      );
    }
    out += leaf.slice(cursor, at);
    const resolver =
      verdict.kind === 'named-region'
        ? resolvers.forRegion(verdict.region)
        : verdict.kind === 'recorded-region'
          ? resolvers.forRecordedRegion(verdict.region)
          : resolvers.primary;
    out += await resolveDynamicReferences(resolver, token, ctx);
    cursor = at + token.length;
  }
  return out + leaf.slice(cursor);
}

export async function resolveStateSecretExpressions(
  props: Record<string, unknown>,
  resolvers: DriftSecretResolvers,
  secrets: RecordedSecretValues,
  options: {
    secretPaths?: SecretPathSet;
    onUnresolved?: (tokens: string[], path: string) => void;
    /**
     * Keep all required, with no defaults: a missing region or evidence silently misroutes or
     * refuses secret lookups.
     */
    logicalId: string;
    consumerRegion: string;
    producerRegions: ProducerRegionEvidence;
    record?: unknown;
    /** `props` is the observed baseline of `record`, not its `properties`. */
    observed?: boolean;
  }
): Promise<Record<string, unknown>> {
  if (!containsDynamicReference(props)) return props;
  const { secretPaths, onUnresolved, producerRegions, logicalId, consumerRegion } = options;
  const recordedRegions = recordedReferenceRegions(options.record);
  // Use the record's `properties`, never `observedProperties`.
  const recordedProperties = recordPropertiesOf(options.record);
  const ctx: ResolverContext = {
    template: { Resources: {} },
    resources: {},
    recordedSecretValues: secrets,
  };
  const provenance = referenceProvenanceOf(options.record);
  const walk = async (v: unknown, path: string, pointer: string): Promise<unknown> => {
    if (typeof v === 'string') {
      if (!mentionsDynamicReference(v)) return v;
      refuseUnprovenDriftSecret(
        v,
        path,
        logicalId,
        consumerRegion,
        producerRegions,
        recordedRegions
      );
      const trims = trimsOfLeaf(provenance, v, pointer, recordedProperties);
      const filled = await resolveDriftLeafByRegion(
        v,
        path,
        logicalId,
        consumerRegion,
        producerRegions.regions,
        resolvers,
        trims === undefined ? ctx : { ...ctx, referenceTrims: trims },
        recordedRegions
      );
      const unmoved = new Map(
        dynamicReferenceTokens(v).flatMap((token) => {
          const was = provenance?.[token]?.versions ?? [];
          const now = passProvenanceFor(secrets, token)?.versions?.[0];
          return now !== undefined && was.includes(now) ? [[token, now] as const] : [];
        })
      );
      const resolved = refuseUnescapedReference(v, filled, unmoved);
      // Report only tokens present in the input: resolved plaintext can itself look like a token.
      const survivors = survivingDynamicReferences(resolved).filter((t) => v.includes(t));
      if (survivors.length > 0) {
        // Do not mark survivors secret-bearing: they are look-alike text, and masking them leaves
        // drift that `--accept` can never clear.
        onUnresolved?.(survivors, path);
      }
      if (
        (carriesRecordedSecret(resolved, secrets) || spellsRecordedReference(v, secrets)) &&
        !holdsRecordedLiteral(recordedProperties, path, resolved)
      ) {
        secretPaths?.add(path);
      }
      return resolved;
    }
    if (Array.isArray(v)) {
      const out: unknown[] = new Array(v.length) as unknown[];
      for (let i = 0; i < v.length; i++) {
        out[i] = await walk(v[i], path === '' ? String(i) : `${path}.${i}`, pointerTo(pointer, i));
      }
      return out;
    }
    if (v !== null && typeof v === 'object') {
      // Null prototype: an own `__proto__` key from state JSON would otherwise be silently
      // dropped.
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [k, val] of Object.entries(v)) {
        out[k] = await walk(val, path === '' ? k : `${path}.${k}`, pointerTo(pointer, k));
      }
      return out;
    }
    return v;
  };
  return (await walk(
    props,
    '',
    options.observed ? '/observedProperties' : '/properties'
  )) as Record<string, unknown>;
}
