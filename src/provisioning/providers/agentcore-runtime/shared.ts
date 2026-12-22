import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags, tagMapAsList, type CfnTagEntry } from '../../tag-list.js';

/**
 * These members' values are user-keyed maps (tag keys, scope names), so the case flip must not
 * descend into them.
 */
export const CFN_MAP_KEYS: ReadonlySet<string> = new Set(['Tags', 'AdvertisedScopeMapping']);
export const SDK_MAP_KEYS: ReadonlySet<string> = new Set(['tags', 'advertisedScopeMapping']);

export function isUserTagKey(key: string): boolean {
  return !key.startsWith('aws:');
}

const RUNTIME_TAGS_WHAT =
  'a map of tag keys to scalar values or a list of tags with a non-empty string Key and a scalar Value';

/**
 * Refuse reserved `aws:` tag keys: AWS rejects setting one, so dropping it would deploy a template
 * CloudFormation refuses.
 */
export function desiredRuntimeTags(
  raw: unknown,
  resourceType: string,
  logicalId: string,
  physicalId?: string
): CfnTagEntry[] {
  const tags = refuseMalformedDesiredTags(
    tagMapAsList(raw),
    resourceType,
    logicalId,
    physicalId,
    'Tags',
    RUNTIME_TAGS_WHAT
  );
  if (!tags.every((t) => isUserTagKey(t.Key))) {
    throw markNonRetryable(
      new ProvisioningError(
        `${physicalId !== undefined ? 'desired ' : ''}Tags of ${resourceType} ${logicalId} ` +
          `holds a reserved aws: key, which AWS does not let a user set — the resource was not ` +
          `${physicalId !== undefined ? 'updated' : 'created'}`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  return tags;
}
