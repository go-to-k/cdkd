import type { ResourceProvider } from '../../types/resource.js';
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
  bags: readonly Record<string, unknown>[]
): Promise<ResourceProvider | undefined> {
  if (resourceType !== DATA_LAKE_SETTINGS_TYPE || bags.every(isReplaceMode)) return undefined;
  const { LakeFormationDataLakeSettingsProvider } =
    await import('../providers/lakeformation-data-lake-settings-provider.js');
  return new LakeFormationDataLakeSettingsProvider();
}
