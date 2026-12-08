import { describe, it, expect } from 'vite-plus/test';
import {
  computeImplicitDeleteEdges,
  type DeleteOrderingResource,
} from '../../../src/analyzer/implicit-delete-deps.js';

/**
 * go-to-k/cdkd#7208: a custom resource is deleted BEFORE each IAM policy on
 * its ServiceToken Lambda's role, so the handler's Delete still holds its
 * grants. The level walk got this order by accident (the custom resource sat
 * a level above the policy); an event-driven walk needs the edge.
 */
function stack(
  extra: Record<string, DeleteOrderingResource> = {}
): Record<string, DeleteOrderingResource> {
  return {
    Role: { resourceType: 'AWS::IAM::Role', physicalId: 'role' },
    Handler: {
      resourceType: 'AWS::Lambda::Function',
      physicalId: 'fn',
      dependencies: ['Role'],
    },
    Grants: { resourceType: 'AWS::IAM::Policy', physicalId: 'p', dependencies: ['Role'] },
    Cr: { resourceType: 'Custom::Thing', physicalId: 'cr', dependencies: ['Handler'] },
    ...extra,
  };
}

describe('computeImplicitDeleteEdges: custom resource before its handler policy (#7208)', () => {
  it('orders the custom resource before every policy on its handler role', () => {
    const edges = computeImplicitDeleteEdges(
      stack({
        Managed: {
          resourceType: 'AWS::IAM::ManagedPolicy',
          physicalId: 'm',
          dependencies: ['Role'],
        },
        Inline: { resourceType: 'AWS::IAM::RolePolicy', physicalId: 'i', dependencies: ['Role'] },
      })
    );
    expect(edges).toEqual(
      expect.arrayContaining([
        { before: 'Cr', after: 'Grants' },
        { before: 'Cr', after: 'Managed' },
        { before: 'Cr', after: 'Inline' },
      ])
    );
    expect(edges).toHaveLength(3);
  });

  it('covers AWS::CloudFormation::CustomResource too', () => {
    const resources = stack();
    resources.Cr = { ...resources.Cr!, resourceType: 'AWS::CloudFormation::CustomResource' };
    expect(computeImplicitDeleteEdges(resources)).toEqual([{ before: 'Cr', after: 'Grants' }]);
  });

  it('adds nothing for a policy on another role', () => {
    expect(
      computeImplicitDeleteEdges(
        stack({
          Other: { resourceType: 'AWS::IAM::Role', physicalId: 'other' },
          Grants: { resourceType: 'AWS::IAM::Policy', physicalId: 'p', dependencies: ['Other'] },
        })
      )
    ).toEqual([]);
  });

  it('adds nothing when the dependency is not a Lambda function', () => {
    const resources = stack();
    resources.Handler = { ...resources.Handler!, resourceType: 'AWS::SNS::Topic' };
    expect(computeImplicitDeleteEdges(resources)).toEqual([]);
  });

  it('adds nothing when the custom resource already depends on the policy', () => {
    const resources = stack();
    resources.Cr = { ...resources.Cr!, dependencies: ['Handler', 'Grants'] };
    expect(computeImplicitDeleteEdges(resources)).toEqual([]);
  });

  it('skips an edge that would close a cycle (the policy goes before the custom resource)', () => {
    const resources = stack();
    // The policy's document names the custom resource's output.
    resources.Grants = { ...resources.Grants!, dependencies: ['Role', 'Cr'] };
    expect(computeImplicitDeleteEdges(resources)).toEqual([]);
  });

  it('keeps an edge only a type-pair rule contradicts: the pair yields (#7888)', () => {
    // The policy names a subnet (recorded), every subnet goes before every
    // VPC (type pair), and a VPC names the custom resource's output
    // (recorded). The pair is advisory (advisoryTypePairEdges drops it), so
    // it never blocks this edge.
    const resources = stack({
      Subnet: { resourceType: 'AWS::EC2::Subnet', physicalId: 's' },
      Vpc: { resourceType: 'AWS::EC2::VPC', physicalId: 'v', dependencies: ['Cr'] },
    });
    resources.Grants = { ...resources.Grants!, dependencies: ['Role', 'Subnet'] };
    expect(computeImplicitDeleteEdges(resources)).toEqual([{ before: 'Cr', after: 'Grants' }]);
  });

  it('skips an edge closing a cycle through recorded dependencies', () => {
    // The policy names a parameter that names the custom resource's output:
    // the policy is already deleted before the custom resource.
    const resources = stack({
      Param: { resourceType: 'AWS::SSM::Parameter', physicalId: 'p', dependencies: ['Cr'] },
    });
    resources.Grants = { ...resources.Grants!, dependencies: ['Role', 'Param'] };
    expect(computeImplicitDeleteEdges(resources)).toEqual([]);
  });

  it('skips an edge closing a cycle through a composite-alarm edge', () => {
    // The policy names a composite alarm, which goes before the alarm its
    // rule names, which names the custom resource's output.
    const resources = stack({
      Composite: {
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        physicalId: 'composite',
        properties: { AlarmRule: 'ALARM("child")' },
      },
      Child: { resourceType: 'AWS::CloudWatch::Alarm', physicalId: 'child', dependencies: ['Cr'] },
    });
    resources.Grants = { ...resources.Grants!, dependencies: ['Role', 'Composite'] };
    expect(computeImplicitDeleteEdges(resources)).toEqual([{ before: 'Composite', after: 'Child' }]);
  });

  it('resolves the chain through `context` when the Lambda and role are not deleted', () => {
    const all = stack();
    const deleted = { Cr: all.Cr!, Grants: all.Grants! };
    expect(computeImplicitDeleteEdges(deleted)).toEqual([]);
    expect(computeImplicitDeleteEdges(deleted, all)).toEqual([{ before: 'Cr', after: 'Grants' }]);
  });

  it('never names a resource outside the participating set', () => {
    const all = stack();
    const deleted = { Cr: all.Cr! };
    expect(computeImplicitDeleteEdges(deleted, all)).toEqual([]);
  });

  it('reads a malformed dependencies field as none', () => {
    const resources = stack();
    (resources.Cr as { dependencies: unknown }).dependencies = 'Handler';
    expect(computeImplicitDeleteEdges(resources)).toEqual([]);
  });
});

describe('computeImplicitDeleteEdges: custom resource before its handler runtime (#7208)', () => {
  const vpcStack = (): Record<string, DeleteOrderingResource> => ({
    Vpc: { resourceType: 'AWS::EC2::VPC', physicalId: 'vpc' },
    Subnet: { resourceType: 'AWS::EC2::Subnet', physicalId: 'subnet', dependencies: ['Vpc'] },
    Sg: { resourceType: 'AWS::EC2::SecurityGroup', physicalId: 'sg', dependencies: ['Vpc'] },
    VpcS3: { resourceType: 'AWS::EC2::VPCEndpoint', physicalId: 'vpce', dependencies: ['Vpc'] },
    Nat: { resourceType: 'AWS::EC2::NatGateway', physicalId: 'nat', dependencies: ['Subnet'] },
    Egress: { resourceType: 'AWS::EC2::SecurityGroupEgress', physicalId: 'e', dependencies: ['Sg'] },
    Role: { resourceType: 'AWS::IAM::Role', physicalId: 'role' },
    Handler: {
      resourceType: 'AWS::Lambda::Function',
      physicalId: 'fn',
      properties: { VpcConfig: { SubnetIds: ['subnet'], SecurityGroupIds: ['sg'] } },
      dependencies: ['Role', 'Subnet', 'Sg'],
    },
    Cr: { resourceType: 'Custom::Probe', physicalId: 'cr', dependencies: ['Handler'] },
  });

  it('orders a VPC-handled custom resource before every network-path resource', () => {
    expect(computeImplicitDeleteEdges(vpcStack())).toEqual(
      expect.arrayContaining([
        { before: 'Cr', after: 'VpcS3' },
        { before: 'Cr', after: 'Nat' },
        { before: 'Cr', after: 'Egress' },
      ])
    );
    expect(computeImplicitDeleteEdges(vpcStack())).toHaveLength(3);
  });

  it('reads a VPC handler from a subnet dependency when VpcConfig is unreadable', () => {
    const resources = vpcStack();
    resources.Handler = { ...resources.Handler!, properties: {} };
    expect(computeImplicitDeleteEdges(resources)).toHaveLength(3);
  });

  it('reads a VPC handler from VpcConfig when its subnets are not in the stack', () => {
    const resources = vpcStack();
    // Imported subnet ids: the record names no subnet resource, so only a
    // network resource no stack VPC holds can be on its path.
    resources.Handler = { ...resources.Handler!, dependencies: ['Role'] };
    resources.Loose = { resourceType: 'AWS::EC2::VPCEndpoint', physicalId: 'loose' };
    expect(computeImplicitDeleteEdges(resources)).toEqual([
      { before: 'Cr', after: 'Loose' },
      // #7888: its VpcConfig names the subnet and group by physical id.
      { before: 'Handler', after: 'Subnet' },
      { before: 'Handler', after: 'Sg' },
    ]);
  });

  it('adds no network edge for a handler outside a VPC', () => {
    const resources = vpcStack();
    resources.Handler = { ...resources.Handler!, properties: {}, dependencies: ['Role'] };
    expect(computeImplicitDeleteEdges(resources)).toEqual([]);
  });

  it('follows a provider framework to the Lambda it invokes, for its policies and its VPC', () => {
    const resources = vpcStack();
    // The framework's onEvent Lambda is outside the VPC; the user handler is in it.
    resources.Framework = {
      resourceType: 'AWS::Lambda::Function',
      physicalId: 'framework',
      dependencies: ['FrameworkRole', 'Handler'],
    };
    resources.FrameworkRole = { resourceType: 'AWS::IAM::Role', physicalId: 'frole' };
    resources.HandlerGrants = {
      resourceType: 'AWS::IAM::Policy',
      physicalId: 'hg',
      dependencies: ['Role'],
    };
    resources.Cr = { ...resources.Cr!, dependencies: ['Framework'] };
    const edges = computeImplicitDeleteEdges(resources);
    expect(edges).toEqual(
      expect.arrayContaining([
        { before: 'Cr', after: 'HandlerGrants' },
        { before: 'Cr', after: 'VpcS3' },
      ])
    );
  });

  it('covers a state machine handler role (the provider framework waiter)', () => {
    const resources: Record<string, DeleteOrderingResource> = {
      SmRole: { resourceType: 'AWS::IAM::Role', physicalId: 'smrole' },
      SmGrants: { resourceType: 'AWS::IAM::Policy', physicalId: 'smg', dependencies: ['SmRole'] },
      Waiter: {
        resourceType: 'AWS::StepFunctions::StateMachine',
        physicalId: 'sm',
        dependencies: ['SmRole'],
      },
      Framework: {
        resourceType: 'AWS::Lambda::Function',
        physicalId: 'framework',
        dependencies: ['Waiter'],
      },
      Cr: { resourceType: 'Custom::Probe', physicalId: 'cr', dependencies: ['Framework'] },
    };
    expect(computeImplicitDeleteEdges(resources)).toEqual([{ before: 'Cr', after: 'SmGrants' }]);
  });

  it('skips a network edge that would close a cycle', () => {
    const resources = vpcStack();
    // The endpoint's policy names the custom resource's output.
    resources.VpcS3 = { ...resources.VpcS3!, dependencies: ['Vpc', 'Cr'] };
    const edges = computeImplicitDeleteEdges(resources);
    expect(edges).not.toContainEqual({ before: 'Cr', after: 'VpcS3' });
    expect(edges).toHaveLength(2);
  });

  it('scopes the network edges to the handler VPC', () => {
    const resources = vpcStack();
    // A second VPC with its own NAT gateway, route and internet gateway.
    resources.Vpc2 = { resourceType: 'AWS::EC2::VPC', physicalId: 'vpc2' };
    resources.Subnet2 = {
      resourceType: 'AWS::EC2::Subnet',
      physicalId: 's2',
      dependencies: ['Vpc2'],
    };
    resources.Nat2 = { resourceType: 'AWS::EC2::NatGateway', physicalId: 'n2', dependencies: ['Subnet2'] };
    resources.Rt2 = { resourceType: 'AWS::EC2::RouteTable', physicalId: 'rt2', dependencies: ['Vpc2'] };
    resources.Route2 = {
      resourceType: 'AWS::EC2::Route',
      physicalId: 'r2',
      dependencies: ['Rt2', 'Nat2'],
    };
    resources.Igw2 = { resourceType: 'AWS::EC2::InternetGateway', physicalId: 'igw2' };
    resources.Attach2 = {
      resourceType: 'AWS::EC2::VPCGatewayAttachment',
      physicalId: 'a2',
      dependencies: ['Vpc2', 'Igw2'],
    };
    // The handler VPC's internet gateway, scoped through its attachment.
    resources.Igw = { resourceType: 'AWS::EC2::InternetGateway', physicalId: 'igw' };
    resources.Attach = {
      resourceType: 'AWS::EC2::VPCGatewayAttachment',
      physicalId: 'a',
      dependencies: ['Vpc', 'Igw'],
    };
    const targets = computeImplicitDeleteEdges(resources)
      .filter((e) => e.before === 'Cr')
      .map((e) => e.after)
      .sort();
    expect(targets).toEqual(['Attach', 'Egress', 'Igw', 'Nat', 'VpcS3']);
  });

  it('takes the handler VPC from its subnets and security groups, not every dependency', () => {
    const resources = vpcStack();
    resources.Vpc2 = { resourceType: 'AWS::EC2::VPC', physicalId: 'vpc2' };
    resources.Db2Sg = { resourceType: 'AWS::EC2::SecurityGroup', physicalId: 'sg2', dependencies: ['Vpc2'] };
    resources.Db2 = { resourceType: 'AWS::RDS::DBInstance', physicalId: 'db2', dependencies: ['Db2Sg'] };
    resources.Endpoint2 = { resourceType: 'AWS::EC2::VPCEndpoint', physicalId: 'e2', dependencies: ['Vpc2'] };
    // The handler's environment names a database in the other VPC.
    resources.Handler = {
      ...resources.Handler!,
      dependencies: [...resources.Handler!.dependencies!, 'Db2'],
    };
    const targets = computeImplicitDeleteEdges(resources)
      .filter((e) => e.before === 'Cr')
      .map((e) => e.after);
    expect(targets).not.toContain('Endpoint2');
    expect(targets).toContain('VpcS3');
  });

  it('for a handler in an imported VPC, orders only the network resources no stack VPC holds', () => {
    const resources = vpcStack();
    // Imported subnets: the handler reaches no stack VPC.
    resources.Handler = { ...resources.Handler!, dependencies: ['Role'] };
    // An endpoint added to the imported VPC by a literal VpcId.
    resources.ImportedEndpoint = { resourceType: 'AWS::EC2::VPCEndpoint', physicalId: 'vpce2' };
    const targets = computeImplicitDeleteEdges(resources)
      .filter((e) => e.before === 'Cr')
      .map((e) => e.after);
    expect(targets).toEqual(['ImportedEndpoint']);
  });

  it('adds nothing without a custom resource', () => {
    const resources = vpcStack();
    delete resources.Cr;
    expect(computeImplicitDeleteEdges(resources)).toEqual([]);
  });
});

describe('computeImplicitDeleteEdges: an alarm name two records hold (#7208)', () => {
  it('orders the composite alarm before every record holding the name', () => {
    const edges = computeImplicitDeleteEdges({
      Composite: {
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        physicalId: 'composite',
        properties: { AlarmRule: 'ALARM("child")' },
      },
      ChildNew: { resourceType: 'AWS::CloudWatch::Alarm', physicalId: 'child' },
      ChildOld: { resourceType: 'AWS::CloudWatch::Alarm', physicalId: 'child' },
    });
    expect(edges).toEqual([
      { before: 'Composite', after: 'ChildNew' },
      { before: 'Composite', after: 'ChildOld' },
    ]);
  });
});
