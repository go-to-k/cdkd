import {
  holdsMaskLeaf,
  mentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';
import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { displayMasked } from '../masking-display.js';
import { rememberLogTwin } from '../masking.js';
import { resolveDynamicReferencesWithLogTwin } from '../dynamic-refs.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { StackState } from '../../../types/state.js';
import { outputReferenceProvenanceOf } from '../../reference-provenance-record.js';
import { provenanceTokenRoutes, reresolveByRecordedRoutes } from '../recorded-reference-routes.js';
import { publicNoEchoTokens, pushRedactedAttributeRead } from '../getatt.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
} from '../../../utils/ambient-client-defaults.js';
import {
  type ResolverContext,
  carriesDynamicReference,
  withoutProducerRegions,
} from '../support.js';
import {
  isSecretExpressionByVerdictOrSpelling,
  isSingleDynamicReferenceToken,
  noteSubFloorNoEchoRead,
  recordCrossStackExpression,
  recordLogOnlyValue,
  SECRET_MASK,
  recordFreshNoEchoValuesIn,
  recordPhysicalNameCopy,
  recoverMaskedOutput,
  subFloorComputedReadKey,
  subFloorLeavesOf,
  wholeStringLeavesOf,
} from '../../secret-redaction.js';
import { hidesOutputText } from '../../secret-redaction/user-asterisks.js';
import { noteOutputRecipe } from '../../secret-redaction/masked-sources.js';
import { rebuildableOutput } from '../../secret-redaction/masked-sources/records.js';
import { referenceParts } from '../../moved-source-reads.js';
import { rebuildMaskedOutput } from '../getatt/rebuild-masked.js';
import { physicalIdsOf, producerStateOnce } from './producer-state.js';
import { noteCrossStackReadResolution } from './read-resolutions.js';
import {
  recordCredentialNeedlesOfState,
  recordProducerCredentialNeedles,
} from './producer-credentials.js';

/**
 * Persisted outputs hold `{{resolve:}}` tokens; re-resolve in the PRODUCER's region before handing
 * on (same name, different value per region).
 */
/** @internal */
export async function reresolveCrossStackValue(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  producerRegion: string | undefined,
  context: ResolverContext,
  origin: string,
  sourceKey: string | undefined,
  producerOutput?: {
    kind: 'Fn::ImportValue' | 'Fn::GetStackOutput';
    stackName: string;
    region: string;
    outputKey: string;
    /**
     * Cross-account (RoleArn): refuse recovery; the store is keyed by ambient credentials and
     * could serve the consumer account's same-named secret. `state` then only tells whether the
     * output is hidden.
     */
    crossAccount?: boolean;
    /** The exports index says that asterisks in the value are the user's own text. */
    ownText?: true;
    state?: StackState;
  },
  producerRegionLogText?: string
): Promise<unknown> {
  // The mask may stand inside longer text, as may asterisks the producer's template spells. Text
  // without a producer was read in this stack, where it was judged.
  const hidden =
    producerOutput === undefined
      ? holdsMaskLeaf(value)
      : producerOutput.ownText !== true &&
        (await hidesOutputText(
          producerOutput.outputKey,
          value,
          async () =>
            producerOutput.state ??
            (producerOutput.crossAccount === true
              ? undefined
              : await producerStateOnce(
                  resolver.resolverRegion,
                  context,
                  producerOutput,
                  () => undefined
                ))
        ));
  if (
    context.crossStackReads !== undefined &&
    producerOutput !== undefined &&
    producerOutput.crossAccount !== true &&
    sourceKey !== undefined
  ) {
    context.crossStackReads.set(sourceKey, {
      stackName: producerOutput.stackName,
      region: producerOutput.region || resolver.resolverRegion || '',
      outputKey: producerOutput.outputKey,
      carriesToken: carriesDynamicReference(value),
      masked: hidden,
      ...(producerOutput.state !== undefined && { state: producerOutput.state }),
    });
  }
  // Must run before the `carriesDynamicReference` return: the mask is not a dynamic reference and
  // would reach AWS as `***`.
  if (hidden) {
    const recovered =
      producerOutput === undefined || producerOutput.crossAccount === true
        ? undefined
        : recoverMaskedOutput(
            credentialFingerprint(ambientCredentialConfig()),
            producerOutput.stackName,
            producerOutput.region,
            producerOutput.outputKey
          );
    const publicTokens = new Set(publicNoEchoTokens(resolver, context));
    if (producerOutput !== undefined) {
      publicTokens.add(producerOutput.stackName);
      publicTokens.add(producerOutput.region);
    }
    const subFloor = recovered === undefined ? [] : subFloorLeavesOf(recovered, publicTokens);
    // The read is the secret's: one equal to a public token is still hidden in logs and positioned.
    const unfound = recovered === undefined ? [] : subFloorLeavesOf(recovered, new Set());
    // Every recovered read is positioned: a split piece or a short value escapes the value scan.
    const reads = context.subFloorNoEchoReads;
    const recorded =
      recovered !== undefined &&
      noteSubFloorNoEchoRead(reads, sourceKey ?? subFloorComputedReadKey(producerOutput!.kind));
    // One no needle can find is served only where its read is recorded.
    const positioned = recovered === undefined || recorded || unfound.length === 0;
    if (!positioned) {
      resolver.logger.warn(
        safeMsg`${displayMasked(resolver, origin, context)} serves a NoEcho value too short to mask by value, and cdkd cannot record where it is read here.`
      );
    }
    if (recovered !== undefined && positioned) {
      if (context.recordedSecretValues) {
        recordFreshNoEchoValuesIn(recovered, context.recordedSecretValues, undefined, publicTokens);
        for (const leaf of subFloor) recordLogOnlyValue(context.recordedSecretValues, leaf);
      }
      for (const leaf of unfound) rememberLogTwin(resolver, context, leaf, SECRET_MASK);
      return recovered;
    }
    // Never with another account's record: a same-named secret here would answer instead.
    const leaves =
      producerOutput === undefined || producerOutput.crossAccount === true
        ? undefined
        : rebuildableOutput(
            await producerStateOnce(resolver.resolverRegion, context, producerOutput, () =>
              resolver.logger.debug(
                safeMsg`Could not read the state of producer ${displayMasked(resolver, producerOutput.stackName, context)} for what its masked output is made from`
              )
            ),
            producerOutput.outputKey
          );
    const rebuilt = await rebuildMaskedOutput(
      resolver,
      origin,
      leaves,
      value,
      context,
      sourceKey,
      sourceKey ?? (producerOutput && subFloorComputedReadKey(producerOutput.kind))
    );
    if (rebuilt !== undefined) {
      if (context.recordedSecretValues && typeof value === 'string') {
        noteOutputRecipe(context.recordedSecretValues, sourceKey, leaves?.[0]?.source);
      }
      return rebuilt.value;
    }
    context.onHiddenRead?.();
    // `cdkd diff` reads no secret; the deploy rebuilds the value from the same record.
    if (leaves !== undefined && context.skipDynamicReferences === true) return value;
    const noted = sourceKey === undefined ? undefined : context.crossStackReads?.get(sourceKey);
    if (noted !== undefined) noted.unread = true;
    if (context.redactedAttributeReads !== undefined) {
      // Mask `origin` before the dedup, which compares `display`. No `logicalId` on purpose: `cdkd
      // import` here cannot reach the producer's record.
      const loggedOrigin = displayMasked(resolver, origin, context);
      pushRedactedAttributeRead(resolver, context, {
        kind: 'cross-stack',
        display: loggedOrigin,
        ...(leaves !== undefined && { versionUnread: true }),
        ...(producerOutput?.crossAccount === true && { crossAccount: true as const }),
      });
    }
  }
  // Keep as plaintext only a leaf equal to a producer physical id; other plaintext outputs stay
  // redactable. Never for cross-account reads.
  if (
    context.recordedSecretValues !== undefined &&
    producerOutput !== undefined &&
    producerOutput.crossAccount !== true &&
    context.stateBackend !== undefined &&
    context.skipDynamicReferences !== true
  ) {
    const plain = [...wholeStringLeavesOf(value)].filter(
      (leaf) => !mentionsDynamicReference(leaf) && !holdsMaskLeaf(leaf)
    );
    if (plain.length > 0) {
      const producerState = await producerStateOnce(
        resolver.resolverRegion,
        context,
        producerOutput,
        () =>
          resolver.logger.debug(
            safeMsg`Could not read the state of producer ${displayMasked(resolver, producerOutput.stackName, context)} for its physical ids; no cross-stack copy of one is kept (go-to-k/cdkd#4819)`
          )
      );
      recordCredentialNeedlesOfState(context, value, producerState);
      const ids = physicalIdsOf(producerState);
      for (const leaf of plain) {
        if (ids.has(leaf)) recordPhysicalNameCopy(context.recordedSecretValues, leaf);
      }
    }
  }
  if (producerOutput !== undefined && producerOutput.crossAccount !== true) {
    await recordProducerCredentialNeedles(
      context,
      value,
      {
        stackName: producerOutput.stackName,
        region: producerOutput.region || resolver.resolverRegion || '',
        state: producerOutput.state,
      },
      () =>
        resolver.logger.debug(
          safeMsg`Could not read the state of producer ${displayMasked(resolver, producerOutput.stackName, context)} for its credentials; a credential it exported is not masked in this diff (go-to-k/cdkd#7409)`
        )
    );
  }
  if (!carriesDynamicReference(value)) return value;

  // The v12 migration capture must not pin or add a producer read.
  if (
    producerOutput !== undefined &&
    producerOutput.crossAccount !== true &&
    context.recordedSecretValues !== undefined &&
    context.skipDynamicReferences !== true &&
    context.provenanceCapture !== true
  ) {
    const state = await producerStateOnce(resolver.resolverRegion, context, producerOutput, () =>
      resolver.logger.debug(
        safeMsg`Could not read the state of producer ${displayMasked(resolver, producerOutput.stackName, context)} for its recorded secret versions; its output is resolved at the current version`
      )
    );
    const provenance = outputReferenceProvenanceOf(state, producerOutput.outputKey);
    const parts = typeof value === 'string' ? referenceParts(value, provenance) : undefined;
    noteOutputRecipe(context.recordedSecretValues, sourceKey, parts && [...parts]);
    const routes = provenanceTokenRoutes(value, provenance);
    if (routes !== undefined) {
      return await reresolveByRecordedRoutes(
        resolver,
        value,
        producerOutput.stackName,
        context,
        origin,
        sourceKey,
        routes,
        { region: producerRegion || undefined }
      );
    }
  }

  const producerResolver = resolver.resolverForProducerRegion(
    producerRegion,
    context,
    producerRegionLogText
  );
  // Drop `producerRegions` only if the region is known; test truthiness like
  // `resolverForProducerRegion` (`''` means unknown; fail closed).
  const pinnedContext = {
    ...(producerRegion ? withoutProducerRegions(context)! : context),
    provenanceRoute: 'read' as const,
  };
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === 'string') {
      if (!mentionsDynamicReference(v)) return v;
      const pass = await resolveDynamicReferencesWithLogTwin(
        producerResolver,
        v,
        v,
        pinnedContext,
        undefined,
        true
      );
      if (v === value && sourceKey !== undefined && context.recordedSecretValues !== undefined) {
        noteCrossStackReadResolution(context.recordedSecretValues, sourceKey, {
          input: v,
          output: pass.result,
          substitutions: pass.substitutions,
          complete: pass.complete,
        });
      }
      return pass.result;
    }
    if (Array.isArray(v)) {
      const out: unknown[] = new Array(v.length) as unknown[];
      for (let i = 0; i < v.length; i++) out[i] = await walk(v[i]);
      return out;
    }
    if (v !== null && typeof v === 'object') {
      // Null prototype: an own `__proto__` key from parsed state would vanish on a `{}` literal.
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [k, val] of Object.entries(v)) out[k] = await walk(val);
      return out;
    }
    return v;
  };

  // `origin` holds resolved names that may carry secrets: always mask it.
  resolver.logger.debug(
    `Re-resolving dynamic reference(s) in ${displayMasked(resolver, origin, context)}`
  );
  const reresolved = await walk(value);

  // Record only whole tokens proven secret: presence in `recordedSecretValues` alone could persist
  // a public expression sharing a secret's value.
  if (
    sourceKey !== undefined &&
    typeof value === 'string' &&
    isSingleDynamicReferenceToken(value) &&
    typeof reresolved === 'string' &&
    context.recordedSecretValues?.has(reresolved) === true &&
    isSecretExpressionByVerdictOrSpelling(value)
  ) {
    // Record in this pass's bag only: an `Fn::ImportValue` key has no region, so stacks could read
    // each other's entries.
    recordCrossStackExpression(context.recordedSecretValues, sourceKey, value, reresolved);
  }
  return reresolved;
}
