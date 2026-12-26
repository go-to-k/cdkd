import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

// covers: AWS::SQS::Queue
// covers: AWS::SSM::Parameter
// Fn::ForEach cannot be written through constructs: it is a key under Resources.
class ChildStack extends cdk.NestedStack {}

export class LanguageExtensionsStack extends cdk.Stack {
  private readonly names: string[];

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    this.addTransform('AWS::LanguageExtensions');
    this.names =
      process.env.CDKD_TEST_UPDATE === 'true' ? ['Alpha', 'Gamma'] : ['Alpha', 'Beta', 'Gamma'];

    const token = new cdk.CfnParameter(this, 'Token', {
      type: 'String',
      noEcho: true,
      default: 'cdkd-integ-langext-token-value',
    });
    new ssm.CfnParameter(this, 'TokenParam', {
      type: 'String',
      name: cdk.Fn.sub('/${AWS::StackName}/token'),
      value: cdk.Fn.sub('token=${T}', { T: token.valueAsString }),
    });

    const anchor = new sqs.CfnQueue(this, 'Anchor', {
      queueName: cdk.Fn.sub('${AWS::StackName}-anchor'),
    });
    const child = new ChildStack(this, 'Child');
    child.templateOptions.transforms = ['AWS::LanguageExtensions'];
    new ssm.CfnParameter(child, 'FromParent', {
      type: 'String',
      name: cdk.Fn.sub('/${Q}/from-parent', { Q: anchor.attrQueueName }),
      value: cdk.Fn.sub('${AWS::StackName}|${Q}', { Q: anchor.attrQueueName }),
    });
    // Named from the child's own stack name, which CloudFormation spells <Parent>-<Row>-<SUFFIX>.
    const childName = cdk.Stack.of(child).stackName;
    new ssm.CfnParameter(child, 'OwnName', {
      type: 'String',
      name: `/${childName}/own-name`,
      value: cdk.Fn.join('|', [childName, cdk.Stack.of(child).stackId]),
    });
  }

  _toCloudFormation(): unknown {
    const t = super._toCloudFormation() as { Resources: Record<string, unknown> };
    t.Resources['Fn::ForEach::Queues'] = [
      'Q',
      this.names,
      {
        'Queue${Q}': {
          Type: 'AWS::SQS::Queue',
          Properties: { QueueName: { 'Fn::Sub': '${AWS::StackName}-${Q}' } },
        },
      },
    ];
    t.Resources['Summary'] = {
      Type: 'AWS::SSM::Parameter',
      Properties: {
        Type: 'String',
        Name: { 'Fn::Sub': '/${AWS::StackName}/summary' },
        Value: {
          'Fn::ToJsonString': {
            count: { 'Fn::Length': this.names },
            stack: { Ref: 'AWS::StackName' },
            id: { Ref: 'AWS::StackId' },
            region: { Ref: 'AWS::Region' },
          },
        },
      },
    };
    return t;
  }
}
