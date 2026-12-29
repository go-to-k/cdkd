import { isCustomResourceType } from '../provisioning/custom-resource-secure-references.js';
import { scalarText } from '../provisioning/comparable-scalars.js';
import { EC2_DRIFT_CIDR_KEYS } from '../provisioning/providers/ec2/cidr-spelling.js';
import { throwIfDeadlineExpired } from './resource-deadline.js';
import { sgCidrKey } from '../provisioning/sg-rule-identity.js';
import { comparableId } from '../provisioning/surviving-holders.js';
import type { ResourceProvider } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';
import { canonicalJson } from './masked-property-fingerprints/core.js';
import { ID_NOT_WHOLE_TYPES, PROVIDER_SETTLED_SHARED_TYPES } from './shared-id-types.js';
import { awaitInFlightSibling, getStackRecords } from './stack-records-scope.js';
import { equalIdNamesDifferentResources } from './type-change-guard.js';

interface DeletedCopy {
  readonly properties?: Record<string, unknown> | undefined;
  readonly provisionedBy?: 'sdk' | 'cc-api' | undefined;
}

type DeletedResource = DeletedCopy & { readonly physicalId: string; readonly resourceType: string };

/**
 * A custom resource's handler chooses the id, often one constant for all, and expects a Delete for
 * each. Cloud Control settles its own shared parent slots.
 */
function idIsWholeIdentity({ physicalId, resourceType, provisionedBy }: DeletedResource): boolean {
  return (
    physicalId !== '' &&
    provisionedBy !== 'cc-api' &&
    !isCustomResourceType(resourceType) &&
    !ID_NOT_WHOLE_TYPES.has(resourceType) &&
    !PROVIDER_SETTLED_SHARED_TYPES.has(resourceType)
  );
}

function comparableProperties(resourceType: string, bag: Record<string, unknown>): string {
  const text = scalarText(bag) as Record<string, unknown>;
  const cidrs = EC2_DRIFT_CIDR_KEYS[resourceType] ?? [];
  return canonicalJson(
    Object.fromEntries(
      Object.entries(text).map(([key, value]) => [
        key,
        cidrs.includes(key) ? sgCidrKey(value) : value,
      ])
    )
  );
}

export function survivorNamingSameResource(
  logicalId: string,
  copy: DeletedResource
): string | undefined {
  if (!idIsWholeIdentity(copy)) return undefined;
  const id = comparableId(copy.resourceType, copy.physicalId);
  const names = (record: ResourceState): boolean =>
    record.resourceType === copy.resourceType &&
    comparableId(record.resourceType, record.physicalId) === id &&
    !equalIdNamesDifferentResources({
      resourceType: copy.resourceType,
      physicalId: copy.physicalId,
      oldProperties: copy.properties,
      newProperties: record.properties,
      oldLayer: copy.provisionedBy,
      newLayer: record.provisionedBy,
    });
  for (const [holder, record] of getStackRecords()?.survivors() ?? []) {
    if (holder !== logicalId && names(record)) return holder;
  }
  return undefined;
}

/**
 * Waits for a write that may leave its record naming the object: an update of a record that names
 * it now, or a request identical to it, the only kind AWS answers with an existing object.
 */
async function awaitHoldersInFlight(logicalId: string, copy: DeletedResource): Promise<void> {
  const view = getStackRecords();
  const { physicalId, resourceType } = copy;
  if (view?.inFlight === undefined || physicalId === '' || isCustomResourceType(resourceType)) {
    return;
  }
  const whole = idIsWholeIdentity(copy);
  if (!whole && copy.provisionedBy !== 'cc-api') return;
  const id = comparableId(resourceType, physicalId);
  const recorded = new Map(view.recorded?.() ?? []);
  const asText = (bag: Record<string, unknown>): string => comparableProperties(resourceType, bag);
  const deleted = asText(copy.properties ?? {});
  for (const sibling of [...view.inFlight()]) {
    if (sibling.logicalId === logicalId || sibling.resourceType !== resourceType) continue;
    const old = recorded.get(sibling.logicalId);
    const namesIt =
      old?.resourceType === resourceType && comparableId(resourceType, old.physicalId) === id;
    if (!namesIt) {
      if (!whole) continue;
      const wanted = sibling.properties();
      if (wanted !== undefined && asText(wanted) !== deleted) continue;
    }
    await awaitInFlightSibling(view, logicalId, sibling);
  }
}

/**
 * A create API may answer an identical request with the object an older record made, so two
 * records can name one object: deleting either must leave it to the other.
 */
export function leavingSharedIds(
  provider: ResourceProvider,
  copy: DeletedCopy
): Pick<ResourceProvider, 'delete'> {
  return {
    delete: async (logicalId, physicalId, resourceType, properties, context) => {
      const deleted: DeletedResource = {
        physicalId,
        resourceType,
        properties: copy.properties ?? properties,
        provisionedBy: copy.provisionedBy,
      };
      await awaitHoldersInFlight(logicalId, deleted);
      throwIfDeadlineExpired();
      const holder = survivorNamingSameResource(logicalId, deleted);
      if (holder === undefined) {
        return provider.delete(logicalId, physicalId, resourceType, properties, context);
      }
      getLogger().info(
        safeMsg`${logicalId} (${resourceType}): ${holder} of this stack names the same resource, so it was left in place`
      );
      context?.onNothingRemoved?.();
      return { outcome: 'deleted', handedOver: true, stillRecorded: true };
    },
  };
}
