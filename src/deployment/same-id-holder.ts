import { isCustomResourceType } from '../provisioning/custom-resource-secure-references.js';
import { scalarText } from '../provisioning/comparable-scalars.js';
import { EC2_DRIFT_CIDR_KEYS } from '../provisioning/providers/ec2/cidr-spelling.js';
import { throwIfDeadlineExpired } from './resource-deadline.js';
import { sgCidrKey } from '../provisioning/sg-rule-identity.js';
import { comparableId, holderShown } from '../provisioning/surviving-holders.js';
import type { ResourceProvider } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';
import { canonicalJson } from './masked-property-fingerprints/core.js';
import { claimedAcrossStacks } from './inline-policy-claims.js';
import {
  ID_NOT_WHOLE_TYPES,
  PROVIDER_SETTLED_SHARED_TYPES,
  REPLACED_IN_UPDATE_TYPES,
} from './shared-id-types.js';
import {
  awaitInFlightSibling,
  getStackRecords,
  type InFlightWrite,
  withStackRecords,
} from './stack-records-scope.js';
import { treeRecordsFor } from './stack-tree-records.js';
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

function namesSameResource(copy: DeletedResource, record: ResourceState | undefined): boolean {
  const { resourceType, physicalId } = copy;
  return (
    record?.resourceType === resourceType &&
    comparableId(resourceType, record.physicalId) === comparableId(resourceType, physicalId) &&
    !equalIdNamesDifferentResources({
      resourceType,
      physicalId,
      oldProperties: copy.properties,
      newProperties: record.properties,
      oldLayer: copy.provisionedBy,
      newLayer: record.provisionedBy,
    })
  );
}

export function survivorNamingSameResource(
  logicalId: string,
  copy: DeletedResource
): string | undefined {
  if (!idIsWholeIdentity(copy)) return undefined;
  for (const [holder, record] of getStackRecords()?.survivors() ?? []) {
    if (holder !== logicalId && namesSameResource(copy, record)) return holder;
  }
  return undefined;
}

/**
 * A write that may leave its record naming the object: an update of a record that names it now, or
 * a request identical to it, the only kind AWS answers with an existing object.
 */
function holderInFlight(
  logicalId: string,
  copy: DeletedResource,
  waitedFor: ReadonlySet<string>
): InFlightWrite | undefined {
  const view = getStackRecords();
  const { physicalId, resourceType } = copy;
  if (physicalId === '' || isCustomResourceType(resourceType)) return undefined;
  const whole = idIsWholeIdentity(copy);
  if (!whole && copy.provisionedBy !== 'cc-api') return undefined;
  const siblings = [...(view?.inFlight?.() ?? [])].filter(
    (sibling) =>
      sibling.logicalId !== logicalId &&
      sibling.resourceType === resourceType &&
      !waitedFor.has(sibling.logicalId)
  );
  if (siblings.length === 0) return undefined;
  const recorded = new Map(view?.recorded?.() ?? []);
  const deleted = comparableProperties(resourceType, copy.properties ?? {});
  return siblings.find((sibling) => {
    if (namesSameResource(copy, recorded.get(sibling.logicalId))) return true;
    const wanted = sibling.properties();
    return (
      whole && (wanted === undefined || comparableProperties(resourceType, wanted) === deleted)
    );
  });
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
      // An earlier attempt may have turned a guard off, and only the provider's last one restores it.
      const stopIfLate = (): void => {
        if (context?.removeProtection !== true) throwIfDeadlineExpired();
      };
      const records = await treeRecordsFor(resourceType, copy.provisionedBy);
      stopIfLate();
      const view = getStackRecords();
      const waitedFor = new Set<string>();
      // Look again after each wait: another may have started. No await after the last look.
      for (let sibling; (sibling = holderInFlight(logicalId, deleted, waitedFor));) {
        waitedFor.add(sibling.logicalId);
        await awaitInFlightSibling(view!, logicalId, sibling);
        stopIfLate();
      }
      const holder = withStackRecords(records, () =>
        survivorNamingSameResource(logicalId, deleted)
      );
      if (holder === undefined) {
        const inlinePolicyClaimed = claimedAcrossStacks(
          records,
          { logicalId, resourceType, properties: deleted.properties },
          context?.inlinePolicyClaimed
        );
        const asking =
          inlinePolicyClaimed === context?.inlinePolicyClaimed
            ? context
            : { ...context, inlinePolicyClaimed };
        return withStackRecords(records, () =>
          provider.delete(logicalId, physicalId, resourceType, properties, asking)
        );
      }
      getLogger().info(
        safeMsg`${logicalId} (${resourceType}): ${holderShown(holder)} names the same resource, so it was left in place`
      );
      context?.onNothingRemoved?.();
      return { outcome: 'deleted', handedOver: true, stillRecorded: true };
    },
  };
}

/** An `update()` that removes the old object leaves it to a record of another stack of the tree. */
export function updateLeavingSharedIds(provider: ResourceProvider): ResourceProvider['update'] {
  return async (...args) => {
    const resourceType = args[2];
    if (!REPLACED_IN_UPDATE_TYPES.has(resourceType)) return provider.update(...args);
    const records = await treeRecordsFor(resourceType, 'sdk');
    throwIfDeadlineExpired();
    return withStackRecords(records, () => provider.update(...args));
  };
}
