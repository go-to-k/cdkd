import { describe, it, expect } from 'vite-plus/test';

// go-to-k/cdkd#7617: CloudFormation replaces a proxy-mode Network Firewall on
// a VpcEndpoint.VpcId change; a VpcEndpoint.SubnetMappings change (an
// Availability Zone added) applies in place under the same firewall id
// (measured against CloudFormation, us-east-1).
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { networkFirewallVpcEndpointVpcChanged } from '../../../src/analyzer/replacement-rules/predicates.js';

const endpoint = (vpc: string, ...subnets: string[]) => ({
  VpcId: vpc,
  SubnetMappings: subnets.map((SubnetId) => ({ SubnetId })),
});

describe('networkFirewallVpcEndpointVpcChanged (go-to-k/cdkd#7617)', () => {
  it.each([
    ['an endpoint subnet added', endpoint('vpc-1', 'a'), endpoint('vpc-1', 'a', 'b'), false],
    ['an endpoint subnet removed', endpoint('vpc-1', 'a', 'b'), endpoint('vpc-1', 'a'), false],
    ['the VPC changed', endpoint('vpc-1', 'a'), endpoint('vpc-2', 'c'), true],
    ['the VPC changed, subnets equal', endpoint('vpc-1', 'a'), endpoint('vpc-2', 'a'), true],
    ['the block added', undefined, endpoint('vpc-1', 'a'), true],
    ['the block removed', endpoint('vpc-1', 'a'), undefined, true],
    ['both absent', undefined, undefined, false],
    ['equal blocks', endpoint('vpc-1', 'a'), endpoint('vpc-1', 'a'), false],
    [
      'a VpcId intrinsic changed',
      { VpcId: { Ref: 'VpcA' } },
      { VpcId: { Ref: 'VpcB' } },
      true,
    ],
    [
      'a block that is an unresolved intrinsic',
      { 'Fn::If': ['C', endpoint('vpc-1', 'a'), endpoint('vpc-2', 'a')] },
      endpoint('vpc-1', 'a'),
      true,
    ],
    [
      'an unchanged intrinsic block',
      { 'Fn::If': ['C', endpoint('vpc-1', 'a'), endpoint('vpc-2', 'a')] },
      { 'Fn::If': ['C', endpoint('vpc-1', 'a'), endpoint('vpc-2', 'a')] },
      false,
    ],
  ])('%s', (_label, oldValue, newValue, expected) => {
    expect(networkFirewallVpcEndpointVpcChanged(oldValue, newValue)).toBe(expected);
  });

  it('is the registry rule for AWS::NetworkFirewall::Firewall VpcEndpoint', () => {
    const rules = new ReplacementRulesRegistry();
    const type = 'AWS::NetworkFirewall::Firewall';
    expect(rules.isClassified(type, 'VpcEndpoint')).toBe(true);
    expect(
      rules.requiresReplacement(type, 'VpcEndpoint', endpoint('vpc-1', 'a'), endpoint('vpc-2', 'c'))
    ).toBe(true);
    expect(
      rules.requiresReplacement(type, 'VpcEndpoint', endpoint('vpc-1', 'a'), endpoint('vpc-1', 'a', 'b'))
    ).toBe(false);
    // The schema fallback keeps deciding the create-only properties.
    expect(rules.isClassified(type, 'FirewallName')).toBe(false);
    expect(rules.isClassified(type, 'VpcId')).toBe(false);
  });
});
