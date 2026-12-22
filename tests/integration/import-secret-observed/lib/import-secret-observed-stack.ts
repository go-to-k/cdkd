import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Leak-check needle: keep it fixed, not generated, and unlike any value state.json legitimately
 * holds.
 */
export const SECRET_PLAINTEXT = 'cdkd-integ-2828-DECRYPTED-NEEDLE';

export const SECRET_JSON_KEY = 'pw';

/**
 * The value under this key must stay below the redaction scan's 4-character floor; its letters
 * cannot collide with numeric readback fields.
 */
export const SUB_FLOOR_JSON_KEY = 'pin';
export const SUB_FLOOR_PLAINTEXT = 'q7';

/**
 * The parameter has no explicit name so `cdkd import` must resolve its physical id through the
 * CloudFormation lookup.
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::SSM::Parameter
 */
export class ImportSecretObservedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const secret = new secretsmanager.Secret(this, 'Secret', {
      description: 'cdkd integ 2828: the secret whose decrypted value must never reach state.json',
      secretStringValue: cdk.SecretValue.unsafePlainText(
        JSON.stringify({
          [SECRET_JSON_KEY]: SECRET_PLAINTEXT,
          [SUB_FLOOR_JSON_KEY]: SUB_FLOOR_PLAINTEXT,
        })
      ),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const param = new ssm.StringParameter(this, 'SecretBearingParam', {
      stringValue: secret.secretValueFromJson(SECRET_JSON_KEY).unsafeUnwrap(),
      description: 'cdkd integ 2828: Value is a dynamic reference, resolved by CFn at deploy',
    });
    param.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const subFloorParam = new ssm.StringParameter(this, 'SubFloorParam', {
      stringValue: `port:${secret.secretValueFromJson(SUB_FLOOR_JSON_KEY).unsafeUnwrap()}`,
      description: 'cdkd integ 2745: Value embeds a two-character dynamic reference',
    });
    subFloorParam.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'ParameterName', { value: param.parameterName });
    new cdk.CfnOutput(this, 'SubFloorParameterName', { value: subFloorParam.parameterName });
    new cdk.CfnOutput(this, 'SecretArn', { value: secret.secretArn });
  }
}
