import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as athena from 'aws-cdk-lib/aws-athena';

export class DataAnalyticsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updateMode = process.env.CDKD_TEST_UPDATE === 'true';

    // autoDeleteObjects lets destroy empty the Iceberg metadata written under
    // s3://<bucket>/iceberg/.
    const bucket = new s3.Bucket(this, 'ResultsBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const databaseParameters: Record<string, string> = { keep_me: 'yes' };
    if (!updateMode) {
      databaseParameters.drop_me = 'phase-1-only';
    }

    const database = new glue.CfnDatabase(this, 'AnalyticsDb', {
      catalogId: this.account,
      databaseInput: {
        name: `${this.stackName}-analytics-db`.toLowerCase(),
        description: updateMode ? 'phase-2 update' : 'phase-1 create',
        parameters: databaseParameters,
      },
    });

    const eventsParameters: Record<string, string> = { classification: 'json' };
    if (!updateMode) {
      eventsParameters.owner_team = 'analytics';
    }

    const table = new glue.CfnTable(this, 'EventsTable', {
      catalogId: this.account,
      databaseName: database.ref,
      tableInput: {
        name: 'events',
        tableType: 'EXTERNAL_TABLE',
        parameters: eventsParameters,
        storageDescriptor: {
          columns: [
            { name: 'event_id', type: 'string' },
            { name: 'timestamp', type: 'timestamp' },
            { name: 'payload', type: 'string' },
          ],
          location: `s3://${bucket.bucketName}/events/`,
          inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
          outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
          serdeInfo: {
            serializationLibrary: 'org.openx.data.jsonserde.JsonSerDe',
          },
        },
      },
    });

    new glue.CfnTable(this, 'IcebergTable', {
      catalogId: this.account,
      databaseName: database.ref,
      openTableFormatInput: { icebergInput: { metadataOperation: 'CREATE', version: '2' } },
      tableInput: {
        name: 'events_iceberg',
        tableType: 'EXTERNAL_TABLE',
        // Change only this in phase 2: `Parameters` is never declared, so every live entry is
        // AWS-authored.
        description: updateMode ? 'phase-2 update' : 'phase-1 create',
        storageDescriptor: {
          columns: [
            { name: 'event_id', type: 'string' },
            { name: 'ts', type: 'timestamp' },
          ],
          location: `s3://${bucket.bucketName}/iceberg/`,
        },
      },
    });

    const workGroup = new athena.CfnWorkGroup(this, 'AnalyticsWorkGroup', {
      name: `${this.stackName}-workgroup`,
      state: 'ENABLED',
      workGroupConfiguration: {
        resultConfiguration: {
          outputLocation: `s3://${bucket.bucketName}/athena-results/`,
        },
      },
    });

    // `workGroup.name` is a literal, not a Ref, so it creates no dependency edge.
    const sampleQuery = new athena.CfnNamedQuery(this, 'SampleQuery', {
      database: database.ref,
      queryString: 'SELECT event_id, timestamp FROM events LIMIT 10',
      name: `${this.stackName}-sample-query`,
      workGroup: workGroup.name,
    });
    sampleQuery.addDependency(workGroup);

    new cdk.CfnOutput(this, 'WorkGroupName', {
      value: workGroup.name,
      description: 'Athena WorkGroup name',
    });

    new cdk.CfnOutput(this, 'DatabaseName', {
      value: database.ref,
      description: 'Glue Database name',
    });

    new cdk.CfnOutput(this, 'IcebergTableName', {
      value: 'events_iceberg',
      description: 'Glue Iceberg table name (OpenTableFormatInput backfill)',
    });

    new cdk.CfnOutput(this, 'BucketName', {
      value: bucket.bucketName,
      description: 'S3 results bucket name',
    });
  }
}
