/**
 * EC2 canonicalizes CIDRs (host bits cleared, IPv6 compressed): compare with sameCidrSpelling,
 * never rewrite a request.
 */
import type { Route } from '@aws-sdk/client-ec2';
import { sgCidrKey } from '../../sg-rule-identity.js';

export function sameCidrSpelling(a: unknown, b: unknown): boolean {
  return sgCidrKey(a) === sgCidrKey(b);
}

/** Propagated (VGW) and local routes never belong to a Route resource, whatever their destination. */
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
