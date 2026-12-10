/**
 * go-to-k/cdkd#7980: EC2 stores every CIDR it accepts in ONE spelling — an
 * IPv4 CIDR with its host bits cleared, an IPv6 CIDR lower-cased, compressed
 * and host-bit-cleared — while the template (and so a physical id packing
 * it) keeps whatever spelling the user wrote. MEASURED us-east-1 2026-12-10:
 * `CreateRoute` accepts `10.9.0.5/24`, `2001:DB8::/64`, `2001:db9:0:0:0::/64`,
 * `2001:0DBA:0000::/64` and `2001:dbb::5/64` and `DescribeRouteTables`
 * reports `10.9.0.0/24`, `2001:db8::/64`, ... `2001:dbb::/64`; `ReplaceRoute`
 * and `DeleteRoute` accept the same non-canonical spellings and act on the
 * stored route. `CreateNetworkAclEntry`, `CreateSubnet`, `CreateVpc` and
 * `AssociateVpcCidrBlock` accept host bits and store the cleared form too
 * (`CreateManagedPrefixList` refuses them).
 *
 * So every comparison of a template- or id-borne CIDR against what EC2
 * reports goes through {@link sameCidrSpelling}: both sides canonical, never
 * a substitution of either into a request.
 */
import type { Route } from '@aws-sdk/client-ec2';
import { sgCidrKey } from '../../sg-rule-identity.js';

/** Whether two values name the same network (`sgCidrKey` on both sides; any non-CIDR compares as-is). */
export function sameCidrSpelling(a: unknown, b: unknown): boolean {
  return sgCidrKey(a) === sgCidrKey(b);
}

/**
 * The route a `AWS::EC2::Route` resource with this destination (a CIDR as the
 * template spelled it, or a `pl-` id) owns in a table's `Routes`. A route a
 * virtual private gateway PROPAGATES (`EnableVgwRoutePropagation`) or the
 * table's `local` route (`CreateRouteTable`) is no Route resource's
 * (go-to-k/cdkd#6854), whatever its destination.
 */
export function findResourceRoute(
  routes: readonly Route[] | undefined,
  destination: string
): Route | undefined {
  return (routes ?? []).find(
    (r) =>
      r.Origin !== 'EnableVgwRoutePropagation' &&
      r.Origin !== 'CreateRouteTable' &&
      [r.DestinationCidrBlock, r.DestinationIpv6CidrBlock, r.DestinationPrefixListId].some(
        (d) => d !== undefined && sameCidrSpelling(d, destination)
      )
  );
}

/**
 * Per type, the CIDR-valued top-level keys whose readback is EC2's spelling,
 * on EITHER route: `EC2Provider` and `CloudControlProvider` both align through
 * {@link alignCidrSpellings}, so a type is covered whichever provider holds
 * its record (an SDK type auto-routed to Cloud Control included).
 *
 * go-to-k/cdkd#7985, MEASURED us-east-1 2026-12-10: Cloud Control
 * `CreateResource` accepts `VPCCidrBlock` `CidrBlock: 10.1.0.5/16`,
 * `SubnetCidrReservation` `Cidr: 10.30.1.133/26` and `SecurityGroupEgress`
 * `CidrIp: 10.40.0.5/16` / `CidrIpv6: 2001:DB8:0:0::/64`, and `GetResource`
 * reports `10.1.0.0/16`, `10.30.1.128/26`, `10.40.0.0/16`, `2001:db8::/64`.
 * `CreateTransitGatewayRoute` and `CreateTrafficMirrorFilterRule` REFUSE host
 * bits, so those types cannot hold a non-canonical spelling and are not listed.
 * The IPv6 keys of `VPCCidrBlock` / `SubnetCidrBlock` take an address from the
 * VPC's pool through the same `Associate*CidrBlock` calls; an alignment only
 * ever replaces the readback with the baseline's spelling of the SAME
 * network, so a row can hide no real difference.
 */
export const EC2_DRIFT_CIDR_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::EC2::Route': ['DestinationCidrBlock', 'DestinationIpv6CidrBlock'],
  'AWS::EC2::NetworkAclEntry': ['CidrBlock', 'Ipv6CidrBlock'],
  'AWS::EC2::VPC': ['CidrBlock'],
  'AWS::EC2::Subnet': ['CidrBlock'],
  'AWS::EC2::VPCCidrBlock': ['CidrBlock', 'Ipv6CidrBlock'],
  'AWS::EC2::SubnetCidrBlock': ['Ipv6CidrBlock'],
  'AWS::EC2::SubnetCidrReservation': ['Cidr'],
  'AWS::EC2::SecurityGroupEgress': ['CidrIp', 'CidrIpv6'],
  'AWS::EC2::SecurityGroupIngress': ['CidrIp', 'CidrIpv6'],
};

/**
 * The drift pair's CIDR arm: where the readback holds the same network as the
 * baseline in EC2's spelling, the AWS side takes the BASELINE's spelling, so
 * the comparison is clean and `drift --revert` / `--accept` keep sending and
 * recording the bag they already hold. A different network stays visible.
 */
export function alignCidrSpellings(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  let out = aws;
  for (const key of EC2_DRIFT_CIDR_KEYS[resourceType] ?? []) {
    const recorded = baseline[key];
    const live = aws[key];
    if (
      typeof recorded === 'string' &&
      typeof live === 'string' &&
      recorded !== live &&
      sameCidrSpelling(recorded, live)
    ) {
      out = { ...out, [key]: recorded };
    }
  }
  return out;
}
