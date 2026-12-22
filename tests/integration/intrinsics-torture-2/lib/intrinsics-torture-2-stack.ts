import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class IntrinsicsTorture2Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const csvParam = new cdk.CfnParameter(this, 'CsvParam', {
      type: 'String',
      default: 'alpha,bravo,charlie',
    });

    const attrNameParam = new cdk.CfnParameter(this, 'AttrNameParam', {
      type: 'String',
      default: 'TopicArn',
    });

    const base64SourceParam = new cdk.CfnParameter(this, 'Base64SourceParam', {
      type: 'String',
      default: 'cdkd-base64-source',
    });

    const nestedSubVarParam = new cdk.CfnParameter(this, 'NestedSubVarParam', {
      type: 'String',
      default: 'mid',
    });

    const selectIndexParam = new cdk.CfnParameter(this, 'SelectIndexParam', {
      type: 'Number',
      default: 2,
    });

    const alwaysTrue = new cdk.CfnCondition(this, 'AlwaysTrue', {
      expression: cdk.Fn.conditionEquals('on', 'on'),
    });

    new cdk.CfnMapping(this, 'RegionMap', {
      mapping: {
        'ap-northeast-1': { theKey: 'tokyo-hit' },
        'us-east-1': { theKey: 'nvirginia-hit' },
      },
    });

    new cdk.CfnMapping(this, 'SelectIndexMap', {
      mapping: { index: { position: '1' } },
    });

    const topic = new sns.Topic(this, 'Topic', {
      displayName: 'cdkd-intrinsics-torture-2',
    });
    const topicL1 = topic.node.defaultChild as sns.CfnTopic;

    // Set via addPropertyOverride so synth keeps the literal intrinsic instead of pre-folding it.
    const namePrefix = '/cdkd-integ/intrinsics-torture-2';
    const makeParam = (id: string, ssmName: string, valueIntrinsic: unknown): void => {
      const p = new ssm.CfnParameter(this, id, {
        type: 'String',
        value: 'PLACEHOLDER',
        name: `${namePrefix}/${ssmName}`,
      });
      p.addPropertyOverride('Value', valueIntrinsic);
    };

    makeParam('SelectGetAzs', 'select-getazs', {
      'Fn::Select': [1, { 'Fn::GetAZs': '' }],
    });
    makeParam('SelectSplit', 'select-split', {
      'Fn::Select': [0, { 'Fn::Split': [',', { Ref: csvParam.logicalId }] }],
    });

    makeParam('SelectRefIndex', 'select-ref-index', {
      'Fn::Select': [{ Ref: selectIndexParam.logicalId }, ['index-zero', 'index-one', 'index-two']],
    });
    makeParam('SelectFindInMapIndex', 'select-findinmap-index', {
      'Fn::Select': [
        { 'Fn::FindInMap': ['SelectIndexMap', 'index', 'position'] },
        ['index-zero', 'index-one', 'index-two'],
      ],
    });

    makeParam('FindInMapRefKey', 'findinmap-refkey', {
      'Fn::FindInMap': ['RegionMap', { Ref: 'AWS::Region' }, 'theKey'],
    });
    makeParam('FindInMapDefault', 'findinmap-default', {
      'Fn::FindInMap': [
        'RegionMap',
        'eu-west-3',
        'theKey',
        { DefaultValue: 'fallback-value' },
      ],
    });

    makeParam('GetAttRefAttr', 'getatt-refattr', {
      'Fn::GetAtt': [topicL1.logicalId, { Ref: attrNameParam.logicalId }],
    });

    makeParam('SubEscape', 'sub-escape', {
      'Fn::Sub': 'before-${!NotAVar}-after',
    });

    makeParam('Base64Intrinsic', 'base64-intrinsic', {
      'Fn::Base64': { Ref: base64SourceParam.logicalId },
    });

    makeParam('NestedIfSubJoin', 'nested-if-sub-join', {
      'Fn::Join': [
        '-',
        [
          'head',
          { 'Fn::Sub': ['seg-${V}', { V: { Ref: nestedSubVarParam.logicalId } }] },
          { 'Fn::If': [alwaysTrue.logicalId, 'yes', 'no'] },
        ],
      ],
    });

    makeParam('CidrIpv6', 'cidr-ipv6', {
      'Fn::Select': [0, { 'Fn::Cidr': ['2001:db8::/56', 4, 64] }],
    });
    makeParam('CidrIpv4', 'cidr-ipv4', {
      'Fn::Select': [2, { 'Fn::Cidr': ['10.0.0.0/24', 4, 4] }],
    });

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
  }
}
