import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, StackState } from '../types/state.js';
import {
  isStatefulRecreateTargetForReplace,
  renderStatefulReason,
} from '../provisioning/stateful-types.js';
import { safeMsg } from '../utils/display-safe.js';
import { CdkdError } from '../utils/error-handler.js';
import {
  keptDeclaredName,
  nameChangeAdvice,
  replaceFreesKeptName,
} from './deploy-engine/update-replace/declared-name.js';
import type { DeployEngineOptions } from './deploy-engine/options.js';
import { markNonRetryable } from './retryable-errors.js';
import { shownType } from './recreate-target-readers.js';

/**
 * Other stacks get none: nested child engines receive the parent's options, and ids repeat across
 * templates.
 */
export function replaceResourceIdsFor(
  replaceResources: DeployEngineOptions['replaceResources'],
  stackName: string
): ReadonlySet<string> | undefined {
  if (replaceResources === undefined || replaceResources.stackName !== stackName) return undefined;
  return replaceResources.logicalIds.size > 0 ? replaceResources.logicalIds : undefined;
}

export interface UnreplacedTarget {
  logicalId: string;
  changeType: ResourceChange['changeType'] | undefined;
}

export function renderUnreplacedTarget(stackName: string, target: UnreplacedTarget): string {
  return target.changeType === undefined
    ? safeMsg`--replace-resource ${target.logicalId}: not replaced, stack ${stackName} has no such resource.`
    : safeMsg`--replace-resource ${target.logicalId}: not replaced, this deploy will ${target.changeType.toLowerCase()} it instead.`;
}

/**
 * Mutates changes. Forced changes must drop speculative marks, or the engine lowers them to
 * in-place.
 */
export function planReplaceResourceTargets(
  changes: Map<string, ResourceChange>,
  targetIds: ReadonlySet<string>
): { replaced: string[]; unreplaced: UnreplacedTarget[] } {
  const replaced: string[] = [];
  const unreplaced: UnreplacedTarget[] = [];
  for (const logicalId of targetIds) {
    const change = changes.get(logicalId);
    const propertyChanges = change?.propertyChanges ?? [];
    if (
      change?.changeType === 'NO_CHANGE' ||
      (change?.changeType === 'UPDATE' && !propertyChanges.some(isTemplateChange))
    ) {
      throw markNonRetryable(
        new CdkdError(
          safeMsg`--replace-resource ${logicalId}: this deploy changes no property of ${logicalId}, so there is no update to replace. To destroy and re-create an unchanged resource, use --recreate-via-cc-api or --recreate-via-sdk-provider.`,
          'REPLACE_RESOURCE_REFUSED'
        )
      );
    }
    if (propertyChanges.some((pc) => pc.noEchoPromoted === true)) {
      throw markNonRetryable(
        new CdkdError(
          safeMsg`--replace-resource ${logicalId}: a NoEcho value feeds this update of ${logicalId}, and cdkd never replaces a resource on a NoEcho value's word. Use --recreate-via-cc-api or --recreate-via-sdk-provider to destroy and re-create it.`,
          'REPLACE_RESOURCE_REFUSED'
        )
      );
    }
    if (change?.changeType !== 'UPDATE') {
      unreplaced.push({ logicalId, changeType: change?.changeType });
      continue;
    }
    if (change.resourceType === 'AWS::CloudFormation::Stack') {
      throw markNonRetryable(
        new CdkdError(
          safeMsg`--replace-resource ${logicalId}: ${logicalId} is a nested stack (AWS::CloudFormation::Stack), which is updated in place; replacing it would delete and re-create its whole child stack. Drop the flag for it.`,
          'REPLACE_RESOURCE_REFUSED'
        )
      );
    }
    change.propertyChanges = propertyChanges.map((pc) => {
      const {
        inPlacePropagated: _inPlace,
        replacementPropagated: _replaced,
        provisionalReplacement: _provisional,
        ...forced
      } = pc;
      return { ...forced, requiresReplacement: true };
    });
    delete change.providerReplacement;
    delete change.updateUnsupported;
    replaced.push(logicalId);
  }
  return { replaced, unreplaced };
}

export function refuseStatefulReplaceResourceTargets(input: {
  targetIds: readonly string[];
  state: StackState;
  template: CloudFormationTemplate;
  forceStatefulRecreation: boolean;
  replace: boolean;
}): void {
  if (input.forceStatefulRecreation) return;
  const lines: string[] = [];
  for (const logicalId of input.targetIds) {
    const record = input.state.resources[logicalId];
    if (record === undefined) continue;
    // Template policy only: a recorded Retain that the template dropped no longer keeps the old
    // resource.
    if (input.template.Resources?.[logicalId]?.UpdateReplacePolicy === 'Retain') continue;
    const reason = isStatefulRecreateTargetForReplace(
      record.resourceType,
      record.properties,
      record.observedProperties
    );
    if (reason === null) continue;
    const declaredName =
      input.replace && replaceFreesKeptName(record.resourceType)
        ? undefined
        : keptTargetName(record, input.template.Resources?.[logicalId]);
    lines.push(
      safeMsg`  - ${logicalId} (${shownType(record.resourceType)}): ${renderStatefulReason(reason)}` +
        (declaredName === undefined
          ? ''
          : safeMsg`; the template declares ${declaredName}, which the replacement, created ` +
            safeMsg`before the old resource is deleted, would ask for again and collide on: ` +
            safeMsg`${nameChangeAdvice(record.resourceType, declaredName)} it as well`)
    );
  }
  if (lines.length === 0) return;
  throw markNonRetryable(
    new CdkdError(
      `--replace-resource names a stateful resource, and replacing it deletes it:\n` +
        `${lines.join('\n')}\n` +
        `Re-run with --force-stateful-recreation to confirm the data loss, or drop ` +
        `--replace-resource for it.`,
      'STATEFUL_REPLACE_BLOCKED'
    )
  );
}

function keptTargetName(
  record: StackState['resources'][string],
  declared: { Type?: string; Properties?: Record<string, unknown> } | undefined
): string | undefined {
  if (declared?.Type === undefined) return undefined;
  const desired = declared.Properties ?? {};
  const recorded = record.properties ?? {};
  const propertyChanges = [...new Set([...Object.keys(desired), ...Object.keys(recorded)])]
    .filter((key) => JSON.stringify(desired[key]) !== JSON.stringify(recorded[key]))
    .map((key) => ({ path: key, oldValue: recorded[key], newValue: desired[key] }));
  return keptDeclaredName(
    { desiredProperties: desired, propertyChanges },
    record.resourceType,
    declared.Type
  );
}

function isTemplateChange(pc: NonNullable<ResourceChange['propertyChanges']>[number]): boolean {
  return (
    pc.inPlacePropagated !== true && pc.replacementPropagated !== true && pc.noEchoPromoted !== true
  );
}
