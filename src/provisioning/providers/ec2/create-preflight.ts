import type { CreateContext, RefuseCreateAfterReadsContext } from '../../../types/resource.js';
import type { Logger } from '../../../types/config.js';
import type { EC2Provider } from '../ec2-provider.js';

/**
 * The refusal sink `create()` hands `createRoute` / `createSecurityGroupIngress`:
 * a reverse-replacement rollback creates from a STATE record, so the refusal
 * downgrades to a warning there exactly as it does on the update path.
 */
export function stateReplayRefusalSink(
  logger: Logger,
  context: CreateContext | undefined
): ((message: string) => void) | undefined {
  return context?.replayingState === true ? (message) => logger.warn(message) : undefined;
}

/**
 * `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627).
 *
 * Dispatches to the same per-type pre-flight each `create*` runs first, with
 * the arguments `create()` passes it. A type with no pre-call refusal does
 * nothing.
 */
export function refuseCreate(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::EC2::VPC':
      this.createVpcPreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::EC2::Subnet':
      this.createSubnetPreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::EC2::InternetGateway':
      this.createInternetGatewayPreflight(logicalId, resourceType, properties);
      return;
    case 'AWS::EC2::EIP':
      this.createEipPreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::EC2::VPCGatewayAttachment':
      this.createVpcGatewayAttachmentPreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::EC2::NatGateway':
      this.createNatGatewayPreflight(logicalId, resourceType, properties);
      return;
    case 'AWS::EC2::RouteTable':
      this.createRouteTablePreflight(logicalId, resourceType, properties);
      return;
    case 'AWS::EC2::Route':
      this.createRoutePreflight(
        logicalId,
        resourceType,
        properties,
        stateReplayRefusalSink(this.logger, context),
        context?.maskSecrets
      );
      return;
    case 'AWS::EC2::SubnetRouteTableAssociation':
      this.createSubnetRouteTableAssociationPreflight(logicalId, resourceType, properties);
      return;
    case 'AWS::EC2::SecurityGroup':
      this.createSecurityGroupPreflight(logicalId, resourceType, properties);
      return;
    case 'AWS::EC2::SecurityGroupIngress':
      this.createSecurityGroupIngressPreflight(
        logicalId,
        resourceType,
        properties,
        stateReplayRefusalSink(this.logger, context),
        context?.maskSecrets
      );
      return;
    case 'AWS::EC2::Instance':
      this.createInstancePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::EC2::NetworkAcl':
      this.createNetworkAclPreflight(logicalId, resourceType, properties);
      return;
    case 'AWS::EC2::NetworkAclEntry':
      this.createNetworkAclEntryPreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::EC2::SubnetNetworkAclAssociation':
      this.createSubnetNetworkAclAssociationPreflight(logicalId, resourceType, properties);
      return;
    default:
      return;
  }
}

/**
 * `create()`'s read-then-refuse checks, awaited before a destroy-then-create
 * replacement's delete (go-to-k/cdkd#7632, go-to-k/cdkd#7656): reads only. A
 * type whose create refuses nothing after a read does nothing.
 */
export async function refuseCreateAfterReads(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: RefuseCreateAfterReadsContext
): Promise<void> {
  if (resourceType !== 'AWS::EC2::SubnetNetworkAclAssociation') return;
  await this.refuseSubnetNetworkAclAssociationAfterReads(
    logicalId,
    resourceType,
    properties,
    context
  );
}

export const createPreflightMethods = { refuseCreate, refuseCreateAfterReads };
