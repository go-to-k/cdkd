import { fsxRouteContext, routeIds, routeKey } from '../../provisioning/fsx-route-tables.js';
import type { UpdateContext } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { secretPropertiesOf } from '../secret-redaction/recorded-secrecy.js';

/**
 * What the restored record's snapshot tells the update that reverts to it. Only a Cloud Control
 * record's snapshot proves what the Cloud Control read returns, so only it lets that update leave
 * out an unchanged key holding no write-only member, as the deploy does (go-to-k/cdkd#9288).
 */
export function restoredObservedContext(
  restored: Pick<
    ResourceState,
    | 'provisionedBy'
    | 'properties'
    | 'observedProperties'
    | 'ccReadModelOmittedKeys'
    | 'retainedFsxRouteTableIds'
    | 'awsReadRecordedKeys'
    | 'noEchoLeaves'
  > &
    Partial<Pick<ResourceState, 'resourceType' | 'physicalId'>>,
  current?: ResourceState,
  operation?: {
    fsxRouteAdoption?: true | undefined;
    attemptedProperties?: Record<string, unknown> | undefined;
    acceptedWrite?: true | undefined;
  }
): Pick<
  UpdateContext,
  | 'fsxRoutes'
  | 'restoredObservedProperties'
  | 'recordSecretProperties'
  | 'observedBeforeUpdate'
  | 'readModelOmittedKeys'
> {
  const { observedProperties } = restored;
  const routes =
    restored.resourceType === 'AWS::FSx::FileSystem' && restored.provisionedBy !== 'cc-api'
      ? fsxRouteContext(restored)
      : undefined;
  const sameFileSystem =
    routes &&
    current &&
    current.resourceType === restored.resourceType &&
    current.physicalId === restored.physicalId &&
    current.provisionedBy !== 'cc-api' &&
    routeKey(current.properties) === routeKey(restored.properties);
  if (sameFileSystem && operation?.fsxRouteAdoption === true) {
    routes.undoAdoption = operation.acceptedWrite ? 'pending' : 'settled';
  } else if (sameFileSystem) {
    const key = routeKey(current.properties)!;
    const config = current.properties[key] as Record<string, unknown>;
    const active = fsxRouteContext(current);
    const undoing = active?.managed;
    // The forward snapshot, not the journal, records later drift acceptance.
    delete routes.acceptedAbsent;
    if (active?.acceptedAbsent) routes.acceptedAbsent = active.acceptedAbsent;
    const attempts: string[][] = undoing ? [[...undoing]] : [];
    if (!undoing && (typeof config !== 'object' || Object.hasOwn(config, 'RouteTableIds')))
      routes.unverified = true;
    const attempted = operation?.attemptedProperties?.[key] as Record<string, unknown> | undefined;
    if (attempted && Object.hasOwn(attempted, 'RouteTableIds')) {
      const ids = routeIds(attempted['RouteTableIds']);
      const prior = routes.managed;
      if (!ids || !prior || prior.length !== ids.length || ids.some((id) => !prior.includes(id)))
        routes.failedDeclaration = operation?.acceptedWrite ? 'accepted' : 'unconfirmed';
    }
    if (operation?.acceptedWrite && attempted && routes.failedDeclaration) {
      const ids = routeIds(attempted['RouteTableIds']);
      if (ids) attempts.push(ids);
      else routes.unverified = true;
    }
    routes.attempts = attempts;
  }
  return {
    ...(routes && { fsxRoutes: routes }),
    restoredObservedProperties: observedProperties,
    recordSecretProperties: secretPropertiesOf(restored.properties),
    ...(restored.provisionedBy === 'cc-api' &&
      observedProperties !== undefined && {
        observedBeforeUpdate: observedProperties,
        ...(restored.ccReadModelOmittedKeys !== undefined && {
          readModelOmittedKeys: restored.ccReadModelOmittedKeys,
        }),
      }),
  };
}
