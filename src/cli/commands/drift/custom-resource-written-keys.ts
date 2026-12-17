import { hasOwnKey, ownValue } from '../../../utils/own-keys.js';

/**
 * Undeclared top-level keys a CDK construct's custom resource writes onto a
 * parent after the parent's capture (go-to-k/cdkd#8568 review): CDK
 * `opensearchservice.Domain` / `elasticsearch.Domain` `accessPolicies` become a
 * `Custom::OpenSearchAccessPolicy` / `Custom::ElasticsearchAccessPolicy` that
 * calls `UpdateDomainConfig`. Not in `SIBLING_WRITE_PAIRS`, whose per-type
 * exclusion would hide an access policy added out of band on every domain:
 * the key leaves the comparison only while the stack holds such a custom
 * resource naming this parent's physical id.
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

/**
 * The {@link CUSTOM_RESOURCE_WRITTEN_KEYS} of `resourceType` that the template
 * does not declare and that a custom resource among `siblings` writes onto
 * `physicalId` (its properties name the id as a literal). Pure.
 */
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

/**
 * Whether a CDK access-policy custom resource's properties address `domainName`
 * exactly: a top-level `DomainName`, or the `parameters.DomainName` of its
 * `Create` / `Update` SDK-call JSON. Never a substring: a policy for
 * `logs-prod` must not hide the `logs` domain's policy.
 */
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
