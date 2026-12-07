import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Integ probe for issue #6303: state-persist secret redaction replaced every
 * occurrence of a resolved secret's plaintext, even inside an unrelated plain
 * template literal. With a generated secret whose username is `postgres`, the
 * literal `engine aurora-postgresql` was stored as
 * `engine aurora-{{resolve:secretsmanager:...:SecretString:username::}}ql`,
 * so the next `cdkd diff` reported a change (an Aurora cluster's `Engine`
 * read as a replacement).
 *
 * covers: AWS::SecretsManager::Secret, AWS::SSM::Parameter
 *
 * `Param.Value` is filled from the secret (a real reference, stays a
 * `{{resolve:...}}` expression in state); `Param.Description` is a plain
 * literal that merely contains the username as a substring.
 *
 * go-to-k/cdkd#7844: `SplitParam` / `PieceParam` TRANSFORM the whole secret
 * string (`{"username":"postgres","password":"<generated>"}`) with
 * `Fn::Split` on `"`: the rejoined pieces, and one selected piece, hold the
 * generated password with no `{{resolve:...}}` token able to re-derive it,
 * so state must hold them only as the mask.
 */
export class SecretSubstringLiteralStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const secret = new secretsmanager.Secret(this, 'DbSecret', {
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'postgres' }),
        generateStringKey: 'password',
        excludePunctuation: true,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new ssm.CfnParameter(this, 'Param', {
      type: 'String',
      value: secret.secretValueFromJson('username').unsafeUnwrap(),
      description: 'engine aurora-postgresql',
    });

    const pieces = cdk.Fn.split('"', secret.secretValue.unsafeUnwrap());
    new ssm.CfnParameter(this, 'SplitParam', {
      type: 'String',
      value: cdk.Fn.join(':', pieces),
    });
    new ssm.CfnParameter(this, 'PieceParam', {
      type: 'String',
      value: cdk.Fn.select(7, pieces),
    });
  }
}
