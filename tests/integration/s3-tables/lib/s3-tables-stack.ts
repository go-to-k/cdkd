import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3tables from 'aws-cdk-lib/aws-s3tables';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';

export class S3TablesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const teamTag = process.env.CDKD_S3T_TEAM ?? 'platform';
    const tableName = process.env.CDKD_S3T_TABLE_NAME ?? 'cdkd_integ_tbl';
    const tableNamespace = process.env.CDKD_S3T_TABLE_NS ?? 'cdkd_integ_ns';

    const configUpdated = process.env.CDKD_S3T_TEAM !== undefined;
    const loggingRemoved = process.env.CDKD_S3T_TABLE_NAME !== undefined;

    const tableBucketName = `${this.stackName}-table-bucket`.toLowerCase();

    // The policy uses a built ARN, not a reference, so TableBucket can depend on the policy
    // without a cycle.
    const logBucket = new s3.Bucket(this, 'LogBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    logBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('logging.s3.amazonaws.com')],
        actions: ['s3:PutObject'],
        resources: [logBucket.arnForObjects('*')],
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: {
            'aws:SourceArn': `arn:${this.partition}:s3tables:${this.region}:${this.account}:bucket/${tableBucketName}`,
          },
        },
      })
    );

    const tableBucket = new s3tables.CfnTableBucket(this, 'TableBucket', {
      tableBucketName,
      // Non-default values, so verify.sh's readback proves they reached AWS.
      storageClassConfiguration: { storageClass: 'INTELLIGENT_TIERING' },
      ...(configUpdated ? {} : { metricsConfiguration: { status: 'Enabled' } }),
      unreferencedFileRemoval: {
        status: 'Enabled',
        unreferencedDays: configUpdated ? 6 : 5,
        noncurrentDays: 7,
      },
    });
    if (!loggingRemoved) {
      tableBucket.addPropertyOverride('LoggingConfiguration', {
        TargetBucket: logBucket.bucketName,
        TargetPrefix: configUpdated ? 'cdkd-logs-v2/' : 'cdkd-logs-v1/',
        TargetObjectKeyFormat: {
          PartitionedPrefix: {
            PartitionDateSource: configUpdated ? 'DeliveryTime' : 'EventTime',
          },
        },
      });
    }
    tableBucket.node.addDependency(logBucket.policy!);

    cdk.Tags.of(tableBucket).add('bucket-env', 'cdkd-integ');
    cdk.Tags.of(tableBucket).add('bucket-team', teamTag);

    const namespace = new s3tables.CfnNamespace(this, 'Namespace', {
      tableBucketArn: tableBucket.attrTableBucketArn,
      namespace: 'cdkd_integ_ns',
    });
    namespace.addDependency(tableBucket);

    const namespace2 = new s3tables.CfnNamespace(this, 'Namespace2', {
      tableBucketArn: tableBucket.attrTableBucketArn,
      namespace: 'cdkd_integ_ns2',
    });
    namespace2.addDependency(tableBucket);

    // Set only these props: an SDK-unwired property would flip routing to Cloud Control.
    const table = new s3tables.CfnTable(this, 'Table', {
      tableBucketArn: tableBucket.attrTableBucketArn,
      namespace: tableNamespace,
      tableName,
      openTableFormat: 'ICEBERG',
    });
    table.addDependency(namespace);
    table.addDependency(namespace2);

    const tableRefReader = new ssm.CfnParameter(this, 'TableRefParam', {
      name: `/${this.stackName}/table-ref`,
      type: 'String',
      value: table.ref,
    });
    tableRefReader.addDependency(table);

    cdk.Tags.of(table).add('env', 'cdkd-integ');
    cdk.Tags.of(table).add('team', teamTag);

    const ICEBERG_TABLE_NAME = 'cdkd_integ_cc_tbl';
    const icebergTable = new s3tables.CfnTable(this, 'IcebergTable', {
      tableBucketArn: tableBucket.attrTableBucketArn,
      namespace: 'cdkd_integ_ns',
      tableName: ICEBERG_TABLE_NAME,
      openTableFormat: 'ICEBERG',
      icebergMetadata: {
        icebergSchema: {
          schemaFieldList: [
            { name: 'id', type: 'int', required: true },
            { name: 'name', type: 'string' },
          ],
        },
      },
      storageClassConfiguration: { storageClass: 'INTELLIGENT_TIERING' },
      compaction: configUpdated
        ? { status: 'enabled', targetFileSizeMb: 256 }
        : { status: 'disabled' },
      snapshotManagement: { status: 'enabled', minSnapshotsToKeep: 2, maxSnapshotAgeHours: 200 },
    });
    icebergTable.addDependency(namespace);

    const refConsumer = new ssm.CfnParameter(this, 'IcebergTableRefParam', {
      name: `/${this.stackName}/iceberg-table-ref`,
      type: 'String',
      value: icebergTable.ref,
    });
    refConsumer.addDependency(icebergTable);

    new cdk.CfnOutput(this, 'LogBucketName', {
      value: logBucket.bucketName,
      description: 'The TableBucket logging target (issue #6167)',
    });
    new cdk.CfnOutput(this, 'TableBucketArn', {
      value: tableBucket.attrTableBucketArn,
      description: 'S3 Table Bucket ARN',
    });
    new cdk.CfnOutput(this, 'TableRef', {
      value: table.ref,
      description: 'Ref of the SDK-routed table (expect the TableArn output)',
    });
    new cdk.CfnOutput(this, 'TableArn', {
      value: table.attrTableArn,
      description: 'S3 Table ARN',
    });
    new cdk.CfnOutput(this, 'IcebergTableRef', {
      value: icebergTable.ref,
      description: 'Ref of the IcebergMetadata table (expect the TableARN)',
    });
    new cdk.CfnOutput(this, 'IcebergTableArn', {
      value: icebergTable.attrTableArn,
      description: 'The TableARN the Ref should resolve to',
    });
    new cdk.CfnOutput(this, 'IcebergTableName', {
      value: ICEBERG_TABLE_NAME,
      description: 'The table name the Ref must NOT resolve to',
    });
    new cdk.CfnOutput(this, 'IcebergTableRefParamName', {
      value: refConsumer.name!,
      description: 'The SSM parameter whose value is Ref(IcebergTable)',
    });
  }
}
