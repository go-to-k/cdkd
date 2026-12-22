import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';

/** Deterministic names, so verify.sh's cleanup can find what a failed run left. */
export const STREAM_NAME = 'CdkdFirehoseIceberg5636';
export const DATABASE_NAME = 'cdkd_firehose_iceberg_5636';
export const TABLE_NAMES = ['events', 'events_v2'] as const;
/** IAM is global: the region suffix keeps runs in two regions apart. */
export const ROLE_NAME_PREFIX = 'CdkdFirehoseIceberg5636Role';

/**
 * Firehose refuses enabled schema evolution on DirectPut; with table creation off, each table must
 * exist before the stream.
 * covers: AWS::KinesisFirehose::DeliveryStream
 * covers: AWS::Glue::Database
 * covers: AWS::Glue::Table
 */
export class FirehoseIcebergDestinationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = (process.env.CDKD_TEST_UPDATE ?? '').includes('true');

    const bucket = new s3.CfnBucket(this, 'Bucket');
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const database = new glue.CfnDatabase(this, 'Database', {
      catalogId: this.account,
      databaseInput: { name: DATABASE_NAME },
    });

    const tables = TABLE_NAMES.map(
      (name) =>
        new glue.CfnTable(this, name === 'events' ? 'EventsTable' : 'EventsV2Table', {
          catalogId: this.account,
          databaseName: database.ref,
          openTableFormatInput: { icebergInput: { metadataOperation: 'CREATE', version: '2' } },
          tableInput: {
            name,
            tableType: 'EXTERNAL_TABLE',
            storageDescriptor: {
              columns: [
                { name: 'id', type: 'string' },
                { name: 'ts', type: 'timestamp' },
              ],
              location: `s3://${bucket.ref}/warehouse/${name}/`,
            },
          },
        })
    );

    const role = new iam.CfnRole(this, 'Role', {
      roleName: `${ROLE_NAME_PREFIX}-${this.region}`,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'firehose.amazonaws.com' },
            Action: 'sts:AssumeRole',
            Condition: { StringEquals: { 'sts:ExternalId': this.account } },
          },
        ],
      },
      policies: [
        {
          policyName: 'iceberg',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: [
                  's3:AbortMultipartUpload',
                  's3:GetBucketLocation',
                  's3:GetObject',
                  's3:ListBucket',
                  's3:ListBucketMultipartUploads',
                  's3:PutObject',
                  's3:DeleteObject',
                ],
                Resource: [bucket.attrArn, `${bucket.attrArn}/*`],
              },
              {
                Effect: 'Allow',
                Action: ['glue:GetDatabase', 'glue:GetTable', 'glue:UpdateTable'],
                Resource: [
                  `arn:${this.partition}:glue:${this.region}:${this.account}:catalog`,
                  `arn:${this.partition}:glue:${this.region}:${this.account}:database/${DATABASE_NAME}`,
                  ...TABLE_NAMES.map(
                    (name) =>
                      `arn:${this.partition}:glue:${this.region}:${this.account}:table/${DATABASE_NAME}/${name}`
                  ),
                ],
              },
            ],
          },
        },
      ],
    });

    const stream = new firehose.CfnDeliveryStream(this, 'Stream', {
      deliveryStreamName: STREAM_NAME,
      deliveryStreamType: 'DirectPut',
      icebergDestinationConfiguration: {
        roleArn: role.attrArn,
        catalogConfiguration: {
          catalogArn: `arn:${this.partition}:glue:${this.region}:${this.account}:catalog`,
          warehouseLocation: `s3://${bucket.ref}/warehouse/`,
        },
        destinationTableConfigurationList: [
          {
            destinationDatabaseName: DATABASE_NAME,
            destinationTableName: isUpdate ? 'events_v2' : 'events',
          },
        ],
        bufferingHints: { intervalInSeconds: isUpdate ? 120 : 60, sizeInMBs: 1 },
        retryOptions: { durationInSeconds: isUpdate ? 600 : 300 },
        s3BackupMode: 'FailedDataOnly',
        s3Configuration: {
          bucketArn: bucket.attrArn,
          roleArn: role.attrArn,
          errorOutputPrefix: 'errors/',
        },
      },
    });
    // CDK deletes empty objects from resolved properties, so phase 2 writes the `{}` structs into
    // the resolved template.
    const structs = ['SchemaEvolutionConfiguration', 'TableCreationConfiguration'];
    if (!isUpdate) {
      for (const struct of structs) {
        stream.addPropertyOverride(`IcebergDestinationConfiguration.${struct}`, { Enabled: false });
      }
    } else {
      const template = this as unknown as { _toCloudFormation(): unknown };
      const synthesize = template._toCloudFormation.bind(this);
      template._toCloudFormation = () => {
        const out = synthesize() as {
          Resources: Record<string, { Properties: Record<string, Record<string, unknown>> }>;
        };
        const iceberg = out.Resources[this.resolve(stream.logicalId) as string]!.Properties[
          'IcebergDestinationConfiguration'
        ]!;
        for (const struct of structs) iceberg[struct] = {};
        return out;
      };
    }
    stream.addResourceDependency(database);
    for (const table of tables) stream.addResourceDependency(table);

    new cdk.CfnOutput(this, 'StreamName', { value: stream.ref });
    new cdk.CfnOutput(this, 'BucketName', { value: bucket.ref });
    new cdk.CfnOutput(this, 'RoleArn', { value: role.attrArn });
  }
}
