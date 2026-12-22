import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * covers: AWS::IAM::User, AWS::IAM::AccessKey, AWS::SecretsManager::Secret, AWS::Lambda::Function
 *
 * go-to-k/cdkd#8841: a secret and a function's environment variable hold an access key's
 * SecretAccessKey; the variable cannot be read back verbatim, so only the function's completed
 * update declaring its write proves it off a held key.
 * CDKD_TEST_SERIAL rotates the key (a replacement). CDKD_TEST_TAG_REJECTED=true
 * gives both readers a tag value over the 256-character limit: each update applies the new key's
 * secret, then its tag write is rejected, so it fails after it landed. CDKD_TEST_SECRET_PLAIN=true
 * makes both values literals, so neither reads the key. CDKD_TEST_USER_NAME names the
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

    const plain = process.env['CDKD_TEST_SECRET_PLAIN'] === 'true';
    const secret = new secretsmanager.Secret(this, 'Secret', {
      secretStringValue:
        plain
          ? cdk.SecretValue.unsafePlainText('not-a-key')
          : key.secretAccessKey,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const cfnSecret = secret.node.defaultChild as secretsmanager.CfnSecret;
    cfnSecret.overrideLogicalId('Secret');
    // Per-run names, so the teardown deletes only this run's function and role.
    const role = new iam.Role(this, 'FnRole', {
      roleName: `${userName}-fn-role`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });
    (role.node.defaultChild as cdk.CfnResource).overrideLogicalId('FnRole');
    const fn = new lambda.Function(this, 'Fn', {
      functionName: `${userName}-fn`,
      role,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      environment: { K: plain ? 'not-a-key' : key.secretAccessKey.unsafeUnwrap() },
    });
    const cfnFn = fn.node.defaultChild as lambda.CfnFunction;
    cfnFn.overrideLogicalId('Fn');
    if (process.env['CDKD_TEST_TAG_REJECTED'] === 'true') {
      cfnSecret.addPropertyOverride('Tags', [{ Key: 'cdkd-8841', Value: 'x'.repeat(257) }]);
      cfnFn.addPropertyOverride('Tags', [{ Key: 'cdkd-8841', Value: 'x'.repeat(257) }]);
    }
  }
}
