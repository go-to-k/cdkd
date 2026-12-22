import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Fixture for issue #1323: the AWS::IAM::AccessKey SDK provider.
 *
 * The documented CDK pattern for CI credentials: an IAM user, an access key,
 * and the key's create-time-only SecretAccessKey piped into a Secrets Manager
 * secret via `Fn::GetAtt` — the attribute IAM returns ONLY from
 * CreateAccessKey, so this exercises the provider's create-time attribute
 * resolution end to end.
 *
 * CREATE: user + key (Active) + secret holding the SecretAccessKey.
 * UPDATE (CDKD_TEST_UPDATE=true): flips the key Status to Inactive — the only
 * in-place-mutable property per the registry schema (UserName / Serial are
 * createOnly). The secret's value must SURVIVE the update, and state keeps
 * holding the mask (go-to-k/cdkd#8832).
 * The same update moves the user and a group to another `Path`, which is
 * mutable in place (#3723: cdkd used to drop it on update).
 *
 * go-to-k/cdkd#7538: CDKD_TEST_REMOVAL=true (with CDKD_TEST_UPDATE) removes
 * `Path` from the user and the group, beside a companion change on each (a
 * tag on the user, a deny-only inline policy on the group) so both updates
 * run. CloudFormation keeps the live path on that removal (real CloudFormation
 * A/B), so both stay at `/cdkd-moved/`. CDKD_TEST_PATH_ROLLBACK=true on top
 * declares `/cdkd-rollback/` beside a queue SQS refuses (created after both),
 * so the deploy rolls back: the rollback must put `/cdkd-moved/` back from the
 * restored record's observed snapshot, which the record itself does not name.
 *
 * The user also has a console login profile (go-to-k/cdkd#6755): verify.sh
 * flips its PasswordResetRequired out of band and expects drift.
 * go-to-k/cdkd#7898: the update sets PasswordResetRequired to true, and
 * CDKD_TEST_REMOVAL drops the member while keeping the profile; IAM must still
 * read true (CloudFormation keeps it; pre-fix cdkd sent false).
 *
 * go-to-k/cdkd#7388: CDKD_TEST_ROTATE=true bumps the key's Serial to 2 (a
 * rotation), and CDKD_TEST_SECRET_SUFFIX=true (diff only, never deployed)
 * appends `-x` to the secret's value. Neither diff may print the key.
 *
 * go-to-k/cdkd#8832: state holds the SecretAccessKey only as `***`, like a
 * NoEcho custom-resource response, so a reader is resolved only in the deploy
 * that creates the key. CDKD_TEST_ROTATE=true is also deployed (the Serial bump
 * creates a new key in the same deploy, the readers take its secret, the old
 * key is deleted); a numeric CDKD_TEST_ROTATE sets the Serial to that number,
 * for a second rotation. CDKD_TEST_LATE_READER=true adds a NEW parameter
 * reading the existing key's secret, which the plan must refuse before any
 * AWS write. CDKD_TEST_SECRET_DESCRIPTION=true changes only the secret's
 * Description: its SecretString is exactly the key's secret, so the update
 * goes ahead without sending it. CDKD_TEST_SECRET_JSON=true embeds the key in
 * a JSON SecretString (Fn::Join), a change to the secret-bearing property the
 * plan must refuse. The CDKD_TEST_PATH_ROLLBACK queue waits for the secret, so
 * a rotation in the same deploy lands before the queue fails.
 *
 * go-to-k/cdkd#8841: CDKD_TEST_SECRET_REJECTED=true (with a numeric
 * CDKD_TEST_ROTATE) gives the secret a 2049-character Description, over
 * Secrets Manager's 2048 limit, so the secret's update to the rotated key is
 * rejected and applies nothing; the rollback reads the secret, finds the old
 * key's value and reverses the rotation.
 *
 * go-to-k/cdkd#7409: a credential leaving its stack through an Output stays
 * masked. A nested child holds a second key, on its own user (IAM allows two
 * keys per user, and a rotation needs room for a second key on the parent's
 * user); the parent reads its SecretAccessKey through the child's Output
 * into an SSM parameter. The first key's SecretAccessKey is exported, and `CdkdIamAccessKeyConsumer`
 * imports it into another SSM parameter. CDKD_TEST_CONSUMER_SUFFIX=true (diff
 * only, never deployed) appends `-x` to both parameters' values.
 *
 * go-to-k/cdkd#7831: the consumer also composes the imported key with
 * `Fn::Join` into a third parameter, and its `deploy --verbose` (which prints
 * every `Resolved Fn::Join` line) must not print the key.
 */
export const KEY_SECRET_EXPORT = 'CdkdIamAccessKeySecretExport-7409';
const consumerSuffix = (value: string): string =>
  process.env.CDKD_TEST_CONSUMER_SUFFIX === 'true' ? cdk.Fn.join('', [value, '-x']) : value;

/** go-to-k/cdkd#7409: the nested child holding the second key. */
class NestedKeyChild extends cdk.NestedStack {
  public readonly secretAccessKey: string;

  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    // A fixed child state key: `cdkd/<parent>~NestedKeyChild/<region>/`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('NestedKeyChild');
    const user = new iam.User(this, 'NestedKeyUser', {
      userName: 'cdkd-iam-access-key-nested-user',
    });
    const key = new iam.AccessKey(this, 'NestedKey', { user });
    (key.node.defaultChild as cdk.CfnResource).overrideLogicalId('NestedKey');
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
    // go-to-k/cdkd#7831: the imported key composed by an Fn::Join.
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
      // go-to-k/cdkd#7898: the update requires a reset, and the removal drops
      // the member below (the profile kept): CloudFormation keeps `true`.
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
      // go-to-k/cdkd#7538: the companion changes that prove each update ran.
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
    // go-to-k/cdkd#8832: `true` is the first rotation (Serial 2), a number
    // any later one.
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
      // Over Secrets Manager's 2048-character limit: UpdateSecret is rejected.
      ...(process.env.CDKD_TEST_SECRET_REJECTED === 'true' && { description: 'x'.repeat(2049) }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (secret.node.defaultChild as cdk.CfnResource).overrideLogicalId('CiSecret');

    if (pathRollback) {
      // Created after both moves and refused by SQS (the minimum retention
      // is 60 s), so the deploy rolls both moves back. It also waits for the
      // secret, so a key rotated in the same deploy (and the secret's update
      // to it) completes before the failure (go-to-k/cdkd#8832).
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.node.addDependency(user, group, secret);
    }

    if (process.env.CDKD_TEST_LATE_READER === 'true') {
      // go-to-k/cdkd#8832: a reader added after the key's create deploy.
      const late = new ssm.StringParameter(this, 'LateReaderParam', {
        parameterName: '/cdkd-iam-access-key/late-reader-8832',
        stringValue: key.secretAccessKey.unsafeUnwrap(),
      });
      (late.node.defaultChild as cdk.CfnResource).overrideLogicalId('LateReaderParam');
    }

    // go-to-k/cdkd#7409: the second key, in a nested child, read up through
    // the child's Output; and the first key exported for the consumer stack.
    const child = new NestedKeyChild(this, 'NestedKeyChild');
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
