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

  it('reaches the group through the cluster association alone (a default strategy)', () => {
    expect(after(stack({ Service: r('AWS::ECS::Service', ['Cluster', 'ClusterAssoc']) }))).toEqual([
      'Attach',
      'Grants',
      'Igw',
      'Route',
      'TableAssoc',
    ]);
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
    expect(after(resources)).not.toContain('Table');
    resources['Service'] = { ...resources['Service']!, dependencies: ['Provider', 'Grants'] };
    expect(after(resources)).not.toContain('Grants');
  });
});
