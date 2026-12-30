import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { displayAwsMessage } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import { canonicalizeIpv4Cidr } from '../../../utils/ipv4-cidr.js';
import { recordValueOrNotShown, showRecordValue } from './render.js';
import { type CompositeIdSplitter } from './composite-id-splitters.js';

export const EIP_ALLOCATION_ID_PREFIX = 'eipalloc-';

export const EIP_PUBLIC_IP_PATTERN = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export const VPC_CIDR_ASSOCIATION_ID_PREFIX = 'vpc-cidr-assoc-';

export const APPCONFIG_ID_PATTERN = /^[a-z0-9]{4,7}$/;

/** Captures the cluster name, which only the long ARN format carries. */
export const ECS_SERVICE_ARN_PATTERN = /^arn:[^:]+:ecs:[^:]*:\d*:service\/(?:([^/]+)\/)?[^/]+$/;

export const EMR_CLUSTER_ID_PATTERN = /^j-[0-9A-Z]+$/;

/** The class must not admit `-`, so `vpc-cidr-assoc-…` ids do not match. */
export const VPC_ID_PATTERN = /^vpc-[0-9a-z]+$/;

const GATEWAY_ATTACHMENT_TYPE_IGW = 'IGW';
const GATEWAY_ATTACHMENT_TYPE_VGW = 'VGW';

/** CFn accepts only IGW / VGW; the other spellings are input aliases. Look up with Object.hasOwn. */
const GATEWAY_ATTACHMENT_TYPE_ALIASES: Record<string, string> = {
  [GATEWAY_ATTACHMENT_TYPE_IGW]: GATEWAY_ATTACHMENT_TYPE_IGW,
  [GATEWAY_ATTACHMENT_TYPE_VGW]: GATEWAY_ATTACHMENT_TYPE_VGW,
  InternetGateway: GATEWAY_ATTACHMENT_TYPE_IGW,
  VPN: GATEWAY_ATTACHMENT_TYPE_VGW,
};

export function resolveGatewayAttachmentType(
  firstSegment: string,
  properties: Record<string, unknown>
): string {
  if (Object.hasOwn(GATEWAY_ATTACHMENT_TYPE_ALIASES, firstSegment)) {
    return GATEWAY_ATTACHMENT_TYPE_ALIASES[firstSegment]!;
  }
  if (typeof properties['InternetGatewayId'] === 'string' && properties['InternetGatewayId']) {
    return GATEWAY_ATTACHMENT_TYPE_IGW;
  }
  if (typeof properties['VpnGatewayId'] === 'string' && properties['VpnGatewayId']) {
    return GATEWAY_ATTACHMENT_TYPE_VGW;
  }
  if (firstSegment.startsWith('igw-')) {
    return GATEWAY_ATTACHMENT_TYPE_IGW;
  }
  if (firstSegment.startsWith('vgw-')) {
    return GATEWAY_ATTACHMENT_TYPE_VGW;
  }
  throw new Error(
    `cannot determine AttachmentType for AWS::EC2::VPCGatewayAttachment: cdkd state's ` +
      `properties carry neither 'InternetGatewayId' nor 'VpnGatewayId', and the physical id ` +
      `segment ${showRecordValue(firstSegment)} is not a recognized gateway id. State entry may be corrupt ` +
      `or written by an older cdkd binary; re-deploy the resource to refresh state.`
  );
}

/** Order must match `narrowRouteDestinations` in ec2-provider.ts. */
const ROUTE_DESTINATION_KEYS = [
  'DestinationCidrBlock',
  'DestinationIpv6CidrBlock',
  'DestinationPrefixListId',
] as const;

/**
 * A stale destination can name another live route, which IMPORT adopts and phase 2 then replaces
 * (deletes).
 */
export function resolveRouteDestination(
  segment: string,
  properties: Record<string, unknown>
): string {
  // EC2 clears CIDR host bits, but SDK-written state can hold the uncanonicalized value.
  const identifier = canonicalizeIpv4Cidr(segment) ?? segment;

  const declared = ROUTE_DESTINATION_KEYS.filter(
    (key) => typeof properties[key] === 'string' && properties[key] !== ''
  );
  if (declared.length === 0) return identifier;

  const declaredValues = declared.map((key) => String(properties[key]));
  if (declaredValues.some((value) => (canonicalizeIpv4Cidr(value) ?? value) === identifier)) {
    return identifier;
  }

  const recorded = declared
    .map((key) => `${key}=${recordValueOrNotShown(properties[key])}`)
    .join(', ');
  const shared =
    `AWS::EC2::Route: cdkd state's recorded properties declare ${recorded}, but the physical ` +
    `id's destination segment is ${recordValueOrNotShown(segment)}. CloudFormation identifies the route by the ` +
    `destination, so IMPORT would adopt whatever route currently sits at ${recordValueOrNotShown(identifier)} — and ` +
    `if that is a DIFFERENT route than the template declares, phase 2 would then REPLACE ` +
    `(delete) it. The state entry is stale; re-deploy the resource to refresh it`;

  if (declaredValues.every((value) => routeDestinationNormalizationIsModelled(value))) {
    throw new Error(`${shared}.`);
  }

  getLogger().warn(
    displayAwsMessage(
      `${shared}, or pass the resource through ${proseQuoted(cdkdRemedy('cdkd import', '--resource'))} with the correct id. ` +
        `Continuing with the physical id because at least one recorded destination is an IPv6 ` +
        `CIDR, whose AWS-side canonicalization cdkd does not model — so the difference may be ` +
        `benign.`
    )
  );
  return identifier;
}

const ROUTE_PREFIX_LIST_ID_PATTERN = /^pl-[0-9a-f]+$/;

function routeDestinationNormalizationIsModelled(value: string): boolean {
  return canonicalizeIpv4Cidr(value) !== undefined || ROUTE_PREFIX_LIST_ID_PATTERN.test(value);
}

export function restApiChildSplitter(options: {
  resourceType: string;
  childField: string;
  childFirstInCompositeId: boolean;
  narrowOverlayToRestApiId: boolean;
}): CompositeIdSplitter {
  const { resourceType, childField, childFirstInCompositeId, narrowOverlayToRestApiId } = options;
  const compositeShape = childFirstInCompositeId
    ? `<${childField}>|<restApiId>`
    : `<restApiId>|<${childField}>`;

  return (physicalId, properties) => {
    if (!physicalId.trim()) {
      throw new Error(`empty physical id for ${resourceType} (expected a ${childField})`);
    }
    const parts = physicalId.split('|');
    if (parts.length > 2) {
      throw new Error(
        `expected a bare ${childField} or '${compositeShape}', got ${parts.length} parts: ` +
          `${showRecordValue(displayPhysicalId(resourceType, physicalId))}`
      );
    }

    let restApiId: string;
    let childValue: string;
    if (parts.length === 2) {
      const [a, b] = parts as [string, string];
      if (!a || !b) {
        throw new Error(
          `empty part in '${compositeShape}': ${showRecordValue(displayPhysicalId(resourceType, physicalId))}`
        );
      }
      [restApiId, childValue] = childFirstInCompositeId ? [b, a] : [a, b];
    } else {
      restApiId = readStringProperty(properties, 'RestApiId', resourceType);
      childValue = physicalId;
    }

    const resourceIdentifier = { RestApiId: restApiId, [childField]: childValue };
    return narrowOverlayToRestApiId
      ? { resourceIdentifier, propertiesOverlay: { RestApiId: restApiId } }
      : { resourceIdentifier };
  };
}

export const COGNITO_USER_POOL_ID_PATTERN = /^[a-z]+(?:-[a-z]+)+-\d+_[0-9a-zA-Z]+$/;

export const COGNITO_CLIENT_ID_PATTERN = /^[\w+]+$/;

export const COGNITO_DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;

export const APIGWV2_GENERATED_ID_PATTERN = /^[a-z0-9]+$/;

export function parentChildSplitter(options: {
  resourceType: string;
  parentField: string;
  childField: string;
  parentPattern: RegExp;
  childPattern: RegExp;
  childFirstInCompositeId: boolean;
  parentAndChildShapesOverlap: boolean;
  narrowOverlayToParent: boolean;
}): CompositeIdSplitter {
  const { resourceType, parentField, childField } = options;
  const compositeShape = options.childFirstInCompositeId
    ? `<${childField}>|<${parentField}>`
    : `<${parentField}>|<${childField}>`;
  return (physicalId, properties) => {
    const shown = (): string => showRecordValue(displayPhysicalId(resourceType, physicalId));
    if (!physicalId.trim()) {
      throw new Error(`empty physical id for ${resourceType} (expected a ${childField})`);
    }
    const parts = physicalId.split('|');
    if (parts.length > 2) {
      throw new Error(
        `expected a bare ${childField} or '${compositeShape}', got ${parts.length} parts: ${shown()}`
      );
    }
    let parent: string;
    let child: string;
    const recorded = properties[parentField];
    if (parts.length === 2) {
      const [a, b] = parts as [string, string];
      [parent, child] = options.childFirstInCompositeId ? [b, a] : [a, b];
      const mustMatch = typeof recorded === 'string' || options.parentAndChildShapesOverlap;
      if (mustMatch && recorded !== parent) {
        throw new Error(
          `${shown()} does not carry the recorded ${parentField} ` +
            `${typeof recorded === 'string' ? showRecordValue(recorded) : '(none recorded)'} ` +
            `as its ${parentField} segment: the segments may be reversed, or the record is ` +
            'stale; re-deploy the resource to refresh state'
        );
      }
    } else {
      parent = readStringProperty(properties, parentField, resourceType);
      child = physicalId;
    }
    if (
      !options.parentPattern.test(parent) ||
      !options.childPattern.test(child) ||
      parent === child
    ) {
      throw new Error(
        `${shown()} is not a ${parentField} and a ${childField}: CloudFormation identifies ` +
          `${resourceType} by [${parentField}, ${childField}], and the values cdkd recorded do ` +
          'not have those shapes (the segments may be reversed). State entry may be corrupt; ' +
          're-deploy the resource to refresh state'
      );
    }
    const resourceIdentifier = { [parentField]: parent, [childField]: child };
    return options.narrowOverlayToParent
      ? { resourceIdentifier, propertiesOverlay: { [parentField]: parent } }
      : { resourceIdentifier };
  };
}

export function readStringProperty(
  properties: Record<string, unknown>,
  key: string,
  resourceType: string
): string {
  const v = properties[key];
  if (typeof v !== 'string' || !v) {
    throw new Error(
      `cdkd state's properties for ${resourceType} is missing '${key}' (the parent identifier ` +
        `required to build the CFn ResourceIdentifier map). State entry may be corrupt or written ` +
        `by an older cdkd binary; re-deploy the resource to refresh state.`
    );
  }
  return v;
}
