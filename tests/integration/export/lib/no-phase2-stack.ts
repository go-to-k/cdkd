import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7436: a stack with nothing for phase 2 to create (no
 * `Custom::*`, no `AWS::IAM::Policy`, no queue or topic policy), and an output
 * with an export. Phase 1's IMPORT refuses `Outputs`, so the export must still
 * submit phase 2's UPDATE for the CloudFormation stack to hold them;
 * verify.sh asserts the output and its export after the export.
 */
export class NoPhase2Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const queue = new sqs.Queue(this, 'Queue', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'QueueName', {
      value: queue.queueName,
      exportName: `${this.stackName}-QueueName`,
    });
  }
}
