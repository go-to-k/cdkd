import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// covers: AWS::IAM::AccessKey
export const KEY_SECRET_EXPORT = 'CdkdIamAccessKeySecretExport-7409';
const consumerSuffix = (value: string): string =>
  process.env.CDKD_TEST_CONSUMER_SUFFIX === 'true' ? cdk.Fn.join('', [value, '-x']) : value;

class NestedKeyChild extends cdk.NestedStack {
  public readonly secretAccessKey: string;

  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    // Pins the child's state key: `cdkd/<parent>~NestedKeyChild/<region>/`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('NestedKeyChild');
    const user = new iam.User(this, 'NestedKeyUser', {
      userName: 'cdkd-iam-access-key-nested-user',
    });
    const key = new iam.AccessKey(this, 'NestedKey', { user });
    (key.node.defaultChild as cdk.CfnResource).overrideLogicalId('NestedKey');
    this.secretAccessKey = key.secretAccessKey.unsafeUnwrap();
  }
}

export class IamAccessKeyConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const param = new ssm.StringParameter(this, 'ImportedKeyParam', {
      parameterName: '/cdkd-iam-access-key/imported-key-7409',
      stringValue: consumerSuffix(cdk.Fn.importValue(KEY_SECRET_EXPORT)),
    });
    (param.node.defaultChild as cdk.CfnResource).overrideLogicalId('ImportedKeyParam');
    const joined = new ssm.StringParameter(this, 'ImportedJoinParam', {
      parameterName: '/cdkd-iam-access-key/imported-join-7831',
      stringValue: cdk.Fn.join('', ['prefix-7831-', cdk.Fn.importValue(KEY_SECRET_EXPORT)]),
    });
    (joined.node.defaultChild as cdk.CfnResource).overrideLogicalId('ImportedJoinParam');
  }
}

export class IamAccessKeyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = isUpdate && process.env.CDKD_TEST_REMOVAL === 'true';
    const pathRollback = isRemoval && process.env.CDKD_TEST_PATH_ROLLBACK === 'true';

    const path = pathRollback
      ? '/cdkd-rollback/'
      : isRemoval
        ? undefined
        : isUpdate
          ? '/cdkd-moved/'
          : undefined;

    // Plain-name dynamic reference (a token would render Fn::Join) keeps the password out of
    // state; hence the explicit dependency.
    const loginPassword = new secretsmanager.Secret(this, 'CiLoginPassword', {
      secretName: 'cdkd-iam-access-key-login-password',
      generateSecretString: { passwordLength: 32 },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const user = new iam.User(this, 'CiUser', {
      userName: 'cdkd-iam-access-key-user',
      path,
      password: cdk.SecretValue.secretsManager('cdkd-iam-access-key-login-password'),
      passwordResetRequired: isUpdate,
    });
    user.node.addDependency(loginPassword);
    if (isRemoval) {
      // The L2 renders an omitted flag as `false`; delete it from the template.
      (user.node.defaultChild as iam.CfnUser).addPropertyDeletionOverride(
        'LoginProfile.PasswordResetRequired'
      );
    }

    const group = new iam.Group(this, 'CiGroup', {
      groupName: 'cdkd-iam-access-key-group',
      path,
    });

    if (isRemoval) {
      cdk.Tags.of(user).add('cdkd-7538', 'removal');
      (group.node.defaultChild as iam.CfnGroup).addPropertyOverride('Policies', [
        {
          PolicyName: 'cdkd-7538-companion',
          PolicyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Deny', Action: 's3:GetObject', Resource: '*' }],
          },
        },
      ]);
    }
    const rotate = process.env.CDKD_TEST_ROTATE ?? '';
    const serial = rotate === 'true' ? 2 : /^[0-9]+$/.test(rotate) ? Number(rotate) : undefined;
    const key = new iam.AccessKey(this, 'CiKey', {
      user,
      status: isUpdate ? iam.AccessKeyStatus.INACTIVE : iam.AccessKeyStatus.ACTIVE,
      ...(serial !== undefined && { serial }),
    });
    (key.node.defaultChild as cdk.CfnResource).overrideLogicalId('CiKey');

    const secretString =
      process.env.CDKD_TEST_SECRET_SUFFIX === 'true'
        ? cdk.SecretValue.unsafePlainText(cdk.Fn.join('', [key.secretAccessKey.unsafeUnwrap(), '-x']))
        : process.env.CDKD_TEST_SECRET_JSON === 'true'
          ? cdk.SecretValue.unsafePlainText(
              cdk.Fn.join('', ['{"secretAccessKey":"', key.secretAccessKey.unsafeUnwrap(), '"}'])
            )
          : key.secretAccessKey;
    const secret = new secretsmanager.Secret(this, 'CiSecret', {
      secretName: 'cdkd-iam-access-key-secret',
      secretStringValue: secretString,
      ...(process.env.CDKD_TEST_SECRET_DESCRIPTION === 'true' && {
        description: 'cdkd-8832 description-only update',
      }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (secret.node.defaultChild as cdk.CfnResource).overrideLogicalId('CiSecret');

    if (pathRollback) {
      // SQS refuses retention under 60 s, forcing a rollback. Waits for the secret so a
      // same-deploy rotation completes first.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.node.addDependency(user, group, secret);
    }

    if (process.env.CDKD_TEST_LATE_READER === 'true') {
      const late = new ssm.StringParameter(this, 'LateReaderParam', {
        parameterName: '/cdkd-iam-access-key/late-reader-8832',
        stringValue: key.secretAccessKey.unsafeUnwrap(),
      });
      (late.node.defaultChild as cdk.CfnResource).overrideLogicalId('LateReaderParam');
    }

    const child = new NestedKeyChild(this, 'NestedKeyChild');
    if (process.env.CDKD_TEST_LATE_READER === 'nested') {
      const late = new ssm.StringParameter(this, 'LateNestedReaderParam', {
        parameterName: '/cdkd-iam-access-key/late-reader-8832',
        stringValue: child.secretAccessKey,
      });
      (late.node.defaultChild as cdk.CfnResource).overrideLogicalId('LateNestedReaderParam');
    }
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
