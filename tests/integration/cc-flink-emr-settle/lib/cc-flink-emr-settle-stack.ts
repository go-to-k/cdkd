import * as cdk from 'aws-cdk-lib';
import * as emrserverless from 'aws-cdk-lib/aws-emrserverless';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesisanalytics from 'aws-cdk-lib/aws-kinesisanalytics';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * CDKD_TEST_PHASE: `base`, `broken` (changes the EMR application, then fails on a queue so the
 * deploy rolls back) or `described` (changes the Flink description).
 *
 * covers: AWS::KinesisAnalyticsV2::Application
 * covers: AWS::EMRServerless::Application
 */
export class CcFlinkEmrSettleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'base';

    const code = new Asset(this, 'Code', { path: 'code' });
    const role = new iam.Role(this, 'FlinkRole', {
      assumedBy: new iam.ServicePrincipal('kinesisanalytics.amazonaws.com'),
    });
    code.grantRead(role);
    const flink = new kinesisanalytics.CfnApplicationV2(this, 'Flink', {
      runtimeEnvironment: 'FLINK-1_20',
      serviceExecutionRole: role.roleArn,
      applicationDescription: phase === 'described' ? 'two' : 'one',
      applicationConfiguration: {
        applicationCodeConfiguration: {
          codeContentType: 'ZIPFILE',
          codeContent: {
            s3ContentLocation: {
              bucketArn: `arn:${this.partition}:s3:::${code.s3BucketName}`,
              fileKey: code.s3ObjectKey,
            },
          },
        },
        applicationSnapshotConfiguration: { snapshotsEnabled: false },
        flinkApplicationConfiguration: {
          parallelismConfiguration: {
            configurationType: 'CUSTOM',
            parallelism: 2,
            parallelismPerKpu: 1,
            autoScalingEnabled: false,
          },
        },
      },
    });
    flink.node.addDependency(role);

    // No Disk: EMR fills in 20 GB inside the list element.
    const emr = new emrserverless.CfnApplication(this, 'Emr', {
      name: `${id}-emr`,
      type: 'SPARK',
      releaseLabel: 'emr-7.5.0',
      maximumCapacity: { cpu: '16 vCPU', memory: '64 GB' },
      ...(phase !== 'broken' && {
        initialCapacity: [
          {
            key: 'Driver',
            value: { workerCount: 1, workerConfiguration: { cpu: '2 vCPU', memory: '4 GB' } },
          },
        ],
      }),
    });

    if (phase === 'broken') {
      const boom = new sqs.CfnQueue(this, 'Boom', {
        redrivePolicy: { deadLetterTargetArn: 'not-an-arn', maxReceiveCount: 0 },
      });
      boom.node.addDependency(emr);
    }
  }
}
