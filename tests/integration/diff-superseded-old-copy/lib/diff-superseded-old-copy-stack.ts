import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * Use an IAM role, not an SSM parameter: replacing a stateful parameter needs
 * `--force-stateful-recreation`.
 */
export class DiffSupersededOldCopyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(',').filter(Boolean));

    const role = new iam.Role(this, 'Role', {
      roleName: modes.has('rename') ? 'cdkd-integ-7235-role-b' : 'cdkd-integ-7235-role-a',
      description: modes.has('desc') ? 'old copy probe v2' : 'old copy probe',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });

    // go-to-k/cdkd#9244: enforceSSL adds a BucketPolicy, recorded under the bucket's name.
    const bucket = modes.has('bucket')
      ? new s3.Bucket(this, 'PolicyBucket', {
          bucketName: `cdkd-integ-9244-${this.account}-${this.region}-${modes.has('bucketb') ? 'b' : 'a'}`,
          enforceSSL: true,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        })
      : undefined;

    // go-to-k/cdkd#9511: a type outside the adoption name table.
    const document = modes.has('doc')
      ? new ssm.CfnDocument(this, 'Document', {
          name: `cdkd-integ-9511-doc-${modes.has('docb') ? 'b' : 'a'}`,
          documentType: 'Command',
          content: {
            schemaVersion: '2.2',
            description: 'old copy probe',
            mainSteps: [
              { action: 'aws:runShellScript', name: 'noop', inputs: { runCommand: ['true'] } },
            ],
          },
        })
      : undefined;

    if (modes.has('fail')) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(role.node.defaultChild as cdk.CfnResource);
      if (document !== undefined) failing.addDependency(document);
      // The policy moves to the new bucket before the deploy fails.
      if (bucket?.policy !== undefined) {
        failing.addDependency(bucket.policy.node.defaultChild as cdk.CfnResource);
      }
    }
  }
}
