import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Fixture for issue #1323: the AWS::IAM::AccessKey SDK provider.
 *
 * The documented CDK pattern for CI credentials: an IAM user, an access key,
 * and the key's create-time-only SecretAccessKey piped into a Secrets Manager
 * secret via `Fn::GetAtt` — the attribute IAM returns ONLY from
 * CreateAccessKey, so this exercises the provider's cached-attribute
 * resolution end to end.
 *
 * CREATE: user + key (Active) + secret holding the SecretAccessKey.
 * UPDATE (CDKD_TEST_UPDATE=true): flips the key Status to Inactive — the only
 * in-place-mutable property per the registry schema (UserName / Serial are
 * createOnly). The cached SecretAccessKey must SURVIVE the update (the
 * provider omits attributes on update so the create-time secret is not wiped).
 * The same update moves the user and a group to another `Path`, which is
 * mutable in place (#3723: cdkd used to drop it on update).
 *
 * The user also has a console login profile (go-to-k/cdkd#6755): verify.sh
 * flips its PasswordResetRequired out of band and expects drift.
 *
 * go-to-k/cdkd#7388 (diff only, never deployed): CDKD_TEST_ROTATE=true bumps
 * the key's Serial (a rotation, the old secret on the diff's old side), and
 * CDKD_TEST_SECRET_SUFFIX=true appends `-x` to the secret's value (the new
 * side resolved from the recorded attribute). Neither may print the key.
 *
 * go-to-k/cdkd#7409: a credential leaving its stack through an Output stays
 * masked. A nested child holds a second key on the same user; the parent reads
 * its SecretAccessKey through the child's Output into an SSM parameter. The
 * first key's SecretAccessKey is exported, and `CdkdIamAccessKeyConsumer`
 * imports it into another SSM parameter. CDKD_TEST_CONSUMER_SUFFIX=true (diff
 * only, never deployed) appends `-x` to both parameters' values.
 */
export const KEY_SECRET_EXPORT = 'CdkdIamAccessKeySecretExport-7409';
const consumerSuffix = (value: string): string =>
  process.env.CDKD_TEST_CONSUMER_SUFFIX === 'true' ? cdk.Fn.join('', [value, '-x']) : value;

/** go-to-k/cdkd#7409: the nested child holding the second key. */
class NestedKeyChild extends cdk.NestedStack {
  public readonly secretAccessKey: string;

  constructor(scope: Construct, id: string, props: cdk.NestedStackProps & { userName: string }) {
    super(scope, id, props);
    // A fixed child state key: `cdkd/<parent>~NestedKeyChild/<region>/`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('NestedKeyChild');
    const key = new iam.AccessKey(this, 'NestedKey', {
      user: iam.User.fromUserName(this, 'KeyUser', props.userName),
    });
    this.secretAccessKey = key.secretAccessKey.unsafeUnwrap();
  }
}

/** go-to-k/cdkd#7409: reads the exported SecretAccessKey through Fn::ImportValue. */
export class IamAccessKeyConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const param = new ssm.StringParameter(this, 'ImportedKeyParam', {
      parameterName: '/cdkd-iam-access-key/imported-key-7409',
      stringValue: consumerSuffix(cdk.Fn.importValue(KEY_SECRET_EXPORT)),
    });
    (param.node.defaultChild as cdk.CfnResource).overrideLogicalId('ImportedKeyParam');
  }
}

export class IamAccessKeyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const path = isUpdate ? '/cdkd-moved/' : undefined;

    // go-to-k/cdkd#6755: a console login profile, so drift reads its
    // PasswordResetRequired back. The password is a generated secret, read by
    // a plain-NAME dynamic reference (a CDK token would render an Fn::Join), so
    // cdkd persists the reference and never the value; the explicit dependency
    // stands in for the edge a name reference does not create.
    const loginPassword = new secretsmanager.Secret(this, 'CiLoginPassword', {
      secretName: 'cdkd-iam-access-key-login-password',
      generateSecretString: { passwordLength: 32 },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const user = new iam.User(this, 'CiUser', {
      userName: 'cdkd-iam-access-key-user',
      path,
      password: cdk.SecretValue.secretsManager('cdkd-iam-access-key-login-password'),
      passwordResetRequired: false,
    });
    user.node.addDependency(loginPassword);

    new iam.Group(this, 'CiGroup', {
      groupName: 'cdkd-iam-access-key-group',
      path,
    });

    const key = new iam.AccessKey(this, 'CiKey', {
      user,
      status: isUpdate ? iam.AccessKeyStatus.INACTIVE : iam.AccessKeyStatus.ACTIVE,
      ...(process.env.CDKD_TEST_ROTATE === 'true' && { serial: 2 }),
    });

    const secret = new secretsmanager.Secret(this, 'CiSecret', {
      secretName: 'cdkd-iam-access-key-secret',
      secretStringValue:
        process.env.CDKD_TEST_SECRET_SUFFIX === 'true'
          ? cdk.SecretValue.unsafePlainText(cdk.Fn.join('', [key.secretAccessKey.unsafeUnwrap(), '-x']))
          : key.secretAccessKey,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // go-to-k/cdkd#7409: the second key, in a nested child, read up through
    // the child's Output; and the first key exported for the consumer stack.
    const child = new NestedKeyChild(this, 'NestedKeyChild', { userName: user.userName });
    const nestedParam = new ssm.StringParameter(this, 'NestedKeyParam', {
      parameterName: '/cdkd-iam-access-key/nested-key-7409',
      stringValue: consumerSuffix(child.secretAccessKey),
    });
    (nestedParam.node.defaultChild as cdk.CfnResource).overrideLogicalId('NestedKeyParam');
    new cdk.CfnOutput(this, 'KeySecretExport', {
      value: key.secretAccessKey.unsafeUnwrap(),
      exportName: KEY_SECRET_EXPORT,
    });

    new cdk.CfnOutput(this, 'AccessKeyId', { value: key.accessKeyId });
    new cdk.CfnOutput(this, 'SecretArn', { value: secret.secretArn });
  }
}
