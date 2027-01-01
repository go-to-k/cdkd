import {
  CreateRouteTableCommand,
  DeleteRouteTableCommand,
  CreateRouteCommand,
  DeleteRouteCommand,
  ReplaceRouteCommand,
  AssociateRouteTableCommand,
  DescribeRouteTablesCommand,
  DisassociateRouteTableCommand,
} from '@aws-sdk/client-ec2';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { compositeIdFormatMessage, packCompositeId } from '../../composite-id.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { acquireIdempotencyToken } from '../idempotency-token.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  EC2_ROUTE_ID_FORMAT,
  narrowRevertRouteTargets,
  narrowRouteDestinations,
  routeMultipleDestinationsMessage,
  routeTargetParams,
} from './network-support.js';
import { isGoneAnswer } from './gone-answer.js';
import type { EC2Provider } from '../ec2-provider.js';
import { findResourceRoute, sameCidrSpelling } from './cidr-spelling.js';
import { notePossiblyLandedOn, refuseExistingOutsideStack } from '../../foreign-create-holder.js';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import { survivingHolderOfPhysicalId } from '../../surviving-holders.js';
import { isDriftRevert, revertReplacementRefusal } from '../../revert-no-replace.js';
import { answeredOnFirstAttempt, deleteOldFirst } from '../../old-delete-first.js';
import { CFN_UPDATES_IN_PLACE, RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { isEc2NotFoundCode } from './common.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * table.
 */
export function createRouteTablePreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags>; vpcId: string } {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const vpcId = properties['VpcId'] as string;
  if (!vpcId) {
    throw new ProvisioningError(
      `VpcId is required for RouteTable ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { desiredTags, vpcId };
}

export async function createRouteTable(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating RouteTable ${logicalId}`);
  const { desiredTags, vpcId } = this.createRouteTablePreflight(
    logicalId,
    resourceType,
    properties
  );

  const routeTableToken = acquireIdempotencyToken({
    scope: 'CreateRouteTable',
    logicalId,
  });

  try {
    const { response, tagsApplied } = await this.sendTaggedCreate(
      logicalId,
      'route-table',
      desiredTags,
      (TagSpecifications) =>
        this.ec2Client.send(
          new CreateRouteTableCommand({
            VpcId: vpcId,
            ClientToken: routeTableToken.value,
            ...(TagSpecifications && { TagSpecifications }),
          })
        )
    );

    const routeTableId = response.RouteTable!.RouteTableId!;

    if (!tagsApplied)
      await this.applyTags(
        routeTableId,
        desiredTags,
        logicalId,
        maskerOrIdentity(context?.maskSecrets)
      );

    this.logger.debug(`Successfully created RouteTable ${logicalId}: ${routeTableId}`);

    routeTableToken.release();
    return {
      physicalId: routeTableId,
      attributes: {
        RouteTableId: routeTableId,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create RouteTable ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function deleteRouteTable(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting RouteTable ${logicalId}: ${physicalId}`);

  try {
    await this.ec2Client.send(new DeleteRouteTableCommand({ RouteTableId: physicalId }));
    this.logger.debug(`Successfully deleted RouteTable ${logicalId}`);
  } catch (error) {
    if (isGoneAnswer(error, resourceType, physicalId)) {
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`RouteTable ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete RouteTable ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * route.
 */
export function createRoutePreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  onMultipleDestinations?: (message: string) => void,
  maskSecrets?: MaskerFn
): {
  routeTableId: string;
  destinationCidrBlock: string | undefined;
  destinationIpv6CidrBlock: string | undefined;
  destinationPrefixListId: string | undefined;
  physicalId: string;
  effectiveProperties: Record<string, unknown> | undefined;
} {
  const routeTableId = properties['RouteTableId'] as string;
  const destinationCidrBlock = properties['DestinationCidrBlock'] as string | undefined;
  const destinationIpv6CidrBlock = properties['DestinationIpv6CidrBlock'] as string | undefined;
  const destinationPrefixListId = properties['DestinationPrefixListId'] as string | undefined;
  // The destination is the physicalId's second segment; its form is told by shape (':' = IPv6,
  // 'pl-' = prefix list).
  const destination = destinationCidrBlock || destinationIpv6CidrBlock || destinationPrefixListId;

  if (!routeTableId || !destination) {
    throw new ProvisioningError(
      `RouteTableId and one of DestinationCidrBlock/DestinationIpv6CidrBlock/DestinationPrefixListId are required for Route ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  // Count destinations by the same truthiness as the `||` chain (a numeric 0 can arrive);
  // state-borne paths only warn, or the route is unrestorable.
  const { declared: declaredDestinations, narrowed: narrowedProperties } =
    narrowRouteDestinations(properties);

  let effectiveProperties: Record<string, unknown> | undefined;

  if (declaredDestinations.length > 1) {
    const message = routeMultipleDestinationsMessage(logicalId, declaredDestinations);
    if (onMultipleDestinations) {
      const usedKey = declaredDestinations[0]!;
      // Record the bag actually sent, or the ignored destination keys become permanent drift.
      effectiveProperties = narrowedProperties;
      onMultipleDestinations(`${message} Continuing with ${usedKey} and ignoring the rest.`);
    } else {
      throw new ProvisioningError(message, resourceType, logicalId);
    }
  }

  // Refuse `|` before CreateRoute; on update the route is already deleted, so the callback warns
  // instead.
  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'routeTableId', value: routeTableId },
      { name: 'destination', value: destination },
    ],
    { maskSecrets, ...(onMultipleDestinations && { onRefusal: onMultipleDestinations }) }
  );
  return {
    routeTableId,
    destinationCidrBlock,
    destinationIpv6CidrBlock,
    destinationPrefixListId,
    physicalId,
    effectiveProperties,
  };
}

/** AWS answers an identical CreateRoute with success, whoever made the route. */
export async function refuseForeignRoute(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context: Pick<CreateContext, 'replayingState' | 'maskSecrets'> | undefined
): Promise<void> {
  const routeTableId = properties['RouteTableId'];
  const { declared } = narrowRouteDestinations(properties);
  // The create's own pre-flight answers for any other count, and for a separator in the id.
  const destination = declared.length === 1 ? properties[declared[0]!] : undefined;
  if (typeof routeTableId !== 'string' || typeof destination !== 'string') return;
  if (routeTableId.includes('|') || destination.includes('|')) return;
  const view = getStackRecords();
  // Nothing outside this deploy can have put a route in a table it has just made.
  for (const [id, record] of view?.live() ?? []) {
    if (record.physicalId === routeTableId && view?.writtenFreshThisRun?.(id) === true) return;
  }
  const physicalId = `${routeTableId}|${destination}`;
  await refuseExistingOutsideStack({
    logger: this.logger,
    logicalId,
    resourceType,
    physicalId,
    what: `a route to ${destination} in route table ${routeTableId}`,
    readAction: 'ec2:DescribeRouteTables',
    replayingState: context?.replayingState === true,
    maskSecrets: context?.maskSecrets,
    namesIt: (id) => routeIdNames(id, routeTableId, destination),
    find: async () => {
      const response = await this.ec2Client.send(
        new DescribeRouteTablesCommand({ RouteTableIds: [routeTableId] })
      );
      return findResourceRoute(response.RouteTables?.[0]?.Routes, destination) && physicalId;
    },
  });
}

export async function createRoute(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  onMultipleDestinations?: (message: string) => void,
  maskSecrets?: MaskerFn
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating Route ${logicalId}`);

  const {
    routeTableId,
    destinationCidrBlock,
    destinationIpv6CidrBlock,
    destinationPrefixListId,
    physicalId,
    effectiveProperties,
  } = this.createRoutePreflight(
    logicalId,
    resourceType,
    properties,
    onMultipleDestinations,
    maskSecrets
  );

  try {
    await this.ec2Client.send(
      new CreateRouteCommand({
        RouteTableId: routeTableId,
        ...(destinationCidrBlock
          ? { DestinationCidrBlock: destinationCidrBlock }
          : destinationIpv6CidrBlock
            ? { DestinationIpv6CidrBlock: destinationIpv6CidrBlock }
            : { DestinationPrefixListId: destinationPrefixListId }),
        ...routeTargetParams(properties),
      })
    );

    this.logger.debug(`Successfully created Route ${logicalId}: ${physicalId}`);

    return {
      physicalId,
      attributes: {},
      ...(effectiveProperties && { effectiveProperties }),
    };
  } catch (error) {
    notePossiblyLandedOn(error, logicalId);
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create Route ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function updateRoute(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  if (context?.desiredFromAwsReadback === true) {
    properties = narrowRevertRouteTargets(properties, previousProperties);
  }
  this.logger.debug(`Updating Route ${logicalId}: ${physicalId}`);
  const maskSecrets: MaskerFn | undefined = context?.maskSecrets;

  if (JSON.stringify(properties) === JSON.stringify(previousProperties)) {
    return { physicalId, wasReplaced: false };
  }

  // Refuse extra destinations before any AWS call; replay and drift revert only warn, as their bag
  // has no template-side fix.
  if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
    const { declared } = narrowRouteDestinations(properties);
    if (declared.length > 1) {
      throw new ProvisioningError(
        `${routeMultipleDestinationsMessage(logicalId, declared)} The route was not changed.`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  // Target-only change: use atomic ReplaceRoute; delete + create leaves the table without the
  // route.
  const { declared: declaredDestinations, narrowed: narrowedProperties } =
    narrowRouteDestinations(properties);
  const usedDestinationKey = declaredDestinations[0];
  const routeTableId = properties['RouteTableId'];
  const destination = usedDestinationKey === undefined ? undefined : properties[usedDestinationKey];
  if (
    usedDestinationKey !== undefined &&
    typeof routeTableId === 'string' &&
    typeof destination === 'string' &&
    routeIdNames(physicalId, routeTableId, destination)
  ) {
    let effectiveProperties: Record<string, unknown> | undefined;
    if (declaredDestinations.length > 1) {
      effectiveProperties = narrowedProperties;
      this.logger.warn(
        safeMsg`${routeMultipleDestinationsMessage(logicalId, declaredDestinations)} Continuing with ${usedDestinationKey} and ignoring the rest.`
      );
    }
    try {
      await this.ec2Client.send(
        new ReplaceRouteCommand({
          RouteTableId: routeTableId,
          [usedDestinationKey]: destination,
          ...routeTargetParams(properties),
        })
      );
      this.logger.debug(safeMsg`Successfully replaced the target of Route ${logicalId}`);
      return {
        physicalId,
        wasReplaced: false,
        ...(effectiveProperties && { effectiveProperties }),
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update Route ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  if (isDriftRevert(context)) {
    throw revertReplacementRefusal(
      resourceType,
      logicalId,
      'its route table or destination differs from the route its physical id names'
    );
  }
  // CloudFormation replaces a route only when a create-only key changed; then Retain keeps the
  // old one, in another table or destination. AWS refuses a create where a route already is.
  const retain = context?.retainOldOnReplace === true;
  const keepOld =
    retain && ROUTE_CREATE_ONLY_KEYS.some((key) => previousProperties[key] !== properties[key]);
  await this.refuseForeignRoute(logicalId, resourceType, properties, context);
  if (!retain) await context?.beforeReplace?.('delete-first');
  else if (!keepOld) await context?.beforeReplace?.('delete-first', CFN_UPDATES_IN_PLACE);
  else await context?.beforeReplace?.('create-first');
  try {
    if (!keepOld && !survivingHolderOfPhysicalId(resourceType, logicalId, physicalId)) {
      await deleteOldFirst(context, (reporting) =>
        this.deleteRoute(logicalId, physicalId, resourceType, {
          ...reporting,
          ...(maskSecrets && { maskSecrets }),
        })
      );
    }
    const oldGone = keepOld && (await routeReadsGone(this, physicalId));
    const createResult = await this.createRoute(
      logicalId,
      resourceType,
      properties,
      // Without Retain the route is already deleted, so these guards must warn rather than throw.
      (message) => this.logger.warn(message),
      maskSecrets
    );
    return {
      physicalId: createResult.physicalId,
      wasReplaced: true,
      ...(oldGone && { nothingRetained: true as const }),
      ...(createResult.attributes && { attributes: createResult.attributes }),
      ...(createResult.effectiveProperties && {
        effectiveProperties: createResult.effectiveProperties,
      }),
    };
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Route ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteRoute(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting Route ${logicalId}: ${physicalId}`);

  const parts = physicalId.split('|');
  if (parts.length !== 2) {
    throw new ProvisioningError(
      compositeIdFormatMessage(EC2_ROUTE_ID_FORMAT, logicalId, physicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }

  const [routeTableId, destination] = parts;

  try {
    const destinationParam = destination?.includes(':')
      ? { DestinationIpv6CidrBlock: destination }
      : destination?.startsWith('pl-')
        ? { DestinationPrefixListId: destination }
        : { DestinationCidrBlock: destination };
    await this.ec2Client.send(
      new DeleteRouteCommand({
        RouteTableId: routeTableId,
        ...destinationParam,
      })
    );
    this.logger.debug(`Successfully deleted Route ${logicalId}`);
  } catch (error) {
    if (isGoneAnswer(error, resourceType, physicalId)) {
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Route ${physicalId} does not exist, skipping deletion`);
      if (answeredOnFirstAttempt(error)) context?.onNothingRemoved?.();
      else context?.onMayHaveRemoved?.();
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Route ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * association.
 */
export function createSubnetRouteTableAssociationPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { subnetId: string; routeTableId: string } {
  const subnetId = properties['SubnetId'] as string;
  const routeTableId = properties['RouteTableId'] as string;

  if (!subnetId || !routeTableId) {
    throw new ProvisioningError(
      `SubnetId and RouteTableId are required for SubnetRouteTableAssociation ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { subnetId, routeTableId };
}

export async function createSubnetRouteTableAssociation(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating SubnetRouteTableAssociation ${logicalId}`);

  const { subnetId, routeTableId } = this.createSubnetRouteTableAssociationPreflight(
    logicalId,
    resourceType,
    properties
  );

  try {
    const response = await this.ec2Client.send(
      new AssociateRouteTableCommand({
        SubnetId: subnetId,
        RouteTableId: routeTableId,
      })
    );

    const associationId = response.AssociationId!;
    this.logger.debug(
      `Successfully created SubnetRouteTableAssociation ${logicalId}: ${associationId}`
    );

    return {
      physicalId: associationId,
      attributes: {},
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create SubnetRouteTableAssociation ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export function updateSubnetRouteTableAssociation(
  this: EC2Provider,
  logicalId: string,
  physicalId: string
): Promise<ResourceUpdateResult> {
  void physicalId;
  return Promise.reject(
    new ResourceUpdateNotSupportedError(
      'AWS::EC2::SubnetRouteTableAssociation',
      logicalId,
      'destroy + redeploy the association. (SubnetId, RouteTableId) is immutable'
    )
  );
}

export async function deleteSubnetRouteTableAssociation(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting SubnetRouteTableAssociation ${logicalId}: ${physicalId}`);

  try {
    await this.ec2Client.send(new DisassociateRouteTableCommand({ AssociationId: physicalId }));
    this.logger.debug(`Successfully deleted SubnetRouteTableAssociation ${logicalId}`);
  } catch (error) {
    if (isGoneAnswer(error, resourceType, physicalId)) {
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(
        `SubnetRouteTableAssociation ${physicalId} does not exist, skipping deletion`
      );
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete SubnetRouteTableAssociation ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export const routeMethods = {
  createRouteTablePreflight,
  createRoutePreflight,
  createSubnetRouteTableAssociationPreflight,
  createRouteTable,
  deleteRouteTable,
  createRoute,
  refuseForeignRoute,
  updateRoute,
  deleteRoute,
  createSubnetRouteTableAssociation,
  updateSubnetRouteTableAssociation,
  deleteSubnetRouteTableAssociation,
};

/** EC2 acts on the stored route for any spelling of the same network. */
function routeIdNames(physicalId: string, routeTableId: string, destination: string): boolean {
  const [idTable, idDestination, ...rest] = physicalId.split('|');
  return (
    rest.length === 0 &&
    idTable === routeTableId &&
    idDestination !== undefined &&
    sameCidrSpelling(idDestination, destination)
  );
}

export const ROUTE_CREATE_ONLY_KEYS = [
  'RouteTableId',
  'DestinationCidrBlock',
  'DestinationIpv6CidrBlock',
  'DestinationPrefixListId',
] as const;

/** Only a conclusive not-found reads gone: any other answer keeps reporting the route retained. */
async function routeReadsGone(provider: EC2Provider, physicalId: string): Promise<boolean> {
  try {
    return (await provider.readRouteCurrentState(physicalId)) === RESOURCE_NOT_FOUND;
  } catch (error) {
    return isEc2NotFoundCode(error);
  }
}
