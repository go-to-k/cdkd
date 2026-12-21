import * as cdk from 'aws-cdk-lib';
import * as groundstation from 'aws-cdk-lib/aws-groundstation';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import type { Construct } from 'constructs';

/**
 * Issue #8803: an `AWS::GroundStation::Config` with a `TelemetrySinkConfig`,
 * created in the same deploy as its `KinesisRoleArn` role. Ground Station
 * validates the stream through the role and, seconds after the role's create,
 * refuses with "Unable to validate provided Kinesis Data Stream." Measured 3/3
 * fresh-role failures before the fix; a fresh stream beside an older role
 * succeeded. CloudFormation deploys this stack.
 *
 * covers: AWS::GroundStation::Config
 */
export class GroundstationTelemetrySinkStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const stream = new kinesis.CfnStream(this, 'Stream', { shardCount: 1 });

    const role = new iam.CfnRole(this, 'KinesisRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'groundstation.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
      policies: [
        {
          policyName: 'telemetry',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: ['kinesis:PutRecord', 'kinesis:PutRecords', 'kinesis:DescribeStream'],
                Resource: stream.attrArn,
              },
            ],
          },
        },
      ],
    });

    new groundstation.CfnConfig(this, 'TelemetrySink', {
      name: 'cdkdgstelemetrysink',
      configData: {
        telemetrySinkConfig: {
          telemetrySinkType: 'KINESIS_DATA_STREAM',
          telemetrySinkData: {
            kinesisDataStreamData: {
              kinesisRoleArn: role.attrArn,
              kinesisDataStreamArn: stream.attrArn,
            },
          },
        },
      },
    });
  }
}
