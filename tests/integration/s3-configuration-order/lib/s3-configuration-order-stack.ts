import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/** covers: AWS::S3::Bucket */
export class S3ConfigurationOrderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const bucketName = `cdkd-s3-configuration-order-${this.account}-${this.region}`;
    const items = [
      { id: 'zulu', prefix: process.env.CDKD_TEST_UPDATE === 'true' ? 'v2/' : 'v1/' },
      { id: 'alpha', prefix: 'stable/' },
    ];
    new cdk.aws_s3.CfnBucket(this, 'Data', {
      bucketName,
      metricsConfigurations: items.map(({ id, prefix }) => ({
        id,
        prefix: prefix === 'v2/' ? '[2024]' : prefix,
        tagFilters: [],
      })),
      analyticsConfigurations: items.map((item) => ({
        ...item,
        tagFilters: [],
        storageClassAnalysis:
          item.id === 'alpha'
            ? {}
            : {
                dataExport: {
                  outputSchemaVersion: 'V_1',
                  destination: {
                    bucketArn: `arn:${this.partition}:s3:::${bucketName}`,
                    format: 'CSV',
                    prefix: 'analysis/',
                  },
                },
              },
      })),
      intelligentTieringConfigurations: items.map((item) => ({
        ...item,
        status: 'Enabled',
        tagFilters: [],
        tierings: [{ accessTier: 'ARCHIVE_ACCESS', days: 100 }],
      })),
      inventoryConfigurations: items.map(({ id, prefix }) => ({
        id,
        enabled: false,
        includedObjectVersions: 'All',
        scheduleFrequency: 'Daily',
        optionalFields: [],
        destination: {
          bucketArn: `arn:${this.partition}:s3:::${bucketName}`,
          format: 'CSV',
          prefix,
        },
      })),
    });
  }
}
