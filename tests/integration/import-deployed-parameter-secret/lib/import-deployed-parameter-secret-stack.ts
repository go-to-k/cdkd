import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * verify.sh creates this secret before the deploy under this fixed name, because the reference
 * must be spelled at synth time.
 */
export const SECRET_NAME = 'cdkd-integ-2854-deployed-parameter';
export const SECRET_REFERENCE = `{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pw}}`;

class ChildStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    const childPw = new cdk.CfnParameter(this, 'ChildPw', {
      type: 'String',
      default: 'CHANGEME-child',
      noEcho: true,
    });
    const childToken = new cdk.CfnParameter(this, 'ChildToken', {
      type: 'String',
      default: 'CHANGEME-child-token',
    });
    new ssm.CfnParameter(this, 'ChildPwParam', {
      type: 'String',
      value: childPw.valueAsString,
    }).overrideLogicalId('ChildPwParam');
    new ssm.CfnParameter(this, 'ChildTokenParam', {
      type: 'String',
      value: childToken.valueAsString,
    }).overrideLogicalId('ChildTokenParam');

    const childFnRole = new iam.CfnRole(this, 'ChildSecretEnvFnRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });
    childFnRole.overrideLogicalId('ChildSecretEnvFnRole');
    const childCodeRevision = process.env.CDKD_TEST_UPDATE === 'true' ? 'after' : 'before';
    new lambda.CfnFunction(this, 'ChildSecretEnvFn', {
      runtime: 'nodejs22.x',
      handler: 'index.handler',
      role: childFnRole.attrArn,
      code: { zipFile: `exports.handler = async () => '${childCodeRevision}';` },
      environment: { variables: { DB_PASSWORD: childPw.valueAsString } },
    }).overrideLogicalId('ChildSecretEnvFn');
  }
}

export class ImportDeployedParameterSecretStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const dbPassword = new cdk.CfnParameter(this, 'DbPassword', {
      type: 'String',
      default: 'CHANGEME-root',
      noEcho: true,
    });
    const apiToken = new cdk.CfnParameter(this, 'ApiToken', {
      type: 'String',
      default: 'CHANGEME-root-token',
    });
    const stage = new cdk.CfnParameter(this, 'Stage', { type: 'String', default: 'dev' });

    new ssm.CfnParameter(this, 'RootPwParam', {
      type: 'String',
      value: dbPassword.valueAsString,
    }).overrideLogicalId('RootPwParam');
    new ssm.CfnParameter(this, 'RootTokenParam', {
      type: 'String',
      value: apiToken.valueAsString,
    }).overrideLogicalId('RootTokenParam');
    new ssm.CfnParameter(this, 'RootStageParam', {
      type: 'String',
      value: cdk.Fn.join('-', ['stage', stage.valueAsString]),
    }).overrideLogicalId('RootStageParam');

    const fnRole = new iam.CfnRole(this, 'SecretEnvFnRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });
    const codeRevision = process.env.CDKD_TEST_UPDATE === 'true' ? 'after' : 'before';
    new lambda.CfnFunction(this, 'SecretEnvFn', {
      runtime: 'nodejs22.x',
      handler: 'index.handler',
      role: fnRole.attrArn,
      code: { zipFile: `exports.handler = async () => '${codeRevision}';` },
      environment: {
        variables: {
          DB_PASSWORD:
            process.env.CDKD_TEST_ACCEPT === 'true' ? SECRET_REFERENCE : apiToken.valueAsString,
        },
      },
    });

    const child = new ChildStack(this, 'Child', {
      parameters: { ChildPw: SECRET_REFERENCE, ChildToken: SECRET_REFERENCE },
    });
    if (child.nestedStackResource) {
      (child.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');
    }
  }
}
