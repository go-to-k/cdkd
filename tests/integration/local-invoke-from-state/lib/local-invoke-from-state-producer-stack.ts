import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import {
  EXPORT_NAME,
  SECRET_JSON_FIELD,
  SECRET_NAME,
  SSM_PARAMETER_NAME,
  integSecretPlaintext,
  integSsmParameterValue,
  secretReference,
} from './shared.ts';

export class LocalInvokeFromStateProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new secretsmanager.Secret(this, 'FixtureSecret', {
      secretName: SECRET_NAME,
      secretStringValue: cdk.SecretValue.unsafePlainText(
        JSON.stringify({ [SECRET_JSON_FIELD]: integSecretPlaintext() })
      ),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Lives in the producer so it exists before the consumer's deploy resolves it.
    new ssm.StringParameter(this, 'FixtureParameter', {
      parameterName: SSM_PARAMETER_NAME,
      stringValue: integSsmParameterValue(),
    });

    new cdk.CfnOutput(this, 'SecretPasswordOutput', {
      value: secretReference(),
      exportName: EXPORT_NAME,
      description: 'A secret-bearing export: persisted by cdkd as its dynamic-reference expression.',
    });
  }
}
