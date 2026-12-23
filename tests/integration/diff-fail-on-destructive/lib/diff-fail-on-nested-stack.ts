import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * A nested stack whose resources read parent values the same deploy moves:
 * one in place (an SSM parameter's Value), one through a sibling nested stack.
 *
 * covers: AWS::CloudFormation::Stack, AWS::IAM::Policy, AWS::SQS::Queue, AWS::SSM::Parameter
 */
export class DiffFailOnNestedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const moved = process.env.CDKD_TEST_UPDATE === 'nested-moved';
    const queueMoved = process.env.CDKD_TEST_UPDATE === 'nested-queue-moved';
    const prefix = `cdkd-9031-${process.env.CDKD_INTEG_RUN_ID ?? 'local'}`;

    const allowed = new ssm.CfnParameter(this, 'Allowed', {
      type: 'String',
      value: moved || queueMoved ? '*' : 'arn:aws:s3:::cdkd-integ-none/*',
    });
    const queueName = new ssm.CfnParameter(this, 'QueueNameParam', {
      type: 'String',
      value: `${prefix}-${queueMoved ? 'b' : 'a'}`,
    });

    const relay = new cdk.NestedStack(this, 'Relay');
    const relayed = new ssm.CfnParameter(relay, 'Relayed', {
      type: 'String',
      value: queueName.attrValue,
    });

    const reader = new cdk.NestedStack(this, 'Reader');
    const role = new iam.Role(reader, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    role.addToPolicy(
      new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [allowed.attrValue] })
    );
    new sqs.CfnQueue(reader, 'Named', { queueName: relayed.attrValue });
  }
}
