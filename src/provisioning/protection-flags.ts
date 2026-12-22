import { isTruthyCfnBoolean } from './data-delete-intent.js';
import { extractAnyDeletionProtection } from './providers/dynamodb-globaltable-provider.js';

export type ProtectionLocator =
  | string
  | readonly string[]
  | ((bag: Record<string, unknown>, region: string | undefined) => unknown);

export const PROTECTION_PROPERTY_BY_TYPE: Record<string, ProtectionLocator> = {
  'AWS::Logs::LogGroup': 'DeletionProtectionEnabled',
  'AWS::RDS::DBInstance': 'DeletionProtection',
  'AWS::RDS::DBCluster': 'DeletionProtection',
  // The DocDB DBInstance API has no DeletionProtection field.
  'AWS::DocDB::DBCluster': 'DeletionProtection',
  'AWS::Neptune::DBCluster': 'DeletionProtection',
  'AWS::Neptune::DBInstance': 'DeletionProtection',
  'AWS::DynamoDB::Table': 'DeletionProtectionEnabled',
  'AWS::DynamoDB::GlobalTable': (bag, region) => extractAnyDeletionProtection(bag, region ?? ''),
  'AWS::EC2::Instance': 'DisableApiTermination',
  'AWS::Cognito::UserPool': 'DeletionProtection',
  'AWS::AutoScaling::AutoScalingGroup': 'DeletionProtection',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': (bag) => {
    const attrs = bag['LoadBalancerAttributes'];
    if (!Array.isArray(attrs)) return undefined;
    const entry: unknown = attrs.find(
      (a: unknown) =>
        typeof a === 'object' &&
        a !== null &&
        (a as { Key?: unknown }).Key === 'deletion_protection.enabled'
    );
    return (entry as { Value?: unknown } | undefined)?.Value;
  },
  'AWS::EMR::Cluster': ['Instances', 'TerminationProtected'],
  'AWS::DSQL::Cluster': 'DeletionProtectionEnabled',
  'AWS::NeptuneGraph::Graph': 'DeletionProtection',
  'AWS::SMSVOICE::ProtectConfiguration': 'DeletionProtectionEnabled',
  'AWS::VerifiedPermissions::PolicyStore': 'DeletionProtection',
  'AWS::EKS::Cluster': 'DeletionProtection',
  'AWS::RDS::GlobalCluster': 'DeletionProtection',
  'AWS::DocDB::GlobalCluster': 'DeletionProtection',
};

export const PROTECTION_ACTIVE_VALUES_BY_TYPE: Record<string, ReadonlySet<unknown>> = {
  'AWS::Cognito::UserPool': new Set(['ACTIVE']),
  'AWS::AutoScaling::AutoScalingGroup': new Set(['prevent-force-deletion', 'prevent-all-deletion']),
};

export const PROTECTION_ACTIVE_PREDICATE_BY_TYPE: Record<string, (value: unknown) => boolean> = {
  'AWS::VerifiedPermissions::PolicyStore': (value) =>
    typeof value === 'object' && value !== null && (value as { Mode?: unknown }).Mode === 'ENABLED',
};

export function readProtection(
  bag: unknown,
  locator: ProtectionLocator,
  region: string | undefined
): unknown {
  if (typeof locator === 'function') {
    if (typeof bag !== 'object' || bag === null || Array.isArray(bag)) return undefined;
    return locator(bag as Record<string, unknown>, region);
  }
  let value: unknown = bag;
  for (const key of typeof locator === 'string' ? [locator] : locator) {
    if (value === null || value === undefined) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Own entries only: a hand-edited record can carry `constructor` or `__proto__` as the type. */
export function perType<T>(map: Record<string, T>, resourceType: unknown): T | undefined {
  return typeof resourceType === 'string' && Object.hasOwn(map, resourceType)
    ? map[resourceType]
    : undefined;
}

/** `'true'` counts too: a String parameter or `Fn::If` can resolve a CFn boolean to a string. */
export function isProtectionValueActive(resourceType: string, value: unknown): boolean {
  const activePredicate = perType(PROTECTION_ACTIVE_PREDICATE_BY_TYPE, resourceType);
  if (activePredicate) return activePredicate(value);
  const activeValues = perType(PROTECTION_ACTIVE_VALUES_BY_TYPE, resourceType);
  if (activeValues) return activeValues.has(value);
  return isTruthyCfnBoolean(value);
}
