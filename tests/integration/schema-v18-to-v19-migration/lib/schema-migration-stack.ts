import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * covers: AWS::IAM::User, AWS::IAM::AccessKey, AWS::SecretsManager::Secret
 *
 * go-to-k/cdkd#8841: a secret holds an access key's SecretAccessKey.
 * CDKD_TEST_SERIAL rotates the key (a replacement). CDKD_TEST_TAG_REJECTED=true
 * gives the secret a tag value over Secrets Manager's 256-character limit:
 * UpdateSecret applies the new key's secret, then TagResource is rejected, so
 * the secret's update fails after it landed. CDKD_TEST_SECRET_PLAIN=true makes
 * the secret a literal, so it no longer reads the key. CDKD_TEST_USER_NAME names the
 * user per run.
 */
export class SchemaV18ToV19MigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const userName = process.env['CDKD_TEST_USER_NAME'];
    if (userName === undefined || !userName.startsWith('cdkd-schema-v18-v19-')) {
      throw new Error('CDKD_TEST_USER_NAME must name this run\'s user (cdkd-schema-v18-v19-*)');
    }
    const user = new iam.User(this, 'User', { userName });
    (user.node.defaultChild as cdk.CfnResource).overrideLogicalId('User');

    const serial = Number(process.env['CDKD_TEST_SERIAL'] ?? '1');
    const key = new iam.AccessKey(this, 'Key', { user, serial });
    (key.node.defaultChild as cdk.CfnResource).overrideLogicalId('Key');

    const secret = new secretsmanager.Secret(this, 'Secret', {
      secretStringValue:
        process.env['CDKD_TEST_SECRET_PLAIN'] === 'true'
          ? cdk.SecretValue.unsafePlainText('not-a-key')
          : key.secretAccessKey,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const cfnSecret = secret.node.defaultChild as secretsmanager.CfnSecret;
    cfnSecret.overrideLogicalId('Secret');
    if (process.env['CDKD_TEST_TAG_REJECTED'] === 'true') {
      cfnSecret.addPropertyOverride('Tags', [{ Key: 'cdkd-8841', Value: 'x'.repeat(257) }]);
    }
  }
}
