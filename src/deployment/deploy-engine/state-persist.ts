import { withChildOutputGenerations } from './output-generations.js';
import {
  outputsOfOtherVersion,
  outputsHiddenUnsourced,
  outputsOfUnknownVersion,
  withHeldVersions,
} from './outputs/behind-records.js';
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
import { outputMapsEqual } from '../deploy-value-equality.js';
import {
  KEEP_REFERENCE_PROVENANCE,
  outputProvenanceForPersist,
  provenanceForWrittenRecord,
  referenceTokensIn,
  withReferenceProvenance,
  withSentVersions,
} from '../reference-provenance-record.js';
import { maskedReferenceTokens } from '../secret-redaction/derived-secret-leaves.js';
import { writeOnlyKeysKeptWhenOmittedCandidates } from '../../provisioning/write-only-properties.js';
import {
  isWrittenFromDeployedTemplate,
  withUnprovenMasks,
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
import { constructPathOf, withConstructPath } from '../../analyzer/destructive-changes.js';
import { injectiveKey } from '../../state/record-keys.js';
import { absorbOutputsPassSecrets, allRecordedSecrets, redactOutputs } from './masking.js';
import { applyNoEchoPersist, noEchoPositionSources, withNoEchoExactEchoes } from './noecho.js';
import { withOwedReadsMarked } from './owed-readers.js';
import { secretResendOf, withSecretResends } from '../secret-resends.js';
import type { SecretResend } from '../../types/state/resource-state.js';
import {
  holdsHiddenText,
  isMaskLeaf,
  holdsMaskLeaf,
  mentionsMask,
} from '../secret-redaction/recorded-secrecy.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { readsAcrossStacks } from '../../analyzer/read-provenance-promotion.js';
import {
  comparableSourcesOf,
  maskedTextFits,
  outputMaskedSourcesFor,
  withMaskedSources,
  withVersionsOfReplacedText,
} from '../secret-redaction/masked-sources/records.js';
import { withNameTextsShown } from '../intrinsic-resolver/getatt/physical-name-text.js';
import { ownTextOutputs } from '../secret-redaction/user-asterisks.js';
import { withRecipesAsWritten } from '../moved-source-reads.js';
import { withNoEchoValueMacs } from '../noecho-value-macs.js';
import {
  isSupersededHeldBySameType,
  isSupersededResourceRecord,
  withoutSuperseded,
} from '../superseded-resources.js';

/**
 * Every save but the final success one must persist the UNION of old and new cross-stack reads, or
 * destroy's strong-ref check misses one.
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

/**
 * The properties read from another resource or stack that an older cdkd recorded in the clear and
 * this save hides, with nothing that tells later what they were.
 */
function newlyHidden(
  record: ResourceState,
  stored: ResourceState,
  nodes: Readonly<Record<string, unknown>> | undefined
): string[] {
  if (nodes === undefined) return [];
  const sourced = new Set(
    comparableSourcesOf(stored).flatMap(({ path }) => (path[0] === 'properties' ? [path[1]] : []))
  );
  return Object.keys(stored.properties ?? {}).filter((key) => {
    if (!holdsMaskLeaf(stored.properties?.[key]) || holdsMaskLeaf(record.properties?.[key])) {
      return false;
    }
    let reads = readsAcrossStacks(nodes[key]);
    eachAttributeRead(nodes[key], () => (reads = true));
    // A NoEcho value is compared by its own MAC.
    return reads && !sourced.has(key) && !stored.noEchoLeaves?.some((path) => path[0] === key);
  });
}

const hidesText = (record: ResourceState): boolean =>
  holdsHiddenText(record.properties) || holdsHiddenText(record.attributes);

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
      this.secretsRun.previousGenerationIds.has(logicalId) && !isThisDeploysWrite(record);
    // Merge healed attributes BEFORE the scrub so they pass through it.
    const healed = this.attributeHealer.withHealedAttributes(logicalId, record);
    const needles = secrets ?? new Map<string, string>();
    const scrubbed = withNameTextsShown(
      scrubResourceRecord(healed, needles, templateProps, undefined, {
        ...sameGenerationClaimsOf(healed),
        ...(previousGeneration && { propertiesPreviousGeneration: true }),
      }),
      healed,
      needles
    );
    // NoEcho masking must run before the fingerprints, which read the `***` keys of the scrubbed
    // bag.
    const noEchoScrubbed = withSecretAttributeKeysDropped(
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
    const stamped = withReferenceProvenance(
      withConstructPath(
        withNoEchoValueMacs(
          withMaskedPropertyFingerprints(
            previousGeneration
              ? withUnprovenMasks(
                  noEchoScrubbed,
                  record.properties,
                  this.attemptedResolvedProps.get(logicalId)
                )
              : noEchoScrubbed,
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
          (this.noEchoRun.readersToSend.get(logicalId)?.size ?? 0) > 0
            ? undefined
            : this.noEchoRun.noEchoMacs?.settled(),
          this.noEchoRun.noEchoMacKept.get(logicalId),
          this.noEchoRun.noEchoMacInputBindings.get(logicalId),
          this.noEchoRun.passedSecretMacEntries.get(logicalId)
        ),
        constructPathOf(this.noEchoRun.constructPathTemplate, logicalId)
      ),
      this.referenceProvenanceToPersist(logicalId, record, noEchoScrubbed, secrets)
    );
    const owed = withOwedReadsMarked(this.secretsRun.owedReaders, logicalId, stamped);
    const unreverted = this.secretsRun.unrevertedReaders.get(logicalId);
    const loaded = Object.hasOwn(this.healBaseline, logicalId)
      ? this.healBaseline[logicalId]
      : undefined;
    const marked = unreverted === undefined ? owed : withSecretResends(owed, unreverted);
    if (marked.maskedSources === undefined && !hidesText(marked)) {
      resources[logicalId] = withChildOutputGenerations(this, logicalId, marked);
      continue;
    }
    const kept = withVersionsOfReplacedText(
      record,
      withMaskedSources(healed, marked, secrets ?? new Map<string, string>(), loaded)
    );
    // A create-only property that was left as AWS holds it is still in doubt.
    const doubted = [...(this.secretsRun.sentVerdicts.get(logicalId)?.kept ?? [])].flatMap(
      (key): Array<readonly [string, SecretResend]> => {
        const mark = loaded && secretResendOf(loaded, key);
        return mark === undefined || !holdsMaskLeaf(kept.properties?.[key]) ? [] : [[key, mark]];
      }
    );
    const hidden = isThisDeploysWrite(record)
      ? []
      : newlyHidden(healed, kept, template?.Resources?.[logicalId]?.Properties);
    resources[logicalId] = withChildOutputGenerations(
      this,
      logicalId,
      hidden.length + doubted.length === 0
        ? kept
        : withSecretResends(
            kept,
            new Map([...hidden.map((key) => [key, { move: 'unknown' }] as const), ...doubted])
          )
    );
  }
  for (const [logicalId, record] of Object.entries(resources)) {
    const secrets = this.secretsRun.perResourceSecrets.get(logicalId);
    if (secrets === undefined) continue;
    resources[logicalId] = withRecipesAsWritten(
      record,
      resources,
      this.secretsRun.perResourceTemplateProps.get(logicalId),
      state.resources[logicalId]?.properties,
      secrets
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
                  ...(!isThisDeploysWrite(entry.state) && {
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
  const {
    outputReferenceProvenance: _incoming,
    outputMaskedSources: _recorded,
    supersededResources: _superseded,
    ...rest
  } = state;
  const outputMaskedSources = outputMaskedSourcesOfRun(this, state.outputs, outputs, resources);
  const outputReferenceProvenance = this.outputReferenceProvenanceFor(
    state.outputs,
    outputs,
    resources
  );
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
    ...(outputMaskedSources !== undefined && { outputMaskedSources }),
  });
}

export function outputMaskedSourcesOfRun(
  engine: DeployEngine,
  outputs: Record<string, unknown>,
  redacted: Record<string, unknown>,
  /** The records these outputs were read from, as saved. */
  resources: Readonly<Record<string, ResourceState>>
): StackState['outputMaskedSources'] {
  const hidden = hiddenOutputSourcesOfRun(engine, outputs, redacted, resources);
  const { resolvedOutputsBag: resolved, maskReadOutputs } = engine.outputsRun;
  const baseline = engine.provenanceBaseline;
  const own = ownTextOutputs(
    redacted,
    (name) =>
      resolved !== undefined && resolved[name] === redacted[name]
        ? !maskReadOutputs.has(name)
        : (baseline?.outputMaskedSources ?? []).some(
            ({ path, source }) => path[0] === name && source === redacted[name]
          ),
    resources
  );
  if (own.length === 0) return hidden;
  const isMarked = (name: unknown): boolean => own.some(({ path }) => path[0] === name);
  return [...(hidden ?? []).filter(({ path }) => !isMarked(path[0])), ...own];
}

function hiddenOutputSourcesOfRun(
  engine: DeployEngine,
  outputs: Record<string, unknown>,
  redacted: Record<string, unknown>,
  resources: Readonly<Record<string, ResourceState>>
): StackState['outputMaskedSources'] {
  // Most saves: do not collect the secrets of every resource for them.
  if (!mentionsMask(redacted)) return undefined;
  const { outputsRun, provenanceBaseline: baseline } = engine;
  const { resolvedOutputsBag: resolved } = outputsRun;
  const earlier =
    baseline !== undefined && outputs === baseline.outputs
      ? baseline
      : (writtenBackReadFor(outputs, redacted) ?? baseline);
  const built = outputMaskedSourcesFor(
    resolved === undefined || outputs === baseline?.outputs
      ? undefined
      : { ...earlier?.outputs, ...resolved },
    redacted,
    allRecordedSecrets(engine.secretsRun, engine.maskingDeps()),
    earlier
  );
  if (resolved === undefined) return built;
  const texts = outputsRun.maskedOutputTexts;
  const sources = (built ?? []).filter(({ path: [name], source }) => {
    const text = texts.get(String(name));
    return text === undefined || maskedTextFits(text, source);
  });
  const values = outputsRun.outputsTemplateSource;
  const unknown = outputsOfUnknownVersion(resources, values);
  const other = outputsOfOtherVersion(sources, resources, values);
  // An older record names the value that was sent, in the clear.
  const known = ({ path: [name] }: (typeof sources)[number]): boolean =>
    !other.has(String(name)) &&
    (!unknown.has(String(name)) || baseline?.outputs?.[String(name)] === resolved[String(name)]);
  // A producer without a recipe is as an older cdkd left it, so an output it does not move keeps
  // what an earlier run proved.
  const proven = (baseline?.outputMaskedSources ?? []).filter(
    ({ path: [name] }) =>
      unknown.has(String(name)) && baseline?.outputs?.[String(name)] === redacted[String(name)]
  );
  const kept = [
    ...sources.filter(
      (entry) => known(entry) && !proven.some(({ path }) => path[0] === entry.path[0])
    ),
    ...proven,
  ];
  const unsourced = Object.keys(redacted).filter(
    (name) => isMaskLeaf(redacted[name]) && !kept.some(({ path }) => path[0] === name)
  );
  const hidden = outputsHiddenUnsourced(new Set(unsourced), resources, values, baseline);
  return hidden.length + proven.length === 0
    ? built && (unknown.size === 0 && other.size === 0 ? sources : kept)
    : [...kept, ...hidden].sort((a, b) =>
        JSON.stringify(a.path) < JSON.stringify(b.path) ? -1 : 1
      );
}

export function outputReferenceProvenanceFor(
  this: DeployEngine,
  outputs: Record<string, unknown>,
  redacted: Record<string, unknown>,
  resources: Readonly<Record<string, ResourceState>> = {}
): Record<string, Record<string, ReferenceProvenance>> | undefined {
  const held = (provenance: ReturnType<typeof outputProvenanceForPersist>) =>
    withHeldVersions(provenance, resources, this.outputsRun.outputsTemplateSource);
  const sinkOf = (outputKey: string): RecordedSecretValues | undefined =>
    this.outputsRun.outputProvenanceSinks.get(outputKey);
  const baseline = this.provenanceBaseline;
  if (
    !this.outputsRun.outputsResolvedThisRun.has(outputs) &&
    baseline !== undefined &&
    outputs === baseline.outputs &&
    baseline.outputReferenceProvenance === undefined &&
    !baseline.tokenFree &&
    this.outputsRun.resolvedOutputsBag !== undefined &&
    outputMapsEqual(redactOutputs(this.maskingDeps(), this.outputsRun.resolvedOutputsBag), redacted)
  ) {
    return held(
      outputProvenanceForPersist({
        outputs: redacted,
        resolvedThisRun: true,
        carriedFrom: undefined,
        sinkOf,
      })
    );
  }
  return held(
    outputProvenanceForPersist({
      outputs: redacted,
      resolvedThisRun: this.outputsRun.outputsResolvedThisRun.has(outputs),
      carriedFrom:
        baseline !== undefined && outputs === baseline.outputs
          ? baseline
          : writtenBackReadFor(outputs, redacted),
      sinkOf,
    })
  );
}

function writtenBackReadFor(
  outputs: Record<string, unknown>,
  redacted: Record<string, unknown>
): OutputsRead | undefined {
  const read = readsWrittenBack.get(outputs);
  return read !== undefined && outputMapsEqual(redacted, read.outputs) ? read : undefined;
}

/**
 * Without this, writing back an unchanged read bag counts as a merge and erases
 * `outputReferenceProvenance`.
 */
const readsWrittenBack = new WeakMap<object, OutputsRead>();

type OutputsRead = Pick<
  StackState,
  'outputs' | 'outputReferenceProvenance' | 'outputMaskedSources'
>;

/** Call on the read every engine save rebuilds from, before the save. */
export function carryReadOutputs(read: OutputsRead): void {
  if (read.outputs === null || typeof read.outputs !== 'object') return;
  readsWrittenBack.set(read.outputs, {
    outputs: structuredClone(read.outputs),
    ...(read.outputReferenceProvenance !== undefined && {
      outputReferenceProvenance: read.outputReferenceProvenance,
    }),
    ...(read.outputMaskedSources !== undefined && {
      outputMaskedSources: read.outputMaskedSources,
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
  const written = provenanceForWrittenRecord({
    record: scrubbed,
    secrets,
    previous,
    inPlace,
    walkWithoutPassProvenance: this.provenanceBaseline?.tokenFree !== true,
    ...(sameGeneration && { attest: sentWriteOnlySecretTokens(this, logicalId, scrubbed) }),
  });
  const templateProps = this.secretsRun.perResourceTemplateProps.get(logicalId);
  if (secrets === undefined || templateProps === undefined) return written;
  // Only a reference the template spells: one a `NoEcho` value is part of is a secret itself.
  const spelled = [...maskedReferenceTokens(templateProps, scrubbed.properties, secrets)].filter(
    (token) => templateSpells(this.noEchoRun.constructPathTemplate, token)
  );
  return withSentVersions(written, spelled, secrets);
}

const templateTexts = new WeakMap<object, string>();

function templateSpells(template: object | undefined, token: string): boolean {
  if (template === undefined) return false;
  const text = templateTexts.get(template) ?? JSON.stringify(template);
  templateTexts.set(template, text);
  return text.includes(token);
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
  for (const key of writeOnlyKeysKeptWhenOmittedCandidates(scrubbed.resourceType)) {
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
  const masked = timePhaseSync('state saves (every stack)', 'redact for persist', () =>
    this.redactStateForPersist(state)
  );
  // This reads the masks, so it follows the redaction.
  const redacted = this.secretsRun.reverts?.reported(masked) ?? masked;
  if (!this.options.parentStackInfo) return redacted;
  const { parentStack, parentLogicalId, parentRegion } = this.options.parentStackInfo;
  return {
    ...redacted,
    ...stackInstanceIdCarriedFrom(redacted),
    ...(Object.keys(this.secretsRun.outputGenerations).length > 0 && {
      outputGenerations: { ...this.secretsRun.outputGenerations },
    }),
    parentStack,
    parentLogicalId,
    parentRegion,
  };
}

function isThisDeploysWrite(record: ResourceState): boolean {
  return isSameGenerationBag(record.properties) || isWrittenFromDeployedTemplate(record.properties);
}

function sameGenerationClaimsOf(record: ResourceState): ScrubGenerationClaims {
  return {
    properties: redactionClaimOf(record.properties),
    observed: isSameGenerationBag(record.observedProperties) ? 'same-generation' : 'unproven',
  };
}
