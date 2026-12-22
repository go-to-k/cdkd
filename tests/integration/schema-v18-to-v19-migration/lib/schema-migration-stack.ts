import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * covers: AWS::IAM::User, AWS::IAM::AccessKey, AWS::SecretsManager::Secret, AWS::Lambda::Function
 *
 * go-to-k/cdkd#8841: a secret and a function's environment variable read an access key's
 * SecretAccessKey, so a rollback of a rotation whose reader updates started keeps the new key.
 * CDKD_TEST_SERIAL rotates the key (a replacement). CDKD_TEST_TAG_REJECTED=true
 * gives both readers a tag value over the 256-character limit: each update applies the new key's
 * secret, then its tag write is rejected, so it fails after it landed. CDKD_TEST_SECRET_PLAIN=true
 * makes both values literals, so neither reads the key. CDKD_TEST_FN_TAG_REJECTED=true rejects
 * only the function's tag, so the secret's update completes. CDKD_TEST_USER2=true moves the key to a
 * second user (a replacement). CDKD_TEST_NO_USER=true removes the user and its key, both readers
 * literals. CDKD_TEST_USER_NAME names the users per run.
 */
export class SchemaV18ToV19MigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const userName = process.env['CDKD_TEST_USER_NAME'];
    if (userName === undefined || !userName.startsWith('cdkd-schema-v18-v19-')) {
      throw new Error('CDKD_TEST_USER_NAME must name this run\'s user (cdkd-schema-v18-v19-*)');
    }
    const noUser = process.env['CDKD_TEST_NO_USER'] === 'true';
    let key: iam.AccessKey | undefined;
    if (!noUser) {
      const user = new iam.User(this, 'User', { userName });
      (user.node.defaultChild as cdk.CfnResource).overrideLogicalId('User');
      let keyUser = user;
      if (process.env['CDKD_TEST_USER2'] === 'true') {
        keyUser = new iam.User(this, 'User2', { userName: `${userName}-2` });
        (keyUser.node.defaultChild as cdk.CfnResource).overrideLogicalId('User2');
      }
      const serial = Number(process.env['CDKD_TEST_SERIAL'] ?? '1');
      key = new iam.AccessKey(this, 'Key', { user: keyUser, serial });
      (key.node.defaultChild as cdk.CfnResource).overrideLogicalId('Key');
    }

    const plain = key === undefined || process.env['CDKD_TEST_SECRET_PLAIN'] === 'true';
    const secret = new secretsmanager.Secret(this, 'Secret', {
      secretStringValue:
        plain || key === undefined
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
      environment: { KEY: plain || key === undefined ? 'not-a-key' : key.secretAccessKey.unsafeUnwrap() },
    });
    const cfnFn = fn.node.defaultChild as lambda.CfnFunction;
    cfnFn.overrideLogicalId('Fn');
    const rejected = process.env['CDKD_TEST_TAG_REJECTED'] === 'true';
    if (rejected) {
      cfnSecret.addPropertyOverride('Tags', [{ Key: 'cdkd-8841', Value: 'x'.repeat(257) }]);
    }
    if (rejected || process.env['CDKD_TEST_FN_TAG_REJECTED'] === 'true') {
      cfnFn.addPropertyOverride('Tags', [{ Key: 'cdkd-8841', Value: 'x'.repeat(257) }]);
    }
  }
}
