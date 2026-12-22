import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/** covers: AWS::SecretsManager::Secret */
export class SecretsmanagerUpdateValueSourceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.CDKD_TEST_UPDATE;
    const isUpdate = mode === 'true' || mode === 'regen';
    const isRegen = mode === 'regen';

    const generated = new secretsmanager.Secret(this, 'Generated', {
      secretName: `${id}-generated`,
      description: 'cdkd issue #2472 probe: GenerateSecretString source',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'admin' }),
        generateStringKey: 'password',
        excludePunctuation: true,
        passwordLength: isRegen ? 40 : 32,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const literal = new secretsmanager.Secret(this, 'Literal', {
      secretName: `${id}-literal`,
      description: 'cdkd issue #2472 probe: literal SecretString source',
      secretStringValue: cdk.SecretValue.unsafePlainText(
        isRegen ? 'cdkd-2472-literal-marker-v2' : 'cdkd-2472-literal-marker-v1'
      ),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const removeType = process.env.CDKD_TEST_REMOVAL === 'true';
    new secretsmanager.CfnSecret(this, 'Typed', {
      name: `${id}-typed`,
      description: removeType
        ? 'cdkd issue #1160 probe: Type removed'
        : 'cdkd issue #1160 probe: Type declared',
      secretString: JSON.stringify({
        apiKey: '0123456789abcdef0123456789abcdef',
        apiKeyId: '00000000-0000-0000-0000-000000000000',
      }),
      ...(removeType ? {} : { type: 'DatadogApiKey' }),
    });

    if (isUpdate) {
      cdk.Tags.of(generated).add('cdkd-update-probe', 'true');
      cdk.Tags.of(literal).add('cdkd-update-probe', 'true');
    }
  }
}
