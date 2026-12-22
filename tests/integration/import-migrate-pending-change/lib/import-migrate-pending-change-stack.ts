import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::Policy
 * covers: AWS::IAM::ManagedPolicy
 */
export class ImportMigratePendingChangeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const widened = process.env.CDKD_TEST_UPDATE === 'true';
    const pattern = (suffix: string): string =>
      `arn:${cdk.Aws.PARTITION}:lambda:${this.region}:${this.account}:function:cdkd-integ-pending-${suffix}`;
    const sourceArns = widened ? [pattern('a'), pattern('b')] : pattern('a');

    const role = new iam.Role(this, 'TrustRole', {
      roleName: `cdkd-integ-pending-change-${this.region}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com', {
        conditions: { StringLike: { 'aws:SourceArn': sourceArns } },
      }),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sqs:GetQueueAttributes'],
        resources: ['*'],
      })
    );

    new iam.Role(this, 'UnnamedRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com', {
        conditions: { StringLike: { 'aws:SourceArn': sourceArns } },
      }),
    });
    new iam.ManagedPolicy(this, 'UnnamedPolicy', {
      statements: [
        new iam.PolicyStatement({
          actions: widened
            ? ['sqs:GetQueueAttributes', 'sqs:GetQueueUrl']
            : ['sqs:GetQueueAttributes'],
          resources: ['*'],
        }),
      ],
    });
  }
}
