import type { KeptMember } from '../deployment/kept-members.js';

/**
 * Members of a list entry that the type's `update()` leaves alone when the template does not
 * declare them, though the read shows them. A settle check compares only list entries whole.
 */
export const KEPT_LIST_MEMBERS: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'AWS::AutoScaling::AutoScalingGroup',
    [
      'LifecycleHookSpecificationList[].DefaultResult',
      'LifecycleHookSpecificationList[].HeartbeatTimeout',
      'LifecycleHookSpecificationList[].NotificationMetadata',
      'LifecycleHookSpecificationList[].NotificationTargetARN',
      'LifecycleHookSpecificationList[].RoleARN',
    ],
  ],
  [
    'AWS::FraudDetector::Detector',
    [
      'EventType.EventVariables[].Description',
      'EventType.EventVariables[].DefaultValue',
      'EventType.EventVariables[].VariableType',
    ],
  ],
  ['AWS::RDS::DBProxy', ['Auth[].Description']],
]);

/** The same where `update()` sends the live value again, and reports it itself. */
export const KEPT_BY_SENDING: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'AWS::CloudFront::Distribution',
    [
      'DistributionConfig.Origins[].CustomOriginConfig.OriginSSLProtocols',
      'DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations[].IncludeBody',
      'DistributionConfig.CacheBehaviors[].LambdaFunctionAssociations[].IncludeBody',
    ],
  ],
]);

/** Keyed lists whose entries the type's `update()` never removes. */
export const KEPT_LIST_ENTRIES: ReadonlyMap<string, string> = new Map([
  ['AWS::ElasticLoadBalancingV2::Listener', 'ListenerAttributes'],
  ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'LoadBalancerAttributes'],
  ['AWS::ElasticLoadBalancingV2::TargetGroup', 'TargetGroupAttributes'],
]);

/** Lists that a template's `[]` leaves as they are. */
export const KEPT_ON_EMPTY: ReadonlyMap<string, readonly string[]> = new Map([
  ['AWS::DocDB::DBCluster', ['VpcSecurityGroupIds']],
  ['AWS::ECS::Cluster', ['ClusterSettings']],
  ['AWS::ElastiCache::CacheCluster', ['VpcSecurityGroupIds']],
  ['AWS::ElasticLoadBalancingV2::Listener', ['AlpnPolicy', 'Certificates']],
  ['AWS::Neptune::DBCluster', ['VpcSecurityGroupIds']],
  ['AWS::RDS::DBCluster', ['VpcSecurityGroupIds']],
  ['AWS::RDS::DBInstance', ['VPCSecurityGroups']],
  ['AWS::Route53::HostedZone', ['VPCs']],
]);

type Bag = Readonly<Record<string, unknown>>;

/**
 * The part of an update result that reports what the tables above say it left alone. A `[]` that
 * came from an AWS read (`fromReadback`) is what AWS holds, not a list the template left empty.
 */
export function keptFields(
  resourceType: string,
  properties: Bag,
  fromReadback?: boolean
): { keptMembers?: KeptMember[] } {
  const kept = [
    ...undeclaredMembers(KEPT_LIST_MEMBERS.get(resourceType), properties),
    ...keptLists(resourceType, properties, fromReadback === true),
  ];
  return kept.length > 0 ? { keptMembers: kept } : {};
}

/** Every position of `properties` that an update leaves at the value AWS holds. */
export function keptPositions(resourceType: string, properties: Bag): KeptMember[] {
  return [
    ...undeclaredMembers(KEPT_LIST_MEMBERS.get(resourceType), properties),
    ...undeclaredMembers(KEPT_BY_SENDING.get(resourceType), properties),
    ...keptLists(resourceType, properties, false),
  ];
}

function keptLists(resourceType: string, properties: Bag, fromReadback: boolean): KeptMember[] {
  const list = KEPT_LIST_ENTRIES.get(resourceType);
  const empty = fromReadback ? [] : (KEPT_ON_EMPTY.get(resourceType) ?? []);
  return [
    ...(list !== undefined && Array.isArray(properties[list])
      ? [{ path: [list], entries: true as const }]
      : []),
    ...empty
      .filter((name) => {
        const value = properties[name];
        return Array.isArray(value) && value.length === 0;
      })
      .map((name) => ({ path: [name] })),
  ];
}

const memberOf = (node: unknown, key: string | number): unknown =>
  typeof node === 'object' && node !== null
    ? (node as Record<string | number, unknown>)[key]
    : undefined;

/** Where `patterns` point to a member that `properties` does not declare. */
function undeclaredMembers(patterns: readonly string[] | undefined, properties: Bag): KeptMember[] {
  return (patterns ?? []).flatMap((pattern) => {
    const steps = pattern.split('.');
    const last = steps.pop()!;
    let at: { node: unknown; path: (string | number)[] }[] = [{ node: properties, path: [] }];
    for (const step of steps) {
      const name = step.replace('[]', '');
      at = at.flatMap(({ node, path }) => {
        const held = memberOf(node, name);
        if (name === step) return [{ node: held, path: [...path, name] }];
        // CloudFront also takes a list as `{ Quantity, Items }`.
        const wrapped = !Array.isArray(held);
        const list = wrapped ? memberOf(held, 'Items') : held;
        const to = [...path, name, ...(wrapped ? ['Items'] : [])];
        return (Array.isArray(list) ? (list as unknown[]) : []).map((entry, i) => ({
          node: entry,
          path: [...to, i],
        }));
      });
    }
    return at.flatMap(({ node, path }) =>
      typeof node === 'object' && node !== null && memberOf(node, last) === undefined
        ? [{ path: [...path, last] }]
        : []
    );
  });
}
