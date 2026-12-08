import { describe, it, expect } from 'vite-plus/test';
import {
  IMPLICIT_DELETE_DEPENDENCIES,
  computeImplicitDeleteEdges,
  extractReferencedAlarmNames,
  type DeleteOrderingResource,
} from '../../../src/analyzer/implicit-delete-deps.js';

describe('IMPLICIT_DELETE_DEPENDENCIES', () => {
  it('orders no Lambda by type: its ENI order is per resource (#7888)', () => {
    for (const [type, earlier] of Object.entries(IMPLICIT_DELETE_DEPENDENCIES)) {
      expect(type).not.toBe('AWS::Lambda::Function');
      expect(earlier).not.toContain('AWS::Lambda::Function');
    }
  });

  it('VPC must be deleted after every VPC-attached resource type', () => {
    const deps = IMPLICIT_DELETE_DEPENDENCIES['AWS::EC2::VPC'] ?? [];
    expect(deps).toEqual(
      expect.arrayContaining([
        'AWS::EC2::Subnet',
        'AWS::EC2::SecurityGroup',
        'AWS::EC2::InternetGateway',
        'AWS::EC2::EgressOnlyInternetGateway',
        'AWS::EC2::VPCGatewayAttachment',
        'AWS::EC2::RouteTable',
      ])
    );
  });

  it('IGW must be deleted after VPCGatewayAttachment', () => {
    expect(IMPLICIT_DELETE_DEPENDENCIES['AWS::EC2::InternetGateway']).toContain(
      'AWS::EC2::VPCGatewayAttachment'
    );
  });

  it('IGW must be deleted after NatGateway (EIP mapped-address release)', () => {
    expect(IMPLICIT_DELETE_DEPENDENCIES['AWS::EC2::InternetGateway']).toContain(
      'AWS::EC2::NatGateway'
    );
  });

  it('VPCGatewayAttachment must be detached after NatGateway (EIP mapped-address release)', () => {
    expect(
      IMPLICIT_DELETE_DEPENDENCIES['AWS::EC2::VPCGatewayAttachment']
    ).toContain('AWS::EC2::NatGateway');
  });

  it('registers no NatGateway or EIP type pair (the EIP order is a per-resource edge, #7208)', () => {
    // A type pair is added unconditionally and can close a cycle (an instance's
    // EIP behind a route through the NAT); computeImplicitDeleteEdges guards it.
    expect(IMPLICIT_DELETE_DEPENDENCIES['AWS::EC2::NatGateway']).toBeUndefined();
    expect(IMPLICIT_DELETE_DEPENDENCIES['AWS::EC2::EIP']).toBeUndefined();
  });

  it('CloudFront OAC must be deleted after Distribution', () => {
    expect(
      IMPLICIT_DELETE_DEPENDENCIES['AWS::CloudFront::OriginAccessControl']
    ).toContain('AWS::CloudFront::Distribution');
  });

  it('Subnet still requires SubnetRouteTableAssociation to be deleted first', () => {
    // Pre-existing rule must not regress when adding the Lambda dep.
    expect(IMPLICIT_DELETE_DEPENDENCIES['AWS::EC2::Subnet']).toContain(
      'AWS::EC2::SubnetRouteTableAssociation'
    );
  });

  it('SecurityGroup still requires Ingress/Egress to be deleted first', () => {
    const deps = IMPLICIT_DELETE_DEPENDENCIES['AWS::EC2::SecurityGroup'] ?? [];
    expect(deps).toContain('AWS::EC2::SecurityGroupIngress');
    expect(deps).toContain('AWS::EC2::SecurityGroupEgress');
  });

  it('does not introduce a self-cycle for any type', () => {
    for (const [key, values] of Object.entries(IMPLICIT_DELETE_DEPENDENCIES)) {
      expect(values).not.toContain(key);
    }
  });
});

describe('extractReferencedAlarmNames', () => {
  it('extracts a bare-name ALARM() reference', () => {
    expect(extractReferencedAlarmNames('ALARM(cdkd-getatt-chain-alarm)')).toEqual([
      'cdkd-getatt-chain-alarm',
    ]);
  });

  it('extracts quoted names (single and double quotes)', () => {
    expect(extractReferencedAlarmNames('ALARM("my-alarm")')).toEqual(['my-alarm']);
    expect(extractReferencedAlarmNames("OK('other-alarm')")).toEqual(['other-alarm']);
  });

  it('extracts all three alarm-state functions', () => {
    const rule = 'ALARM(a) OR (OK(b) AND INSUFFICIENT_DATA(c))';
    expect(extractReferencedAlarmNames(rule).sort()).toEqual(['a', 'b', 'c']);
  });

  it('reduces an ARN argument to the trailing alarm name', () => {
    const rule = 'ALARM("arn:aws:cloudwatch:us-east-1:123456789012:alarm:my-alarm")';
    expect(extractReferencedAlarmNames(rule)).toEqual(['my-alarm']);
  });

  it('deduplicates repeated references', () => {
    expect(extractReferencedAlarmNames('ALARM(a) OR OK(a)')).toEqual(['a']);
  });

  it('ignores TRUE / FALSE boolean literals (no argument)', () => {
    expect(extractReferencedAlarmNames('TRUE OR FALSE')).toEqual([]);
  });

  it('returns empty for a rule with no alarm references', () => {
    expect(extractReferencedAlarmNames('')).toEqual([]);
  });
});

describe('computeImplicitDeleteEdges', () => {
  it('orders a CompositeAlarm before the metric Alarm its AlarmRule references by name', () => {
    const resources: Record<string, DeleteOrderingResource> = {
      ChainAlarm: {
        resourceType: 'AWS::CloudWatch::Alarm',
        physicalId: 'cdkd-getatt-chain-alarm',
        properties: { AlarmName: 'cdkd-getatt-chain-alarm' },
      },
      ChainComposite: {
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        physicalId: 'cdkd-getatt-chain-composite',
        properties: {
          AlarmName: 'cdkd-getatt-chain-composite',
          AlarmRule: 'ALARM(cdkd-getatt-chain-alarm)',
        },
      },
    };
    expect(computeImplicitDeleteEdges(resources)).toEqual([
      { before: 'ChainComposite', after: 'ChainAlarm' },
    ]);
  });

  it('matches the referenced alarm by physicalId when AlarmName property is absent', () => {
    const resources: Record<string, DeleteOrderingResource> = {
      MetricAlarm: {
        resourceType: 'AWS::CloudWatch::Alarm',
        physicalId: 'metric-alarm-name',
      },
      Composite: {
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        properties: { AlarmRule: 'ALARM("metric-alarm-name")' },
      },
    };
    expect(computeImplicitDeleteEdges(resources)).toEqual([
      { before: 'Composite', after: 'MetricAlarm' },
    ]);
  });

  it('handles composite-of-composite (one CompositeAlarm referencing another)', () => {
    const resources: Record<string, DeleteOrderingResource> = {
      Inner: {
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        properties: { AlarmName: 'inner', AlarmRule: 'ALARM(metric)' },
      },
      MetricAlarm: {
        resourceType: 'AWS::CloudWatch::Alarm',
        properties: { AlarmName: 'metric' },
      },
      Outer: {
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        properties: { AlarmName: 'outer', AlarmRule: 'ALARM(inner)' },
      },
    };
    const edges = computeImplicitDeleteEdges(resources);
    expect(edges).toContainEqual({ before: 'Inner', after: 'MetricAlarm' });
    expect(edges).toContainEqual({ before: 'Outer', after: 'Inner' });
    expect(edges).toHaveLength(2);
  });

  it('emits an edge per referenced alarm when the rule references several', () => {
    const resources: Record<string, DeleteOrderingResource> = {
      A: { resourceType: 'AWS::CloudWatch::Alarm', properties: { AlarmName: 'a' } },
      B: { resourceType: 'AWS::CloudWatch::Alarm', properties: { AlarmName: 'b' } },
      Composite: {
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        properties: { AlarmName: 'c', AlarmRule: 'ALARM(a) AND OK(b)' },
      },
    };
    const edges = computeImplicitDeleteEdges(resources);
    expect(edges).toContainEqual({ before: 'Composite', after: 'A' });
    expect(edges).toContainEqual({ before: 'Composite', after: 'B' });
    expect(edges).toHaveLength(2);
  });

  it('skips references to alarms not present in the delete set', () => {
    const resources: Record<string, DeleteOrderingResource> = {
      Composite: {
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        properties: { AlarmName: 'c', AlarmRule: 'ALARM(external-alarm-not-in-stack)' },
      },
    };
    expect(computeImplicitDeleteEdges(resources)).toEqual([]);
  });

  it('never emits a self-cycle edge', () => {
    const resources: Record<string, DeleteOrderingResource> = {
      // Pathological: a composite whose rule names itself.
      Composite: {
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        properties: { AlarmName: 'self', AlarmRule: 'ALARM(self)' },
      },
    };
    expect(computeImplicitDeleteEdges(resources)).toEqual([]);
  });

  it('returns no edges when there are no composite alarms', () => {
    const resources: Record<string, DeleteOrderingResource> = {
      Alarm: { resourceType: 'AWS::CloudWatch::Alarm', properties: { AlarmName: 'a' } },
      Bucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'my-bucket' },
    };
    expect(computeImplicitDeleteEdges(resources)).toEqual([]);
  });
});

describe('computeImplicitDeleteEdges: a VPC Lambda before its subnets and security groups (#7888)', () => {
  const subnet: DeleteOrderingResource = {
    resourceType: 'AWS::EC2::Subnet',
    physicalId: 'subnet-0aaa',
  };
  const otherSubnet: DeleteOrderingResource = {
    resourceType: 'AWS::EC2::Subnet',
    physicalId: 'subnet-0bbb',
  };
  const sg: DeleteOrderingResource = {
    resourceType: 'AWS::EC2::SecurityGroup',
    physicalId: 'sg-0aaa',
  };
  const otherSg: DeleteOrderingResource = {
    resourceType: 'AWS::EC2::SecurityGroup',
    physicalId: 'sg-0bbb',
  };
  const lambdaEdges = (resources: Record<string, DeleteOrderingResource>) =>
    computeImplicitDeleteEdges(resources).filter((e) => e.before === 'Fn');

  it('names the subnets and security groups of a recorded VpcConfig (physical ids)', () => {
    expect(
      lambdaEdges({
        Fn: {
          resourceType: 'AWS::Lambda::Function',
          properties: { VpcConfig: { SubnetIds: ['subnet-0aaa'], SecurityGroupIds: ['sg-0aaa'] } },
        },
        Subnet: subnet,
        OtherSubnet: otherSubnet,
        Sg: sg,
        OtherSg: otherSg,
      })
    ).toEqual([
      { before: 'Fn', after: 'Subnet' },
      { before: 'Fn', after: 'Sg' },
    ]);
  });

  it('names them by Ref / Fn::GetAtt (template form)', () => {
    expect(
      lambdaEdges({
        Fn: {
          resourceType: 'AWS::Lambda::Function',
          properties: {
            VpcConfig: {
              SubnetIds: [{ Ref: 'Subnet' }],
              SecurityGroupIds: [{ 'Fn::GetAtt': ['Sg', 'GroupId'] }],
            },
          },
        },
        Subnet: subnet,
        OtherSubnet: otherSubnet,
        Sg: sg,
        OtherSg: otherSg,
      })
    ).toEqual([
      { before: 'Fn', after: 'Subnet' },
      { before: 'Fn', after: 'Sg' },
    ]);
  });

  it('a function without a VpcConfig orders against no subnet or security group', () => {
    for (const properties of [{}, { VpcConfig: { SubnetIds: [], SecurityGroupIds: [] } }]) {
      expect(
        lambdaEdges({
          Fn: { resourceType: 'AWS::Lambda::Function', properties, dependencies: ['Sg'] },
          Subnet: subnet,
          Sg: sg,
        })
      ).toEqual([]);
    }
  });

  it('skips an edge a recorded dependency contradicts', () => {
    expect(
      lambdaEdges({
        Fn: {
          resourceType: 'AWS::Lambda::Function',
          properties: { VpcConfig: { SubnetIds: ['subnet-0aaa'] } },
        },
        Subnet: { ...subnet, dependencies: ['Policy'] },
        Policy: { resourceType: 'AWS::IAM::Policy', dependencies: ['Fn'] },
      })
    ).toEqual([]);
  });
});
