import type { UpdateContext } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import type { StackRecordsView } from '../../stack-records-scope.js';

export function removedReferentsContext(
  view: StackRecordsView | undefined,
  record: ResourceState
): Pick<UpdateContext, 'removedInThisDeploy' | 'recordObservedProperties'> {
  const removing = view?.removing;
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
