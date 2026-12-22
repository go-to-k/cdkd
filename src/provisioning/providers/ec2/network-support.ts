import { type CompositeIdFormat } from '../../composite-id.js';

export const EC2_VPC_GATEWAY_ATTACHMENT_ID_FORMAT: CompositeIdFormat = {
  label: 'VPCGatewayAttachment',
  // gatewayId is the real igw-/vgw- id (delete and read branch on the prefix); Cloud Control
  // records hold `IGW` / `VGW`.
  segments: ['gatewayId', 'vpcId'],
};

export const VPN_GATEWAY_ATTACHMENT_WAIT_MS = 10 * 60 * 1000;

/**
 * Record on create, update and import: an in-place update's attribute map replaces the recorded
 * one.
 */
export function vpcGatewayAttachmentAttributes(kind: 'igw' | 'vgw'): Record<string, unknown> {
  return { AttachmentType: kind === 'igw' ? 'IGW' : 'VGW' };
}

export const VPN_DETACH_IN_PROGRESS_ERRORS: ReadonlySet<string> = new Set(['IncorrectState']);

export const EC2_ROUTE_ID_FORMAT: CompositeIdFormat = {
  label: 'Route',
  segments: ['routeTableId', 'destination'],
};

export const EC2_SG_INGRESS_ID_FORMAT: CompositeIdFormat = {
  label: 'SecurityGroupIngress',
  segments: ['groupId', 'ipProtocol', 'fromPort', 'toPort'],
};

export const EC2_NETWORK_ACL_ENTRY_ID_FORMAT: CompositeIdFormat = {
  label: 'NetworkAclEntry',
  segments: ['networkAclId', 'ruleNumber', 'egress'],
};

/** Order must match createRoute's `||` chain over the destination keys. */
const ROUTE_DESTINATION_KEYS = [
  'DestinationCidrBlock',
  'DestinationIpv6CidrBlock',
  'DestinationPrefixListId',
] as const;

/**
 * Must pick the same key as createRoute's `||` chain (truthiness, so YAML `0` is skipped); never
 * mutate the input.
 */
export function narrowRouteDestinations(properties: Record<string, unknown>): {
  declared: string[];
  narrowed: Record<string, unknown>;
} {
  const declared = ROUTE_DESTINATION_KEYS.filter((key) => Boolean(properties[key]));
  const narrowed = { ...properties };
  for (const losingKey of declared.slice(1)) delete narrowed[losingKey];
  return { declared, narrowed };
}

export function routeTargetParams(properties: Record<string, unknown>) {
  return {
    CarrierGatewayId: (properties['CarrierGatewayId'] as string) ?? undefined,
    CoreNetworkArn: (properties['CoreNetworkArn'] as string) ?? undefined,
    GatewayId: (properties['GatewayId'] as string) ?? undefined,
    LocalGatewayId: (properties['LocalGatewayId'] as string) ?? undefined,
    NatGatewayId: (properties['NatGatewayId'] as string) ?? undefined,
    EgressOnlyInternetGatewayId: (properties['EgressOnlyInternetGatewayId'] as string) ?? undefined,
    InstanceId: (properties['InstanceId'] as string) ?? undefined,
    NetworkInterfaceId: (properties['NetworkInterfaceId'] as string) ?? undefined,
    OdbNetworkArn: (properties['OdbNetworkArn'] as string) ?? undefined,
    TransitGatewayId: (properties['TransitGatewayId'] as string) ?? undefined,
    VpcEndpointId: (properties['VpcEndpointId'] as string) ?? undefined,
    VpcPeeringConnectionId: (properties['VpcPeeringConnectionId'] as string) ?? undefined,
  };
}

/**
 * A drift --revert bag can hold both the restored and the live route target, but ReplaceRoute
 * accepts exactly one.
 */
export function narrowRevertRouteTargets(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Record<string, unknown> {
  const declared = Object.keys(routeTargetParams(properties)).filter((key) =>
    Boolean(properties[key])
  );
  if (declared.length < 2) return properties;
  const restored = declared.filter((key) => properties[key] !== previousProperties[key]);
  if (restored.length !== 1) return properties;
  const narrowed = { ...properties };
  for (const key of declared) if (key !== restored[0]) delete narrowed[key];
  return narrowed;
}

export function networkAclEntryRuleParams(
  properties: Record<string, unknown>,
  preferLegacyIcmp = false
) {
  const portRange = properties['PortRange'] as Record<string, unknown> | undefined;
  // CFn says `Icmp`, the API `IcmpTypeCode`; old state files carry the latter.
  const icmpTypeCode = (
    preferLegacyIcmp
      ? properties['IcmpTypeCode']
      : (properties['Icmp'] ?? properties['IcmpTypeCode'])
  ) as Record<string, unknown> | undefined;
  return {
    Protocol: String(properties['Protocol']),
    RuleAction: properties['RuleAction'] as 'allow' | 'deny',
    CidrBlock: properties['CidrBlock'] as string | undefined,
    Ipv6CidrBlock: properties['Ipv6CidrBlock'] as string | undefined,
    PortRange: portRange
      ? { From: portRange['From'] as number, To: portRange['To'] as number }
      : undefined,
    IcmpTypeCode: icmpTypeCode
      ? { Code: icmpTypeCode['Code'] as number, Type: icmpTypeCode['Type'] as number }
      : undefined,
  };
}

export function routeMultipleDestinationsMessage(logicalId: string, declared: string[]): string {
  return (
    `Route ${logicalId} declares more than one destination (${declared.join(', ')}). ` +
    'CloudFormation and EC2 accept exactly one of ' +
    'DestinationCidrBlock/DestinationIpv6CidrBlock/DestinationPrefixListId; ' +
    'remove the extra keys from the template.'
  );
}
