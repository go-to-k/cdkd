import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { noteReferenceConsumed } from '../../secret-redaction/consumed-references.js';
import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { displayMasked, logOperand } from '../masking-display.js';
import { injectiveKey } from '../../../state/record-keys.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
} from '../../../utils/ambient-client-defaults.js';
import {
  DynamicReferenceRegionAmbiguousError,
  IntrinsicResolutionRefusalError,
} from '../../../utils/error-handler.js';
import {
  type DynamicReferencePass,
  type ResolverContext,
  isDeliberateResolutionRefusal,
  quotedRender,
  takeKeptPlaceholdersInsideReferences,
  withoutProducerRegions,
} from '../support.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  contradictProvenPublicExpression,
  isScopedSecretVerdict,
  recordProvenPublicExpression,
} from '../../secret-redaction/mask-only.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { removedSsmReason } from '../previewed-ssm.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  type DynamicReferenceSubstitution,
  SECRET_MASK,
  dynamicReferenceTokens,
  recordSecretResolution,
} from '../../secret-redaction.js';
import { classifyReplaySecretRegion } from '../../secret-region-classification.js';
import { noteReferenceSource, noteResolvedText } from '../../secret-redaction/masked-sources.js';
import {
  noteServedInstead,
  recordReferenceProvenanceEntry,
  recordReferenceResolution,
} from '../../secret-redaction/reference-provenance.js';

import { resolveSSMReference, resolveSecretsManagerReference } from '../dynamic-ref-lookups.js';
import { pinSecretVerdict } from '../cross-stack.js';
import {
  abandonedUnit,
  dynamicReferenceNameLogText,
  refuseSecretAssembledReference,
  rememberLogTwin,
  straddleSafeTwin,
  tokenAssembledForRecording,
  tokenAssembledFromSecret,
} from '../masking.js';

/**
 * Call once per token, before the lookup; pass the same scope to the read and to
 * `pinSecretVerdict`.
 */
function secretVerdictScope(resolver: IntrinsicFunctionResolver): string {
  return injectiveKey(
    credentialFingerprint(ambientCredentialConfig()),
    canonicalizeRegion(resolver.explicitRegion) ?? ''
  );
}

function recordProvenanceOfResolution(
  resolver: IntrinsicFunctionResolver,
  context: ResolverContext | undefined,
  token: string,
  version: string | undefined,
  plaintext: string
): void {
  noteReferenceSource(plaintext, token, version, canonicalizeRegion(resolver.explicitRegion));
  if (context === undefined || context.provenanceSuppressed === true) return;
  const route = context.provenanceRoute ?? ('literal' as const);
  const region = canonicalizeRegion(resolver.explicitRegion);
  const recorded = route === 'read' ? context.recordedReadVersions?.get(token) : undefined;
  if (recorded?.length && version !== undefined && !recorded.includes(version)) {
    // The recorded version could not be read: the one of today is sent, and the producer holds the
    // other. An entry may not name a version as read alone.
    const entry = {
      ...(region !== undefined && { region }),
      versions: [...recorded, version],
      readVersions: [...recorded],
    };
    for (const sink of [context.recordedSecretValues, context.provenanceSink]) {
      if (sink === undefined) continue;
      recordReferenceProvenanceEntry(sink, token, entry, 'literal');
      noteServedInstead(sink, token, version);
    }
    return;
  }
  const versions: ReadonlyArray<string | undefined> =
    recorded !== undefined && recorded.length > 0 ? recorded : [version];
  for (const one of versions) {
    const resolution = {
      region,
      version: one,
      route,
      ...(context.provenanceThroughParameter === true && { throughParameter: true as const }),
    };
    if (context.recordedSecretValues !== undefined) {
      recordReferenceResolution(context.recordedSecretValues, token, resolution);
    }
    if (context.provenanceSink !== undefined) {
      recordReferenceResolution(context.provenanceSink, token, resolution);
    }
  }
}

/** Every arm that writes into `result` must replace the same token in the twin. */
export async function resolveDynamicReferencesWithLogTwin(
  resolver: IntrinsicFunctionResolver,
  value: string,
  logTwin: string,
  context?: ResolverContext,
  inherited?: { tokenLogText: string; nameLogText: (name: string) => string },
  persistedText = false
): Promise<DynamicReferencePass> {
  if (context?.abandonedResolutions !== undefined) {
    const bag = context.abandonedResolutions;
    for (const { placeholder, because } of takeKeptPlaceholdersInsideReferences(bag, value)) {
      const reason = describeAwsFailure(because).detail;
      bag.push(
        abandonedUnit(
          resolver,
          'placeholder',
          placeholder,
          new Error(
            `Fn::Sub kept the placeholder ${placeholder} (${reason}) inside a ` +
              `{{resolve:...}} reference, so that reference was never resolved`,
            { cause: because }
          ),
          context,
          value
        )
      );
    }
  }
  const pattern = /\{\{resolve:([^}]+)\}\}/g;
  let result = value;
  let twin = logTwin;
  const substitutions: DynamicReferenceSubstitution[] = [];
  let complete = true;
  let match: RegExpExecArray | null;

  const matches: Array<{ fullMatch: string; inner: string }> = [];
  while ((match = pattern.exec(value)) !== null) {
    matches.push({ fullMatch: match[0], inner: match[1]! });
  }
  const twinTokens = dynamicReferenceTokens(logTwin);
  const tokensAligned = twinTokens.length === matches.length;

  for (const [index, { fullMatch, inner }] of matches.entries()) {
    const service = inner.split(':')[0];
    const pairedTwin = tokensAligned ? twinTokens[index] : undefined;
    const tokenLogText =
      inherited?.tokenLogText ??
      (pairedTwin === undefined
        ? SECRET_MASK
        : straddleSafeTwin(resolver, fullMatch, pairedTwin, context));
    const nameLogText =
      inherited?.nameLogText ??
      (pairedTwin === undefined
        ? () => SECRET_MASK
        : dynamicReferenceNameLogText(resolver, inner, pairedTwin, context));

    // Per-token `try`: one failed lookup must not stop later secrets being recorded.
    try {
      const verdictScope = secretVerdictScope(resolver);
      const isKnownSecret =
        service === 'secretsmanager' ||
        service === 'ssm-secure' ||
        isScopedSecretVerdict(verdictScope, fullMatch);

      if (isKnownSecret && context?.skipDynamicReferences) {
        context.skippedSecretReferences?.add(fullMatch);
        complete = false;
        continue;
      }

      // Classify region on the assembled token (`Fn::Sub`/`Fn::Join`) and before the cache: a
      // named-region token belongs in the sibling's cache.
      const regionVerdict = classifyReplaySecretRegion(
        fullMatch,
        // Not `''` as fallback: an empty consumer region reads every producer region as foreign.
        resolver.explicitRegion ?? resolver.resolverRegion,
        context?.producerRegions
      );

      if (regionVerdict.kind === 'ambiguous') {
        throw markNonRetryable(
          new DynamicReferenceRegionAmbiguousError(
            `Refusing to resolve the secret reference ${logOperand(resolver, tokenLogText, context, { render: 'plain' })}: it names ` +
              `${quotedRender(logOperand(resolver, nameLogText(regionVerdict.secretName), context, { render: 'plain' }), "'", 'a secret whose name is not a plain identifier')} without a region, and this stack reads from ` +
              `${logOperand(resolver, regionVerdict.foreignProducerRegions.map((r) => displayMasked(resolver, r, context)).join(', '), context, { render: 'plain' })} as well as its own ` +
              `region. cdkd cannot tell which one must answer, and resolving against ` +
              `the wrong one yields a different secret. Spell the reference as a full ARN ` +
              `to say which region owns it.`
          )
        );
      }

      // Refuse before delegation and cache, so an id assembled from a secret never reaches AWS.
      // Plain `ssm` is refused after its lookup, which reveals its `Type`.
      if (!persistedText && (service === 'secretsmanager' || service === 'ssm-secure')) {
        refuseSecretAssembledReference(resolver, fullMatch, tokenLogText, context);
      }

      const previewed =
        service === 'ssm'
          ? resolver.previewedSsm?.(inner.split(':').slice(1).join(':'))
          : undefined;
      if (previewed !== undefined) {
        const shown = logOperand(resolver, tokenLogText, context, { render: 'plain' });
        if (previewed.kind !== 'known') {
          const removed = previewed.kind === 'removed';
          const reason = removed
            ? removedSsmReason(shown, previewed.writerStack)
            : safeMsg`${shown}: stack ${previewed.writerStack}, diffed in this run, writes a new value only when it deploys`;
          if (removed) resolver.onRemovedRead?.(reason);
          throw markNonRetryable(new IntrinsicResolutionRefusalError(reason));
        }
        const { value: written } = previewed;
        result = result.replace(fullMatch, () => written);
        twin = twin.replace(fullMatch, () => written);
        if (context?.recordedSecretValues) {
          recordProvenPublicExpression(context.recordedSecretValues, fullMatch, written);
          noteReferenceConsumed(context.recordedSecretValues, fullMatch, false);
        }
        substitutions.push({ token: fullMatch, value: written, secret: false });
        continue;
      }

      if (regionVerdict.kind === 'named-region') {
        const sibling = resolver.resolverForProducerRegion(
          regionVerdict.region,
          context,
          nameLogText(regionVerdict.region)
        );
        const foreign = await resolveDynamicReferencesWithLogTwin(
          sibling,
          fullMatch,
          fullMatch,
          withoutProducerRegions(context),
          // Don't pass these as the twin: a masked twin registers a public value as `***`, which
          // `Fn::Base64` then persists.
          { tokenLogText, nameLogText },
          persistedText
        );
        result = result.replace(fullMatch, () => foreign.result);
        twin = twin.replace(fullMatch, () => foreign.twin);
        const [delegated] = foreign.substitutions;
        if (context?.recordedSecretValues)
          noteReferenceConsumed(
            context.recordedSecretValues,
            fullMatch,
            !(foreign.substitutions.length === 1 && delegated!.secret === false)
          );
        substitutions.push({
          token: fullMatch,
          value: foreign.result,
          secret: foreign.substitutions.length === 1 && delegated!.secret,
        });
        if (!foreign.complete || foreign.substitutions.length !== 1) complete = false;
        continue;
      }

      // Read the credential key once, before the lookup, so key and answering client share one
      // identity. Never log it.
      const pin = context?.referencePins?.get(fullMatch);
      const credentialKey = credentialFingerprint(ambientCredentialConfig());
      let dynamicReferenceCacheKey = injectiveKey(credentialKey, fullMatch);
      let cached =
        resolver.dynamicReferenceCache.cachedDynamicReferences.get(dynamicReferenceCacheKey);
      const pinnedGeneration = pin !== undefined && cached?.version !== pin;
      if (pinnedGeneration) {
        dynamicReferenceCacheKey = injectiveKey(credentialKey, fullMatch, pin);
        cached =
          resolver.dynamicReferenceCache.cachedDynamicReferences.get(dynamicReferenceCacheKey);
      }
      if (cached) {
        // Trust only `cached.secret`, not the global verdict store: another region's verdict would
        // make a public value a redaction needle.
        if (cached.secret && cached.value && !persistedText) {
          refuseSecretAssembledReference(resolver, fullMatch, tokenLogText, context);
        }
        const recorded = context?.recordedSecretValues;
        if (cached.secret && cached.value && recorded) {
          recordSecretResolution(recorded, fullMatch, cached.value, {
            pairEvidence: !pinnedGeneration,
          });
        }
        if (cached.secret && cached.value) {
          recordProvenanceOfResolution(resolver, context, fullMatch, cached.version, cached.value);
        }
        if (service === 'ssm' && !cached.secret && recorded && !resolver.producerRegionGuest) {
          recordProvenPublicExpression(recorded, fullMatch, cached.value);
        }
        // Replacer function: a secret may contain `$&` or other `$` patterns.
        result = result.replace(fullMatch, () => cached.value);
        twin = twin.replace(fullMatch, () =>
          cached.secret && cached.value ? SECRET_MASK : cached.value
        );
        if (context?.recordedSecretValues)
          noteReferenceConsumed(context.recordedSecretValues, fullMatch, cached.secret);
        substitutions.push({ token: fullMatch, value: cached.value, secret: cached.secret });
        continue;
      }

      const parts = inner.split(':');

      let resolved: string;
      let isSecret = isKnownSecret;
      /** Don't cache an unpinnable verdict (unclear ssm `Type`), so the next pass re-asks. */
      let cacheable = true;
      // Pin only after the secret-assembled refusal passes, or a refused token stays in the
      // process-wide store.
      let pinSecureVerdict = false;

      let resolvedVersion: string | undefined;
      if (service === 'secretsmanager') {
        const versionOut: { version?: string } = {};
        resolved = await resolveSecretsManagerReference(
          resolver,
          inner,
          context,
          nameLogText,
          versionOut,
          pinnedGeneration ? pin : undefined
        );
        resolvedVersion = versionOut.version;
      } else if (service === 'ssm') {
        const decrypt = context?.skipDynamicReferences !== true;
        const param = await resolveSSMReference(
          resolver,
          parts,
          decrypt,
          'ssm',
          context,
          nameLogText,
          pinnedGeneration ? pin : undefined
        );
        // A public verdict must retract a stale secret memo. A pinned-version read writes no
        // verdict: its `Type` is that version's only.
        const proofBag = context?.recordedSecretValues;
        const writesVerdict = !pinnedGeneration;
        if (param.type === 'SecureString') {
          if (proofBag) contradictProvenPublicExpression(proofBag, fullMatch);
          if (decrypt) pinSecureVerdict = writesVerdict;
          else if (
            writesVerdict &&
            (persistedText ||
              !tokenAssembledForRecording(resolver, fullMatch, tokenLogText, context))
          ) {
            pinSecretVerdict(resolver, fullMatch, true, verdictScope);
          }
        } else if (!param.secure) {
          if (writesVerdict) pinSecretVerdict(resolver, fullMatch, false, verdictScope);
          // File the public proof per pass bag, not per bare expression, and never from a
          // producer-region guest.
          if (proofBag && !resolver.producerRegionGuest) {
            recordProvenPublicExpression(proofBag, fullMatch, param.value);
          }
        } else {
          if (proofBag) contradictProvenPublicExpression(proofBag, fullMatch);
          cacheable = false;
        }
        isSecret = param.secure;
        if (param.secure) {
          if (!decrypt) {
            context?.skippedSecretReferences?.add(fullMatch);
            complete = false;
            continue;
          }
        }
        resolved = param.value;
        resolvedVersion = param.version;
      } else if (service === 'ssm-secure') {
        const param = await resolveSSMReference(
          resolver,
          parts,
          true,
          'ssm-secure',
          context,
          nameLogText,
          pinnedGeneration ? pin : undefined
        );
        if (!param.secure) {
          throw markNonRetryable(
            new IntrinsicResolutionRefusalError(
              `Refusing to resolve ${logOperand(resolver, tokenLogText, context, { render: 'plain' })}: the parameter is a ${param.type} ` +
                `parameter, and the ssm-secure spelling is defined for SecureString parameters only. ` +
                `Reference it as {{resolve:ssm:...}} if it is public configuration.`
            )
          );
        }
        isSecret = true;
        resolved = param.value;
        resolvedVersion = param.version;
      } else {
        // Refuse a token assembled from a secret: left in place, the plaintext reaches AWS and
        // state. Persisted text is exempt.
        if (
          !persistedText &&
          tokenAssembledFromSecret(resolver, fullMatch, tokenLogText, context)
        ) {
          throw markNonRetryable(
            new IntrinsicResolutionRefusalError(
              `Refusing to resolve ${logOperand(resolver, tokenLogText, context, { render: 'plain' })}: its service is not one cdkd ` +
                `resolves (secretsmanager, ssm, ssm-secure), and the reference was assembled from a ` +
                `secret value, so leaving it as written would send that value to AWS and record it ` +
                `in state in the clear.`
            )
          );
        }
        resolver.logger.warn(
          displayMasked(
            resolver,
            `Unsupported dynamic reference service: ${logOperand(resolver, nameLogText(String(service)), context, { render: 'plain' })}`,
            context
          )
        );
        complete = false;
        continue;
      }

      // Must precede the cache write, or a later pass takes the value from the cache unchecked.
      if (isSecret && resolved && !persistedText) {
        refuseSecretAssembledReference(resolver, fullMatch, tokenLogText, context);
      }
      if (pinSecureVerdict) pinSecretVerdict(resolver, fullMatch, true, verdictScope);

      if (cacheable) {
        resolver.dynamicReferenceCache.cachedDynamicReferences.set(dynamicReferenceCacheKey, {
          value: resolved,
          secret: isSecret,
          ...(resolvedVersion !== undefined && { version: resolvedVersion }),
        });
      }
      if (isSecret && resolved) {
        const recorded = context?.recordedSecretValues;
        if (recorded) {
          // No pair for a pinned generation: two plaintexts mark the pair conflicting, and one
          // under the needle floor would then persist.
          recordSecretResolution(recorded, fullMatch, resolved, {
            pairEvidence: !pinnedGeneration,
          });
        }
        recordProvenanceOfResolution(resolver, context, fullMatch, resolvedVersion, resolved);
        // Gate on spelling, not `isSecret`: pinning an unclassifiable ssm `Type` would stop the
        // next pass re-asking.
        if (service === 'secretsmanager' || service === 'ssm-secure') {
          pinSecretVerdict(resolver, fullMatch, true, verdictScope);
        }
      }
      result = result.replace(fullMatch, () => resolved);
      twin = twin.replace(fullMatch, () => (isSecret && resolved ? SECRET_MASK : resolved));
      if (context?.recordedSecretValues)
        noteReferenceConsumed(context.recordedSecretValues, fullMatch, isSecret);
      substitutions.push({ token: fullMatch, value: resolved, secret: isSecret });
    } catch (err) {
      if (context?.abandonedResolutions === undefined) throw err;
      if (isDeliberateResolutionRefusal(err)) throw err;
      context.abandonedResolutions.push(
        abandonedUnit(resolver, 'token', tokenLogText, err, context, fullMatch, (text) => {
          // Replace longest segments first, or a shorter one mangles a longer one and leaks its
          // remainder.
          let out = text;
          const segments = [...new Set(inner.split(':'))]
            .filter((segment) => segment.length > 0)
            .sort((a, b) => b.length - a.length);
          for (const segment of segments) {
            const logged = nameLogText(segment);
            if (logged !== segment) out = out.split(segment).join(logged);
          }
          return out;
        })
      );
      complete = false;
      continue;
    }
  }

  if (context) rememberLogTwin(resolver, context, result, twin);
  noteResolvedText(value, result, substitutions, context?.recordedSecretValues ?? new Map());
  return { result, twin, substitutions, complete };
}
