import { clearConnectionConnectivity, CONNECTION_TYPE } from './connection-connectivity.js';
import { applyDeploymentStage, DEPLOYMENT_TYPE } from './deployment-stage.js';
import { applyOmicsWorkflowUpdate, OMICS_WORKFLOW_FIELDS } from './omics-workflow-update.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { applySegmentTags, SEGMENT_TYPE } from './segment-tags.js';
import {
  applyTypeTags,
  SERVICE_TAG_TYPES,
  updateByService,
  type TypeTagsInput,
} from './service-tag-types.js';
import type { ServiceStepResult } from './omics-workflow-update.js';
import { patchWrittenTopLevelKeys } from '../cc-readback-omitted-removals.js';

type Bag = Record<string, unknown>;
const LINK_TYPE = 'AWS::RTBFabric::Link';

/**
 * What Cloud Control's read never shows of a type, and a failed update can leave behind: only the
 * next deploy or a rollback can take it out, so a drift revert keeps its unsettled mark.
 */
export const HIDDEN_PROPERTY: ReadonlyMap<string, string> = new Map([
  [DEPLOYMENT_TYPE, 'StageDescription'],
  [LINK_TYPE, 'ModuleConfigurationList'],
]);

/**
 * After a failed update that added the hidden property, neither side of the next update names it.
 * Put what was sent on the previous side, so that the patch holds its removal.
 */
export function addHiddenSent(
  resourceType: string,
  previous: Bag,
  desired: Readonly<Bag>,
  context: UpdateContext | undefined
): void {
  const name = HIDDEN_PROPERTY.get(resourceType);
  if (name === undefined || context?.unsettledProperties?.has(name) !== true) return;
  if (previous[name] !== undefined || desired[name] !== undefined) return;
  const bags = [context.unsettledForwardValues, context.unsettledRecordedValues];
  const sent = [...bags, ...(context.sentByFailedUpdates ?? [])].find((bag) => bag?.[name] != null);
  if (sent) previous[name] = sent[name];
  else {
    // A deploy that ended without a confirmation keeps only the names it added.
    const added = [...(context.unsettledItems?.get(name) ?? [])];
    if (added.length > 0) previous[name] = added.map((Name) => ({ Name }));
  }
}

/** The write-only names to strip from the patch: a step needs the removal of the hidden one. */
export function strippable(
  resourceType: string,
  names: Iterable<string>,
  desired: Readonly<Bag>
): string[] {
  const hidden = HIDDEN_PROPERTY.get(resourceType);
  return [...names].filter((name) => name !== hidden || desired[name] !== undefined);
}

/**
 * Cloud Control never shows the modules: it ignores their removal, answering with a success, and
 * cannot tell that a change of them drops one set outside the stack. As they are write-only, every
 * patch of a link that declares them names them, so every update of such a link goes to RTB Fabric.
 */
async function applyLinkUpdate(input: TypeTagsInput): Promise<ServiceStepResult | undefined> {
  const name = HIDDEN_PROPERTY.get(LINK_TYPE)!;
  if (input.patch.some(({ path }) => path === `/${name}` || path.startsWith(`/${name}/`))) {
    const result = await updateByService(LINK_TYPE, input);
    if (result) return { written: patchWrittenTopLevelKeys(input.patch), ...result };
  }
  return applyTypeTags(LINK_TYPE, input);
}

/** Puts what a step did on the update's result. True: there is no model, and the result is complete. */
export function takeStepResult(result: ResourceUpdateResult, step: ServiceStepResult): boolean {
  if (step.leftOut) result.leftOutProperties = step.leftOut;
  if (!step.sent) result.sentNothing = true;
  if (!step.model) return true;
  result.attributes = step.model;
  if (step.unsettled) result.leftUnsettled = [...step.unsettled];
  return false;
}

/** The service API that writes this type's update in place of Cloud Control, when it applies. */
export function serviceStepOf(resourceType: string) {
  if (resourceType === SEGMENT_TYPE) return applySegmentTags;
  if (resourceType === CONNECTION_TYPE) return clearConnectionConnectivity;
  if (resourceType === DEPLOYMENT_TYPE) return applyDeploymentStage;
  if (resourceType === LINK_TYPE) return applyLinkUpdate;
  if (OMICS_WORKFLOW_FIELDS.has(resourceType)) {
    return applyOmicsWorkflowUpdate.bind(null, resourceType);
  }
  return SERVICE_TAG_TYPES.has(resourceType) ? applyTypeTags.bind(null, resourceType) : undefined;
}
