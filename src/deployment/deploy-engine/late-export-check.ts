import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { childrenLostWith } from '../child-of-recreated-parent.js';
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
  {
    stackName,
    logicalId,
    template,
    stateResources,
    conditions,
  }: {
    stackName: string;
    logicalId: string;
    template: CloudFormationTemplate | undefined;
    stateResources: Readonly<Record<string, ResourceState>>;
    conditions: Readonly<Record<string, boolean>> | undefined;
  }
): Promise<ExportClearance> {
  const run = engine.replacementRun;
  const late = run.noteLateReplacement(logicalId);
  const watched = run.lateExports?.unmoved ?? [];
  if (watched.length > 0) {
    // A same-name replacement also deletes what AWS stores in the resource, so refuse before the
    // parent goes.
    const moving = new Set([
      ...(late ? [logicalId] : []),
      ...childrenLostWith(logicalId, {
        templateResources: template?.Resources ?? {},
        records: stateResources,
        conditions,
      }),
    ]);
    const affected = watched
      .filter((entry) => [...moving].some((id) => entry.reads.has(id)))
      .map(({ exportName }): AffectedExport => ({ exportName, reason: 'changed' }));
    try {
      await refuseInUseExports(engine, stackName, affected, { afterProvisioning: true });
    } catch (error) {
      throw error instanceof Error ? markRefusedBeforeApplying(markNonRetryable(error)) : error;
    }
  }
  return {} as ExportClearance;
}

/** The exports to compare after the create / update phase: none unless a replacement came late. */
export function exportsToCompareAfterUpdates(
  engine: DeployEngine,
  deferred: readonly AffectedExport[]
): readonly AffectedExport[] {
  const late = engine.replacementRun.lateExports;
  if (late?.replacedLate !== true) return deferred;
  // A late replacement is refused even where the plan would only have warned.
  const compared = late.unmoved.filter((entry) => entry.comparable);
  const strict = new Set(compared.map((entry) => entry.exportName));
  const kept = deferred.filter((entry) => !entry.warnOnly || !strict.has(entry.exportName));
  const listed = new Set(kept.map((entry) => entry.exportName));
  return [
    ...kept,
    ...compared
      .filter((entry) => !listed.has(entry.exportName))
      .map(({ exportName, value, respelledRefs }): AffectedExport => ({
        exportName,
        reason: 'deferred',
        value,
        respelledRefs,
      })),
  ];
}
