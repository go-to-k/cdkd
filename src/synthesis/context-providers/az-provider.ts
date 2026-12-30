import { EC2Client, DescribeAvailabilityZonesCommand } from '@aws-sdk/client-ec2';
import type { ContextProvider, ContextProviderAwsConfig } from './index.js';
import { getLogger } from '../../utils/logger.js';
import { lookupClientConfig, type LookupCredentials } from './lookup-client.js';

export class AZContextProvider implements ContextProvider {
  private logger = getLogger().child('AZContextProvider');
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(
    props: Record<string, unknown>,
    credentials?: LookupCredentials
  ): Promise<string[]> {
    const region = (props['region'] as string) || this.awsConfig?.region;

    this.logger.debug(`Fetching availability zones for region: ${region}`);

    const client = new EC2Client({ ...lookupClientConfig(props, this.awsConfig, credentials) });

    try {
      const response = await client.send(new DescribeAvailabilityZonesCommand({}));

      const azs = (response.AvailabilityZones ?? [])
        .filter((az) => az.State === 'available')
        .map((az) => az.ZoneName!);

      this.logger.debug(`Found ${azs.length} availability zones: ${azs.join(', ')}`);
      return azs;
    } finally {
      client.destroy();
    }
  }
}
