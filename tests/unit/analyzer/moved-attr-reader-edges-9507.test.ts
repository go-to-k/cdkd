/**
 * go-to-k/cdkd#9507: a VPC reports its IPv6 blocks only once the `AWS::EC2::VPCCidrBlock` beside it
 * is created, and a reader names the VPC alone, so the DAG orders the reader after the block.
 */
import { describe, it, expect } from 'vite-plus/test';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { SIBLING_MOVED_ATTRS } from '../../../src/analyzer/diff-calculator/sibling-moved-attrs.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const BLOCK = 'AWS::EC2::VPCCidrBlock';
const ATTR = { 'Fn::GetAtt': ['Vpc', 'Ipv6CidrBlocks'] };

const template = (
  value: unknown,
  block: Record<string, unknown> = { AmazonProvidedIpv6CidrBlock: true },
  extra: Record<string, unknown> = {},
  readerType = 'AWS::SSM::Parameter'
): CloudFormationTemplate =>
  ({
    Resources: {
      Reader: { Type: readerType, Properties: { Value: value } },
      Vpc: { Type: 'AWS::EC2::VPC', Properties: { CidrBlock: '10.0.0.0/16' } },
      Block: { Type: BLOCK, Properties: { VpcId: { Ref: 'Vpc' }, ...block } },
      ...extra,
    },
  }) as unknown as CloudFormationTemplate;

const depsOf = (tpl: CloudFormationTemplate, id = 'Reader'): string[] => {
  const builder = new DagBuilder();
  return [...builder.getDirectDependencies(builder.buildGraph(tpl), id)].sort();
};

describe('a reader of a VPC IPv6 block waits for the block', () => {
  it.each([
    ['Fn::Select', { 'Fn::Select': [0, ATTR] }],
    ['Fn::Select over Fn::Cidr', { 'Fn::Select': [1, { 'Fn::Cidr': [{ 'Fn::Select': [0, ATTR] }, 4, '64'] }] }],
    ['the dotted string form', { 'Fn::Select': [0, { 'Fn::GetAtt': 'Vpc.Ipv6CidrBlocks' }] }],
    ['Fn::Join', { 'Fn::Join': [',', ATTR] }],
    ['Fn::Sub', { 'Fn::Sub': 'x-${Vpc.Ipv6CidrBlocks}' }],
    ['Fn::If', { 'Fn::If': ['C', { 'Fn::Select': [0, ATTR] }, 'none'] }],
  ])('through %s', (_l, value) => {
    expect(depsOf(template(value))).toEqual(['Block', 'Vpc']);
  });

  it("through a nested stack's parameter", () => {
    const tpl = template(null, undefined, {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Properties: { Parameters: { V6: { 'Fn::Select': [0, ATTR] } } },
      },
    });
    expect(depsOf(tpl, 'Child')).toEqual(['Block', 'Vpc']);
  });

  it.each([
    ['AmazonProvidedIpv6CidrBlock', true],
    ['Ipv6IpamPoolId', 'ipam-pool-1'],
    ['Ipv6Pool', 'pool-1'],
    ['Ipv6CidrBlock', '2001:db8::/56'],
  ])('for a block declaring %s', (key, value) => {
    expect(depsOf(template(ATTR, { [key]: value }))).toContain('Block');
  });

  it('waits for every IPv6 block of that VPC and none of another VPC', () => {
    const tpl = template(ATTR, undefined, {
      Second: { Type: BLOCK, Properties: { VpcId: { 'Fn::GetAtt': ['Vpc', 'VpcId'] }, Ipv6Pool: 'p' } },
      OtherVpc: { Type: 'AWS::EC2::VPC', Properties: {} },
      OtherBlock: { Type: BLOCK, Properties: { VpcId: { Ref: 'OtherVpc' }, AmazonProvidedIpv6CidrBlock: true } },
    });
    expect(depsOf(tpl)).toEqual(['Block', 'Second', 'Vpc']);
  });
});

describe('no edge where the block does not supply the value', () => {
  it.each([
    ['an IPv4 block', ATTR, { CidrBlock: '10.1.0.0/16' }],
    ['AmazonProvidedIpv6CidrBlock: false', ATTR, { CidrBlock: '10.1.0.0/16', AmazonProvidedIpv6CidrBlock: false }],
    ['a reader of the VPC id', { Ref: 'Vpc' }, undefined],
    ['a reader of the IPv4 block', { 'Fn::GetAtt': ['Vpc', 'CidrBlock'] }, undefined],
    ['a reader of the association ids', { 'Fn::Join': [',', { 'Fn::GetAtt': ['Vpc', 'CidrBlockAssociations'] }] }, undefined],
  ])('%s', (_l, value, block) => {
    expect(depsOf(template(value, block))).toEqual(['Vpc']);
  });

  it('skips an edge that would close a cycle, direct or through another resource', () => {
    const value = { 'Fn::Select': [0, ATTR] };
    expect(depsOf(template(value, { Ipv6Pool: { Ref: 'Reader' } }))).toEqual(['Vpc']);
    const through = template(value, { Ipv6Pool: { Ref: 'Mid' } }, {
      Mid: { Type: 'AWS::SQS::Queue', DependsOn: 'Reader', Properties: {} },
    });
    expect(depsOf(through)).toEqual(['Vpc']);
  });
});

it('orders readers only for the attribute measured to need it', () => {
  const ordered = Object.entries(SIBLING_MOVED_ATTRS).flatMap(([type, byAttr]) =>
    Object.entries(byAttr)
      .filter(([, movers]) => movers.some((m) => m.ordersReaders))
      .map(([attr]) => `${type}.${attr}`)
  );
  expect(ordered).toEqual(['AWS::EC2::VPC.Ipv6CidrBlocks']);
});
