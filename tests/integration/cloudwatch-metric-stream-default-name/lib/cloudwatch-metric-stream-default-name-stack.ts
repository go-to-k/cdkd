import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * covers: AWS::CloudWatch::MetricStream
 * covers: AWS::KinesisFirehose::DeliveryStream
 */
export class CloudWatchMetricStreamDefaultNameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const excluding = process.env.CDKD_TEST_EXCLUDE === 'true';
    const updating = excluding || process.env.CDKD_TEST_UPDATE === 'true';

    const bucket = new s3.Bucket(this, 'MetricBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    // Without an explicit log group, the S3 destination creates a RETAINed one.
    const deliveryLogs = new logs.LogGroup(this, 'DeliveryLogs', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const delivery = new firehose.DeliveryStream(this, 'Delivery', {
      destination: new firehose.S3Bucket(bucket, {
        loggingConfig: new firehose.EnableLogging(deliveryLogs),
      }),
    });

    const role = new iam.Role(this, 'MetricStreamRole', {
      assumedBy: new iam.ServicePrincipal('streams.metrics.cloudwatch.amazonaws.com'),
    });
    delivery.grantPutRecords(role);

    // Deliberately no `name`: the case under test.
    const stream = new cloudwatch.CfnMetricStream(this, 'MetricStream', {
      firehoseArn: delivery.deliveryStreamArn,
      roleArn: role.roleArn,
      outputFormat: updating ? 'opentelemetry1.0' : 'json',
      ...(excluding
        ? { excludeFilters: [{ namespace: 'AWS/EC2' }] }
        : {
            includeFilters: updating
              ? [{ namespace: 'AWS/Lambda' }, { namespace: 'AWS/S3' }]
              : [{ namespace: 'AWS/Lambda' }],
          }),
    });
    // The role's policy must exist before the stream starts delivering.
    stream.node.addDependency(role);

    new cdk.CfnOutput(this, 'MetricStreamName', { value: stream.ref });
    new cdk.CfnOutput(this, 'MetricStreamArn', { value: stream.attrArn });
    new cdk.CfnOutput(this, 'DeliveryStreamName', { value: delivery.deliveryStreamName });
  }
}
