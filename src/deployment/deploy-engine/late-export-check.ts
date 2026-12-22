import { providerReplacementReason } from '../../analyzer/diff-calculator/provider-replacement.js';
import type { ResourceState } from '../../types/state.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { AffectedExport } from '../export-change-guard.js';
import { markRefusedBeforeApplying } from '../prior-attempt-scope.js';
import { markNonRetryable } from '../retryable-errors.js';
import { refuseInUseExports } from './deploy-flow/plan-checks.js';

declare const cleared: unique symbol;

/** Proof that the exports reading a resource were checked; every replacement path requires it. */
export interface ExportClearance {
  readonly [cleared]: true;
}

/**
 * Refuses a replacement the plan did not know of while another stack imports an export that reads
 * the resource. Must run before the old resource is touched. Makes no call unless such an export
 * exists.
 */
export async function clearExportsForReplacement(
  engine: DeployEngine,
  stackName: string,
  logicalId: string
): Promise<ExportClearance> {
  if (engine.replacementRun.noteLateReplacement(logicalId)) {
    const affected = (engine.replacementRun.lateExports?.unmoved ?? [])
      .filter((entry) => entry.reads.has(logicalId))
      .map(({ exportName }): AffectedExport => ({ exportName, reason: 'changed' }));
    try {
      await refuseInUseExports(engine, stackName, affected, { afterProvisioning: true });
    } catch (error) {
      throw error instanceof Error ? markRefusedBeforeApplying(markNonRetryable(error)) : error;
    }
  }
  return {} as ExportClearance;
}

/** The provider's own `update()` replaces these, so the check must come before the call. */
export async function clearExportsForProviderUpdate(
  engine: DeployEngine,
  stackName: string,
  logicalId: string,
  record: ResourceState,
  resolvedProps: Readonly<Record<string, unknown>>
): Promise<void> {
  if (providerReplacementReason(record.resourceType, record, resolvedProps) !== undefined) {
    await clearExportsForReplacement(engine, stackName, logicalId);
  }
}

/** The exports to compare after the create / update phase: none unless a replacement came late. */
export function exportsToCompareAfterUpdates(
  engine: DeployEngine,
  deferred: readonly AffectedExport[]
): readonly AffectedExport[] {
  const late = engine.replacementRun.lateExports;
  if (late?.replacedLate !== true) return deferred;
  const listed = new Set(deferred.map((entry) => entry.exportName));
  return [
    ...deferred,
    ...late.unmoved
      .filter((entry) => entry.comparable && !listed.has(entry.exportName))
      .map(({ exportName, value, respelledRefs }): AffectedExport => ({
        exportName,
        reason: 'deferred',
        value,
        respelledRefs,
      })),
  ];
}
