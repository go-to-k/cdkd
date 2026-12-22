import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';

export const LOG_GROUP_NAME = 'cdkd-import-attributes-example-8468';

// covers: AWS::IAM::ManagedPolicy
export class ImportAttributesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const policy = new iam.ManagedPolicy(this, 'Policy', {
      managedPolicyName: 'cdkd-import-attributes-example-policy',
      description: 'cdkd integ probe for import attribute persistence (issue #1098)',
      statements: [
        // Never attach this policy: verify.sh's cleanup deletes it without detaching.
        new iam.PolicyStatement({
          actions: ['s3:GetObject'],
          resources: ['arn:aws:s3:::cdkd-import-attributes-example-nonexistent/*'],
        }),
      ],
    });

    (policy.node.defaultChild as iam.CfnManagedPolicy).overrideLogicalId('Policy');

    new cdk.CfnOutput(this, 'PolicyArn', { value: policy.managedPolicyArn });

    // `ResourcePolicyDocument` is left to Cloud Control by the SDK provider, so the deploy records
    // `cc-api`.
    const logGroup = new logs.CfnLogGroup(this, 'Logs', {
      logGroupName: LOG_GROUP_NAME,
      retentionInDays: 1,
    });
    logGroup.overrideLogicalId('Logs');
    logGroup.addPropertyOverride('ResourcePolicyDocument', {
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'CdkdImportAttributes8468',
          Effect: 'Allow',
          Principal: { AWS: this.account },
          Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          Resource: `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:${LOG_GROUP_NAME}:*`,
        },
      ],
    });
  }
}
