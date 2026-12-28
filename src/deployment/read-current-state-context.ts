import { isReadableResourceEntry } from '../state/malformed-resources-bag.js';
import type { ReadCurrentStateContext } from '../types/resource.js';
import type { StackState } from '../types/state.js';
import { droppedMembers, droppedRedactedSiblings } from './sibling-redacted-baselines.js';

export function buildReadCurrentStateContext(
  state: Pick<StackState, 'resources'> &
    Partial<Pick<StackState, 'orphans' | 'supersededResources'>>,
  excludedLogicalId: string,
  otherStackWriters?: NonNullable<ReadCurrentStateContext['siblings']>
): ReadCurrentStateContext {
  const siblings: NonNullable<ReadCurrentStateContext['siblings']> = {
    ...otherStackWriters,
  };
  for (const [key, res] of Object.entries({
    ...droppedMembers(state),
    ...droppedRedactedSiblings(state),
  })) {
    siblings[key] = {
      resourceType: res.resourceType,
      ...(res.physicalId !== undefined && { physicalId: res.physicalId }),
      properties: res.properties ?? {},
      attributes: { ...res.attributes },
    };
  }
  for (const [lid, res] of Object.entries(state.resources ?? {})) {
    if (lid === excludedLogicalId) continue;
    // state.json is unchecked: a sibling with no type (not only null) must not enter the map.
    if (!isReadableResourceEntry(res)) continue;
    siblings[lid] = {
      resourceType: res.resourceType,
      physicalId: res.physicalId,
      properties: res.properties ?? {},
      attributes: res.attributes ?? {},
    };
  }
  const own: unknown = (state.resources ?? {})[excludedLogicalId];
  const ownRecord = (
    key: 'attributes' | 'observedProperties'
  ): Record<string, unknown> | undefined => {
    const value = isReadableResourceEntry(own) ? (own as Record<string, unknown>)[key] : undefined;
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  };
  const ownAttributes = ownRecord('attributes');
  const ownObserved = ownRecord('observedProperties');
  const ownFields = isReadableResourceEntry(own) ? (own as Record<string, unknown>) : {};
  // An empty noEchoLeaves is a marker, not provenance.
  const rawLeaves = ownFields['noEchoLeaves'];
  const noEchoLeaves = Array.isArray(rawLeaves) && rawLeaves.length === 0 ? undefined : rawLeaves;
  const maskedPropertyFingerprints = ownFields['maskedPropertyFingerprints'];
  const ownProvenance =
    noEchoLeaves !== undefined || maskedPropertyFingerprints !== undefined
      ? { noEchoLeaves, maskedPropertyFingerprints }
      : undefined;
  const ccApiRead =
    isReadableResourceEntry(own) && (own as { provisionedBy?: unknown }).provisionedBy === 'cc-api';
  return {
    siblings,
    unreadKeys: new Set(),
    secretKeys: new Set(),
    ...(ccApiRead && { ccApiRead: true }),
    ...(ownAttributes && { attributes: ownAttributes }),
    ...(ownObserved && { driftBaseline: ownObserved }),
    ...(Array.isArray(ownFields['unreadKeysAtCapture']) && {
      unreadAtCapture: ownFields['unreadKeysAtCapture'].filter(
        (key): key is string => typeof key === 'string'
      ),
    }),
    ...(Array.isArray(ownFields['ccReadModelOmittedKeys']) && {
      readModelOmittedKeys: ownFields['ccReadModelOmittedKeys'].filter(
        (key): key is string => typeof key === 'string'
      ),
    }),
    ...(ownProvenance && { provenance: ownProvenance }),
  };
}
