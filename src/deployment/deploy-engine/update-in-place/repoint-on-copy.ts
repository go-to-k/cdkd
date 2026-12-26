import type { DeployEngine } from '../../deploy-engine.js';
import type { CloudFormationTemplate, ReplacementCopy } from '../../../types/resource.js';
import type { ResourceState, SupersededResourceRecord } from '../../../types/state.js';
import { removeSuperseded } from '../../superseded-resources.js';
import { nameGenerationCarriedFrom } from '../../../state/name-generation.js';
import { customResourceStackIdField } from '../../../provisioning/custom-resource-stack-id.js';
import {
  acceptedCreateOnlyDropsField,
  extractTemplateAttributes,
  propertiesToRecord,
  secretNamedAttributesField,
} from '../record-shape.js';
import { recordSupersededForDeferral } from '../replacement/delete-replaced.js';
import { replacementMarkerUnsaved } from '../replacement/delete-marker.js';
import { isStandaloneInlinePolicyType } from '../../inline-policy-claims.js';
import {
  inUpdateRepoint,
  listable,
  type InUpdateRepoint,
} from '../replacement/in-update-repoint.js';

export interface RepointOnCopyInput {
  logicalId: string;
  resourceType: string;
  stackName: string;
  /** The record the update addresses: the old resource the provider deletes. */
  currentResource: ResourceState;
  stateResources: Record<string, ResourceState>;
  resolvedProps: Record<string, unknown>;
  provisionedBy: 'sdk' | 'cc-api';
  dependencies: string[] | undefined;
  template: CloudFormationTemplate | undefined;
  typedPayloadLeaves: ResourceState['typedPayloadLeaves'];
  customResourceStackId: ResourceState['customResourceStackId'];
  updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | undefined;
  inlinePolicyClaimed: unknown;
}

/** A deploy's in-update replacement: the row's record moves to the copy before the old delete. */
export function forwardInUpdateRepoint(
  engine: DeployEngine,
  input: RepointOnCopyInput
): InUpdateRepoint {
  const run = engine.replacementRun;
  const { logicalId, stateResources } = input;
  let before: ResourceState | undefined;
  let prior: SupersededResourceRecord | undefined;
  let entry: SupersededResourceRecord | undefined;
  const unlist = (): void => {
    if (entry === undefined) return;
    if (run.supersededHost !== undefined) removeSuperseded(run.supersededHost, entry);
    if (prior !== undefined) run.supersededEntries.set(logicalId, prior);
    else run.supersededEntries.delete(logicalId);
    entry = undefined;
  };
  return inUpdateRepoint({
    logicalId,
    retains: input.updateReplacePolicy === 'Retain',
    repoint: async (copy) => {
      const old = input.currentResource;
      const policy = input.updateReplacePolicy ?? old.updateReplacePolicy;
      if (!run.deleteMarking.canSave || !listable({ ...old, updateReplacePolicy: policy }, copy)) {
        return false;
      }
      prior = run.supersededEntries.get(logicalId);
      recordSupersededForDeferral(run, engine.replacementDeps(), logicalId, input.currentResource, {
        updateReplacePolicy: input.updateReplacePolicy,
        finalSnapshotIdentifier: undefined,
        noEchoDeleteValues: undefined,
        inlinePolicyClaimed: isStandaloneInlinePolicyType(input.currentResource.resourceType)
          ? input.inlinePolicyClaimed || undefined
          : undefined,
      });
      const listed = run.supersededEntries.get(logicalId);
      if (listed === undefined || listed === prior || listed.state !== input.currentResource) {
        return false;
      }
      entry = listed;
      before = stateResources[logicalId];
      stateResources[logicalId] = recordOnCopy(input, copy);
      return true;
    },
    putBack: () => {
      unlist();
      run.deleteMarking.noteRepointed(logicalId, false);
      if (before !== undefined) stateResources[logicalId] = before;
    },
    drop: unlist,
    save: async () => {
      await run.deleteMarking.saveNow();
      run.deleteMarking.noteRepointed(logicalId);
    },
    mark: () => run.markBeforeOldDelete(logicalId),
    unsaved: (error) => replacementMarkerUnsaved('replacement', input.stackName, logicalId, error),
  });
}

/** The row's record as its success writes it, for the fields the next deploy reads first. */
function recordOnCopy(input: RepointOnCopyInput, copy: ReplacementCopy): ResourceState {
  const { resourceType, provisionedBy, currentResource } = input;
  const properties = propertiesToRecord(input.resolvedProps, {}, resourceType, provisionedBy);
  return {
    physicalId: copy.physicalId,
    ...nameGenerationCarriedFrom(currentResource),
    resourceType,
    properties,
    ...acceptedCreateOnlyDropsField(properties, resourceType, provisionedBy, 'new-resource'),
    ...(copy.attributes !== undefined && { attributes: copy.attributes }),
    ...secretNamedAttributesField(copy),
    ...(input.dependencies &&
      input.dependencies.length > 0 && { dependencies: input.dependencies }),
    ...extractTemplateAttributes(input.template, input.logicalId),
    provisionedBy,
    ...(input.typedPayloadLeaves !== undefined && {
      typedPayloadLeaves: input.typedPayloadLeaves,
    }),
    ...customResourceStackIdField(input.customResourceStackId),
  };
}
