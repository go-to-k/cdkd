import * as cdk from 'aws-cdk-lib';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::SSM::Parameter
 */
export class OutputNeverResolvedDiffStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const account = process.env['CDK_DEFAULT_ACCOUNT'] ?? cdk.Stack.of(this).account;
    const secretName = `cdkd-test-neverres-secret-${account}`;
    const repaired = process.env['CDKD_TEST_UPDATE'] === 'true';
    const viaRefRepaired = repaired || process.env['CDKD_TEST_PARTIAL_REPAIR'] === 'true';

    // Must hold no `password` key, so do not use generateSecretString.
    const secret = new secretsmanager.Secret(this, 'NeverResSecret', {
      secretName,
      secretStringValue: cdk.SecretValue.unsafePlainText(
        JSON.stringify({ username: 'cdkd-neverres-user' })
      ),
    });
    secret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'NeverResolves', {
      value: `{{resolve:secretsmanager:${secretName}:SecretString:${repaired ? 'username' : 'password'}}}`,
      description: 'Fails inside the secret lookup on every deploy until repaired',
    });
    new cdk.CfnOutput(this, 'Resolves', {
      value: `{{resolve:secretsmanager:${secretName}:SecretString:username}}`,
      description: 'Sibling that resolves, so the record scope is observable',
    });
    const marker = new ssm.StringParameter(this, 'RefMarker', {
      stringValue:
        process.env['CDKD_TEST_RESOURCE_EDIT'] === 'true'
          ? 'cdkd-neverres-marker-changed'
          : 'cdkd-neverres-marker',
    });
    new cdk.CfnOutput(this, 'NeverResolvesViaRef', {
      value: cdk.Fn.sub(
        '${Marker}-{{resolve:secretsmanager:' +
          secretName +
          `:SecretString:${viaRefRepaired ? 'username' : 'password'}}}`,
        { Marker: marker.parameterName }
      ),
      description: 'Skipped like NeverResolves, but REFERENCES a resource',
    });

    new cdk.CfnOutput(this, 'Plain', {
      value:
        process.env['CDKD_TEST_SIBLING'] === 'true'
          ? 'cdkd-neverres-plain-value-changed'
          : 'cdkd-neverres-plain-value',
      description: 'A literal, so the outputs bag is never empty',
    });

    if (process.env['CDKD_TEST_ADD_OUTPUT'] === 'true') {
      new cdk.CfnOutput(this, 'Plain2', {
        value: 'cdkd-neverres-plain2-value',
        description: 'Added beside the broken outputs; must land on a no-change deploy',
      });
    }

    if (process.env['CDKD_TEST_ATT_OUTPUT'] === 'true') {
      new cdk.CfnOutput(this, 'AttOut', {
        value:
          process.env['CDKD_TEST_ATT_BROKEN'] === 'true'
            ? cdk.Fn.getAtt(
                (marker.node.defaultChild as cdk.CfnResource).logicalId,
                'NotARealArn'
              ).toString()
            : marker.parameterName,
        description: 'Stored once, then broken in a way both deploy and diff reproduce',
      });
    }
  }
}
