import { clearConnectionConnectivity, CONNECTION_TYPE } from './connection-connectivity.js';
import { applyOmicsWorkflowUpdate, OMICS_WORKFLOW_FIELDS } from './omics-workflow-update.js';
import { applySegmentTags, SEGMENT_TYPE } from './segment-tags.js';
import { applyTypeTags, SERVICE_TAG_TYPES } from './service-tag-types.js';

/** The service API that writes this type's update in place of Cloud Control, when it applies. */
export function serviceStepOf(resourceType: string) {
  if (resourceType === SEGMENT_TYPE) return applySegmentTags;
  if (resourceType === CONNECTION_TYPE) return clearConnectionConnectivity;
  if (OMICS_WORKFLOW_FIELDS.has(resourceType)) {
    return applyOmicsWorkflowUpdate.bind(null, resourceType);
  }
  return SERVICE_TAG_TYPES.has(resourceType) ? applyTypeTags.bind(null, resourceType) : undefined;
}
