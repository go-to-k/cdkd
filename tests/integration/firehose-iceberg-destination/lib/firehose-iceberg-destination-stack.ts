import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';

/** Deterministic names, so verify.sh's cleanup can find what a failed run left. */
export const STREAM_NAME = 'CdkdFirehoseIceberg5636';
export const DATABASE_NAME = 'cdkd_firehose_iceberg_5636';
/** Phase 1 delivers to the first, phase 2 to the second; both exist from the start. */
export const TABLE_NAMES = ['events', 'events_v2'] as const;
/** IAM is global: the region suffix keeps runs in two regions apart. */
export const ROLE_NAME_PREFIX = 'CdkdFirehoseIceberg5636Role';

/**
 * Firehose `IcebergDestinationConfiguration` on the SDK route (issue #5636).
 *
 * covers: AWS::KinesisFirehose::DeliveryStream
 * covers: AWS::Glue::Database
 * covers: AWS::Glue::Table
 *
 * Before the fix the property was not in the provider's `handledProperties`,
 * so the stream routed through Cloud Control (recorded `provisionedBy:
 * "cc-api"`). The SDK route now sends it, in the SDK spelling of the three
 * members CloudFormation names differently: `s3BackupMode` (`S3BackupMode`),
 * `CatalogConfiguration.CatalogArn` (`CatalogARN`), and on the read side the
 * nested `S3DestinationDescription` (`S3Configuration`).
 *
 * Mode list (`CDKD_TEST_UPDATE`): '' (phase 1) | 'true' (phase 2: buffering
 * interval 60 -> 120, retry 300 -> 600, destination table events ->
 * events_v2; every one an in-place `UpdateDestination`). The backup mode stays
 * `FailedDataOnly`, the only value Firehose accepts for Iceberg today (the
 * SDK's member docs), so no phase can change it.
 *
 * `SchemaEvolutionConfiguration` and `TableCreationConfiguration` are only
 * ever disabled: Firehose refuses an enabled schema evolution on a DirectPut
 * stream ("Iceberg schema evolution can not be enabled for the request type of
 * stream", InvalidArgumentException, measured 2026-11-02 on both routes), and
 * AWS documents both only for a database source. Phase 1 declares both as
 * `{ Enabled: false }`; phase 2 declares both `{}` (go-to-k/cdkd#7902):
 * CloudFormation accepts that and keeps `Enabled: false`, while cdkd used to
 * forward the empty struct and Firehose refused the update ("Member must not
 * be null").
 *
 * With table creation off, Firehose requires each destination table to exist
 * at create (glue:GetTable, measured 2026-11-02), so both tables are real
 * Iceberg tables Glue creates first (`MetadataOperation: CREATE`), which
 * writes their metadata under the bucket's `warehouse/` prefix. verify.sh
 * empties the bucket before the destroy. No record is ever put.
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
            // The confused-deputy guard Firehose's own role docs use.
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
    // go-to-k/cdkd#7902: phase 1 declares both structs disabled, phase 2
    // declares both `{}`. CDK deletes an empty object wherever a resource's
    // properties are resolved, so phase 2 writes it into the stack's resolved
    // template.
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
