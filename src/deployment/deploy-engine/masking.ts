// Must stay first: `DeployEngine` reads this at class definition, possibly while the import below
// is loading.
export { maskedRecordRemedyFor } from './masking/remedy.js';
import { isBuiltText } from '../secret-redaction/masked-sources.js';
import { DeployEngine, EMPTY_SECRETS } from '../deploy-engine.js';
import type { RevertWriteMarks } from '../rollback-executor/revert-write-marks.js';
import type { OutputGenerations } from './output-generations.js';
import type { SecretMove, SentVerdict } from './sent-verdicts.js';
import type { ChildTemplateLoader, parameterInputsFor } from '../masked-property-fingerprints.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import type { SecretResend } from '../../types/state/resource-state.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
} from '../../utils/ambient-client-defaults.js';
import { safeMsg } from '../../utils/display-safe.js';
import { carryAttributeExpressions } from '../secret-redaction/cross-stack.js';
import { mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import {
  type FreshNoEchoReadback,
  type ReadDenial,
  readDenialOf,
} from '../deploy-value-equality.js';
import {
  type RecordedSecretValues,
  type SecretMasker,
  carriesFreshNoEchoValue,
  carriesSecretMask,
  containsRecordedSecret,
  createUnionSecretMasker,
  hasMaskableValues,
  isSameGenerationBag,
  literalSplitDelimitersOf,
  maskSecretsInError,
  maskSecretsInText,
  foldRecording,
  type RecordingPolicy,
  recordLogOnlyParameterValue,
  recordLogOnlyValue,
  recordRecoverableMaskedOutput,
  redactInheritedParameterValue,
  redactForState,
  unionOfSecretBags,
  carriesSubFloorEvidence,
  recordedNoEchoValuesOf,
} from '../secret-redaction.js';
import {
  type StateNamingSecrets,
  namingSecretsWithRecordedNoEcho,
  secretNameNeedlesOf,
  secretNamesReadBy,
  storedSecretNameNeedles,
} from '../secret-name-needles.js';
import { declaresNoEcho } from '../noecho-declared.js';
import type { OwedReaders } from './owed-readers.js';
import { maskOutputsByPosition, type NoEchoDeps } from './noecho.js';
import { hasRepeatedMaskStamp } from '../secret-redaction/consumed-references.js';
import { withGuardReadRetry } from '../guard-read-retry.js';

export { secretNameNeedlesOf };
export {
  registerNoEchoAttributes,
  refuseRedactedAttributeReads,
} from './masking/noecho-attributes.js';

/**
 * `deploy()` replaces this object instead of clearing it, so a reused engine never sees old
 * secrets.
 */
export class SecretsRunState {
  /**
   * Secrets are per resource: a shared map would rewrite another resource's equal literal to a
   * secret reference.
   */
  perResourceSecrets = new Map<string, RecordedSecretValues>();
  conditionsPassSecrets: RecordedSecretValues | undefined;
  secretNameNeedles = new Map<string, RecordedSecretValues>();
  perResourceTemplateProps = new Map<string, Record<string, unknown>>();
  /** Per resource and property, what a rollback in this run sends. Never written anywhere. */
  replayHeldValues = new Map<string, Map<string, unknown>>();
  /** Per resource, the properties this run's update changes. */
  writtenMoves = new Map<string, readonly string[]>();
  /** Per resource this run handled, whether the secrets it gives its readers moved. */
  sentVerdicts = new Map<string, SentVerdict>();
  /** Those of `sentVerdicts` that were not sent, by whether it is proven what AWS holds. */
  unsentProven = new Set<string>();
  unsentUnproven = new Set<string>();
  /** Per resource this run updated, what its records prove of each attribute. */
  attributeMoves = new Map<string, (attribute: string) => SecretMove | undefined>();
  /** Of this nested stack: per output, a mark that changes when a resource it reads may have moved. */
  outputGenerations: OutputGenerations = {};
  /** Those of the state this run started from. */
  startedOutputGenerations: OutputGenerations = {};
  /** The `outputGenerations` of each nested stack this run deployed. */
  childOutputGenerations = new Map<string, OutputGenerations>();
  /** What a nested stack's output resolves from while that stack does not run. */
  nestedOutputText: ((row: string, attribute: string, bound?: unknown[]) => unknown) | undefined;
  owedReaders: OwedReaders = new Map();
  /** Per nested stack, the outputs that moved in an earlier run of it that its row missed. */
  missedOutputMoves = new Map<string, ReadonlyMap<string, SecretMove>>();
  /** Per resource this run did not send, the keys proven to hold what the template gives them. */
  provenHeldKeys = new Map<string, ReadonlySet<string>>();
  /** Per resource, the masked keys whose mark every save of this run writes: not put back, or not sent. */
  unrevertedReaders = new Map<string, ReadonlyMap<string, SecretResend>>();
  /** The reverts of this run's own rollback. */
  reverts?: Pick<RevertWriteMarks, 'reported'>;
  /** Resources whose update AWS refused: they hold the secrets from before. */
  refusedByAws = new Set<string>();
  /** An update failed that AWS may have applied. */
  updateInDoubt = false;
  /** The automatic rollback put every update back, and AWS applied none of the failed ones. */
  updatesUndone = false;
  /** After it, a resource is still owed a secret. */
  owing = false;
  /** Nested stacks whose run changed nothing. */
  unchangedChildRuns = new Set<string>();
  /** Nested stacks that ran and sent nothing, though it may be unproven that no secret moved. */
  quietChildRuns = new Set<string>();
  /**
   * Ids whose record may still be the previous generation; the save must not position them by
   * today's template.
   */
  previousGenerationIds = new Set<string>();
  priorRecords = new Map<string, ResourceState>();

  /**
   * Cannot be derived from `state.resources`: an orphan being recorded is not there, and its
   * plaintext would leak.
   */
  perResourceResolvedType = new Map<string, string>();
  fingerprintNoEchoValues: RecordedSecretValues | undefined = undefined;
  noEchoSplitPieces: RecordedSecretValues | undefined = undefined;
  /** Persist-safe: every NoEcho parameter value, list join and literal split piece. */
  noEchoParameterTexts: ReadonlySet<string> | undefined = undefined;
  subFloorTainted: ReadonlySet<string> | undefined = undefined;
  preDeploySecretNamedRecords: RecordedSecretValues | undefined = undefined;
  storedNoEchoNamingValues: ReadonlyMap<string, RecordedSecretValues> = new Map();
  fingerprintParameters: ReturnType<typeof parameterInputsFor> | undefined = undefined;
  fingerprintChildTemplates: ChildTemplateLoader | undefined = undefined;
  perResourceInputFingerprints = new Map<string, Record<string, string>>();
  perResourceReferenceFingerprints = new Map<string, Record<string, string>>();
  perResourceSpelledFingerprints = new Map<string, Record<string, string>>();
  /** Masked keys whose record does not tell which reference was sent, by whether the plan shows them. */
  unrecordedReferences = new Map<string, ReadonlyMap<string, boolean>>();
}

/**
 * Some fields are reassigned by every `deploy()` or shortened by tests, so they must be live
 * getters.
 */
export interface MaskingDeps {
  options: Pick<DeployEngine['options'], 'inheritedSecrets'>;
  stackRegion: DeployEngine['stackRegion'];
  logger: Pick<DeployEngine['logger'], 'debug'>;
  providerRegistry: Pick<DeployEngine['providerRegistry'], 'getProviderFor'>;
  outputsRun: () => DeployEngine['outputsRun'];
  noEchoRun: () => DeployEngine['noEchoRun'];
  noEchoDeps: () => NoEchoDeps;
  noEchoCeilingReadbackTimeoutMs: () => number;
}

/**
 * Mask in one pass over the union, or one bag's shorter needle cuts another's longer one. Never
 * record the parameter values in the diff bag.
 */
export function diffLogMasker(
  run: SecretsRunState,
  deps: MaskingDeps,
  diffSecrets: RecordedSecretValues | undefined,
  template: CloudFormationTemplate,
  parameterValues: Record<string, unknown>,
  resources: Readonly<Record<string, ResourceState>>
): SecretMasker {
  const inherited = deps.options.inheritedSecrets;
  const noEchoValues = noEchoValueAndSplitPieceBag(template, parameterValues);
  const stateNames: RecordedSecretValues = new Map();
  const union = createUnionSecretMasker([diffSecrets, noEchoValues, stateNames, inherited]);
  let judged = false;
  return (text) => {
    if (!judged) {
      judged = true;
      storedSecretNameNeedles(resources, stateNamingSecrets(run), stateNames);
    }
    return union(text);
  };
}

export function freshNoEchoParameters(
  deps: MaskingDeps,
  parameterValues: Record<string, unknown>
): ReadonlySet<string> | undefined {
  const inherited = deps.options.inheritedSecrets;
  if (!inherited || inherited.size === 0) return undefined;
  const fresh = new Set<string>();
  for (const [name, value] of Object.entries(parameterValues)) {
    if (carriesFreshNoEchoValue(value, inherited)) fresh.add(name);
  }
  return fresh.size > 0 ? fresh : undefined;
}

export function redactParametersForDiff(
  deps: MaskingDeps,
  parameterValues: Record<string, unknown>
): Record<string, unknown> {
  const inherited = deps.options.inheritedSecrets;
  if (!inherited || inherited.size === 0) return parameterValues;
  // Null prototype: a parameter named `__proto__` must stay an own key.
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [name, value] of Object.entries(parameterValues)) {
    // Must share the persist side's redaction function, or every deploy reports a spurious UPDATE.
    out[name] = redactInheritedParameterValue(inherited, name, value);
  }
  return out;
}

export function rememberRecoverableMaskedOutputs(
  deps: MaskingDeps,
  stackName: string,
  resolved: Record<string, unknown>,
  redacted: Record<string, unknown>,
  /** Keys whose resolution read a masked value; never record them as recoverable plaintext. */
  maskReadOutputs: ReadonlySet<string> = new Set()
): void {
  if (resolved === redacted) return;
  // Recorded under the identity that produced it: readers compute the same fingerprint, so another
  // identity's same-named stack misses.
  const identity = credentialFingerprint(ambientCredentialConfig());
  for (const [key, redactedValue] of Object.entries(redacted)) {
    if (!carriesSecretMask(redactedValue)) continue;
    const plaintext = resolved[key];
    if (plaintext === undefined || maskReadOutputs.has(key)) continue;
    // Its recipe tells the asterisks a template spells from a mask.
    const built = typeof plaintext === 'string' && isBuiltText(plaintext);
    if (!built && (carriesSecretMask(plaintext) || derivedFromMask(plaintext))) continue;
    recordRecoverableMaskedOutput(identity, stackName, deps.stackRegion, key, plaintext);
  }
}

function derivedFromMask(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (mentionsMask(value)) return true;
  return (
    value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(value) &&
    mentionsMask(Buffer.from(value, 'base64').toString('utf8'))
  );
}

export function absorbOutputsPassSecrets(deps: MaskingDeps): void {
  const outputsRun = deps.outputsRun();
  for (const passSecrets of outputsRun.outputsPassSecretMaps) {
    foldRecording(passSecrets, outputsRun.outputSecrets, OUTPUTS_PASS_FOLD);
    carryAttributeExpressions(passSecrets, outputsRun.outputSecrets);
  }
}

export const OUTPUTS_PASS_FOLD: RecordingPolicy = {
  pairs: 'carry',
  'log-only': 'withhold',
  'mask-only-marks': 'carry',
  'reference-provenance': 'carry',
  'physical-name-copies': 'carry',
  'public-proofs': 'carry',
  'secret-consumption': 'carry',
  'leaf-resolutions': 'carry',
};

export function redactOutputs(
  deps: MaskingDeps,
  outputs: Record<string, unknown>
): Record<string, unknown> {
  let redacted = redactOutputsBag(deps, outputs);
  const shown = [...deps.outputsRun().shownOutputs].filter(
    ([name, text]) => outputs[name] === text && redacted[name] !== text
  );
  if (shown.length > 0) redacted = { ...redacted, ...Object.fromEntries(shown) };
  if (deps.outputsRun().outputsResolvedThisRun.has(outputs)) {
    deps.outputsRun().outputsResolvedThisRun.add(redacted);
  }
  return redacted;
}

function redactOutputsBag(
  deps: MaskingDeps,
  outputs: Record<string, unknown>
): Record<string, unknown> {
  // Must run before the empty-bag return: a late recording may be the only needle.
  absorbOutputsPassSecrets(deps);
  const outputSecrets = deps.outputsRun().outputSecrets;
  if (
    outputSecrets.size === 0 &&
    !carriesSubFloorEvidence(outputSecrets) &&
    !hasRepeatedMaskStamp(outputSecrets)
  ) {
    return maskOutputsByPosition(deps.noEchoRun(), deps.noEchoDeps(), outputs);
  }
  // Not template-derived: the bag may be a previous deploy's, and array descent would write
  // today's values into it.
  const outputsRun = deps.outputsRun();
  return maskOutputsByPosition(
    deps.noEchoRun(),
    deps.noEchoDeps(),
    redactForState(
      outputs,
      outputsRun.outputsSourceUsable
        ? {
            provenance: 'template-sourced',
            secrets: outputsRun.outputSecrets,
            source: outputsRun.outputsTemplateSource,
            generation: isSameGenerationBag(outputs) ? 'same-generation' : 'unproven',
          }
        : { provenance: 'value-scan', secrets: outputsRun.outputSecrets }
    )
  );
}

export function allRecordedSecrets(run: SecretsRunState, deps: MaskingDeps): RecordedSecretValues {
  const all: RecordedSecretValues = new Map();
  for (const bag of run.perResourceSecrets.values()) {
    for (const [plaintext, expression] of bag) all.set(plaintext, expression);
  }
  for (const [plaintext, expression] of deps.outputsRun().outputSecrets)
    all.set(plaintext, expression);
  for (const [plaintext, expression] of run.conditionsPassSecrets ?? []) {
    all.set(plaintext, expression);
  }
  return all;
}

export function usedSecret(run: SecretsRunState, deps: MaskingDeps): boolean {
  return (
    allRecordedSecrets(run, deps).size > 0 ||
    [
      ...run.perResourceSecrets.values(),
      ...run.secretNameNeedles.values(),
      deps.outputsRun().outputSecrets,
      ...deps.outputsRun().outputsPassSecretMaps,
      ...deps.outputsRun().outputsPrintingBags,
      run.conditionsPassSecrets,
      run.fingerprintNoEchoValues,
      deps.options.inheritedSecrets,
    ].some(hasMaskableValues)
  );
}

/**
 * Pass the record's `***` properties, never resolved ones; never persist the readback or log error
 * messages.
 */
export async function readReaderForFreshNoEchoCeiling(
  deps: MaskingDeps,
  logicalId: string,
  currentResource: ResourceState,
  secrets: RecordedSecretValues
): Promise<FreshNoEchoReadback> {
  let provider: ResourceProvider;
  try {
    provider = deps.providerRegistry.getProviderFor({
      resourceType: currentResource.resourceType,
      provisionedBy: currentResource.provisionedBy,
    }).provider;
  } catch {
    return { failure: 'not-readable' };
  }
  const readCurrentState = provider.readCurrentState?.bind(provider);
  if (readCurrentState === undefined) return { failure: 'not-readable' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The retry logs nothing: the error could echo the value.
  const done = new AbortController();
  try {
    const live = await Promise.race([
      withGuardReadRetry(
        () =>
          readCurrentState(
            currentResource.physicalId,
            logicalId,
            currentResource.resourceType,
            currentResource.properties
          ),
        logicalId,
        { signal: done.signal, silent: true }
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('readback timed out')),
          deps.noEchoCeilingReadbackTimeoutMs()
        );
      }),
    ]);
    if (live === undefined || live === null || typeof live !== 'object') {
      return { failure: 'not-readable' };
    }
    return { live };
  } catch (error: unknown) {
    // `maskSecretsInError` does not mask `name`, so print only an identifier-shaped one.
    let errorClass = 'Error';
    try {
      const masked = maskSecretsInError(error, secrets);
      const name = masked instanceof Error ? masked.name : typeof masked;
      if (typeof name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(name)) errorClass = name;
    } catch {
      // keep 'Error'
    }
    deps.logger.debug(
      safeMsg`Readback of ${logicalId} for a NoEcho value's replacement check failed (${errorClass}).`
    );
    let denied: ReadDenial | undefined;
    try {
      denied = readDenialOf(maskSecretsInError(error, secrets));
    } catch {
      // keep undefined
    }
    return { failure: 'read-failed', ...(denied !== undefined && { denied }) };
  } finally {
    done.abort();
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function maskForResource(run: SecretsRunState, logicalId: string, text: string): string {
  return maskSecretsInText(text, printingSecretsFor(run, logicalId) ?? EMPTY_SECRETS);
}

/** Created on first ask, so a binder can hold it by reference before anything is registered. */
export function secretNameBagFor(run: SecretsRunState, logicalId: string): RecordedSecretValues {
  let bag = run.secretNameNeedles.get(logicalId);
  if (bag === undefined) {
    bag = new Map();
    run.secretNameNeedles.set(logicalId, bag);
  }
  return bag;
}

export function stackSecretNameMasker(
  run: SecretsRunState,
  own: ReadonlyArray<RecordedSecretValues | undefined> = []
): SecretMasker {
  return (text) => createUnionSecretMasker(stackSecretBags(run, own))(text);
}

/** Refuses a persisted value a masker would pass because the secret inside it is short. */
export function holdsStackSecret(
  run: SecretsRunState,
  own: ReadonlyArray<RecordedSecretValues | undefined>,
  text: string
): boolean {
  const bags = stackSecretBags(run, own);
  return containsRecordedSecret(bags, text) || createUnionSecretMasker(bags)(text) !== text;
}

function stackSecretBags(
  run: SecretsRunState,
  own: ReadonlyArray<RecordedSecretValues | undefined>
): ReadonlyArray<RecordedSecretValues | undefined> {
  return [
    ...own,
    run.preDeploySecretNamedRecords,
    run.fingerprintNoEchoValues,
    ...run.secretNameNeedles.values(),
    ...run.perResourceSecrets.values(),
  ];
}

export function noteSecretNamedRecord(
  run: SecretsRunState,
  logicalId: string,
  record: Parameters<typeof secretNameNeedlesOf>[1]
): ReadonlySet<string> | undefined {
  const needles = secretNameNeedlesOf(logicalId, record, namingSecretsFor(run, logicalId), {
    embedded: run.perResourceSecrets.get(logicalId),
  });
  if (needles === undefined) return undefined;
  const registry = secretNameBagFor(run, logicalId);
  for (const needle of needles) recordLogOnlyValue(registry, needle);
  return needles;
}

/** For judging only: never persist or mask with this bag. */
export function namingSecretsFor(
  run: SecretsRunState,
  logicalId: string
): RecordedSecretValues | undefined {
  const own = run.perResourceSecrets.get(logicalId);
  const noEcho = run.fingerprintNoEchoValues;
  const stored = run.storedNoEchoNamingValues.get(logicalId);
  if (!hasMaskableValues(noEcho) && !hasMaskableValues(stored)) return own;
  return unionOfSecretBags([own, noEcho, stored]);
}

export function stateNamingSecrets(run: SecretsRunState): StateNamingSecrets {
  const base = run.fingerprintNoEchoValues;
  const stored = run.storedNoEchoNamingValues;
  if (stored.size === 0) return base;
  // Memoized by identity: both inputs are replaced, never mutated.
  const hit = namingSecretsMemo.get(stored);
  if (hit !== undefined && hit.base === base) return hit.secrets;
  const secrets = namingSecretsWithRecordedNoEcho(base, (logicalId) => stored.get(logicalId));
  namingSecretsMemo.set(stored, { base, secrets });
  return secrets;
}

const namingSecretsMemo = new WeakMap<
  ReadonlyMap<string, RecordedSecretValues>,
  { base: RecordedSecretValues | undefined; secrets: StateNamingSecrets }
>();

export function captureStoredNoEchoNamingValues(
  run: SecretsRunState,
  deps: MaskingDeps,
  resources: Readonly<Record<string, ResourceState>>,
  template: CloudFormationTemplate,
  conditions: Readonly<Record<string, boolean>>
): void {
  const names = new Set(deps.noEchoRun().inheritedNoEchoParameters);
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    if (declaresNoEcho(definition)) names.add(name);
  }
  const templateResources = (template.Resources ?? {}) as Record<
    string,
    { Type?: unknown; Properties?: unknown } | undefined
  >;
  const captured = new Map<string, RecordedSecretValues>();
  for (const [logicalId, record] of Object.entries(resources)) {
    const templateResource = Object.hasOwn(templateResources, logicalId)
      ? templateResources[logicalId]
      : undefined;
    const bag = recordedNoEchoValuesOf(
      templateResource?.Type === record?.resourceType ? templateResource?.Properties : undefined,
      record,
      names,
      conditions
    );
    if (hasMaskableValues(bag)) captured.set(logicalId, bag);
  }
  run.storedNoEchoNamingValues = captured;
}

export function noteSecretNamedReads(
  run: SecretsRunState,
  logicalId: string,
  record: { properties?: unknown } | undefined,
  resources: Record<string, ResourceState>
): void {
  const read = secretNamesReadBy(logicalId, record, resources, (otherId: string) => ({
    secrets: namingSecretsFor(run, otherId),
    embedded: run.perResourceSecrets.get(otherId),
  }));
  if (read.size === 0) return;
  const registry = secretNameBagFor(run, logicalId);
  for (const needle of read) recordLogOnlyValue(registry, needle);
}

/** May return a new merged bag: never persist, position or decide with it. */
export function printingSecretsFor(
  run: SecretsRunState,
  logicalId: string
): RecordedSecretValues | undefined {
  const secrets = run.perResourceSecrets.get(logicalId);
  const registry = run.secretNameNeedles.get(logicalId);
  if (!hasMaskableValues(registry)) return secrets;
  return unionOfSecretBags([secrets, registry]);
}

export function noEchoValueAndSplitPieceBag(
  template: CloudFormationTemplate,
  parameterValues: Readonly<Record<string, unknown>>
): RecordedSecretValues {
  const bag: RecordedSecretValues = new Map();
  const noEchoNames = new Set(
    Object.entries(template.Parameters ?? {})
      .filter(([, definition]) => declaresNoEcho(definition))
      .map(([name]) => name)
  );
  for (const name of noEchoNames) {
    if (Object.hasOwn(parameterValues, name)) {
      // Only the delimiters of a Split that reads THIS value: another's would over-mask its text.
      const splitDelimiters = literalSplitDelimitersOf(template, new Set([name]));
      recordLogOnlyParameterValue(bag, parameterValues[name], splitDelimiters);
    }
  }
  return bag;
}
