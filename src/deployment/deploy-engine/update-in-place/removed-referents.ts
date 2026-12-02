import type { UpdateContext } from '../../../types/resource.js';
import type { StackRecordsView } from '../../stack-records-scope.js';

/**
 * go-to-k/cdkd#7538: `UpdateContext.removedInThisDeploy` over the deploy's
 * records view, or nothing when the view has no removals to name.
 */
export function removedReferentsContext(
  view: StackRecordsView | undefined
): Pick<UpdateContext, 'removedInThisDeploy'> {
  const removing = view?.removing;
  if (removing === undefined) return {};
  return {
    removedInThisDeploy: (resourceType, physicalId) => {
      for (const [, record] of removing()) {
        if (record.resourceType === resourceType && record.physicalId === physicalId) {
          return record.properties ?? {};
        }
      }
      return undefined;
    },
  };
}
