import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Param.Description must stay a plain literal that contains the secret's username `postgres` as a
 * substring.
 * covers: AWS::SecretsManager::Secret, AWS::SSM::Parameter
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
