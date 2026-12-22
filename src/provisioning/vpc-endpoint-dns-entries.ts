import type { VpcEndpoint } from '@aws-sdk/client-ec2';

/** CloudFormation lists `DnsEntries` in EC2's order: do not sort. */
export function dnsEntryStrings(endpoint: Pick<VpcEndpoint, 'DnsEntries'>): string[] {
  return (endpoint.DnsEntries ?? [])
    .filter((entry) => typeof entry.DnsName === 'string' && entry.DnsName !== '')
    .map((entry) => `${entry.HostedZoneId ?? ''}:${entry.DnsName}`);
}
