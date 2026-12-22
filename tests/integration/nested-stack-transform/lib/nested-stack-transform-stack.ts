import * as cdk from 'aws-cdk-lib';
import * as sm from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

export class NestedSamTransformStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const child = new cdk.NestedStack(this, 'Child');
    child.templateOptions.transforms = ['AWS::Serverless-2016-10-31'];
    const fn = new cdk.CfnResource(child, 'Fn', {
      type: 'AWS::Serverless::Function',
      properties: {
        Runtime: 'nodejs22.x',
        Handler: 'index.handler',
        InlineCode: 'exports.handler = async () => ({ mark: process.env.MARK });',
        Environment: {
          Variables: { MARK: process.env.CDKD_TEST_UPDATE === 'true' ? 'v2' : 'v1' },
        },
      },
    });
    new cdk.CfnOutput(this, 'FunctionName', { value: fn.ref });
  }
}

export class NestedHostedRotationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const child = new cdk.NestedStack(this, 'Child');
    const secret = new sm.Secret(child, 'Secret', {
      secretName: `cdkd-integ-nested-transform-rot-${cdk.Aws.REGION}`,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'u' }),
        generateStringKey: 'password',
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    secret.addRotationSchedule('Rotation', {
      hostedRotation: sm.HostedRotation.mysqlSingleUser(),
      rotateImmediatelyOnUpdate: false,
    });
  }
}
