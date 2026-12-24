import { describe, expect, it } from 'vite-plus/test';
import {
  computeImplicitDeleteEdges,
  type DeleteOrderingResource,
} from '../../../src/analyzer/implicit-delete-deps.js';

const r = (
  resourceType: string,
  dependencies: string[] = [],
  properties: Record<string, unknown> = {}
): DeleteOrderingResource => ({ resourceType, physicalId: resourceType, dependencies, properties });

/** The records of an ECS service on an EC2 capacity provider, in a VPC of the same stack. */
function stack(
  extra: Record<string, DeleteOrderingResource> = {}
): Record<string, DeleteOrderingResource> {
  return {
    Vpc: r('AWS::EC2::VPC'),
    Igw: r('AWS::EC2::InternetGateway'),
    Attach: r('AWS::EC2::VPCGatewayAttachment', ['Vpc', 'Igw']),
    Subnet: r('AWS::EC2::Subnet', ['Vpc']),
    Table: r('AWS::EC2::RouteTable', ['Vpc']),
    Route: r('AWS::EC2::Route', ['Table', 'Igw', 'Attach']),
    TableAssoc: r('AWS::EC2::SubnetRouteTableAssociation', ['Table', 'Subnet']),
    Sg: r('AWS::EC2::SecurityGroup', ['Vpc']),
    Role: r('AWS::IAM::Role'),
    Grants: r('AWS::IAM::Policy', ['Role']),
    Profile: r('AWS::IAM::InstanceProfile', ['Role']),
    Lt: r('AWS::EC2::LaunchTemplate', ['Profile', 'Sg']),
    Asg: r('AWS::AutoScaling::AutoScalingGroup', ['Lt', 'Subnet']),
    Provider: r('AWS::ECS::CapacityProvider', ['Asg']),
    Cluster: r('AWS::ECS::Cluster'),
    ClusterAssoc: r('AWS::ECS::ClusterCapacityProviderAssociations', ['Cluster', 'Provider']),
    Service: r('AWS::ECS::Service', ['Cluster', 'Provider'], {
      CapacityProviderStrategy: [{ CapacityProvider: 'cp' }],
    }),
    ...extra,
  };
}

const after = (resources: Record<string, DeleteOrderingResource>, id = 'Service'): string[] =>
  computeImplicitDeleteEdges(resources)
    .filter((edge) => edge.before === id)
    .map((edge) => edge.after)
    .sort();

describe('an ECS service is deleted before what its instances need to report the drain (#9128)', () => {
  it('keeps the network path and the instance role policies until the service is gone', () => {
    expect(after(stack())).toEqual(['Attach', 'Grants', 'Igw', 'Route', 'TableAssoc']);
  });

  it('keeps the endpoint and its security group rule in a VPC without a route out', () => {
    const edges = after(
      stack({
        EndpointSg: r('AWS::EC2::SecurityGroup', ['Vpc']),
        EndpointRule: r('AWS::EC2::SecurityGroupIngress', ['EndpointSg', 'Sg']),
        Endpoint: r('AWS::EC2::VPCEndpoint', ['Vpc', 'Subnet', 'EndpointSg']),
      })
    );
    expect(edges).toEqual(expect.arrayContaining(['Endpoint', 'EndpointRule']));
  });

  it('holds the rule of an endpoint that stays when only the capacity is removed', () => {
    const all = stack({
      EndpointSg: r('AWS::EC2::SecurityGroup', ['Vpc']),
      EndpointRule: r('AWS::EC2::SecurityGroupIngress', ['EndpointSg', 'Sg']),
      Endpoint: r('AWS::EC2::VPCEndpoint', ['Vpc', 'Subnet', 'EndpointSg']),
    });
    const removed = Object.fromEntries(
      ['Service', 'ClusterAssoc', 'Provider', 'Asg', 'Lt', 'Sg', 'EndpointRule'].map((id) => [
        id,
        all[id]!,
      ])
    );
    expect(computeImplicitDeleteEdges(removed, all)).toContainEqual({
      before: 'Service',
      after: 'EndpointRule',
    });
  });

  it('reaches the group through the cluster association alone (a default strategy)', () => {
    expect(after(stack({ Service: r('AWS::ECS::Service', ['Cluster', 'ClusterAssoc']) }))).toEqual([
      'Attach',
      'Grants',
      'Igw',
      'Route',
      'TableAssoc',
    ]);
  });

  it("follows the cluster's default strategy when the service names no capacity", () => {
    expect(after(stack({ Service: r('AWS::ECS::Service', ['Cluster']) }))).toContain('Route');
  });

  it("does not take the cluster's current default strategy for the service's own", () => {
    const association = r(
      'AWS::ECS::ClusterCapacityProviderAssociations',
      ['Cluster', 'Provider'],
      { DefaultCapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1 }] }
    );
    const named = { CapacityProviderStrategy: [{ CapacityProvider: 'cp', Weight: 1 }] };
    for (const properties of [{}, named]) {
      const service = r('AWS::ECS::Service', ['Cluster'], properties);
      expect(after(stack({ ClusterAssoc: association, Service: service }))).toContain('Route');
    }
  });

  it('finds the VPC of a group whose subnets reach it through another resource', () => {
    const edges = after(
      stack({
        Param: r('AWS::SSM::Parameter', ['Subnet']),
        Vpc2: r('AWS::EC2::VPC'),
        Subnet2: r('AWS::EC2::Subnet', ['Vpc2']),
        Asg: r('AWS::AutoScaling::AutoScalingGroup', ['Lt', 'Param', 'Subnet2']),
      })
    );
    expect(edges).toContain('Route');
  });

  it("reads the service's own cluster and the strategy it was created with", () => {
    const fargate = { DefaultCapacityProviderStrategy: [{ CapacityProvider: 'FARGATE' }] };
    const other = after(
      stack({
        ClusterB: r('AWS::ECS::Cluster'),
        AssocB: r('AWS::ECS::ClusterCapacityProviderAssociations', ['ClusterB'], fargate),
        ServiceB: r('AWS::ECS::Service', ['ClusterB']),
        Service: r('AWS::ECS::Service', ['Cluster', 'ServiceB']),
      })
    );
    expect(other).toContain('Route');
    const association = r(
      'AWS::ECS::ClusterCapacityProviderAssociations',
      ['Cluster', 'Provider'],
      fargate
    );
    const created = (provider: string): DeleteOrderingResource => ({
      ...r('AWS::ECS::Service', ['Cluster']),
      observedProperties: { CapacityProviderStrategy: [{ CapacityProvider: provider }] },
    });
    expect(after(stack({ ClusterAssoc: association, Service: created('cp') }))).toContain('Route');
    expect(after(stack({ Service: created('FARGATE') }))).toEqual([]);
  });

  it('holds every ingress rule of the VPC, whatever it opens, and none of another VPC', () => {
    const edges = after(
      stack({
        NatSg: r('AWS::EC2::SecurityGroup', ['Vpc']),
        NatRule: r('AWS::EC2::SecurityGroupIngress', ['NatSg'], { CidrIp: '0.0.0.0/0' }),
        DefaultRule: r('AWS::EC2::SecurityGroupIngress', ['Vpc', 'Sg']),
        OutsideEndpointRule: r('AWS::EC2::SecurityGroupIngress', ['Sg'], { GroupId: 'sg-1' }),
        Vpc2: r('AWS::EC2::VPC'),
        Sg2: r('AWS::EC2::SecurityGroup', ['Vpc2']),
        Rule2: r('AWS::EC2::SecurityGroupIngress', ['Sg2']),
      })
    );
    expect(edges).toEqual(
      expect.arrayContaining(['NatRule', 'DefaultRule', 'OutsideEndpointRule'])
    );
    expect(edges).not.toContain('Rule2');
  });

  it('matches a cluster outside the stack by its name', () => {
    const shared = { Cluster: 'shared' };
    const edges = after(
      stack({
        ClusterAssoc: r('AWS::ECS::ClusterCapacityProviderAssociations', ['Provider'], shared),
        Service: r('AWS::ECS::Service', [], shared),
      })
    );
    expect(edges).toContain('Route');
  });

  it('ignores what the user data names: another VPC, another role', () => {
    const edges = after(
      stack({
        Vpc2: r('AWS::EC2::VPC'),
        Subnet2: r('AWS::EC2::Subnet', ['Vpc2']),
        Nat2: r('AWS::EC2::NatGateway', ['Subnet2']),
        Fn: r('AWS::Lambda::Function', ['Role2']),
        Role2: r('AWS::IAM::Role'),
        Grants2: r('AWS::IAM::Policy', ['Role2']),
        Lt: r('AWS::EC2::LaunchTemplate', ['Profile', 'Sg', 'Vpc2', 'Fn']),
      })
    );
    expect(edges).toEqual(['Attach', 'Grants', 'Igw', 'Route', 'TableAssoc']);
  });

  it('orders a stack with very many services and rules', () => {
    const many: Record<string, DeleteOrderingResource> = {};
    for (let i = 0; i < 400; i++) {
      many[`Service${i}`] = r('AWS::ECS::Service', ['Cluster', 'Provider']);
      many[`Egress${i}`] = r('AWS::EC2::SecurityGroupEgress', ['Sg']);
    }
    const started = Date.now();
    expect(computeImplicitDeleteEdges(stack(many)).length).toBeGreaterThan(160_000);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it.each([
    ['the launch type', { LaunchType: 'FARGATE' }],
    ['the strategy', { CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE_SPOT' }] }],
  ])('adds nothing for a service on Fargate by %s', (_, properties) => {
    const service = r('AWS::ECS::Service', ['Cluster', 'ClusterAssoc'], properties);
    expect(after(stack({ Service: service }))).toEqual([]);
  });

  it('adds nothing for a service that does not hold its group', () => {
    expect(
      after(stack({ Service: r('AWS::ECS::Service', ['Cluster'], { LaunchType: 'EC2' }) }))
    ).toEqual([]);
  });

  it('leaves the network of another VPC and the policies of another role alone', () => {
    const edges = after(
      stack({
        Vpc2: r('AWS::EC2::VPC'),
        Table2: r('AWS::EC2::RouteTable', ['Vpc2']),
        Route2: r('AWS::EC2::Route', ['Table2']),
        Role2: r('AWS::IAM::Role'),
        Grants2: r('AWS::IAM::Policy', ['Role2']),
      })
    );
    expect(edges).not.toContain('Route2');
    expect(edges).not.toContain('Grants2');
  });

  it('adds no edge against a recorded dependency', () => {
    const resources = stack();
    resources['Route'] = r('AWS::EC2::Route', ['Table', 'Service']);
    expect(after(resources)).toContain('Igw');
    expect(after(resources)).not.toContain('Route');
    resources['Service'] = { ...resources['Service']!, dependencies: ['Provider', 'Grants'] };
    expect(after(resources)).not.toContain('Grants');
  });
});
