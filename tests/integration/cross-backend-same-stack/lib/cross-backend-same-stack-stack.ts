import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * covers: AWS::IAM::Role
 * covers: AWS::SQS::Queue
 * covers: AWS::Logs::LogGroup
 * covers: AWS::KMS::Key
 * covers: AWS::SSM::Parameter
 */
export class CrossBackendSameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    if (process.env.CDKD_4705_B_AUTOROLLBACK === '1') {
      const queue = new sqs.Queue(this, 'Queue', {
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const failLater = new ssm.CfnParameter(this, 'FailLater', {
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      failLater.node.addDependency(queue);
      return;
    }

    if (process.env.CDKD_4705_B_MINIMAL === '1') {
      new ssm.StringParameter(this, 'MinimalParam', { stringValue: 'cdkd-4705-settle-arm' });
      return;
    }

    const retention = Number(process.env.CDKD_4705_RETENTION_DAYS ?? '7') as logs.RetentionDays;

    // Phase 2b omits the Role: its native EntityAlreadyExists could fail the deploy before the
    // queue and log group reach their refusal.
    if (process.env.CDKD_4705_B_NO_ROLE !== '1') {
      new iam.Role(this, 'Role', {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      });
    }

    new sqs.Queue(this, 'Queue', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new logs.LogGroup(this, 'LogGroup', {
      retention,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    new kms.Key(this, 'Key', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });
  }
}
