import { isCustomResourceType } from '../provisioning/custom-resource-secure-references.js';
import { scalarText } from '../provisioning/comparable-scalars.js';
import { EC2_DRIFT_CIDR_KEYS } from '../provisioning/providers/ec2/cidr-spelling.js';
import { deleteOnceReleased, noteDeleted, noteUpdated } from './dependent-release-wait.js';
import { throwIfDeadlineExpired } from './resource-deadline.js';
import { sgCidrKey } from '../provisioning/sg-rule-identity.js';
import { comparableId, holderShown } from '../provisioning/surviving-holders.js';
import type {
  ResourceDeleteResult,
  ResourceProvider,
  ResourceUpdateResult,
} from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';
import { canonicalJson } from './masked-property-fingerprints/core.js';
import { claimedAcrossStacks, updateDropsInlinePolicy } from './inline-policy-claims.js';
import {
  ADOPTED_ACROSS_STACKS_TYPES,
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
import { getAppStackRecords, sharedAcrossStacks } from './app-stack-records.js';
import { ownRootStack, treeRecordsFor } from './stack-tree-records.js';
import { equalIdNamesDifferentResources } from './type-change-guard.js';

interface DeletedCopy {
  readonly properties?: Record<string, unknown> | undefined;
  readonly provisionedBy?: 'sdk' | 'cc-api' | undefined;
  readonly dependencies?: readonly string[] | undefined;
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

/** Two stacks that each replace the other's object would otherwise wait for each other. */
const WAIT_INSIDE_OWN_WRITE_MS = 30_000;

/** Keeps this stack's deletes of a type apart from the app's other stacks' writes of it. */
function otherStacksGate(
  logicalId: string,
  { resourceType, physicalId, properties, provisionedBy }: DeletedResource
): {
  nextWait: () => (() => Promise<void>) | undefined;
  send: (
    remove: () => Promise<ResourceDeleteResult | void>
  ) => Promise<ResourceDeleteResult | void>;
} {
  const app = sharedAcrossStacks(resourceType, provisionedBy) ? getAppStackRecords() : undefined;
  const root = app && ownRootStack();
  if (app === undefined || root === undefined) {
    return { nextWait: () => undefined, send: (remove) => remove() };
  }
  const view = getStackRecords();
  const passed = new Set<Promise<unknown>>();
  const own = [...((view?.recorded ?? view?.live)?.() ?? [])]
    .filter(([id, record]) => id === logicalId && record.physicalId === physicalId)
    .map(([, record]) => record);
  const gated = ADOPTED_ACROSS_STACKS_TYPES.has(resourceType);
  return {
    nextWait: () => {
      if (!gated) return undefined;
      const next = [
        ...app.writesBeside(root, resourceType, properties).map(({ settled }) => settled),
        ...app.deletesBeside(root, resourceType, properties),
      ].find((candidate) => !passed.has(candidate));
      if (next === undefined) return undefined;
      const inside = [...(view?.inFlight?.() ?? [])].some((w) => w.logicalId === logicalId);
      return async () => {
        passed.add(next);
        await (inside ? settledWithin(next, WAIT_INSIDE_OWN_WRITE_MS) : next);
      };
    },
    send: (remove) =>
      app.releasing(own, () =>
        gated ? app.whileDeleting(root, resourceType, properties, remove) : remove()
      ),
  };
}

async function settledWithin(settled: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  try {
    await Promise.race([settled, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Of the record holding this very copy: a rollback may already have put another one back. */
function recordedDependencies(
  logicalId: string,
  physicalId: string
): readonly string[] | undefined {
  const view = getStackRecords();
  for (const [id, record] of view?.recorded?.() ?? view?.live() ?? []) {
    if (id === logicalId && record.physicalId === physicalId) return record.dependencies;
  }
  return undefined;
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
      const dependencies = copy.dependencies ?? recordedDependencies(logicalId, physicalId);
      const records = await treeRecordsFor(resourceType, copy.provisionedBy);
      stopIfLate();
      const view = getStackRecords();
      const waitedFor = new Set<string>();
      const nextInFlight = (): ReturnType<typeof holderInFlight> =>
        holderInFlight(logicalId, deleted, waitedFor);
      const awaitSibling = async (
        sibling: NonNullable<ReturnType<typeof holderInFlight>>
      ): Promise<void> => {
        waitedFor.add(sibling.logicalId);
        await awaitInFlightSibling(view!, logicalId, sibling);
        stopIfLate();
      };
      const gate = otherStacksGate(logicalId, deleted);
      const nextWait = (): (() => Promise<void>) | undefined => {
        const sibling = nextInFlight();
        if (sibling !== undefined) return () => awaitSibling(sibling);
        const beside = gate.nextWait();
        return beside && (() => beside().then(stopIfLate));
      };
      const findHolder = (): ReturnType<typeof survivorNamingSameResource> =>
        withStackRecords(records, () => survivorNamingSameResource(logicalId, deleted));
      const leaveTo = (
        holder: NonNullable<ReturnType<typeof findHolder>>
      ): ResourceDeleteResult => {
        getLogger().info(
          safeMsg`${logicalId} (${resourceType}): ${holderShown(holder)} names the same resource, so it was left in place`
        );
        context?.onNothingRemoved?.();
        return { outcome: 'deleted', handedOver: true, stillRecorded: true };
      };
      // Look again after each wait: another may have started. No await after the last look, a helper
      // that holds this loop included.
      for (let wait; (wait = nextWait());) await wait();
      const holder = findHolder();
      if (holder === undefined) {
        const across = claimedAcrossStacks(
          records,
          { logicalId, resourceType, properties: deleted.properties },
          context?.inlinePolicyClaimed
        );
        const asking = across ? { ...context, inlinePolicyClaimed: across.claimed } : context;
        const attributes = context?.recordedAttributes;
        const result = await deleteOnceReleased(
          {
            logicalId,
            physicalId,
            resourceType,
            attributes,
            removeProtection: context?.removeProtection,
          },
          async (resend) => {
            if (resend) {
              for (let wait; (wait = nextWait());) await wait();
              const since = findHolder();
              if (since !== undefined) return gate.send(() => Promise.resolve(leaveTo(since)));
            }
            return await withStackRecords(records, () =>
              gate.send(() =>
                provider.delete(logicalId, physicalId, resourceType, properties, asking)
              )
            );
          }
        );
        if (result === undefined || (result.outcome === 'deleted' && !result.handedOver)) {
          noteDeleted(resourceType, [deleted.properties, properties], dependencies);
        }
        across?.warnOfOtherDocuments();
        return result;
      }
      return gate.send(() => Promise.resolve(leaveTo(holder)));
    },
  };
}

/** Such an update removes no record set, so it need not read the other stacks. */
function keepsRecordNames(
  resourceType: string,
  desired: Record<string, unknown>,
  previous: Record<string, unknown>
): boolean {
  if (!ID_NOT_WHOLE_TYPES.has(resourceType)) return false;
  const names = (bag: Record<string, unknown>): string[] => {
    const members = Array.isArray(bag['RecordSets']) ? (bag['RecordSets'] as unknown[]) : [bag];
    return members.map((member) => {
      const { Name, Type, SetIdentifier } = (member ?? {}) as Record<string, unknown>;
      return JSON.stringify([Name, Type, SetIdentifier]);
    });
  };
  const kept = new Set(names(desired));
  return names(previous).every((name) => kept.has(name));
}

async function updateLeavingInlinePolicies(
  send: ResourceProvider['update'],
  args: Parameters<ResourceProvider['update']>
): Promise<ResourceUpdateResult> {
  const [logicalId, physicalId, resourceType, desired, previous, context] = args;
  const records = await treeRecordsFor('AWS::IAM::Policy', 'sdk');
  throwIfDeadlineExpired();
  const across = claimedAcrossStacks(
    records,
    { logicalId, resourceType, properties: previous },
    context?.inlinePolicyClaimed
  );
  if (across === undefined) return send(...args);
  const result = await send(logicalId, physicalId, resourceType, desired, previous, {
    ...context,
    inlinePolicyClaimed: across.claimed,
  });
  across.warnOfOtherDocuments();
  return result;
}

/** An `update()` that removes the old object leaves it to a record of another stack of the tree. */
export function updateLeavingSharedIds(
  provider: ResourceProvider
): Pick<ResourceProvider, 'update'> {
  const send: ResourceProvider['update'] = provider.update.bind(provider);
  const route: ResourceProvider['update'] = async (...args) => {
    const resourceType = args[2];
    if (updateDropsInlinePolicy(resourceType, args[3], args[4])) {
      return updateLeavingInlinePolicies(send, args);
    }
    if (
      !REPLACED_IN_UPDATE_TYPES.has(resourceType) ||
      (getStackRecords()?.replaying !== true && keepsRecordNames(resourceType, args[3], args[4]))
    ) {
      return send(...args);
    }
    const records = await treeRecordsFor(resourceType, 'sdk');
    throwIfDeadlineExpired();
    return withStackRecords(records, () => send(...args));
  };
  const update: ResourceProvider['update'] = async (...args) => {
    // Read before the update: its result replaces the record.
    const dependencies = recordedDependencies(args[0], args[1]);
    const result = await route(...args);
    if (result?.oldRetained !== true) noteUpdated(args[2], args[4], args[3], dependencies);
    return result;
  };
  return { update };
}
