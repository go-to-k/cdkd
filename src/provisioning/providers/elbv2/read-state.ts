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
import type { ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  type CfnTargetDescription,
  ATTRIBUTE_BAG_BY_TYPE,
  attributeEntryKey,
  isElbv2NotFoundName,
} from './shared.js';

/**
 * Read the AWS-current ELBv2 resource configuration in CFn-property shape.
 *
 * Dispatch per resource type:
 *  - `LoadBalancer` → `DescribeLoadBalancers` (Name, Subnets via
 *    `AvailabilityZones[].SubnetId`, a declared `SubnetMappings` from the
 *    same zones (`readbackSubnetMappings`), SecurityGroups, Scheme, Type,
 *    IpAddressType) plus `DescribeLoadBalancerAttributes` for the full
 *    `LoadBalancerAttributes` `[{Key, Value}]` array (sorted by Key for
 *    stable positional compare). AWS returns every attribute valid for
 *    this LB type including defaults the user did not template; on the
 *    v3 observedProperties baseline that's load-bearing — a console-side
 *    change to ANY attribute (templated or not) surfaces as drift.
 *  - `TargetGroup` → `DescribeTargetGroups` (Protocol, Port, VpcId,
 *    TargetType, ProtocolVersion, HealthCheck*, Matcher, Name).
 *  - `Listener` → `DescribeListeners` (LoadBalancerArn, Certificates,
 *    DefaultActions, Port, Protocol, SslPolicy).
 *
 * Tags are surfaced via a follow-up `DescribeTags(ResourceArns=[arn])`
 * for all three types (the `physicalId` cdkd state holds is the ARN).
 * CDK's `aws:*` auto-tags are filtered out and the result key is omitted
 * when AWS reports no user tags. Returns `RESOURCE_NOT_FOUND` when the
 * resource is gone (`*NotFoundException`), `undefined` for another type.
 */
export async function readCurrentState(
  this: ELBv2Provider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
      return this.readLoadBalancer(physicalId, properties);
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
  properties?: Record<string, unknown>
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
  // Flatten the SDK's IpamPools wrapper back to the CFn spelling.
  if (lb.IpamPools?.Ipv4IpamPoolId !== undefined) {
    result['Ipv4IpamPoolId'] = lb.IpamPools.Ipv4IpamPoolId;
  }

  // MinimumLoadBalancerCapacity via DescribeCapacityReservation — emitted
  // only when a reservation is actually set (CapacityUnits > 0) so LBs
  // without one don't grow a phantom key. A failed read of an Application or
  // Network Load Balancer throws (issue #6759); a Gateway Load Balancer,
  // which capacity reservations do not cover, keeps the best-effort read
  // (a failure there leaves the key absent, as before).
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
  }

  // LoadBalancerAttributes via DescribeLoadBalancerAttributes. AWS
  // returns the FULL attribute set (every key valid for this LB type,
  // including AWS-defaulted values the user did not template). We sort
  // by Key for stable positional compare and emit the whole list, so a
  // console-side change to any attribute (templated or not) surfaces
  // as drift on the v3 observedProperties baseline (which captures
  // the same full set at deploy time); an undeclared key AWS stops
  // returning is not drift (`canonicalizeDriftPair`). On the v2 fallback baseline
  // (state.properties) users templating only a subset will see drift
  // on the AWS-defaulted keys — that's the v2 limitation in general
  // and the documented motivation for upgrading to v3 / running
  // `cdkd state refresh-observed`.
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
    // Any other failure (AccessDenied, a throttle) throws (issue #6759): an
    // absent key is never compared, so the run would report no drift for it.
    throw err;
  }

  await this.attachTags(result, physicalId);
  return result;
}

/** The per-subnet address members of a CloudFormation `SubnetMapping`. */
const SUBNET_MAPPING_ADDRESS_MEMBERS = [
  'AllocationId',
  'PrivateIPv4Address',
  'IPv6Address',
] as const;

/**
 * A declared `SubnetMappings`, read from `AvailabilityZones[]`
 * (go-to-k/cdkd#6756): each zone's `SubnetId`, its addresses from
 * `LoadBalancerAddresses[]`, and its `SourceNatIpv6Prefix` from
 * `SourceNatIpv6Prefixes[]`, in the declared subnet order.
 *
 * A member is read only where the declared entry for that subnet declares it:
 * AWS reports a private address it picked for every NLB zone, and `update()`
 * sends `SubnetMappings` whole to `SetSubnets`, which refuses a private address
 * on an internet-facing load balancer, so `drift --revert` must not carry one
 * the template never set. A subnet no entry declares (one added out of band)
 * reads as its `SubnetId` alone. A declared member AWS does not report is
 * left out, so it differs from the declared value. A declared
 * `SourceNatIpv6Prefix: auto_assigned` reads as `auto_assigned` while AWS
 * reports a prefix: the value AWS assigned is not one the template can name.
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

  // TargetGroupAttributes via DescribeTargetGroupAttributes — the FULL
  // attribute set sorted by Key, same model as LoadBalancerAttributes /
  // ListenerAttributes.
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
    // Any other failure (AccessDenied, a throttle) throws (issue #6759): an
    // absent key is never compared, so the run would report no drift for it.
    throw err;
  }

  await this.attachRegisteredTargets(result, physicalId);
  await this.attachTags(result, physicalId);
  return result;
}

/**
 * Read the target group's REGISTERED targets back in CFn `Targets` shape via
 * `DescribeTargetHealth` (issue
 * [#1620](https://github.com/go-to-k/cdkd/issues/1620)).
 *
 * Two things make this safe to compare, and both were the reason `Targets`
 * sat in {@link getDriftUnknownPaths} until now:
 *
 *  - **Order.** AWS does not guarantee a readback order for the target list,
 *    and the drift comparator compares arrays positionally. The type now
 *    declares `Targets` in {@link getDriftUnorderedPaths}, which sorts the
 *    list on BOTH comparison sides — so a reorder is not drift.
 *  - **Draining.** Deregistration is asynchronous: a just-removed target
 *    keeps reporting for minutes with `TargetHealth.State === 'draining'`.
 *    Including one would freeze it into the deploy-time `observedProperties`
 *    snapshot and produce PERMANENT phantom drift against every later read,
 *    once it finally disappears. `draining` means "being removed", so the
 *    registered set deliberately excludes it. Every other state (`initial`
 *    right after `RegisterTargets`, `unused` for a target with no listener,
 *    `unhealthy`, `unavailable`) IS a registered target and is included —
 *    health is not registration.
 *
 * Two AWS-SUBSTITUTED values are dropped, because echoing back a value the
 * template never wrote is phantom drift against a `properties`-fallback
 * baseline — and, worse, a DESTRUCTIVE one: `updateTargetGroup` keys its
 * register / deregister diff on the whole `(Id, Port, AvailabilityZone,
 * QuicServerId)` tuple, so one extra member makes the SAME live target read as a different
 * one and `--revert` deregisters it.
 *
 *  - `Port` when it equals the target group's own port — what AWS
 *    substitutes for a target registered without one. (`toTargetDescriptions`
 *    closes the same gap from the other direction, so a template that DOES
 *    spell the port out still keys identically.)
 *  - `AvailabilityZone` unless the group is `ip`-typed and AWS reported
 *    something other than its `all` default. CFn only accepts the member for
 *    `ip` targets, and `DeregisterTargets` rejects it on an instance group.
 *
 * Known bound: if `DescribeTargetHealth` were to return an empty list in the
 * window right after `RegisterTargets`, the deploy-time snapshot would
 * freeze `Targets: []` against a template that declares some. Not observed —
 * `RegisterTargets` is synchronous and the integ's post-deploy drift run
 * sees all three fixture targets — and left unguarded deliberately, since
 * treating an empty readback as unreadable would also blind a legitimately
 * emptied target group.
 *
 * A failed read throws (issue #6759) rather than emit an empty list, which
 * would let `--revert` act on a fabricated "no targets"; the target group's
 * not-found leaves the key ABSENT.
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
        ...(isIpTargetGroup && az !== undefined && az !== 'all' && { AvailabilityZone: az }),
        // Echoed: the diff key includes it, so omitting it would make a
        // registered QUIC target read as a different tuple and be deregistered.
        ...(typeof quicServerId === 'string' &&
          quicServerId.length > 0 && { QuicServerId: quicServerId }),
      });
    }
    result['Targets'] = targets;
  } catch (err) {
    // `TargetGroupNotFoundException` leaves the key absent (not mapped to
    // RESOURCE_NOT_FOUND: the DescribeTargetGroups + DescribeTargetGroupAttributes
    // calls that precede it already surface a deleted target group). Any other
    // failure (AccessDenied, a throttle, HealthUnavailable) throws (issue
    // #6759), so the run reports the resource not compared instead of
    // comparing a target set it could not read.
    if (!isElbv2NotFoundName(err)) throw err;
  }
}

/**
 * go-to-k/cdkd#8427: the send-only flag among {@link LISTENER_OIDC_UNREAD_PATHS}
 * a revert puts back from the template: `ModifyListener` takes the action
 * whole, and a declared `UseExistingClientSecret: true` stands in for the
 * secret.
 */
export function getDriftSendOnlyPaths(resourceType: string): readonly string[] {
  return resourceType === 'AWS::ElasticLoadBalancingV2::Listener'
    ? ['DefaultActions.*.AuthenticateOidcConfig.UseExistingClientSecret']
    : [];
}

/**
 * What DescribeListeners never returns of an OIDC default action
 * (go-to-k/cdkd#8427, #8428): the write-only client secret, and the send-only
 * `UseExistingClientSecret`, which a template may declare (`false` beside the
 * secret, or `true` instead of it).
 */
const LISTENER_OIDC_UNREAD_PATHS: readonly string[] = [
  'DefaultActions.*.AuthenticateOidcConfig.ClientSecret',
  'DefaultActions.*.AuthenticateOidcConfig.UseExistingClientSecret',
];

/**
 * `Targets` is scoped PER RESOURCE (issue
 * [#1602](https://github.com/go-to-k/cdkd/issues/1602)'s seam), not switched
 * off for the type: it is compared only for a target group whose TEMPLATE
 * declares `Targets`.
 *
 * The reason is the issue [#1498](https://github.com/go-to-k/cdkd/issues/1498)
 * class. A target group fronting an ECS service or an ASG declares NO
 * `Targets` — the sibling resource registers them, and it keeps
 * re-registering as it scales. Comparing an undeclared target list would
 * therefore report drift on every scale event of an untouched stack, and
 * `--revert` would DEREGISTER the tasks the service just placed. The
 * `undeclaredEmptyObservedKeys` guard only covers the case where the capture
 * happened to be EMPTY, which for a redeployed running service it is not.
 *
 * An absent properties bag falls back to COMPARING, per the method's
 * contract — hiding real drift is the worse failure, and the only caller
 * that omits the bag today is not `cdkd drift`.
 */
export function getDriftUnknownPaths(
  this: ELBv2Provider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  switch (resourceType) {
    case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
      // EnableCapacityReservationProvisionStabilize is a CFn-only
      // orchestration flag (wait-for-provisioned opt-in) with no AWS-side
      // readback — it is not a resource property on the wire.
      return ['EnableCapacityReservationProvisionStabilize'];
    case 'AWS::ElasticLoadBalancingV2::Listener':
      // go-to-k/cdkd#8427 / #8428: DescribeListeners never returns an OIDC
      // action's write-only client secret (cdkd strips the one AWS Emulator
      // returns) nor its send-only `UseExistingClientSecret`. Left out of both
      // comparison sides; a revert fills the secret back into the action it
      // sends (`write-only-gaps.ts`).
      return [...LISTENER_OIDC_UNREAD_PATHS];
    case 'AWS::ElasticLoadBalancingV2::TargetGroup': {
      // QuicCidEncryptionEnabled is write-only (DescribeTargetGroups never
      // returns it), and QuicCidEncryption holds only read-only members (the
      // secret AWS manages): neither has a declared value to compare.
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

/**
 * `Targets` is a semantically UNORDERED set: `RegisterTargets` /
 * `DeregisterTargets` are set operations (the provider's own update path
 * key-diffs them rather than comparing positions), and `DescribeTargetHealth`
 * documents no ordering guarantee. Declared here rather than sorted inside
 * {@link attachRegisteredTargets} so the sort applies to BOTH comparison
 * sides — see {@link ResourceProvider.getDriftUnorderedPaths}, whose header
 * records why one-sided sorting manufactures drift on the
 * `properties`-fallback baseline.
 *
 * `TargetGroupAttributes` needs no declaration: it is a `{Key, Value}` list,
 * which the shared tag-list canonicalizer already sorts on both sides.
 *
 * A listener's `DefaultActions` and a weighted forward's `TargetGroups` are
 * sets on every route through `POSITIONAL_LIST_CLASSIFICATION`
 * (`positional-list-classification.ts`, go-to-k/cdkd#8442).
 */
export function getDriftUnorderedPaths(this: ELBv2Provider, resourceType: string): string[] {
  if (resourceType !== 'AWS::ElasticLoadBalancingV2::TargetGroup') return [];
  return ['Targets'];
}

/**
 * Drop from the BASELINE an attribute-bag entry whose key the template never
 * declared and the readback no longer reports (go-to-k/cdkd#4144).
 *
 * The attribute readbacks emit every key AWS returns, and the observed
 * baseline captured the same. AWS can stop returning an undeclared key
 * (`ddos_protection.syn_cookie.mode` came and went between two reads of one
 * ALB), and nobody out-of-band can cause that: the Modify*Attributes APIs
 * set values and never remove a key. The key set otherwise moves only with
 * the resource's own configuration (a listener's protocol), which is compared
 * on its own. So that one-sided absence is not drift, and `--revert` must not
 * write the key back.
 *
 * Still compared: a DECLARED key that changed or vanished, an undeclared key
 * present on both sides, and a key only the readback holds. Fails closed
 * (identity) when the readback bag is not an array (its read failed) or is
 * empty (a degenerate reply), or the
 * declared bag is present but not a list of string `Key`s, since then which
 * keys are declared is unknown.
 *
 * Only the baseline is trimmed, so `--accept` (which writes the readback
 * side) persists nothing new. `--revert` sends this baseline as its desired
 * side against the readback as previous; the dropped key is on neither, so
 * `diffAttributes` submits nothing for it.
 */
export async function canonicalizeDriftPair(
  this: ELBv2Provider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  const unchanged = { baseline, aws };
  const bagKey = ATTRIBUTE_BAG_BY_TYPE.get(resourceType);
  if (bagKey === undefined) return unchanged;
  const recorded = baseline[bagKey];
  const live = aws[bagKey];
  // An EMPTY readback is a degenerate read (no `Attributes` in the reply),
  // not a report that every key vanished: dropping on it would hide the bag.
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
  // CDK already uses PascalCase that matches AWS SDK shape; pass through
  // the keys the SDK returns. Cast to unknown via Record so the
  // comparator's deep-equal handles the structured comparison.
  // go-to-k/cdkd#8399: AWS Emulator returns the write-only OIDC client
  // secret, which AWS never does; it stays out of state and of a revert's
  // desired bag (a no-op on AWS).
  result['DefaultActions'] = (listener.DefaultActions ?? []).map(
    (a) => withoutOidcClientSecret(a) as unknown as Record<string, unknown>
  );
  // AlpnPolicy / MutualAuthentication are conditional on listener
  // protocol but always-emitted as user-controllable knobs so the v3
  // observedProperties baseline catches console-side ADDs (PR #145
  // pattern). AlpnPolicy is `[]` for non-TLS listeners; the
  // `MutualAuthentication` placeholder mirrors the `{}` shape AWS
  // returns when a user toggles it on.
  result['AlpnPolicy'] = listener.AlpnPolicy ?? [];
  result['MutualAuthentication'] = listener.MutualAuthentication ?? {};

  // ListenerAttributes via DescribeListenerAttributes. AWS returns the FULL
  // attribute set (every key valid for this listener type, including
  // AWS-defaulted values the user did not template). Sort by Key for a
  // stable positional compare and emit the whole list, so a console-side
  // change to any attribute surfaces as drift on the v3 observedProperties
  // baseline (which captures the same full set at deploy time) — the same
  // model as LoadBalancerAttributes above.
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
    // Any other failure (AccessDenied, a throttle) throws (issue #6759): an
    // absent key is never compared, so the run would report no drift for it.
    throw err;
  }

  await this.attachTags(result, physicalId);
  return result;
}

/**
 * Tag fetch via `DescribeTags(ResourceArns=[arn])`. The resource's not-found
 * leaves `Tags` absent; any other failure throws (issue #6759).
 */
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
 * go-to-k/cdkd#8399: a listener comparison side without the OIDC
 * `ClientSecret` / `UseExistingClientSecret` of its default actions. The
 * read-back never holds them (AWS never returns the secret, and cdkd strips
 * the one AWS Emulator returns), while a template baseline, or an
 * `observedProperties` captured on the emulator before the strip, may: both
 * sides drop them, so neither reads as drift. On AWS Emulator the unknown
 * paths (both members) already do the same; this fold predates them and is
 * kept for the emulator's own captures. Identity when nothing applies.
 *
 * On AWS Emulator only. On AWS the `ClientSecret` leaves both sides through
 * {@link getDriftUnknownPaths} (go-to-k/cdkd#8428), and a revert fills it
 * back into the payload from the template (go-to-k/cdkd#8427).
 */
export function canonicalizeDriftProperties(
  this: ELBv2Provider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::ElasticLoadBalancingV2::Listener') return properties;
  if (!awsEndpointOverrideActive()) return properties;
  const actions = properties['DefaultActions'];
  if (!Array.isArray(actions)) return properties;
  const folded = actions.map((a) => withoutOidcSecretMembers(a));
  return folded.every((a, i) => a === actions[i])
    ? properties
    : { ...properties, DefaultActions: folded };
}
