import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Queue is named from the secret so its physical id holds the value and the capture can prove the
 * secret version.
 */
export class SchemaV11ToV12MigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const secret = process.env.CDKD_V12_SECRET ?? 'cdkd-integ/schema-v11-to-v12/unset';
    const prefix = process.env.CDKD_V12_PREFIX ?? '/cdkd-integ/schema-v11-to-v12/unset';

    const queue = new sqs.CfnQueue(this, 'Queue', {
      queueName: `{{resolve:secretsmanager:${secret}:SecretString:queue}}`,
    });
    queue.overrideLogicalId('Queue');

    const reader = new ssm.CfnParameter(this, 'Reader', {
      name: `${prefix}/reader`,
      type: 'String',
      value: queue.attrArn,
      description:
        process.env.CDKD_V12_READER_EDIT === '1' ? 'cdkd integ: edited' : 'cdkd integ: initial',
    });
    reader.overrideLogicalId('Reader');

    const holder = new ssm.CfnParameter(this, 'PasswordHolder', {
      name: `${prefix}/password-holder`,
      type: 'String',
      value: `{{resolve:secretsmanager:${secret}:SecretString:password}}`,
    });
    holder.overrideLogicalId('PasswordHolder');

    const plain = new ssm.CfnParameter(this, 'Plain', {
      name: `${prefix}/plain`,
      type: 'String',
      value: 'schema-v12-plain-control',
    });
    plain.overrideLogicalId('Plain');

    new cdk.CfnOutput(this, 'QueueArn', { value: queue.attrArn });
  }
}
