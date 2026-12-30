import { EC2Client, DescribeVpcEndpointServicesCommand } from '@aws-sdk/client-ec2';
import type { ContextProvider, ContextProviderAwsConfig } from './index.js';
import { lookupClientConfig, type LookupCredentials } from './lookup-client.js';

export class EndpointServiceAZContextProvider implements ContextProvider {
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(
    props: Record<string, unknown>,
    credentials?: LookupCredentials
  ): Promise<string[]> {
    const serviceName = props['serviceName'] as string;
    const client = new EC2Client({ ...lookupClientConfig(props, this.awsConfig, credentials) });
    try {
      const response = await client.send(
        new DescribeVpcEndpointServicesCommand({ ServiceNames: [serviceName] })
      );
      return response.ServiceDetails?.[0]?.AvailabilityZones ?? [];
    } finally {
      client.destroy();
    }
  }
}
