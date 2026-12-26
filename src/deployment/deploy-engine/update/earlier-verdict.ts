import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
import type { DeployEngine } from '../../deploy-engine.js';
import { replaceResourceIdsFor } from '../../replace-resource-targets.js';
import { recreateDirectionFor } from '../routing.js';
import { isReplacementCeiling } from '../../deploy-value-equality.js';
import { withLogMuted } from '../../../utils/log-mute.js';
import { comparedBefore } from '../../earlier-comparison.js';
import { compareWithRecord, type ComparedUpdate } from './compare-record.js';
import { resolveUpdateInputs } from './resolve-inputs.js';

/**
 * A plan holds a hidden value as changed until the update compares it, so an earlier cdkd planned
 * a replacement it did not make. Leaves such a property as that update did, and says whether the
 * record changed.
 */
export async function settleAsEarlierUpdate(
  engine: DeployEngine,
  logicalId: string,
  change: ResourceChange,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  today: ComparedUpdate
): Promise<boolean> {
  const earlier = engine.earlier;
  const planned = earlier?.changes?.get(logicalId);
  const loaded = earlier?.loaded?.[logicalId];
  const record = stateResources[logicalId];
  if (planned === undefined || loaded === undefined || record === undefined) return false;
  if (loaded.resourceType !== change.resourceType) return false;
  if (loaded.physicalId !== record.physicalId) return false;
  const rows = (change.propertyChanges ?? []).filter(
    (row) =>
      row.requiresReplacement &&
      row.noEchoPromoted !== true &&
      !comparedBefore(loaded, row.path) &&
      today.movedAsWritten(row.path)
  );
  if (
    rows.length === 0 ||
    recreateDirectionFor(engine.options, stackName, logicalId) !== undefined ||
    replaceResourceIdsFor(engine.options.replaceResources, stackName)?.has(logicalId) === true
  ) {
    return false;
  }
  const template: CloudFormationTemplate = earlier!.template;
  const before = structuredClone(planned);
  const resources = { ...stateResources, [logicalId]: structuredClone(loaded) };
  const compared = await withLogMuted(async () => {
    const resolved = await resolveUpdateInputs(
      earlier!.engine,
      logicalId,
      before,
      resources,
      stackName,
      template,
      earlier!.parameterValues,
      earlier!.conditions
    );
    return compareWithRecord(
      earlier!.engine,
      logicalId,
      before,
      resources,
      template,
      undefined,
      undefined,
      resolved
    );
  });
  const skipped =
    compared.recordMatchesDesired &&
    compared.unsettledNames.size === 0 &&
    !compared.suppliesFreshMaskOnlyValue;
  for (const { path } of rows) {
    if (compared.movedAsWritten(path)) continue;
    const hidden =
      compared.pendingParameterLeaves.has(path) || compared.otherFreshAt(path).length > 0;
    const row = before.propertyChanges?.find((other) => other.path === path);
    if (!hidden && !skipped && row?.requiresReplacement === true && !isReplacementCeiling(row))
      continue;
    await earlier!.settle!(
      stateResources,
      logicalId,
      path,
      today.desiredForSkipCheckAsWritten[path]
    );
    // A hidden value is still compared with AWS below.
    if (hidden) continue;
    change.propertyChanges = change.propertyChanges!.filter((other) => other.path !== path);
  }
  const { properties } = stateResources[logicalId]!;
  if (properties === record.properties) return false;
  change.currentProperties = { ...properties };
  return true;
}
