import type { DeleteOrderingResource, ImplicitDeleteEdge } from './implicit-delete-deps.js';

const FARGATE_PROVIDERS: ReadonlySet<unknown> = new Set(['FARGATE', 'FARGATE_SPOT']);

/**
 * What else the ECS agent of an instance can need: a way into an endpoint or a NAT instance, a
 * public address, a VPN, and its profile.
 */
const INSTANCE_RUNTIME_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::SecurityGroupIngress',
  'AWS::EC2::EIP',
  'AWS::EC2::EIPAssociation',
  'AWS::EC2::VPNConnection',
  'AWS::EC2::VPNConnectionRoute',
  'AWS::IAM::InstanceProfile',
]);

function onlyFargate(strategy: unknown): boolean {
  return (
    Array.isArray(strategy) &&
    strategy.length > 0 &&
    strategy.every((item: unknown) =>
      FARGATE_PROVIDERS.has((item as Record<string, unknown> | null)?.['CapacityProvider'])
    )
  );
}

/**
 * A deleted service stays DRAINING until the ECS agent of its instance reports the tasks stopped,
 * so the instance's role policies and VPC network path must be deleted after it.
 */
export function ecsServiceRuntimeEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  adder: { add(first: string, then: string): void; edges: ImplicitDeleteEdge[] },
  shared: {
    networkPath: ReadonlySet<string>;
    rolePolicies: ReadonlySet<string>;
    dependenciesOf(resource: DeleteOrderingResource | undefined): readonly string[];
  }
): ImplicitDeleteEdge[] {
  const services = Object.entries(resources).filter(
    ([, r]) => r?.resourceType === 'AWS::ECS::Service' && r.properties?.['LaunchType'] !== 'FARGATE'
  );
  if (services.length === 0) return [];
  const own = (id: string) =>
    Object.prototype.hasOwnProperty.call(context, id) ? context[id] : undefined;
  const typeOf = (id: string) => own(id)?.resourceType ?? '';
  const rolesOf = (id: string) =>
    shared.dependenciesOf(own(id)).filter((dep) => typeOf(dep) === 'AWS::IAM::Role');
  const instanceRoles = new Set(
    Object.keys(context)
      .filter((id) => typeOf(id) === 'AWS::IAM::InstanceProfile')
      .flatMap(rolesOf)
  );
  const targets = Object.keys(resources).filter((id) => {
    const type = typeOf(id);
    if (type === 'AWS::IAM::Role') return instanceRoles.has(id);
    if (shared.rolePolicies.has(type)) {
      // Holding another role's policy would hold every table or database it names.
      const roles = rolesOf(id);
      return roles.length === 0 || roles.some((role) => instanceRoles.has(role));
    }
    return shared.networkPath.has(type) || INSTANCE_RUNTIME_TYPES.has(type);
  });
  if (targets.length === 0) return [];

  const reachesGroup = (start: string): boolean => {
    const seen = new Set<string>([start]);
    for (const id of seen) {
      if (typeOf(id) === 'AWS::AutoScaling::AutoScalingGroup') return true;
      for (const dep of shared.dependenciesOf(own(id))) seen.add(dep);
    }
    return false;
  };
  const anyProvider = Object.keys(context).some(
    (id) => typeOf(id) === 'AWS::ECS::CapacityProvider' && reachesGroup(id)
  );

  for (const [serviceId, service] of services) {
    // The cluster's current default proves nothing: the service keeps the one it was created with.
    const strategy =
      service.properties?.['CapacityProviderStrategy'] ??
      service.observedProperties?.['CapacityProviderStrategy'];
    if (onlyFargate(strategy)) continue;
    // A service can name a provider by its plain name, or leave it to the cluster, so any provider
    // of the stack counts. A group that does not wait for the service is deleted beside it, which
    // ends the instances and the drain.
    if (!(anyProvider && !service.properties?.['LaunchType']) && !reachesGroup(serviceId)) continue;
    // Of every VPC: the way out can lead through another one.
    for (const targetId of targets) adder.add(serviceId, targetId);
  }
  return adder.edges;
}
