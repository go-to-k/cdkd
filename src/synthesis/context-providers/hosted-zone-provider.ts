import {
  Route53Client,
  ListHostedZonesByNameCommand,
  GetHostedZoneCommand,
} from '@aws-sdk/client-route-53';
import type { ContextProvider, ContextProviderAwsConfig } from './index.js';
import { getLogger } from '../../utils/logger.js';
import { lookupClientConfig, type LookupCredentials } from './lookup-client.js';

export class HostedZoneContextProvider implements ContextProvider {
  private logger = getLogger().child('HostedZoneContextProvider');
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(props: Record<string, unknown>, credentials?: LookupCredentials): Promise<unknown> {
    const domainName = props['domainName'] as string;
    // The construct library leaves `privateZone` out for a public zone.
    const privateZone = props['privateZone'] === true;
    const vpcId = props['vpcId'] as string | undefined;

    if (!domainName) {
      throw new Error('Hosted zone context provider requires domainName property');
    }

    this.logger.debug(`Looking up hosted zone: ${domainName} (private: ${privateZone})`);

    const client = new Route53Client({ ...lookupClientConfig(props, this.awsConfig, credentials) });

    try {
      const response = await client.send(
        new ListHostedZonesByNameCommand({
          DNSName: domainName.toLowerCase(),
        })
      );

      const zones = response.HostedZones ?? [];

      const normalizedDomain = (
        domainName.endsWith('.') ? domainName : `${domainName}.`
      ).toLowerCase();
      let filtered = zones.filter(
        (z) =>
          z.Name?.toLowerCase() === normalizedDomain &&
          Boolean(z.Config?.PrivateZone) === privateZone
      );

      if (vpcId && filtered.length > 0) {
        const vpcFiltered = [];
        for (const zone of filtered) {
          const zoneDetail = await client.send(new GetHostedZoneCommand({ Id: zone.Id }));
          const zoneVpcs = zoneDetail.VPCs ?? [];
          if (zoneVpcs.some((v) => v.VPCId === vpcId)) {
            vpcFiltered.push(zone);
          }
        }
        filtered = vpcFiltered;
      }

      if (filtered.length === 0) {
        throw new Error(
          `No ${privateZone ? 'private' : 'public'} hosted zone found for domain: ${domainName}` +
            (vpcId ? ` (vpcId: ${vpcId})` : '')
        );
      }

      if (filtered.length > 1) {
        throw new Error(
          `Multiple ${privateZone ? 'private' : 'public'} hosted zones found for domain: ${domainName}. ` +
            `Found: ${filtered.map((z) => z.Id).join(', ')}`
        );
      }

      const zone = filtered[0]!;
      this.logger.debug(`Resolved hosted zone: ${zone.Id} (${zone.Name})`);

      return {
        Id: zone.Id,
        Name: zone.Name,
      };
    } finally {
      client.destroy();
    }
  }
}
