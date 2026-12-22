import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * verify.sh creates the secret: a literal in the template (unsafePlainText) is persisted to state
 * regardless of redaction.
 */
export class RetainOrphanSecretStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env['CDKD_TEST_SECRET_ORPHAN'] ?? 'fixed';
    const secretName = process.env['CDKD_TEST_SECRET_NAME'] ?? 'cdkd-placeholder-secret';

    const parameter = new ssm.StringParameter(this, 'OrphanedParameter', {
      stringValue: `{{resolve:secretsmanager:${secretName}:SecretString}}`,
      description: 'Retain resource whose orphan record must not carry the plaintext',
    });
    parameter.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const queue = new sqs.CfnQueue(this, 'Gate', {
      messageRetentionPeriod: mode === 'fail' ? 1 : 60,
    });
    // The parameter must exist before the queue fails, or the rollback has nothing to orphan.
    queue.node.addDependency(parameter);

    new cdk.CfnOutput(this, 'ParameterName', { value: parameter.parameterName });
  }
}
