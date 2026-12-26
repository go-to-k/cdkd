import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const NARROW = '10.0.0.0/8';
const OPEN = '0.0.0.0/0';

/** covers: AWS::EC2::SecurityGroup, AWS::SSM::Parameter, AWS::CloudFormation::Stack, AWS::CloudFormation::CustomResource */
export class MovedValuesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.94.0.0/24' });
    const group = (name: string, cidrIp: string) =>
      new ec2.CfnSecurityGroup(this, name, {
        groupDescription: 'cdkd integ 9340',
        groupName: `cdkd-integ-9340-${name.toLowerCase()}`,
        vpcId: vpc.ref,
        securityGroupIngress: [{ ipProtocol: 'tcp', fromPort: 22, toPort: 22, cidrIp }],
      });

    const own = new ssm.CfnParameter(this, 'Own', {
      type: 'String',
      value: modes.includes('own') ? OPEN : NARROW,
    });
    const hop = new ssm.CfnParameter(this, 'Hop', { type: 'String', value: own.attrValue });
    group('Direct', own.attrValue);
    group('Chained', hop.attrValue);

    const kid = new cdk.NestedStack(this, 'Kid');
    const inner = new ssm.CfnParameter(kid, 'Inner', {
      type: 'String',
      value: modes.includes('kid') ? OPEN : NARROW,
    });
    group('Nested', inner.attrValue);
    const passedBack = new ssm.CfnParameter(kid, 'PassedBack', {
      type: 'String',
      value: own.attrValue,
    });
    group('Looped', passedBack.attrValue);

    const handler = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        [
          'import cfnresponse',
          'def handler(event, context):',
          '    cidr = event["ResourceProperties"]["Cidr"]',
          '    cfnresponse.send(event, context, cfnresponse.SUCCESS, {"Allowed": cidr}, "cidr")',
        ].join('\n')
      ),
    });
    const custom = new cdk.CustomResource(this, 'Custom', {
      serviceToken: handler.functionArn,
      resourceType: 'Custom::Cidr',
      properties: { Cidr: modes.includes('custom') ? OPEN : NARROW },
    });
    group('Returned', custom.getAttString('Allowed'));

    const queue = new sqs.CfnQueue(kid, 'Queue', {
      queueName: modes.includes('rename') ? 'cdkd-integ-9340-b' : 'cdkd-integ-9340-a',
    });
    new iam.CfnRole(this, 'Role', {
      roleName: 'cdkd-integ-9340',
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: 'sts:AssumeRole',
            Principal: { Service: 'lambda.amazonaws.com' },
          },
        ],
      },
      policies: [
        {
          policyName: 'send',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Allow', Action: 'sqs:SendMessage', Resource: queue.attrArn }],
          },
        },
      ],
    });
  }
}
