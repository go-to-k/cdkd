import type { ResourceProvider, UpdateContext } from '../../types/resource.js';
import type { GetProviderForInput } from '../provider-registry.js';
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

/**
 * A delete that names no properties, such as the cleanup of a failed create, cannot tell REPLACE
 * from APPEND, nor which entries are this resource's. DeleteResource would empty the Region's
 * settings.
 */
export const UNKNOWN_SETTINGS_SKIP_REASON =
  'cdkd does not know what this resource wrote, and deleting it would empty the Lake Formation settings of the whole Region. Check the data lake settings in the Lake Formation console and remove what this resource added';

/**
 * Lets a replayed create leave a Cloud Control record's route: its handler creates REPLACE only.
 * Other types keep the recorded route.
 */
export function replayCreateBags(
  resourceType: string,
  properties: Record<string, unknown>
): Pick<GetProviderForInput, 'properties' | 'previousProperties'> {
  if (resourceType !== DATA_LAKE_SETTINGS_TYPE) return {};
  // Without the previous side a REPLACE record stays on Cloud Control even under --prefer-sdk-route.
  return isReplaceMode(properties)
    ? { properties }
    : { properties, previousProperties: properties };
}
