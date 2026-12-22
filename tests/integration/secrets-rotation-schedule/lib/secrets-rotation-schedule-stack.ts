import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * No UPDATE phase: the no-op rotation never completes, so AWS rejects RotationRules updates ("A
 * previous rotation isn't complete").
 *   covers: AWS::SecretsManager::Secret
 *   covers: AWS::SecretsManager::RotationSchedule
 *   covers: AWS::Lambda::Function
 *   covers: AWS::Lambda::Permission
 */
export class SecretsRotationScheduleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const secret = new secretsmanager.Secret(this, 'Secret', {
      secretName: `${cdk.Stack.of(this).stackName}-secret`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'admin' }),
        generateStringKey: 'password',
      },
    });

    const rotationFn = new lambda.Function(this, 'RotationFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async (e) => { console.log(JSON.stringify(e)); return {}; };'
      ),
      timeout: cdk.Duration.seconds(30),
    });

    secret.addRotationSchedule('Rotation', {
      rotationLambda: rotationFn,
      automaticallyAfter: cdk.Duration.days(30),
    });

    new cdk.CfnOutput(this, 'SecretArn', { value: secret.secretArn });
  }
}
