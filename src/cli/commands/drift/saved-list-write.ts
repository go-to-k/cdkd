import { isDeepStrictEqual } from 'node:util';
import { alignAwsSpellings } from '../../../analyzer/drift-aws-spellings.js';
import {
  canonicalizeTagListsDeep,
  canonicalizeUnorderedArraysAtPaths,
  LEAF_ONLY_PATH_SUFFIX,
  orderSignificantIdArrayPaths,
} from '../../../analyzer/drift-normalize.js';
import { comparableRecordedValue } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import { literalConfigurationId } from '../../../provisioning/positional-list-classification.js';
import {
  registryDriftUnorderedPaths,
  withoutOrderSignificant,
} from '../../../provisioning/registry-unordered-paths.js';
import { unreadKeyOf } from '../../../provisioning/unread-keys.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';

export function savedListShowsWrite(
  record: ResourceState,
  key: string,
  provider?: ResourceProvider
): boolean {
  const { resourceType, properties, observedProperties, unreadKeysAtCapture } = record;
  const sent = properties?.[key];
  const read = observedProperties?.[key];
  if (
    record.observedCaptureMissed ||
    (unreadKeysAtCapture !== undefined &&
      (!Array.isArray(unreadKeysAtCapture) ||
        unreadKeysAtCapture.some(
          (name) => typeof name !== 'string' || unreadKeyOf(name) === key
        ))) ||
    [record.observedMaskedLeaves, record.noEchoLeaves, record.derivedSecretLeaves].some(
      (leaves) =>
        leaves !== undefined &&
        (!Array.isArray(leaves) || leaves.some((leaf) => !Array.isArray(leaf) || leaf[0] === key))
    ) ||
    !comparableRecordedValue(sent) ||
    !comparableRecordedValue(read) ||
    typeof sent !== 'object' ||
    typeof read !== 'object'
  )
    return false;

  // A provider can declare a subtree. Only its named list is evidence for an old write.
  const declared = provider?.getDriftUnorderedPaths?.(resourceType) ?? [];
  const leaves = declared.map((path) =>
    path.endsWith(LEAF_ONLY_PATH_SUFFIX) ? path : path + LEAF_ONLY_PATH_SUFFIX
  );
  const paths = [
    ...registryDriftUnorderedPaths(resourceType),
    ...withoutOrderSignificant(leaves, orderSignificantIdArrayPaths(resourceType)),
  ];
  const before = { [key]: sent };
  const after = { [key]: read };
  const byId = literalConfigurationId(resourceType, key);
  if (byId && (!Array.isArray(sent) || sent.length < 2)) return false;
  const observed = byId ? alignAwsSpellings(resourceType, before, after) : after;
  // Ordinary drift can omit members or parse JSON strings. Here the entire write must match.
  if (!byId && isDeepStrictEqual(before, observed)) return false;
  const normalize = (value: Record<string, unknown>) =>
    canonicalizeUnorderedArraysAtPaths(
      byId ? canonicalizeTagListsDeep(value, orderSignificantIdArrayPaths(resourceType)) : value,
      paths
    );
  return isDeepStrictEqual(normalize(before), normalize(observed));
}
