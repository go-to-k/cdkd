/** A missing `required` member is a miss, so the record is re-read; never serve a partial object. */
interface FlatObjectShape {
  readonly required: readonly string[];
  readonly optional?: readonly string[];
}

const FLAT_OBJECT_MEMBERS: Readonly<Record<string, Readonly<Record<string, FlatObjectShape>>>> = {
  'AWS::RDS::DBInstance': {
    Endpoint: { required: ['Address', 'HostedZoneId', 'Port'] },
    ListenerEndpoint: { required: ['Address', 'Port'], optional: ['HostedZoneId'] },
    CertificateDetails: { required: ['CAIdentifier', 'ValidTill'] },
  },
  'AWS::RDS::DBCluster': {
    Endpoint: { required: ['Address', 'Port'] },
    ReadEndpoint: { required: ['Address'] },
  },
  'AWS::ElastiCache::CacheCluster': {
    RedisEndpoint: { required: ['Address', 'Port'] },
    ConfigurationEndpoint: { required: ['Address', 'Port'] },
  },
};

function shapeOf(resourceType: string, attributeName: string): FlatObjectShape | undefined {
  if (!Object.hasOwn(FLAT_OBJECT_MEMBERS, resourceType)) return undefined;
  const byType = FLAT_OBJECT_MEMBERS[resourceType]!;
  return Object.hasOwn(byType, attributeName) ? byType[attributeName] : undefined;
}

function memberValue(attributes: Readonly<Record<string, unknown>>, key: string): unknown {
  const value = Object.hasOwn(attributes, key) ? attributes[key] : undefined;
  return value === null || value === '' ? undefined : value;
}

export function assembleFlatObjectAttribute(
  resourceType: string,
  attributeName: string,
  attributes: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> | undefined {
  const shape = attributes === undefined ? undefined : shapeOf(resourceType, attributeName);
  if (attributes === undefined || shape === undefined) return undefined;
  const entries: Array<[string, unknown]> = [];
  for (const member of shape.required) {
    const value = memberValue(attributes, `${attributeName}.${member}`);
    if (value === undefined) return undefined;
    entries.push([member, value]);
  }
  for (const member of shape.optional ?? []) {
    const value = memberValue(attributes, `${attributeName}.${member}`);
    if (value !== undefined) entries.push([member, value]);
  }
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
}
