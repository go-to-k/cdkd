import type { DeployEngine } from '../../deploy-engine.js';
import { resolveOutputs } from '../outputs.js';
import { redactOutputs } from '../masking.js';
import { captureStoredNoEchoNamingValues, stateNamingSecrets } from '../masking.js';
import { seedPersistedNoEchoAttributes } from '../noecho.js';
import { producerRegionEvidence } from '../rollback.js';
import { resolveDeployParameters } from '../deploy-flow/parameters.js';
import { evaluateDeployConditions } from '../deploy-flow/conditions.js';
import { mergeResolvedOutputs, settleOutputsMerge } from './settle.js';
import { publishStackExports } from './publish-index.js';
import type { OutputsRunState } from './run-state.js';
import { outputMaskedSourcesOfRun } from '../state-persist.js';
import { provenanceBaselineOf } from '../provenance-capture.js';
import { isOutputSuppressedByCondition } from '../../outputs-export-alias.js';
import { bagHoldsSecretExpression } from '../../no-change-outputs-merge.js';
import { secretNamedRecordNeedles } from '../../secret-name-needles.js';
import { withSharedDrainBudget } from '../../drain-budget.js';
import { conditionsAssumedFalse } from '../../assumed-conditions.js';
import { maskLegacyTaintedRowOutputs } from '../../legacy-row-output-mask.js';
import { childTemplateLoader } from '../../nested-output-templates.js';
import { stackIdTailOf } from '../../../state/stack-id-tail.js';
import { stackNameResolverFor, stateRecordReader } from '../../../state/nested-stack-name.js';
import { isKnownTokenFreeState } from '../../../state/token-free-state.js';
import type { ExportIndexStore } from '../../../state/export-index-store.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  importableOutputKeys,
  type StackState,
  type StateImportEntry,
  type StateOutputReadEntry,
} from '../../../types/state.js';
import type { Logger } from '../../../types/config.js';
import { safeMsg } from '../../../utils/display-safe.js';

export interface ImportedOutputs {
  /** Publishes the recorded exports; call only after the state save. Never throws. */
  publish: (saved: StackState) => Promise<void>;
}

/**
 * The deploy's outputs pass over the record `cdkd import` writes. Never throws: on failure the
 * stored values stay and the export set is unknown over an empty bag.
 */
export async function recordOutputsOfImportedRecord(
  engine: DeployEngine,
  input: {
    stackName: string;
    region: string;
    template: CloudFormationTemplate;
    stackState: StackState;
    existingState: StackState | null;
    deployedTemplate: CloudFormationTemplate | undefined;
    nestedTemplates: Readonly<Record<string, string>> | undefined;
    exportIndexStore: ExportIndexStore | undefined;
    logger: Pick<Logger, 'warn' | 'debug'>;
    /** Records the pass's own cross-stack reads; the caller owns their redaction. */
    persistReads: (
      recordedImports: readonly StateImportEntry[],
      recordedOutputReads: readonly StateOutputReadEntry[],
      secrets: Map<string, string>
    ) => void;
  }
): Promise<ImportedOutputs> {
  const {
    stackName,
    region,
    template,
    stackState,
    existingState,
    deployedTemplate,
    nestedTemplates,
    logger,
  } = input;
  const persisted: Record<string, unknown> = existingState?.outputs ?? {};
  const previousExports = new Set(existingState ? importableOutputKeys(existingState) : []);
  let indexNames: readonly string[] = [];
  try {
    maskLegacyTaintedRowOutputs(
      stackState,
      template,
      stackName,
      childTemplateLoader(nestedTemplates)
    );
    if (existingState !== null) {
      engine.provenanceBaseline = provenanceBaselineOf(
        existingState,
        isKnownTokenFreeState(existingState)
      );
    }
    engine.rebaseline(stackState.resources);
    engine.runProducerRegionEvidence = () =>
      producerRegionEvidence(engine.rollbackDeps(), stackState);
    engine.signalReceiverStackId = stackState.signalReceiverStackId;
    engine.runStackIdTail = () => stackIdTailOf(stackState, stackName);
    engine.runResolvedStackName = stackNameResolverFor(
      stackName,
      stackState,
      stateRecordReader(engine.stateBackend, region)
    );
    const { parameterValues } = await resolveDeployParameters(engine, template);
    const { conditions } = await evaluateDeployConditions(engine, {
      stackName,
      template,
      currentState: stackState,
      parameterValues,
      evaluateRefusedConditionSection: true,
    });
    const effectiveTemplate = engine.templateParser.filterResourcesByCondition(
      template,
      conditions
    );
    engine.noEchoRun.constructPathTemplate = effectiveTemplate;
    engine.noEchoRun.noEchoConditions = conditions;
    seedPersistedNoEchoAttributes(engine.noEchoRun, stackState.resources);
    captureStoredNoEchoNamingValues(
      engine.secretsRun,
      engine.maskingDeps(),
      stackState.resources,
      effectiveTemplate,
      conditions
    );
    engine.secretsRun.preDeploySecretNamedRecords = secretNamedRecordNeedles(
      stackState.resources,
      stateNamingSecrets(engine.secretsRun)
    );
    // Deep-copy before resolution, as the deploy does: a resolved value must never reach the digest.
    const digestSource: CloudFormationTemplate = structuredClone({ ...template, Resources: {} });
    const resolved = redactOutputs(
      engine.maskingDeps(),
      await withSharedDrainBudget(() =>
        resolveOutputs(
          engine.outputsRun,
          engine.outputsDeps(),
          effectiveTemplate,
          stackState.resources,
          stackName,
          digestSource,
          parameterValues,
          conditions,
          persisted
        )
      )
    );
    const { outputsToPersist, exportNamesToPersist } = settleOutputsMerge(
      engine.outputsRun,
      engine.maskingDeps(),
      logger,
      mergeResolvedOutputs(engine.outputsRun, {
        persisted,
        resolved,
        declaredOutputs: effectiveTemplate.Outputs,
        previousExportNames: previousExports,
      }),
      persisted,
      resolved
    );
    const recorded = keepUnproducedStoredOutputs(
      engine.outputsRun,
      persisted,
      existingState,
      resolved,
      outputsToPersist,
      exportNamesToPersist ?? existingState?.exportNames
    );
    for (const reason of recorded.refused) logger.warn(reason);
    let names = recorded.names;
    // Unknown is written only over an empty bag: an absent `exportNames` reads every key as an
    // export, and a non-empty bag already makes a destroy scan for consumers.
    if (
      names !== undefined &&
      Object.keys(recorded.outputs).length === 0 &&
      (recorded.refused.length > 0 ||
        exportSetInDoubt(template, conditions, resolved, names, deployedTemplate))
    ) {
      names = undefined;
    }
    stackState.outputs = recorded.outputs as Record<string, string>;
    // A read only this pass made (an output the import's property pass skipped) is recorded too.
    input.persistReads(
      engine.recordedImports,
      engine.recordedOutputReads,
      new Map([
        ...engine.outputsRun.outputSecrets,
        ...engine.outputsRun.outputsPassSecretMaps.flatMap((bag) => [...bag]),
        ...(engine.secretsRun.conditionsPassSecrets ?? []),
      ])
    );
    if (names !== undefined) stackState.exportNames = [...names];
    else delete stackState.exportNames;
    const provenance = engine.outputReferenceProvenanceFor(
      recorded.outputs,
      redactOutputs(engine.maskingDeps(), recorded.outputs),
      stackState.resources
    );
    if (provenance !== undefined) stackState.outputReferenceProvenance = provenance;
    else delete stackState.outputReferenceProvenance;
    const sources = outputMaskedSourcesOfRun(
      engine,
      recorded.outputs,
      redactOutputs(engine.maskingDeps(), recorded.outputs),
      stackState.resources
    );
    if (sources !== undefined) stackState.outputMaskedSources = sources;
    else delete stackState.outputMaskedSources;
    const skipped = engine.outputsRun.skippedOutputs;
    if (skipped && Object.keys(skipped).length > 0) stackState.skippedOutputs = { ...skipped };
    // A legacy bag left without a set keeps its index entries; an empty bag retires them, as state
    // then holds nothing to import.
    if (names === undefined && Object.keys(recorded.outputs).length > 0) {
      return { publish: async () => undefined };
    }
    indexNames = (names ?? []).filter((name) => Object.hasOwn(stackState.outputs, name));
  } catch (err) {
    // The error can quote a resolved value: log its class only.
    logger.warn(
      safeMsg`Could not resolve the stack's Outputs for the imported record (${err instanceof Error ? err.name : typeof err}); ` +
        `its stored outputs are kept, and a destroy of this stack checks for consumers first.`
    );
    if (Object.keys(stackState.outputs ?? {}).length === 0) delete stackState.exportNames;
    return { publish: async () => undefined };
  }
  const store = input.exportIndexStore;
  if (store === undefined || (indexNames.length === 0 && previousExports.size === 0)) {
    return { publish: async () => undefined };
  }
  return {
    publish: async (saved) => {
      try {
        await publishStackExports(
          store,
          { maskingDeps: engine.maskingDeps(), outputsRun: engine.outputsRun },
          stackName,
          region,
          { ...saved, exportNames: [...indexNames] }
        );
      } catch (err) {
        logger.warn(
          safeMsg`Could not update the exports index for the imported stack (${err instanceof Error ? err.name : typeof err}); ` +
            'a consumer reads its exports from state until the next cdkd deploy.'
        );
      }
    },
  };
}

/**
 * An import never retires a stored output the template no longer produces: a deploy removes it,
 * refusing first while a consumer imports it. Every key whose value comes from the store, on every
 * arm, keeps its stored export status unless the pass's alias verdict now refuses its name.
 */
function keepUnproducedStoredOutputs(
  run: OutputsRunState,
  persisted: Record<string, unknown>,
  existingState: StackState | null,
  resolved: Record<string, unknown>,
  outputs: Record<string, unknown>,
  storedNames: readonly string[] | undefined
): {
  outputs: Record<string, unknown>;
  names: readonly string[] | undefined;
  refused: string[];
} {
  if (existingState === null) return { outputs, names: storedNames, refused: [] };
  const unproduced = Object.keys(persisted).filter((key) => !Object.hasOwn(outputs, key));
  let bag = outputs;
  let names = storedNames;
  if (unproduced.length > 0) {
    // Stored values must not be positioned by today's template, as the no-change merge rules.
    if (bagHoldsSecretExpression(outputs) && !bagHoldsSecretExpression(persisted)) {
      bag = persisted;
      names = existingState.exportNames;
      run.outputsSourceUsable = false;
    } else {
      const carried: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      Object.assign(carried, outputs);
      for (const key of unproduced) {
        carried[key] = persisted[key];
        Reflect.deleteProperty(run.outputsTemplateSource, key);
      }
      bag = carried;
    }
  }
  const previous = new Set(importableOutputKeys(existingState));
  // A whole stored bag owns every key, freshly resolved ones too: their values were discarded.
  const wholeStore = bag === persisted;
  const fromStore = Object.keys(bag).filter(
    (key) =>
      previous.has(key) &&
      Object.hasOwn(persisted, key) &&
      (wholeStore || !(Object.hasOwn(resolved, key) && resolved[key] !== undefined))
  );
  const refused: string[] = [];
  const refusedKeys = new Set<string>();
  for (const key of fromStore) {
    // The same verdict the merge gives a carried alias: a name now holding a secret is dropped.
    const reason =
      run.carriedExportAliasRefusal === undefined
        ? 'An export alias was not carried: no export-name verdict is available.'
        : run.carriedExportAliasRefusal(key, key);
    if (reason === undefined) continue;
    refused.push(reason);
    refusedKeys.add(key);
  }
  if (refusedKeys.size > 0) {
    const kept: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, value] of Object.entries(bag)) {
      if (!refusedKeys.has(key)) kept[key] = value;
    }
    bag = kept;
  }
  // A legacy record lists no exportNames: every stored key it carries is one of its exports.
  const carriedExports = fromStore.filter((key) => !refusedKeys.has(key));
  if (names === undefined) {
    return {
      outputs: bag,
      names: refusedKeys.size > 0 ? carriedExports : undefined,
      refused,
    };
  }
  return {
    outputs: bag,
    names: [...new Set([...names, ...carriedExports])].filter((name) => !refusedKeys.has(name)),
    refused,
  };
}

/**
 * Whether the template may export more than `exportNames` says: a declared export that did not
 * resolve, one suppressed by a condition read from a parameter (import binds only defaults), or
 * one the deployed CloudFormation template still declares.
 */
function exportSetInDoubt(
  template: CloudFormationTemplate,
  conditions: Record<string, boolean>,
  resolved: Record<string, unknown>,
  knownNames: readonly string[],
  deployedTemplate: CloudFormationTemplate | undefined
): boolean {
  for (const [key, output] of Object.entries(template.Outputs ?? {})) {
    const name = output.Export?.Name;
    if (name === undefined) continue;
    if (isOutputSuppressedByCondition(output, conditions)) {
      if (
        output.Condition !== undefined &&
        conditionsAssumedFalse(conditions).has(output.Condition)
      ) {
        return true;
      }
      if (conditionReadsParameter(template, output.Condition, new Set())) return true;
      continue;
    }
    if (!Object.hasOwn(resolved, key) || resolved[key] !== undefined) continue;
    if (typeof name !== 'string' || !knownNames.includes(name)) return true;
  }
  for (const output of Object.values(deployedTemplate?.Outputs ?? {})) {
    const name = output?.Export?.Name;
    if (name === undefined) continue;
    if (typeof name !== 'string' || !knownNames.includes(name)) return true;
  }
  return false;
}

function conditionReadsParameter(
  template: CloudFormationTemplate,
  conditionName: string | undefined,
  seen: Set<string>
): boolean {
  if (conditionName === undefined || seen.has(conditionName)) return false;
  seen.add(conditionName);
  const parameters = (template.Parameters ?? {}) as Record<string, unknown>;
  const walk = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(walk);
    if (node === null || typeof node !== 'object') return false;
    const record = node as Record<string, unknown>;
    const ref = record['Ref'];
    if (typeof ref === 'string' && Object.hasOwn(parameters, ref)) return true;
    const sub = record['Fn::Sub'];
    const subText = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
    if (typeof subText === 'string') {
      for (const name of Object.keys(parameters)) {
        if (subText.includes('${' + name + '}')) return true;
      }
    }
    const nested = record['Condition'];
    if (typeof nested === 'string' && conditionReadsParameter(template, nested, seen)) return true;
    return Object.values(record).some(walk);
  };
  const definitions = (template.Conditions ?? {}) as Record<string, unknown>;
  // An unknown condition is treated as reading one: fail closed.
  if (!Object.hasOwn(definitions, conditionName)) return true;
  return walk(definitions[conditionName]);
}
