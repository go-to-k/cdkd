import { hasOwnKey, ownValue } from '../../../utils/own-keys.js';

/**
 * Not in `SIBLING_WRITE_PAIRS`: its per-type exclusion would hide an out-of-band access policy on
 * every domain.
 */
const CUSTOM_RESOURCE_WRITTEN_KEYS: Readonly<
  Record<string, readonly { child: string; keys: readonly string[] }[]>
> = {
  'AWS::OpenSearchService::Domain': [
    { child: 'Custom::OpenSearchAccessPolicy', keys: ['AccessPolicies'] },
  ],
  'AWS::Elasticsearch::Domain': [
    { child: 'Custom::ElasticsearchAccessPolicy', keys: ['AccessPolicies'] },
  ],
};

export function customResourceWrittenDriftKeys(
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  siblings: Readonly<
    Record<string, { resourceType: string; properties: Record<string, unknown> }>
  > = {}
): string[] {
  const rows = hasOwnKey(CUSTOM_RESOURCE_WRITTEN_KEYS, resourceType)
    ? CUSTOM_RESOURCE_WRITTEN_KEYS[resourceType]!
    : [];
  if (rows.length === 0 || physicalId === '') return [];
  const keys = new Set<string>();
  for (const { child, keys: written } of rows) {
    const writes = Object.values(siblings).some(
      (s) => s.resourceType === child && namesDomain(s.properties, physicalId)
    );
    if (!writes) continue;
    for (const key of written) if (!hasOwnKey(properties ?? {}, key)) keys.add(key);
  }
  return [...keys].sort();
}

/** Exact match, never substring: a policy for `logs-prod` must not hide the `logs` domain's. */
function namesDomain(properties: Record<string, unknown> | undefined, domainName: string): boolean {
  if (properties === undefined) return false;
  if (ownValue(properties, 'DomainName') === domainName) return true;
  return ['Create', 'Update'].some((key) => {
    const call = ownValue(properties, key);
    if (typeof call !== 'string') return false;
    try {
      const parsed = JSON.parse(call) as { parameters?: { DomainName?: unknown } } | null;
      return parsed?.parameters?.DomainName === domainName;
    } catch {
      return false;
    }
  });
}
