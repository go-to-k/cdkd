import type { ResourceProvider, UpdateContext } from '../../types/resource.js';
import {
  DATA_LAKE_SETTINGS_TYPE,
  isReplaceMode,
} from '../providers/lakeformation-data-lake-settings/settings-merge.js';

/**
 * The SDK provider for an update that is not REPLACE on both sides, whatever route the record
 * names: UpdateResource writes the whole object, so it would drop what other stacks added. That
 * provider refuses a change of the mode, as CloudFormation does.
 */
export async function appendSettingsUpdater(
  resourceType: string,
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<ResourceProvider | undefined> {
  if (resourceType !== DATA_LAKE_SETTINGS_TYPE) return undefined;
  // A drift revert's previous side is AWS's answer, which never holds the write-only MutationType.
  const bags = context?.desiredFromAwsReadback === true ? [desired] : [desired, previous];
  if (bags.every(isReplaceMode)) return undefined;
  const { LakeFormationDataLakeSettingsProvider } =
    await import('../providers/lakeformation-data-lake-settings-provider.js');
  return new LakeFormationDataLakeSettingsProvider();
}
