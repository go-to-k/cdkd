import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * A nested stack: its queue is changed out of band too, so the nested
 * record's baseline is checked as well as the root's.
 */
class ChildStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);
    new sqs.Queue(this, 'ChildQueue', { visibilityTimeout: cdk.Duration.seconds(45) });
  }
}

/**
 * A CloudFormation stack changed OUT OF BAND while CloudFormation still
 * manages it, then migrated with `cdkd import --migrate-from-cloudformation`
 * (issue #8654). The import records the properties CloudFormation deployed
 * (#6840), so the next deploy leaves the out-of-band values alone, as
 * CloudFormation does; `cdkd drift` must report them, as CloudFormation's
 * drift detection does.
 *
 * covers: AWS::SQS::Queue
 * covers: AWS::Logs::LogGroup
 * covers: AWS::IAM::ManagedPolicy
 * covers: AWS::CloudFormation::Stack
 */
export class ImportMigrateCfnDriftStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new sqs.Queue(this, 'Queue', { visibilityTimeout: cdk.Duration.seconds(60) });
    new logs.LogGroup(this, 'Logs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new iam.ManagedPolicy(this, 'ReadPolicy', {
      statements: [
        new iam.PolicyStatement({
          actions: ['sqs:GetQueueAttributes'],
          resources: [`arn:${cdk.Aws.PARTITION}:sqs:${this.region}:${this.account}:cdkd-integ-none`],
        }),
      ],
    });
    new ChildStack(this, 'Child');
  }
}
