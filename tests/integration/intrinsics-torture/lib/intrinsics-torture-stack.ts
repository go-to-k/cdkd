import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class IntrinsicsTortureStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const envMap = new cdk.CfnMapping(this, 'EnvMap', {
      mapping: {
        'us-east-1': { tier: 'use1-prod', retentionDays: '30' },
        'us-west-2': { tier: 'usw2-prod', retentionDays: '14' },
        'ap-northeast-1': { tier: 'apne1-prod', retentionDays: '7' },
        DEFAULT: { tier: 'default-prod', retentionDays: '1' },
      },
    });

    const topic = new sns.Topic(this, 'TortureTopic', {
      displayName: 'cdkd intrinsics torture topic',
    });
    const queue = new sqs.Queue(this, 'TortureQueue', {
      retentionPeriod: cdk.Duration.days(1),
    });

    // Override Value on the L1 so the template keeps exactly the literal intrinsic under test.
    const intrinsicParam = (
      logicalId: string,
      nameSuffix: string,
      valueIntrinsic: unknown,
      description: string
    ): ssm.CfnParameter => {
      const p = new ssm.CfnParameter(this, logicalId, {
        type: 'String',
        name: `/${id}/${nameSuffix}`,
        value: 'placeholder',
        description,
      });
      p.addPropertyOverride('Value', valueIntrinsic);
      return p;
    };

    intrinsicParam(
      'CidrSelectParam',
      'cidr-select',
      { 'Fn::Select': [3, { 'Fn::Cidr': ['10.0.0.0/16', 8, 8] }] },
      'Fn::Select of Fn::Cidr (4th /24 carved from 10.0.0.0/16)'
    );
    intrinsicParam(
      'CidrJoinParam',
      'cidr-join',
      { 'Fn::Join': [',', { 'Fn::Cidr': ['10.0.0.0/16', 8, 8] }] },
      'Fn::Join of the full Fn::Cidr list (eight /24 blocks)'
    );

    intrinsicParam(
      'FindInMapDefaultParam',
      'findinmap-default',
      envMap.findInMap('DEFAULT', 'tier'),
      'Fn::FindInMap DEFAULT.tier (region-independent assertion)'
    );
    intrinsicParam(
      'FindInMapRegionParam',
      'findinmap-region',
      { 'Fn::FindInMap': ['EnvMap', { Ref: 'AWS::Region' }, 'retentionDays'] },
      'Fn::FindInMap EnvMap[AWS::Region].retentionDays'
    );

    intrinsicParam(
      'FirstAzParam',
      'first-az',
      { 'Fn::Select': [0, { 'Fn::GetAZs': '' }] },
      'Fn::Select 0 of Fn::GetAZs (first available AZ, cdkd sorts the list)'
    );

    intrinsicParam(
      'Base64Param',
      'base64',
      { 'Fn::Base64': 'cdkd-intrinsics-torture' },
      'Fn::Base64 of a literal string'
    );

    intrinsicParam(
      'SplitSelectJoinParam',
      'split-select-join',
      {
        'Fn::Join': [
          '|',
          [
            { 'Fn::Select': [0, { 'Fn::Split': ['-', 'a-b-c-d-e'] }] },
            { 'Fn::Select': [2, { 'Fn::Split': ['-', 'a-b-c-d-e'] }] },
            { 'Fn::Select': [4, { 'Fn::Split': ['-', 'a-b-c-d-e'] }] },
          ],
        ],
      },
      'Fn::Join of three Fn::Select-of-Fn::Split picks (expect a|c|e)'
    );

    const queueLogicalId = (queue.node.defaultChild as sqs.CfnQueue).logicalId;
    intrinsicParam(
      'NestedSubParam',
      'nested-sub',
      {
        'Fn::Sub': [
          `label=\${label};region=\${AWS::Region};queueArn=\${${queueLogicalId}.Arn}`,
          {
            label: { 'Fn::Join': ['-', ['cdkd', 'torture', 'sub']] },
          },
        ],
      },
      'Two-arg Fn::Sub: literal-map var (nested Fn::Join) + ${AWS::Region} + ${Queue.Arn} GetAtt'
    );

    // AWS::NotificationARNs is omitted on purpose: it is a list, which Fn::Sub rejects.
    intrinsicParam(
      'PseudoParam',
      'pseudo',
      {
        'Fn::Sub':
          'account=${AWS::AccountId};region=${AWS::Region};partition=${AWS::Partition};' +
          'stack=${AWS::StackName};urlsuffix=${AWS::URLSuffix}',
      },
      'String pseudo-parameters via Fn::Sub (AccountId/Region/Partition/StackName/URLSuffix)'
    );

    const topicLogicalId = (topic.node.defaultChild as sns.CfnTopic).logicalId;
    intrinsicParam(
      'TopicRefSubParam',
      'topic-ref-sub',
      {
        'Fn::Sub': [
          'arn-prefix=arn:${AWS::Partition}:sns:${AWS::Region}:${AWS::AccountId};topicRef=${topicArn}',
          {
            topicArn: { Ref: topicLogicalId },
          },
        ],
      },
      'Fn::Sub with pseudo params + a Ref to the SNS topic'
    );

    new cdk.CfnOutput(this, 'QueueArnOut', {
      value: queue.queueArn,
      description: 'SQS queue ARN (Fn::GetAtt target for the nested Fn::Sub)',
    });
    new cdk.CfnOutput(this, 'TopicArnOut', {
      value: topic.topicArn,
      description: 'SNS topic ARN (Ref target)',
    });
  }
}
