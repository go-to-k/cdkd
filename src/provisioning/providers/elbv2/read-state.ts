import type { ELBv2Provider } from '../elbv2-provider.js';
import {
  DescribeLoadBalancersCommand,
  DescribeLoadBalancerAttributesCommand,
  DescribeTargetGroupsCommand,
  DescribeTargetGroupAttributesCommand,
  DescribeTargetHealthCommand,
  DescribeCapacityReservationCommand,
  DescribeTagsCommand,
  DescribeListenersCommand,
  DescribeListenerAttributesCommand,
  type AvailabilityZone,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { inDeclaredOrder } from '../../declared-order.js';
import { withoutOidcClientSecret, withoutOidcSecretMembers } from './oidc-secret.js';
import { awsEndpointOverrideActive } from '../../../utils/aws-client-defaults.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type { ReadCurrentStateContext, ResourceNotFound } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isPermissionDenial } from '../../identity-read-denied.js';
import { noteUnreadKeys, unreadCause } from '../../unread-keys.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  type CfnTargetDescription,
  ATTRIBUTE_BAG_BY_TYPE,
  attributeEntryKey,
  isElbv2NotFoundName,
} from './shared.js';

export async function readCurrentState(
  this: ELBv2Provider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
      return this.readLoadBalancer(physicalId, properties, context);
    case 'AWS::ElasticLoadBalancingV2::TargetGroup':
      return this.readTargetGroup(physicalId);
    case 'AWS::ElasticLoadBalancingV2::Listener':
      return this.readListener(physicalId);
    default:
      return undefined;
  }
}

export async function readLoadBalancer(
  this: ELBv2Provider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let lb;
  try {
    const resp = await this.getClient().send(
      new DescribeLoadBalancersCommand({ LoadBalancerArns: [physicalId] })
    );
    lb = resp.LoadBalancers?.[0];
  } catch (err) {
    if (isElbv2NotFoundName(err)) return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err)) return undefined;
    throw err;
  }
  if (!lb) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (lb.LoadBalancerName !== undefined) result['Name'] = lb.LoadBalancerName;
  const subnets = (lb.AvailabilityZones ?? [])
    .map((az) => az.SubnetId)
    .filter((id): id is string => !!id);
  result['Subnets'] = subnets;
  if (properties?.['SubnetMappings'] != null) {
    result['SubnetMappings'] = readbackSubnetMappings(
      lb.AvailabilityZones ?? [],
      properties['SubnetMappings']
    );
  }
  result['SecurityGroups'] = lb.SecurityGroups ? [...lb.SecurityGroups] : [];
  if (lb.Scheme !== undefined) result['Scheme'] = lb.Scheme;
  if (lb.Type !== undefined) result['Type'] = lb.Type;
  if (lb.IpAddressType !== undefined) result['IpAddressType'] = lb.IpAddressType;
  if (lb.EnablePrefixForIpv6SourceNat !== undefined) {
    result['EnablePrefixForIpv6SourceNat'] = lb.EnablePrefixForIpv6SourceNat;
  }
  if (lb.EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic !== undefined) {
    result['EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic'] =
      lb.EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic;
  }
  if (lb.IpamPools?.Ipv4IpamPoolId !== undefined) {
    result['Ipv4IpamPoolId'] = lb.IpamPools.Ipv4IpamPoolId;
  }

  // Capacity reservations do not cover Gateway LBs, so only their read is best-effort.
  try {
    const capResp = await this.getClient().send(
      new DescribeCapacityReservationCommand({ LoadBalancerArn: physicalId })
    );
    const units = capResp.MinimumLoadBalancerCapacity?.CapacityUnits;
    if (units !== undefined && units > 0) {
      result['MinimumLoadBalancerCapacity'] = { CapacityUnits: units };
    }
  } catch (err) {
    if (isElbv2NotFoundName(err)) return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err)) return undefined;
    if (lb.Type !== 'gateway') throw err;
    if (isPermissionDenial(err)) {
      this.logger.warn(
        safeMsg`The MinimumLoadBalancerCapacity of ${physicalId} was not read (${unreadCause(err, 'elasticloadbalancing:DescribeCapacityReservation')}), so it is not compared.`
      );
      noteUnreadKeys(context, ['MinimumLoadBalancerCapacity']);
    }
  }

  try {
    const attrsResp = await this.getClient().send(
      new DescribeLoadBalancerAttributesCommand({ LoadBalancerArn: physicalId })
    );
    const attrs = (attrsResp.Attributes ?? [])
      .filter(
        (a): a is { Key: string; Value: string } =>
          typeof a.Key === 'string' && typeof a.Value === 'string'
      )
      .map((a) => ({ Key: a.Key, Value: a.Value }))
      .sort((a, b) => a.Key.localeCompare(b.Key));
    result['LoadBalancerAttributes'] = attrs;
  } catch (err) {
    if (isElbv2NotFoundName(err)) return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err)) return undefined;
    // Throw on other failures: an absent key is never compared, so drift would be silently missed.
    throw err;
  }

  await this.attachTags(result, physicalId);
  return result;
}

const SUBNET_MAPPING_ADDRESS_MEMBERS = [
  'AllocationId',
  'PrivateIPv4Address',
  'IPv6Address',
] as const;

/**
 * Read only declared members: SetSubnets refuses a private address on an internet-facing load
 * balancer.
 */
export function readbackSubnetMappings(
  zones: readonly AvailabilityZone[],
  declared: unknown
): Record<string, unknown>[] {
  const declaredEntries = (Array.isArray(declared) ? declared : []).filter(
    (entry): entry is Record<string, unknown> =>
      entry !== null && typeof entry === 'object' && !Array.isArray(entry)
  );
  const mappings = zones.flatMap((zone) => {
    if (zone.SubnetId === undefined) return [];
    const want = declaredEntries.find((entry) => entry['SubnetId'] === zone.SubnetId);
    const mapping: Record<string, unknown> = { SubnetId: zone.SubnetId };
    if (want === undefined) return [mapping];
    for (const member of SUBNET_MAPPING_ADDRESS_MEMBERS) {
      if (want[member] == null) continue;
      const value = zone.LoadBalancerAddresses?.find((a) => a[member] !== undefined)?.[member];
      if (value !== undefined) mapping[member] = value;
    }
    if (want['SourceNatIpv6Prefix'] != null) {
      const prefix = zone.SourceNatIpv6Prefixes?.[0];
      if (prefix !== undefined) {
        mapping['SourceNatIpv6Prefix'] =
          want['SourceNatIpv6Prefix'] === 'auto_assigned' ? 'auto_assigned' : prefix;
      }
    }
    return [mapping];
  });
  return inDeclaredOrder(
    mappings,
    (mapping) => mapping['SubnetId'] as string,
    declaredEntries.map((entry) => entry['SubnetId'])
  );
}

export async function readTargetGroup(
  this: ELBv2Provider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let tg;
  try {
    const resp = await this.getClient().send(
      new DescribeTargetGroupsCommand({ TargetGroupArns: [physicalId] })
    );
    tg = resp.TargetGroups?.[0];
  } catch (err) {
    if (isElbv2NotFoundName(err)) return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err)) return undefined;
    throw err;
  }
  if (!tg) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (tg.TargetGroupName !== undefined) result['Name'] = tg.TargetGroupName;
  if (tg.Protocol !== undefined) result['Protocol'] = tg.Protocol;
  if (tg.Port !== undefined) result['Port'] = tg.Port;
  if (tg.VpcId !== undefined) result['VpcId'] = tg.VpcId;
  if (tg.TargetType !== undefined) result['TargetType'] = tg.TargetType;
  if (tg.ProtocolVersion !== undefined) result['ProtocolVersion'] = tg.ProtocolVersion;
  if (tg.HealthCheckProtocol !== undefined) result['HealthCheckProtocol'] = tg.HealthCheckProtocol;
  if (tg.HealthCheckPort !== undefined) result['HealthCheckPort'] = tg.HealthCheckPort;
  if (tg.HealthCheckPath !== undefined) result['HealthCheckPath'] = tg.HealthCheckPath;
  if (tg.HealthCheckEnabled !== undefined) result['HealthCheckEnabled'] = tg.HealthCheckEnabled;
  if (tg.HealthCheckIntervalSeconds !== undefined) {
    result['HealthCheckIntervalSeconds'] = tg.HealthCheckIntervalSeconds;
  }
  if (tg.HealthCheckTimeoutSeconds !== undefined) {
    result['HealthCheckTimeoutSeconds'] = tg.HealthCheckTimeoutSeconds;
  }
  if (tg.HealthyThresholdCount !== undefined) {
    result['HealthyThresholdCount'] = tg.HealthyThresholdCount;
  }
  if (tg.UnhealthyThresholdCount !== undefined) {
    result['UnhealthyThresholdCount'] = tg.UnhealthyThresholdCount;
  }
  if (tg.IpAddressType !== undefined) result['IpAddressType'] = tg.IpAddressType;
  if (tg.TargetControlPort !== undefined) result['TargetControlPort'] = tg.TargetControlPort;
  const matcher: Record<string, unknown> = {};
  if (tg.Matcher?.HttpCode !== undefined) matcher['HttpCode'] = tg.Matcher.HttpCode;
  if (tg.Matcher?.GrpcCode !== undefined) matcher['GrpcCode'] = tg.Matcher.GrpcCode;
  result['Matcher'] = matcher;

  try {
    const attrsResp = await this.getClient().send(
      new DescribeTargetGroupAttributesCommand({ TargetGroupArn: physicalId })
    );
    const attrs = (attrsResp.Attributes ?? [])
      .filter(
        (a): a is { Key: string; Value: string } =>
          typeof a.Key === 'string' && typeof a.Value === 'string'
      )
      .map((a) => ({ Key: a.Key, Value: a.Value }))
      .sort((a, b) => a.Key.localeCompare(b.Key));
    result['TargetGroupAttributes'] = attrs;
  } catch (err) {
    if (isElbv2NotFoundName(err)) return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err)) return undefined;
    throw err;
  }

  await this.attachRegisteredTargets(result, physicalId);
  await this.attachTags(result, physicalId);
  return result;
}

/**
 * Skip `draining` targets and AWS-defaulted Port/AvailabilityZone, or `--revert` deregisters live
 * targets.
 */
export async function attachRegisteredTargets(
  this: ELBv2Provider,
  result: Record<string, unknown>,
  targetGroupArn: string
): Promise<void> {
  try {
    const resp = await this.getClient().send(
      new DescribeTargetHealthCommand({ TargetGroupArn: targetGroupArn })
    );
    const groupPort = typeof result['Port'] === 'number' ? result['Port'] : undefined;
    const isIpTargetGroup = result['TargetType'] === 'ip';
    const targets: CfnTargetDescription[] = [];
    for (const desc of resp.TargetHealthDescriptions ?? []) {
      if (desc.TargetHealth?.State === 'draining') continue;
      const id = desc.Target?.Id;
      if (typeof id !== 'string' || id.length === 0) continue;
      const port = desc.Target?.Port;
      const az = desc.Target?.AvailabilityZone;
      const quicServerId = desc.Target?.QuicServerId;
      targets.push({
        Id: id,
        ...(port !== undefined && port !== groupPort && { Port: port }),
        ...(isIpTargetGroup && ownZone(az)),
        ...(typeof quicServerId === 'string' &&
          quicServerId.length > 0 && { QuicServerId: quicServerId }),
      });
    }
    result['Targets'] = targets;
  } catch (err) {
    if (!isElbv2NotFoundName(err)) throw err;
  }
}

export function getDriftSendOnlyPaths(resourceType: string): readonly string[] {
  return resourceType === 'AWS::ElasticLoadBalancingV2::Listener'
    ? ['DefaultActions.*.AuthenticateOidcConfig.UseExistingClientSecret']
    : [];
}

const LISTENER_OIDC_UNREAD_PATHS: readonly string[] = [
  'DefaultActions.*.AuthenticateOidcConfig.ClientSecret',
  'DefaultActions.*.AuthenticateOidcConfig.UseExistingClientSecret',
];

/**
 * Compare `Targets` only if declared: ECS/ASG register their own, and `--revert` would deregister
 * them.
 */
export function getDriftUnknownPaths(
  this: ELBv2Provider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  switch (resourceType) {
    case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
      return ['EnableCapacityReservationProvisionStabilize'];
    case 'AWS::ElasticLoadBalancingV2::Listener':
      return [...LISTENER_OIDC_UNREAD_PATHS];
    case 'AWS::ElasticLoadBalancingV2::TargetGroup': {
      const quic = ['QuicCidEncryption', 'QuicCidEncryptionEnabled'];
      if (
        properties !== undefined &&
        Object.keys(properties).length > 0 &&
        properties['Targets'] === undefined
      ) {
        return ['Targets', ...quic];
      }
      return quic;
    }
    default:
      return [];
  }
}

export function getDriftUnorderedPaths(this: ELBv2Provider, resourceType: string): string[] {
  if (resourceType !== 'AWS::ElasticLoadBalancingV2::TargetGroup') return [];
  return ['Targets'];
}

const PRIVATE_LINK_ENFORCEMENT = 'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic';

/**
 * AWS returns the default `on` only while an endpoint service uses the load balancer, and always
 * returns `off`: an absent value is `on`.
 */
function withDefaultPrivateLinkEnforcement(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  const recorded = baseline[PRIVATE_LINK_ENFORCEMENT];
  const live = aws[PRIVATE_LINK_ENFORCEMENT];
  if (recorded === undefined && live === 'on') {
    return { baseline: { ...baseline, [PRIVATE_LINK_ENFORCEMENT]: 'on' }, aws };
  }
  if (recorded === 'on' && live === undefined) {
    return { baseline, aws: { ...aws, [PRIVATE_LINK_ENFORCEMENT]: 'on' } };
  }
  return { baseline, aws };
}

/** Whether a load balancer AWS shows without the member holds the `on` that was sent. */
export function unsettledValueSettled(
  resourceType: string,
  name: string,
  desired: Record<string, unknown>,
  live: unknown
): boolean | undefined {
  return resourceType === 'AWS::ElasticLoadBalancingV2::LoadBalancer' &&
    name === PRIVATE_LINK_ENFORCEMENT &&
    desired[name] === 'on' &&
    live === undefined
    ? true
    : undefined;
}

/**
 * AWS can stop returning an undeclared attribute key; that is not drift and `--revert` must not
 * write it back.
 */
export async function canonicalizeDriftPair(
  this: ELBv2Provider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType === 'AWS::ElasticLoadBalancingV2::LoadBalancer') {
    ({ baseline, aws } = withDefaultPrivateLinkEnforcement(baseline, aws));
  }
  const unchanged = { baseline, aws };
  const bagKey = ATTRIBUTE_BAG_BY_TYPE.get(resourceType);
  if (bagKey === undefined) return unchanged;
  const recorded = baseline[bagKey];
  const live = aws[bagKey];
  if (!Array.isArray(recorded) || !Array.isArray(live) || live.length === 0) return unchanged;
  const declared = properties?.[bagKey];
  const declaredKeys = new Set<string>();
  if (declared !== undefined) {
    if (!Array.isArray(declared)) return unchanged;
    for (const entry of declared) {
      const key = attributeEntryKey(entry);
      if (key === undefined) return unchanged;
      declaredKeys.add(key);
    }
  }
  const liveKeys = new Set<string>();
  for (const entry of live) {
    const key = attributeEntryKey(entry);
    if (key !== undefined) liveKeys.add(key);
  }
  const kept = recorded.filter((entry) => {
    const key = attributeEntryKey(entry);
    return key === undefined || declaredKeys.has(key) || liveKeys.has(key);
  });
  if (kept.length === recorded.length) return unchanged;
  return { baseline: { ...baseline, [bagKey]: kept }, aws };
}

/** AWS computes the status; old snapshots hold it and no template can declare it. */
function withoutTrustStoreStatus(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('TrustStoreAssociationStatus' in value)) {
    return value;
  }
  const { TrustStoreAssociationStatus: _computed, ...settable } = value;
  return settable;
}

export async function readListener(
  this: ELBv2Provider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let listener;
  try {
    const resp = await this.getClient().send(
      new DescribeListenersCommand({ ListenerArns: [physicalId] })
    );
    listener = resp.Listeners?.[0];
  } catch (err) {
    if (isElbv2NotFoundName(err)) return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err)) return undefined;
    throw err;
  }
  if (!listener) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (listener.LoadBalancerArn !== undefined) {
    result['LoadBalancerArn'] = listener.LoadBalancerArn;
  }
  if (listener.Port !== undefined) result['Port'] = listener.Port;
  if (listener.Protocol !== undefined) result['Protocol'] = listener.Protocol;
  if (listener.SslPolicy !== undefined) result['SslPolicy'] = listener.SslPolicy;
  result['Certificates'] = (listener.Certificates ?? []).map((c) => {
    const out: Record<string, unknown> = {};
    if (c.CertificateArn !== undefined) out['CertificateArn'] = c.CertificateArn;
    if (c.IsDefault !== undefined) out['IsDefault'] = c.IsDefault;
    return out;
  });
  result['DefaultActions'] = (listener.DefaultActions ?? []).map(
    (a) => withoutOidcClientSecret(a) as unknown as Record<string, unknown>
  );
  result['AlpnPolicy'] = listener.AlpnPolicy ?? [];
  result['MutualAuthentication'] = withoutTrustStoreStatus(listener.MutualAuthentication ?? {});

  try {
    const attrsResp = await this.getClient().send(
      new DescribeListenerAttributesCommand({ ListenerArn: physicalId })
    );
    const attrs = (attrsResp.Attributes ?? [])
      .filter(
        (a): a is { Key: string; Value: string } =>
          typeof a.Key === 'string' && typeof a.Value === 'string'
      )
      .map((a) => ({ Key: a.Key, Value: a.Value }))
      .sort((a, b) => a.Key.localeCompare(b.Key));
    result['ListenerAttributes'] = attrs;
  } catch (err) {
    if (isElbv2NotFoundName(err)) return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err)) return undefined;
    throw err;
  }

  await this.attachTags(result, physicalId);
  return result;
}

export async function attachTags(
  this: ELBv2Provider,
  result: Record<string, unknown>,
  arn: string
): Promise<void> {
  try {
    const resp = await this.getClient().send(new DescribeTagsCommand({ ResourceArns: [arn] }));
    const tagDesc = resp.TagDescriptions?.[0];
    const tags = normalizeAwsTagsToCfn(tagDesc?.Tags);
    result['Tags'] = tags;
  } catch (err) {
    if (!isElbv2NotFoundName(err)) throw err;
  }
}

/**
 * `attachRegisteredTargets` leaves out the group's own port and `AvailabilityZone: all`, and AWS
 * lists the targets in an order of its own: spell a declared list the same way.
 */
function withTargetsAsRead(properties: Record<string, unknown>): Record<string, unknown> {
  const targets = properties['Targets'];
  if (!Array.isArray(targets) || !targets.every(isTargetEntry)) return properties;
  const groupPort = properties['Port'];
  const spelled = targets.map((target) => {
    const { Port: port, AvailabilityZone: zone, ...rest } = target;
    const ownPort = port != null && !(groupPort != null && Number(port) === Number(groupPort));
    return {
      ...rest,
      ...(ownPort && { Port: port }),
      ...ownZone(zone),
    };
  });
  const sortKey = (target: Record<string, unknown>): string =>
    JSON.stringify([target['Id'], Number(target['Port'] ?? 0)]);
  spelled.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
  return { ...properties, Targets: spelled };
}

/** `all` is what AWS reports for a target outside the VPC; it is no zone of its own. */
function ownZone<T>(az: T | undefined): { AvailabilityZone?: T } {
  return az !== undefined && az !== 'all' ? { AvailabilityZone: az } : {};
}

function isTargetEntry(value: unknown): value is Record<string, unknown> & { Id: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>)['Id'] === 'string'
  );
}

export function canonicalizeDriftProperties(
  this: ELBv2Provider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType === 'AWS::ElasticLoadBalancingV2::TargetGroup') {
    return withTargetsAsRead(properties);
  }
  if (resourceType !== 'AWS::ElasticLoadBalancingV2::Listener') return properties;
  const recorded = properties['MutualAuthentication'];
  const mutualAuth = withoutTrustStoreStatus(recorded);
  if (mutualAuth !== recorded) properties = { ...properties, MutualAuthentication: mutualAuth };
  if (!awsEndpointOverrideActive()) return properties;
  const actions = properties['DefaultActions'];
  if (!Array.isArray(actions)) return properties;
  const folded = actions.map((a) => withoutOidcSecretMembers(a));
  return folded.every((a, i) => a === actions[i])
    ? properties
    : { ...properties, DefaultActions: folded };
}
