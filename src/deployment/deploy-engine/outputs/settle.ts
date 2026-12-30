import type { TemplateOutput } from '../../../types/resource.js';
import type { Logger } from '../../../types/config.js';
import {
  type NoChangeOutputsMerge,
  bagHoldsSecretExpression,
  mergeNoChangeOutputs,
} from '../../no-change-outputs-merge.js';
import { redactOutputs, type MaskingDeps } from '../masking.js';
import type { OutputsRunState } from './run-state.js';

/** `undefined` when every output resolved: the resolved bag is persisted as is. */
export function mergeResolvedOutputs(
  run: OutputsRunState,
  input: {
    persisted: Record<string, unknown>;
    resolved: Record<string, unknown>;
    declaredOutputs: Record<string, TemplateOutput> | undefined;
    previousExportNames: ReadonlySet<string>;
  }
): NoChangeOutputsMerge | undefined {
  if (!Object.values(input.resolved).some((v) => v === undefined)) return undefined;
  return mergeNoChangeOutputs({
    ...input,
    resolvedExportNames: run.resolvedExportNames,
    refusesCarriedAlias: (outputKey, exportName) =>
      run.carriedExportAliasRefusal === undefined
        ? 'An export alias was not carried: no export-name verdict is available.'
        : run.carriedExportAliasRefusal(outputKey, exportName),
  });
}

/**
 * No await may separate this from the save's redaction: the mixed-generation re-check reads the
 * bag as the save will redact it.
 */
export function settleOutputsMerge(
  run: OutputsRunState,
  maskingDeps: MaskingDeps,
  logger: Pick<Logger, 'warn'>,
  mergeIn: NoChangeOutputsMerge | undefined,
  persistedOutputs: Record<string, unknown>,
  resolved: Record<string, unknown>
): {
  merge: NoChangeOutputsMerge | undefined;
  outputsToPersist: Record<string, unknown>;
  exportNamesToPersist: readonly string[] | undefined;
} {
  let merge = mergeIn;
  // Carried keys must not be positioned by today's template: the save would persist references
  // their stored values never came from.
  if (merge?.kind === 'merged') {
    for (const key of merge.carriedKeys) {
      Reflect.deleteProperty(run.outputsTemplateSource, key);
    }
    if (
      merge.carriedKeys.length > 0 &&
      !bagHoldsSecretExpression(persistedOutputs) &&
      bagHoldsSecretExpression(redactOutputs(maskingDeps, merge.outputs))
    ) {
      merge = { kind: 'kept', reason: 'mixed-generation' };
    }
  }
  if (merge?.kind === 'kept') run.outputsSourceUsable = false;
  if (merge?.kind === 'merged') {
    run.carriedOutputKeys.set(merge.outputs, merge.carriedKeys);
    for (const { reason } of merge.refusedAliases) logger.warn(reason);
  }
  return {
    merge,
    outputsToPersist:
      merge === undefined ? resolved : merge.kind === 'merged' ? merge.outputs : persistedOutputs,
    exportNamesToPersist:
      merge === undefined
        ? run.resolvedExportNames
        : merge.kind === 'merged'
          ? merge.exportNames
          : undefined,
  };
}
