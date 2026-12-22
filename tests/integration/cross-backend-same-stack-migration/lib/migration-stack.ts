import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export interface MigrationStackProps extends cdk.StackProps {
  withRole: boolean;
  retainLogGroup?: boolean;
}

/**
 * covers: AWS::IAM::Role
 * covers: AWS::SQS::Queue
 * covers: AWS::Logs::LogGroup
 * covers: AWS::SSM::Parameter
 */
export class MigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MigrationStackProps) {
    super(scope, id, props);

    if (props.withRole) {
      new iam.Role(this, 'Role', {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      });
    }

    const queue = new sqs.Queue(this, 'Queue', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    if (process.env.CDKD_4705_DROP_LOGGROUP !== '1') {
      new logs.LogGroup(this, 'LogGroup', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: props.retainLogGroup === true ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      });
    }

    if (process.env.CDKD_4705_FAIL_LATER === '1') {
      const failLater = new ssm.CfnParameter(this, 'FailLater', {
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      failLater.node.addDependency(queue);
    }
  }
}
