import type { UpdateContext } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import type { StackRecordsView } from '../../stack-records-scope.js';

/**
 * go-to-k/cdkd#7538: `UpdateContext.removedInThisDeploy` over the deploy's
 * records view, or nothing when the deploy removes no record.
 */
export function removedReferentsContext(
  view: StackRecordsView | undefined,
  record: ResourceState
): Pick<UpdateContext, 'removedInThisDeploy' | 'recordObservedProperties'> {
  const removing = view?.removing;
  // A deploy that removes nothing leaves the key absent.
  if (removing === undefined || removing()[Symbol.iterator]().next().done === true) return {};
  return {
    removedInThisDeploy: (resourceType, physicalId) => {
      for (const [, record] of removing()) {
        if (record.resourceType === resourceType && record.physicalId === physicalId) {
          return record.properties ?? {};
        }
      }
      return undefined;
    },
    ...(record.observedProperties !== undefined && {
      recordObservedProperties: record.observedProperties,
    }),
  };
}
