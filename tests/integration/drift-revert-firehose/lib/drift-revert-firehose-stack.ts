import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';

/** CDKD_TEST_DEST_SWITCH=none deliberately declares no destination: cdkd must refuse that update. */
export class DriftRevertFirehoseStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'Bucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    new firehose.DeliveryStream(this, 'L2', {
      destination: new firehose.S3Bucket(bucket, {
        dataOutputPrefix: 'l2/',
        bufferingInterval: cdk.Duration.seconds(300),
        bufferingSize: cdk.Size.mebibytes(5),
        loggingConfig: new firehose.DisableLogging(),
      }),
    });

    const legacyRole = new iam.Role(this, 'LegacyRole', {
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    bucket.grantReadWrite(legacyRole);
    const source = new kinesis.Stream(this, 'Source', {
      shardCount: 1,
      encryption: kinesis.StreamEncryption.UNENCRYPTED,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    source.grantRead(legacyRole);
    const destSwitch = process.env.CDKD_TEST_DEST_SWITCH;
    const legacyDest = {
      bucketArn: bucket.bucketArn,
      roleArn: legacyRole.roleArn,
      prefix:
        destSwitch === 'extended' ? 'switched/' : destSwitch === 'back' ? 'back/' : 'legacy/',
      bufferingHints: { intervalInSeconds: 300, sizeInMBs: 5 },
      compressionFormat: 'GZIP',
    };
    const legacy = new firehose.CfnDeliveryStream(this, 'Legacy', {
      deliveryStreamType: 'DirectPut',
      ...(destSwitch === 'none'
        ? {}
        : destSwitch === 'extended'
          ? { extendedS3DestinationConfiguration: legacyDest }
          : { s3DestinationConfiguration: legacyDest }),
    });
    legacy.node.addDependency(legacyRole);

    // Firehose reaches ACTIVE against an unreachable HEC endpoint. The token is a placeholder, not
    // a credential.
    if (process.env.CDKD_TEST_SPLUNK === '1') {
      const splunk = new firehose.CfnDeliveryStream(this, 'Splunk', {
        deliveryStreamType: 'DirectPut',
        splunkDestinationConfiguration: {
          hecEndpoint: 'https://splunk.example.com:8088',
          hecEndpointType: 'Raw',
          hecToken: '00000000-0000-0000-0000-000000000000',
          s3BackupMode: 'FailedEventsOnly',
          s3Configuration: {
            bucketArn: bucket.bucketArn,
            roleArn: legacyRole.roleArn,
            prefix: 'splunk/',
            compressionFormat: 'UNCOMPRESSED',
            bufferingHints: { intervalInSeconds: 300, sizeInMBs: 5 },
          },
        },
      });
      splunk.node.addDependency(legacyRole);

      const bare = new firehose.CfnDeliveryStream(this, 'LegacyBare', {
        deliveryStreamType: 'DirectPut',
        s3DestinationConfiguration: { ...legacyDest, prefix: 'bare/' },
      });
      bare.node.addDependency(legacyRole);

      const http = new firehose.CfnDeliveryStream(this, 'HttpEndpoint', {
        deliveryStreamType: 'DirectPut',
        httpEndpointDestinationConfiguration: {
          endpointConfiguration: { url: 'https://endpoint.example.com/ingest', name: 'probe' },
          roleArn: legacyRole.roleArn,
          s3BackupMode: 'FailedDataOnly',
          s3Configuration: {
            bucketArn: bucket.bucketArn,
            roleArn: legacyRole.roleArn,
            prefix: 'http/',
            compressionFormat: 'UNCOMPRESSED',
            bufferingHints: { intervalInSeconds: 300, sizeInMBs: 5 },
          },
        },
      });
      http.node.addDependency(legacyRole);
    }

    new lambda.Function(this, 'Processor', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async (e) => ({ records: [] });'),
      logGroup: new logs.LogGroup(this, 'ProcessorLogs', {
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        retention: logs.RetentionDays.ONE_DAY,
      }),
    });
  }
}
