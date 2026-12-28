import type { ReadCurrentStateContext } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';

/** What the capture right after an in-place update tells its read. */
export function updateCaptureContext(
  previous: ResourceState,
  updated: { physicalId: string; provisionedBy: ResourceState['provisionedBy'] },
  siblings: ReadCurrentStateContext | undefined
): ReadCurrentStateContext {
  return {
    ...siblings,
    afterOwnWrite: true,
    ...(previous.properties !== undefined &&
      updated.physicalId === previous.physicalId && { previousProperties: previous.properties }),
    ...(previous.observedProperties !== undefined && {
      previousBaseline: previous.observedProperties,
    }),
    ...(previous.provisionedBy === 'cc-api' &&
      updated.provisionedBy === 'cc-api' && { ccApiRead: true }),
  };
}
