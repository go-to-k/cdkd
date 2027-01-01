import type { DeployEngine } from '../deploy-engine.js';
import { maskCreateOnlyCredentialCopies } from '../secret-redaction/create-only-credential-copies.js';
import { timePhaseSync } from '../../utils/phase-timings.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import {
  redactForState,
  scrubResourceRecord,
  printingCorpusOf,
  withOffTemplateEchoesMasked,
  withSecretAttributeKeysDropped,
  withStoredReferencePositionsMasked,
  templateGetAttNamesOf,
  isSameGenerationBag,
  redactionClaimOf,
  type ScrubGenerationClaims,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { replaceUnheldBaselineSecrets } from '../secret-redaction/redact-state/unheld-secrets.js';
import { paddedPlaintextsIn } from '../secret-redaction/pairs.js';
import { outputMapsEqual } from '../deploy-value-equality.js';
import {
  KEEP_REFERENCE_PROVENANCE,
  outputProvenanceForPersist,
  provenanceForWrittenRecord,
  referenceTokensIn,
  withOutputTrimsOf,
  withReferenceProvenance,
} from '../reference-provenance-record.js';
import { writeOnlyKeysKeptWhenOmittedCandidates } from '../../provisioning/write-only-properties.js';
import {
  isWrittenFromDeployedTemplate,
  withMaskedPropertyFingerprints,
} from '../masked-property-fingerprints.js';
import {
  type ReferenceProvenance,
  type StackState,
  type StateImportEntry,
  type StateOutputReadEntry,
  type ResourceState,
  stackInstanceIdCarriedFrom,
} from '../../types/state.js';
import { ownStackOf } from '../nested-output-templates.js';
import { nestedChildStackName } from '../nested-child-journal.js';
import { nestedOutputDigestsField } from '../nested-output-digests.js';
import { wholeReferenceOutputsOf, writtenThisRun } from '../nested-output-spelling.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../rollback-executor/types.js';
import { constructPathOf, withConstructPath } from '../../analyzer/destructive-changes.js';
import { injectiveKey } from '../../state/record-keys.js';
import { absorbOutputsPassSecrets, allRecordedSecrets, redactOutputs } from './masking.js';
import { applyNoEchoPersist, noEchoPositionSources, withNoEchoExactEchoes } from './noecho.js';
import { withNoEchoValueMacs } from '../noecho-value-macs.js';
import {
  isSupersededHeldBySameType,
  isSupersededResourceRecord,
  withoutSuperseded,
} from '../superseded-resources.js';

/**
 * Partial saves union old and new reads so destroy sees every strong reference. A no-change
 * refresh first excludes only imports it can prove absent.
 */
export function crossStackReadsForPartialSave(
  previous: StackState,
  recordedImports: readonly StateImportEntry[],
  recordedOutputReads: readonly StateOutputReadEntry[],
  /**
   * `previous` names are redacted, recorded ones plaintext: compare normalized (else rows
   * duplicate), store verbatim.
   */
  normalizeName: (name: string) => string
): Pick<StackState, 'imports' | 'outputReads'> {
  const { importKey, outputReadKey } = crossStackReadKeys(normalizeName);
  const imports = unionCrossStackReads(previous.imports, recordedImports, importKey);
  const outputReads = unionCrossStackReads(
    previous.outputReads,
    recordedOutputReads,
    outputReadKey
  );
  return {
    // Omit rather than write empty: an absent field and `[]` differ to readers that predate the
    // field.
    ...(imports.length > 0 && { imports }),
    ...(outputReads.length > 0 && { outputReads }),
  };
}

export function crossStackReadsAdded(
  previous: StackState,
  recordedImports: readonly StateImportEntry[],
  recordedOutputReads: readonly StateOutputReadEntry[],
  normalizeName: (name: string) => string
): boolean {
  const { importKey, outputReadKey } = crossStackReadKeys(normalizeName);
  const grows = <T>(
    held: readonly T[] | undefined,
    recorded: readonly T[],
    key: (e: T) => string
  ) =>
    unionCrossStackReads(held, recorded, key).length > unionCrossStackReads(held, [], key).length;
  return (
    grows(previous.imports, recordedImports, importKey) ||
    grows(previous.outputReads, recordedOutputReads, outputReadKey)
  );
}

export function crossStackImportKey(
  normalizeName: (name: string) => string
): (e: StateImportEntry) => string {
  // Never normalize the stack name: imports[].sourceStack is stored verbatim, and normalizing it
  // can drop distinct imports.
  return (e) =>
    injectiveKey(e.sourceStack, canonicalizeRegion(e.sourceRegion), normalizeName(e.exportName));
}

function crossStackReadKeys(normalizeName: (name: string) => string): {
  importKey: (e: StateImportEntry) => string;
  outputReadKey: (e: StateOutputReadEntry) => string;
} {
  const importKey = crossStackImportKey(normalizeName);
  const outputReadKey = (e: StateOutputReadEntry): string =>
    injectiveKey(
      normalizeName(e.sourceStack),
      canonicalizeRegion(e.sourceRegion),
      normalizeName(e.outputName)
    );
  return { importKey, outputReadKey };
}

function unionCrossStackReads<T>(
  previous: readonly T[] | undefined,
  recorded: readonly T[],
  identity: (entry: T) => string
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of [...(Array.isArray(previous) ? previous : []), ...recorded]) {
    // `previous` is unvalidated JSON: a bad element must not throw, or the save is skipped and a
    // strong reference goes unrecorded.
    if (entry === null || typeof entry !== 'object') continue;
    const key = identity(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function priorRecordOf(
  prior: ResourceState | undefined,
  record: ResourceState
): readonly ResourceState[] {
  if (prior === undefined || prior === record) return [];
  if (prior.resourceType !== record.resourceType || prior.physicalId !== record.physicalId) {
    return [];
  }
  return [prior];
}

export function redactStateForPersist(this: DeployEngine, state: StackState): StackState {
  const resources: Record<string, ResourceState> = {};
  // Read even when MACs failed this run, so a key the provider left unsent keeps its entry.
  const macSources =
    this.noEchoRun.noEchoMacs === undefined
      ? undefined
      : noEchoPositionSources(this.noEchoRun, state.resources);
  const publicTokens = new Set(
    [state.region ?? this.stackRegion, state.stackName].filter(
      (token): token is string => typeof token === 'string' && token !== ''
    )
  );
  const template = this.noEchoRun.constructPathTemplate;
  for (const [logicalId, record] of Object.entries(state.resources)) {
    // Redact each record only with the secrets substituted during its own resolution.
    const secrets = this.secretsRun.perResourceSecrets.get(logicalId);
    const templateProps = this.secretsRun.perResourceTemplateProps.get(logicalId);
    // A previous-generation record must not get `{{resolve:...}}` source leaves over the value AWS
    // still holds.
    const previousGeneration =
      this.secretsRun.previousGenerationIds.has(logicalId) && !writtenThisRun(record);
    // Merge healed attributes BEFORE the scrub so they pass through it.
    const healed = this.attributeHealer.withHealedAttributes(logicalId, record);
    const scrubbed = scrubResourceRecord(
      healed,
      secrets ?? new Map<string, string>(),
      templateProps,
      undefined,
      {
        ...sameGenerationClaimsOf(healed),
        ...(previousGeneration && { propertiesPreviousGeneration: true }),
      }
    );
    // NoEcho masking must run before the fingerprints, which read the `***` keys of the scrubbed
    // bag.
    const maskedRecord = withSecretAttributeKeysDropped(
      withOffTemplateEchoesMasked(
        applyNoEchoPersist(
          this.noEchoRun,
          this.noEchoDeps(),
          logicalId,
          record,
          withNoEchoExactEchoes(this.noEchoRun, logicalId, scrubbed),
          templateProps,
          state.resources,
          secrets,
          false,
          true
        ),
        {
          properties: healed.properties,
          ...(healed.observedProperties !== undefined && { readback: healed.observedProperties }),
          source: templateProps,
          secretTexts: secrets && [...printingCorpusOf(secrets).keys()],
        },
        publicTokens,
        [
          ...priorRecordOf(this.secretsRun.priorRecords.get(logicalId), record),
          ...(previousGeneration &&
          templateProps !== undefined &&
          this.secretsRun.perResourceResolvedType.get(logicalId) === record.resourceType
            ? [{ properties: templateProps }]
            : []),
        ]
      ),
      healed,
      secrets,
      template === undefined ? undefined : templateGetAttNamesOf(template, logicalId),
      publicTokens
    );
    const noEchoScrubbed = { ...maskedRecord };
    // Only what this run read: any other baseline is in state already.
    if (sameGenerationClaimsOf(healed).observed === 'same-generation') {
      replaceUnheldBaselineSecrets(
        noEchoScrubbed,
        maskedRecord.properties,
        secrets ?? new Map<string, string>(),
        {
          isCreated: this.secretsRun.createdIds.has(logicalId),
          earlier: priorRecordOf(this.secretsRun.priorRecords.get(logicalId), record).find(
            (prior) => prior.provisionedBy === record.provisionedBy
          ),
        }
      );
    }
    if (template !== undefined && noEchoScrubbed.resourceType === NESTED_STACK_RESOURCE_TYPE) {
      const { properties } = noEchoScrubbed;
      const whole = wholeReferenceOutputsOf(
        () => ownStackOf(template, this.options.inheritedSecrets, this.options.parameters),
        {
          logicalId,
          // The saved copy lost the mark of what this run wrote.
          record: { ...noEchoScrubbed, properties: record.properties },
          parameters: properties['Parameters'],
        }
      );
      if (whole.length > 0) noEchoScrubbed.wholeReferenceOutputs = whole;
      else delete noEchoScrubbed.wholeReferenceOutputs;
      if (writtenThisRun(record)) {
        const digests = nestedOutputDigestsField(
          { ...noEchoScrubbed, properties: record.properties },
          nestedChildStackName(state.stackName, logicalId),
          this.stackRegion
        );
        if (digests !== undefined) noEchoScrubbed.nestedOutputDigests = digests;
        else delete noEchoScrubbed.nestedOutputDigests;
      }
    }
    resources[logicalId] = withReferenceProvenance(
      withConstructPath(
        withNoEchoValueMacs(
          withMaskedPropertyFingerprints(
            noEchoScrubbed,
            record.properties,
            templateProps,
            secrets,
            this.secretsRun.fingerprintNoEchoValues,
            this.secretsRun.perResourceInputFingerprints.get(logicalId),
            this.secretsRun.perResourceReferenceFingerprints.get(logicalId),
            this.secretsRun.perResourceSpelledFingerprints.get(logicalId)
          ),
          record.properties,
          templateProps,
          macSources,
          this.noEchoRun.noEchoMacs?.settled(),
          this.noEchoRun.noEchoMacKept.get(logicalId),
          this.noEchoRun.noEchoMacInputBindings.get(logicalId),
          this.noEchoRun.passedSecretMacEntries.get(logicalId)
        ),
        constructPathOf(this.noEchoRun.constructPathTemplate, logicalId)
      ),
      this.referenceProvenanceToPersist(logicalId, record, noEchoScrubbed, secrets)
    );
  }
  // `orphans` hold secrets too; use this deploy's secrets for a dropped record only if both
  // logical id and type match.
  const orphanEntries = state.orphans;
  const scrubDroppedRecord = (entry: {
    logicalId: string;
    state: ResourceState;
  }): ResourceState => {
    // Keyed on what the deploy resolved, not `state.resources`: an orphan is absent from
    // `resources`.
    const sameResource =
      this.secretsRun.perResourceResolvedType.get(entry.logicalId) === entry.state.resourceType;
    const orphanTemplateProps = sameResource
      ? this.secretsRun.perResourceTemplateProps.get(entry.logicalId)
      : undefined;
    const orphanSecrets = sameResource
      ? this.secretsRun.perResourceSecrets.get(entry.logicalId)
      : undefined;
    return withMaskedPropertyFingerprints(
      withSecretAttributeKeysDropped(
        withOffTemplateEchoesMasked(
          applyNoEchoPersist(
            this.noEchoRun,
            this.noEchoDeps(),
            entry.logicalId,
            entry.state,
            withStoredReferencePositionsMasked(
              scrubResourceRecord(
                entry.state,
                orphanSecrets ?? new Map<string, string>(),
                orphanTemplateProps,
                undefined,
                {
                  ...sameGenerationClaimsOf(entry.state),
                  ...(!writtenThisRun(entry.state) && {
                    propertiesPreviousGeneration: true,
                  }),
                }
              )
            ),
            orphanTemplateProps,
            state.resources,
            undefined,
            false,
            sameResource
          ),
          {
            properties: entry.state.properties,
            ...(entry.state.observedProperties !== undefined && {
              readback: entry.state.observedProperties,
            }),
          },
          publicTokens
        ),
        entry.state,
        orphanSecrets,
        template === undefined ? undefined : templateGetAttNamesOf(template, entry.logicalId),
        publicTokens
      ),
      entry.state.properties,
      orphanTemplateProps,
      orphanSecrets,
      sameResource ? this.secretsRun.fingerprintNoEchoValues : undefined,
      sameResource ? this.secretsRun.perResourceInputFingerprints.get(entry.logicalId) : undefined,
      sameResource
        ? this.secretsRun.perResourceReferenceFingerprints.get(entry.logicalId)
        : undefined,
      sameResource ? this.secretsRun.perResourceSpelledFingerprints.get(entry.logicalId) : undefined
    );
  };
  const orphans = orphanEntries?.map((entry) => ({ ...entry, state: scrubDroppedRecord(entry) }));
  // A superseded entry that a record holds again is dropped, so a later deploy does not delete it.
  const superseded = Array.isArray(state.supersededResources)
    ? state.supersededResources.flatMap((entry) => {
        // A malformed entry is the reader's to skip, never this writer's to drop.
        if (!isSupersededResourceRecord(entry)) return [entry];
        if (isSupersededHeldBySameType(entry, state.resources)) return [];
        return [{ ...entry, state: scrubDroppedRecord(entry) }];
      })
    : undefined;
  // Redact outputs FIRST: it fills `outputSecrets`, which the cross-stack redaction reads.
  const outputs = redactOutputs(this.maskingDeps(), state.outputs);
  const crossStackReads = this.redactCrossStackReads(state);
  const { outputReferenceProvenance: _incoming, supersededResources: _superseded, ...rest } = state;
  const outputReferenceProvenance = this.outputReferenceProvenanceFor(state.outputs, outputs);
  return maskCreateOnlyCredentialCopies(state.resources, {
    ...rest,
    ...stackInstanceIdCarriedFrom(withoutSuperseded(state)),
    resources,
    outputs,
    ...(orphans === undefined ? {} : { orphans }),
    ...(superseded === undefined
      ? _superseded !== undefined && { supersededResources: _superseded }
      : superseded.length > 0 && { supersededResources: superseded }),
    ...crossStackReads,
    ...(outputReferenceProvenance !== undefined && { outputReferenceProvenance }),
  });
}

export function outputReferenceProvenanceFor(
  this: DeployEngine,
  outputs: Record<string, unknown>,
  redacted: Record<string, unknown>
): Record<string, Record<string, ReferenceProvenance>> | undefined {
  const sinkOf = (outputKey: string): RecordedSecretValues | undefined =>
    this.outputsRun.outputProvenanceSinks.get(outputKey);
  const baseline = this.provenanceBaseline;
  if (
    !this.outputsRun.outputsResolvedThisRun.has(outputs) &&
    baseline !== undefined &&
    outputs === baseline.outputs &&
    !baseline.tokenFree &&
    this.outputsRun.resolvedOutputsBag !== undefined &&
    (baseline.outputReferenceProvenance === undefined ||
      this.outputsRun.outputsPassSecretMaps.some((bag) => paddedPlaintextsIn(bag) !== undefined)) &&
    outputMapsEqual(redactOutputs(this.maskingDeps(), this.outputsRun.resolvedOutputsBag), redacted)
  ) {
    const resolved = outputProvenanceForPersist({
      outputs: redacted,
      resolvedThisRun: true,
      carriedFrom: undefined,
      sinkOf,
      sent: {
        outputs: this.outputsRun.resolvedOutputTexts ?? {},
        secrets: this.outputsRun.outputsPassSecretMaps,
      },
    });
    return baseline.outputReferenceProvenance === undefined
      ? resolved
      : withOutputTrimsOf(baseline.outputReferenceProvenance, resolved);
  }
  const carriedKeys = this.outputsRun.carriedOutputKeys.get(outputs);
  const provenance = outputProvenanceForPersist({
    outputs: redacted,
    resolvedThisRun:
      carriedKeys !== undefined || this.outputsRun.outputsResolvedThisRun.has(outputs),
    carriedFrom:
      baseline !== undefined && outputs === baseline.outputs
        ? baseline
        : writtenBackReadFor(outputs, redacted),
    sinkOf,
    sent: {
      // `outputs` can already be redacted here.
      outputs: this.outputsRun.resolvedOutputTexts ?? outputs,
      secrets: this.outputsRun.outputsPassSecretMaps,
    },
  });
  if (carriedKeys === undefined) return provenance;
  const merged = new Map(Object.entries(provenance ?? {}));
  for (const key of carriedKeys) {
    const recorded = baseline?.outputReferenceProvenance;
    if (recorded !== undefined && Object.hasOwn(recorded, key)) merged.set(key, recorded[key]!);
    else merged.delete(key);
  }
  return merged.size === 0 ? undefined : Object.fromEntries(merged);
}

function writtenBackReadFor(
  outputs: Record<string, unknown>,
  redacted: Record<string, unknown>
): Pick<StackState, 'outputs' | 'outputReferenceProvenance'> | undefined {
  const read = readsWrittenBack.get(outputs);
  return read !== undefined && outputMapsEqual(redacted, read.outputs) ? read : undefined;
}

/**
 * Without this, writing back an unchanged read bag counts as a merge and erases
 * `outputReferenceProvenance`.
 */
const readsWrittenBack = new WeakMap<
  object,
  Pick<StackState, 'outputs' | 'outputReferenceProvenance'>
>();

/** Call on the read every engine save rebuilds from, before the save. */
export function carryReadOutputs(
  read: Pick<StackState, 'outputs' | 'outputReferenceProvenance'>
): void {
  if (read.outputs === null || typeof read.outputs !== 'object') return;
  readsWrittenBack.set(read.outputs, {
    outputs: structuredClone(read.outputs),
    ...(read.outputReferenceProvenance !== undefined && {
      outputReferenceProvenance: read.outputReferenceProvenance,
    }),
  });
}

/**
 * Walk only records this deploy wrote: `perResourceSecrets` survives a skipped update, which would
 * take versions never sent.
 */
export function referenceProvenanceToPersist(
  this: DeployEngine,
  logicalId: string,
  record: ResourceState,
  scrubbed: ResourceState,
  secrets: RecordedSecretValues | undefined
): Record<string, ReferenceProvenance> | undefined | typeof KEEP_REFERENCE_PROVENANCE {
  // An `effectiveProperties` bag is not same-generation (it may carry old leaves), so in-place
  // updates use the union rule.
  const sameGeneration = isSameGenerationBag(record.properties);
  if (!sameGeneration && !isWrittenFromDeployedTemplate(record.properties)) {
    return KEEP_REFERENCE_PROVENANCE;
  }
  const previous = Object.hasOwn(this.healBaseline, logicalId)
    ? this.healBaseline[logicalId]
    : undefined;
  // An update that sent nothing (Cloud Control empty patch) leaves AWS as the previous record
  // describes it.
  if (this.replacementRun.updatesThatSentNothing.has(logicalId) && previous !== undefined) {
    return previous.referenceProvenance;
  }
  const createOnly = sameGeneration
    ? this.replacementRun.inPlaceCreateOnlyPaths.get(logicalId)
    : 'all';
  const inPlace =
    this.replacementRun.updateWasReplaced.get(logicalId) === false && previous !== undefined
      ? {
          createOnly: createOnly ?? ('all' as const),
          attributesCarried:
            record.attributes !== undefined && record.attributes === previous.attributes,
        }
      : undefined;
  return provenanceForWrittenRecord({
    record: scrubbed,
    sent: record,
    secrets,
    previous,
    inPlace,
    walkWithoutPassProvenance: this.provenanceBaseline?.tokenFree !== true,
    ...(sameGeneration && { attest: sentWriteOnlySecretTokens(this, logicalId, scrubbed) }),
  });
}

/**
 * Excludes resumed creates (version sent is unrecorded) and SDK writes (an unchanged reference may
 * go unsent).
 */
export function sentWriteOnlySecretTokens(
  engine: Pick<DeployEngine, 'resumedCreates'>,
  logicalId: string,
  scrubbed: ResourceState
): ReadonlySet<string> | undefined {
  if (scrubbed.provisionedBy !== 'cc-api' || engine.resumedCreates.has(logicalId)) {
    return undefined;
  }
  const properties = scrubbed.properties ?? {};
  const tokens = new Set<string>();
  for (const key of writeOnlyKeysKeptWhenOmittedCandidates(scrubbed.resourceType, properties)) {
    if (Object.hasOwn(properties, key)) referenceTokensIn(properties[key], tokens);
  }
  return tokens.size === 0 ? undefined : tokens;
}

/** Redact here, not at record time, or the union dedup keeps both spellings. */
export function redactCrossStackReads(
  this: DeployEngine,
  state: StackState
): Pick<StackState, 'imports' | 'outputReads'> {
  if (state.imports === undefined && state.outputReads === undefined) return {};
  const secrets = allRecordedSecrets(this.secretsRun, this.maskingDeps());
  // Never redact `sourceRegion` or `imports[].sourceStack`: they are read as match keys.
  const redact = (value: string): string =>
    redactForState(value, { provenance: 'value-scan', secrets: secrets });
  return {
    ...(state.imports === undefined
      ? {}
      : {
          imports: state.imports.map((entry) => ({
            ...entry,
            exportName: redact(entry.exportName),
          })),
        }),
    ...(state.outputReads === undefined
      ? {}
      : {
          outputReads: state.outputReads.map((entry) => ({
            ...entry,
            sourceStack: redact(entry.sourceStack),
            outputName: redact(entry.outputName),
          })),
        }),
  };
}

export function crossStackReadKeyNormalizer(this: DeployEngine): (name: string) => string {
  // Absorb first: callers run this before `redactStateForPersist`, so the outputs secrets would be
  // missing.
  absorbOutputsPassSecrets(this.maskingDeps());
  const secrets = allRecordedSecrets(this.secretsRun, this.maskingDeps());
  if (secrets.size === 0) return (name) => name;
  return (name) => redactForState(name, { provenance: 'value-scan', secrets: secrets });
}

/** Every `saveState` must wrap its state here: this is where secret plaintext is redacted. */
export function withParentInfo(this: DeployEngine, state: StackState): StackState {
  const redacted = timePhaseSync('state saves (every stack)', 'redact for persist', () =>
    this.redactStateForPersist(state)
  );
  if (!this.options.parentStackInfo) return redacted;
  const { parentStack, parentLogicalId, parentRegion } = this.options.parentStackInfo;
  return {
    ...redacted,
    ...stackInstanceIdCarriedFrom(redacted),
    parentStack,
    parentLogicalId,
    parentRegion,
  };
}

function sameGenerationClaimsOf(record: ResourceState): ScrubGenerationClaims {
  return {
    properties: redactionClaimOf(record.properties),
    observed: isSameGenerationBag(record.observedProperties) ? 'same-generation' : 'unproven',
  };
}
