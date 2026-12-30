import { EC2Client, DescribeImagesCommand, type Image } from '@aws-sdk/client-ec2';
import type { ContextProvider, ContextProviderAwsConfig } from './index.js';
import { getLogger } from '../../utils/logger.js';
import { lookupClientConfig, type LookupCredentials } from './lookup-client.js';

function createdAt(image: Image): number {
  return Date.parse(image.CreationDate || '1970');
}

export class AmiContextProvider implements ContextProvider {
  private logger = getLogger().child('AmiContextProvider');
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(props: Record<string, unknown>, credentials?: LookupCredentials): Promise<string> {
    const region = (props['region'] as string) || this.awsConfig?.region;
    const owners = props['owners'] as string[] | undefined;
    const filters = props['filters'] as Record<string, string[]> | undefined;

    this.logger.debug(`Looking up AMI (region: ${region})`);

    const client = new EC2Client({ ...lookupClientConfig(props, this.awsConfig, credentials) });

    try {
      const ec2Filters = filters
        ? Object.entries(filters).map(([name, values]) => ({ Name: name, Values: values }))
        : undefined;

      const response = await client.send(
        new DescribeImagesCommand({
          ...(owners && { Owners: owners }),
          ...(ec2Filters && { Filters: ec2Filters }),
        })
      );

      const images = (response.Images ?? [])
        .filter((img) => img.ImageId !== undefined)
        .sort((a, b) => createdAt(b) - createdAt(a));

      if (images.length === 0) {
        throw new Error('No AMI found matching the specified filters');
      }

      const imageId = images[0]!.ImageId!;
      this.logger.debug(`Resolved AMI: ${imageId}`);
      return imageId;
    } finally {
      client.destroy();
    }
  }
}
