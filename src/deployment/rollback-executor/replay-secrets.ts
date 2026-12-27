import { withMaskedSources } from '../secret-redaction/masked-sources.js';
import { withRepeatedPropertiesMasked } from '../secret-redaction/repeated-property.js';
import { isPhysicalNameText } from '../intrinsic-resolver/getatt/physical-name-text.js';
import { injectiveKey } from '../../state/record-keys.js';
import { withAddedMasksListed } from '../secret-redaction/derived-secret-leaves.js';
import { isMaskLeaf } from '../secret-redaction/recorded-secrecy.js';
import {
  cdkdRemedy,
  plainOrDescribed,
  proseQuoted,
  quotedOrDescribed,
} from '../../utils/pasteable-command.js';
import type { ResourceState } from '../../types/state.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { IntrinsicFunctionResolver, type ResolverContext } from '../intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../intrinsic-resolver/dynamic-refs.js';
import {
  isSameGenerationBag,
  redactionClaimOf,
  scrubResourceRecord,
  redactForState,
  dynamicReferenceTokens,
  type RecordedSecretValues,
  withSecretAttributeKeysDropped,
} from '../secret-redaction.js';
import { hasOwnKey, hasPlainPrototype } from '../../utils/own-keys.js';
import {
  classifyRecordedSecretRegion,
  classifyReplaySecretRegion,
  regionLessSecretName,
} from '../secret-region-classification.js';
import { type ProducerRegionEvidence } from '../producer-regions-scope.js';
import { regeneratedRevision, regeneratedSecretsSoFar } from './regenerated-scope.js';
import { type RollbackExecutorContext } from './types.js';
import { quotedPlainOr, shownLogicalId, rerunRollbackPhrase } from './messages.js';

export function replayProducerRegionEvidence(ctx: RollbackExecutorContext): ProducerRegionEvidence {
  return {
    regions: ctx.importedProducerRegions ?? [],
    // Unset regions mean unknown, not none: a child must not inherit them as complete.
    complete: ctx.importedProducerRegions !== undefined && ctx.producerRegionsIncomplete !== true,
  };
}

/**
 * One instance per replay. Pinned siblings are safe unguarded only because forRegion gets ARN keys
 * that embed their region.
 */
export class ReplayResolvers {
  private current: IntrinsicFunctionResolver;
  private readonly pinned = new Map<string, IntrinsicFunctionResolver>();
  private readonly stackRegion: string;
  readonly regeneratedSecrets: ReadonlySet<string> = regeneratedSecretsSoFar();
  private regeneratedAtBuild = regeneratedRevision();
  /** Recorded versions that were not sent, as `injectiveKey(token, version)`. */
  readonly unusableVersions = new Set<string>();
  private readonly warned = new Set<string>();

  constructor(stackRegion: string) {
    this.stackRegion = stackRegion;
    this.current = new IntrinsicFunctionResolver(stackRegion);
  }

  /** Whether this is the first warning of its kind about this version for this resource. */
  warnsFirst(kind: string, logicalId: string, token: string, version: string): boolean {
    const key = injectiveKey(kind, logicalId, token, version);
    if (this.warned.has(key)) return false;
    this.warned.add(key);
    return true;
  }

  /** Rebuilt once a secret was regenerated: the old one's cache holds its earlier value. */
  get primary(): IntrinsicFunctionResolver {
    if (regeneratedRevision() !== this.regeneratedAtBuild) {
      this.regeneratedAtBuild = regeneratedRevision();
      this.current = new IntrinsicFunctionResolver(this.stackRegion);
      this.pinned.clear();
    }
    return this.current;
  }

  forRegion(region: string): IntrinsicFunctionResolver {
    const target = canonicalizeRegion(region);
    const { primary } = this;
    if (target === canonicalizeRegion(this.stackRegion)) return primary;
    const cached = this.pinned.get(target);
    if (cached) return cached;
    const scoped = new IntrinsicFunctionResolver(target);
    this.pinned.set(target, scoped);
    return scoped;
  }

  /**
   * Must use the producer-region guest: a region-less key must not pin a verdict in the
   * process-global store.
   */
  forRecordedRegion(region: string): IntrinsicFunctionResolver {
    return this.primary.resolverForRecordedRegion(region);
  }
}

function regionAmbiguousReplaySecretError(
  logicalId: string,
  propertyPath: string,
  secretName: string,
  foreignProducerRegions: readonly string[],
  consumerRegion: string,
  execCtx: Pick<RollbackExecutorContext, 'nestedChildStack'>
): CdkdError {
  const where =
    propertyPath === '' ? '' : ` property ${quotedPlainOr(propertyPath, 'property path')}`;
  const error = new CdkdError(
    `Rollback of ${shownLogicalId(logicalId)}${where} cannot re-resolve the secret reference ` +
      `${quotedPlainOr(secretName, 'secret name')}: the reference carries no region of its own, ` +
      `and this stack read across a region boundary (producer region(s) on record: ` +
      `${foreignProducerRegions.map((r) => plainOrDescribed(r, 'region')).join(', ')}), so it ` +
      `may have been resolved in one of those ` +
      `rather than in ${quotedOrDescribed(consumerRegion, 'region')}. A secret of the same name in two regions is two ` +
      `independent values, so replaying this would write the WRONG secret to a live resource. ` +
      `Refusing instead. Resolve the reference in its own region and set the property ` +
      `directly (or spell it as a full ARN, which names its region and is resolved there), ` +
      `then re-run ${rerunRollbackPhrase(execCtx, proseQuoted(cdkdRemedy('cdkd rollback')))}.`,
    'ROLLBACK_SECRET_REGION_AMBIGUOUS'
  );
  // Non-retryable lets a failed-CREATE orphan's content-checked delete settle; the fixable
  // nested-child refusal stays unmarked.
  return markNonRetryable(error);
}

/**
 * Refuse before any reference in the leaf is fetched. `cdkd drift` mirrors resolveLeafByRegion's
 * body, so keep this outside it.
 */
export function refuseUnprovenReplaySecret(
  leaf: string,
  propertyPath: string,
  logicalId: string,
  execCtx: RollbackExecutorContext,
  recordedRegions?: ReadonlyMap<string, string>
): void {
  if (execCtx.producerRegionsIncomplete !== true) return;
  for (const token of dynamicReferenceTokens(leaf)) {
    if (recordedRegions?.has(token) === true) continue;
    const verdict = classifyReplaySecretRegion(
      token,
      execCtx.region,
      execCtx.importedProducerRegions
    );
    const name = verdict.kind === 'local' ? regionLessSecretName(token) : undefined;
    if (name !== undefined) {
      throw regionUnknownReplaySecretError(logicalId, propertyPath, name, execCtx.region, execCtx);
    }
  }
}

function regionUnknownReplaySecretError(
  logicalId: string,
  propertyPath: string,
  secretName: string,
  consumerRegion: string,
  execCtx: Pick<RollbackExecutorContext, 'nestedChildStack'>
): CdkdError {
  const where =
    propertyPath === '' ? '' : ` property ${quotedPlainOr(propertyPath, 'property path')}`;
  return new CdkdError(
    `Rollback of ${shownLogicalId(logicalId)}${where} cannot re-resolve the secret reference ` +
      `${quotedPlainOr(secretName, 'secret name')}: the reference carries no region of its own, ` +
      // No apostrophes in this message: a `'` pairs with a later quote and leaves the text between
      // bare.
      `and this is a nested ` +
      `stack, and the cross-region reads its parent made are not known to this replay, so the parent may ` +
      `have resolved it in another region than ${quotedOrDescribed(consumerRegion, 'region')}. A secret of the same name in ` +
      `two regions is two independent values, so replaying this could write the WRONG secret to ` +
      `a live resource. Refusing instead. Where the journal of the top-level stack still holds this ` +
      `run, roll back the top-level stack instead, which supplies its regions. Otherwise resolve ` +
      `the reference in its own region and set the property directly (or spell it as a full ` +
      `ARN, which names its region and is resolved there), then re-run ` +
      `${rerunRollbackPhrase(execCtx, proseQuoted(cdkdRemedy('cdkd rollback')))}.`,
    'ROLLBACK_SECRET_REGION_AMBIGUOUS'
  );
}

export async function resolveLeafByRegion(
  leaf: string,
  propertyPath: string,
  logicalId: string,
  execCtx: RollbackExecutorContext,
  resolvers: ReplayResolvers,
  resolverContext: ResolverContext,
  recordedRegions?: ReadonlyMap<string, string>
): Promise<string> {
  const tokens = dynamicReferenceTokens(leaf);
  const verdicts = tokens.map(
    (token) =>
      [
        token,
        classifyRecordedSecretRegion(
          token,
          execCtx.region,
          execCtx.importedProducerRegions,
          recordedRegions
        ),
      ] as const
  );

  for (const [, verdict] of verdicts) {
    if (verdict.kind === 'ambiguous') {
      throw regionAmbiguousReplaySecretError(
        logicalId,
        propertyPath,
        verdict.secretName,
        verdict.foreignProducerRegions,
        execCtx.region,
        execCtx
      );
    }
  }

  if (
    !verdicts.some(
      ([, verdict]) => verdict.kind === 'named-region' || verdict.kind === 'recorded-region'
    )
  ) {
    return await resolveDynamicReferences(resolvers.primary, leaf, resolverContext);
  }

  let out = '';
  let cursor = 0;
  for (const [token, verdict] of verdicts) {
    const at = leaf.indexOf(token, cursor);
    // Fail closed: falling back to the primary would resolve a foreign-region secret in the
    // consumer's region.
    if (at < 0) {
      throw new CdkdError(
        `Rollback of ${logicalId}${propertyPath === '' ? '' : ` property '${propertyPath}'`} ` +
          `could not locate a scanned dynamic reference in the value it was scanned from. ` +
          `Refusing rather than resolving it in '${execCtx.region}', which would be the wrong ` +
          `region for a reference that names another one. This is an internal invariant ` +
          `failure — please report it with the resource type and property path.`,
        'ROLLBACK_SECRET_TOKEN_SCAN_MISMATCH'
      );
    }
    out += leaf.slice(cursor, at);
    const resolver =
      verdict.kind === 'named-region'
        ? resolvers.forRegion(verdict.region)
        : verdict.kind === 'recorded-region'
          ? resolvers.forRecordedRegion(verdict.region)
          : resolvers.primary;
    out += await resolveDynamicReferences(resolver, token, resolverContext);
    cursor = at + token.length;
  }
  return out + leaf.slice(cursor);
}

/**
 * Use STATE_DERIVED_RULES: the bag was resolved from journaledProps, so positional array descent
 * is sound and needed.
 */
export function redactRollbackRecord(
  record: ResourceState,
  secrets: RecordedSecretValues,
  publicTokens: ReadonlySet<string>,
  journaledProps?: Record<string, unknown>,
  journaledAttributes?: Record<string, unknown>
): ResourceState {
  const persistedAttributeNames =
    journaledAttributes === undefined ? undefined : new Set(Object.keys(journaledAttributes));
  if (secrets.size === 0) {
    const names = recordedNameAttributes(record, journaledAttributes, secrets);
    const kept = withRepeatsMasked(record, record, names, secrets);
    return withSecretAttributeKeysDropped(
      kept,
      kept,
      secrets,
      persistedAttributeNames,
      publicTokens
    );
  }
  // Do not pass as sourceProperties: that means a template bag and suppresses trust-any-expression
  // for state.
  const positioned =
    journaledProps === undefined
      ? record
      : {
          ...record,
          properties: redactForState(record.properties, {
            provenance: 'state-derived',
            secrets: secrets,
            source: journaledProps,
            generation: redactionClaimOf(record.properties),
          }),
        };
  const names = recordedNameAttributes(record, journaledAttributes, secrets);
  const named = withoutKeys(positioned, names);
  const byValue = scrubResourceRecord(
    named,
    secrets,
    undefined,
    undefined,
    {
      observed: isSameGenerationBag(positioned.observedProperties) ? 'same-generation' : 'unproven',
    }
  );
  const scrubbed = withRepeatsMasked(record, byValue, names, secrets);
  if (names.size > 0) {
    scrubbed.attributes = Object.fromEntries(
      Object.entries(record.attributes!).flatMap(([name, value]) =>
        names.has(name)
          ? [[name, value]]
          : Object.hasOwn(scrubbed.attributes ?? {}, name)
            ? [[name, scrubbed.attributes![name]]]
            : []
      )
    );
  }
  return withSecretAttributeKeysDropped(
    withAddedMasksListed(
      record,
      keepPersistedPlainRecordLeaves(scrubbed, record, {
        properties: journaledProps,
        attributes: journaledAttributes,
      })
    ),
    record,
    secrets,
    persistedAttributeNames,
    publicTokens
  );
}

/** The value scan does not find a short cut, which this replay may have built and sent. */
function withRepeatsMasked(
  record: ResourceState,
  scrubbed: ResourceState,
  names: ReadonlySet<string>,
  secrets: RecordedSecretValues
): ResourceState {
  const judged = withoutKeys(scrubbed, names);
  const repeated = withRepeatedPropertiesMasked(withoutKeys(record, names), judged, () => false);
  if (repeated === judged) return scrubbed;
  const attributes = { ...scrubbed.attributes, ...repeated.attributes };
  return withMaskedSources(record, { ...repeated, attributes }, secrets);
}

/** The attributes the record held in the clear before because they only hold the physical name. */
function recordedNameAttributes(
  record: ResourceState,
  journaled: Record<string, unknown> | undefined,
  secrets: RecordedSecretValues
): ReadonlySet<string> {
  return new Set(
    Object.entries(record.attributes ?? {}).flatMap(([name, value]) =>
      journaled !== undefined &&
      Object.hasOwn(journaled, name) &&
      journaled[name] === value &&
      isPhysicalNameText(value, record, secrets)
        ? [name]
        : []
    )
  );
}

function withoutKeys(record: ResourceState, names: ReadonlySet<string>): ResourceState {
  if (names.size === 0) return record;
  const attributes = Object.entries(record.attributes ?? {}).filter(([name]) => !names.has(name));
  return { ...record, attributes: Object.fromEntries(attributes) };
}

export function keepPersistedPlainRecordLeaves<T extends ResourceState>(
  scrubbed: T,
  raw: Pick<ResourceState, 'properties' | 'attributes'>,
  persisted: { properties?: unknown; attributes?: unknown }
): T {
  const properties = keepPersistedPlainLeaves(
    scrubbed.properties,
    raw.properties,
    persisted.properties
  ) as Record<string, unknown>;
  const attributes =
    scrubbed.attributes === undefined
      ? undefined
      : (keepPersistedPlainLeaves(scrubbed.attributes, raw.attributes, persisted.attributes) as
          | Record<string, unknown>
          | undefined);
  if (properties === scrubbed.properties && attributes === scrubbed.attributes) return scrubbed;
  return {
    ...scrubbed,
    properties,
    ...(attributes !== undefined && { attributes }),
  };
}

/**
 * Keep only plaintext the previous record already stored (providers address resources by it).
 * Never mutate inputs: `raw` may be the persisted bag itself.
 */
export function keepPersistedPlainLeaves(
  redacted: unknown,
  raw: unknown,
  persisted: unknown
): unknown {
  if (typeof raw === 'string') {
    return typeof persisted === 'string' &&
      raw === persisted &&
      !isMaskLeaf(redacted) &&
      dynamicReferenceTokens(persisted).length === 0
      ? persisted
      : redacted;
  }
  if (Array.isArray(raw)) {
    if (!Array.isArray(persisted) || !Array.isArray(redacted)) return redacted;
    if (redacted.length !== raw.length) return redacted;
    let out: unknown[] | undefined;
    for (let i = 0; i < redacted.length; i++) {
      const kept = keepPersistedPlainLeaves(redacted[i], raw[i], persisted[i]);
      if (kept !== redacted[i]) (out ??= [...redacted])[i] = kept;
    }
    return out ?? redacted;
  }
  if (!isPlainRecord(raw) || !isPlainRecord(persisted) || !isPlainRecord(redacted)) {
    return redacted;
  }
  let out: Record<string, unknown> | undefined;
  for (const key of Object.keys(redacted)) {
    if (!hasOwnKey(raw, key) || !hasOwnKey(persisted, key)) continue;
    const kept = keepPersistedPlainLeaves(redacted[key], raw[key], persisted[key]);
    if (kept === redacted[key]) continue;
    // Spread keeps an own `__proto__` key as data, so assigning it never hits the prototype
    // setter.
    out ??= { ...redacted };
    out[key] = kept;
  }
  return out ?? redacted;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}
