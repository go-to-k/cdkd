type Bag = Record<string, unknown>;

interface RefusedEmptyLists {
  create?: readonly string[];
  /** Only members an update sends whole. A list an update diffs must arrive, or its entries stay. */
  createAndUpdate?: readonly string[];
}

const GSI_NON_KEY = 'GlobalSecondaryIndexes[].Projection.NonKeyAttributes';

/**
 * Lists whose AWS call refuses `[]` where CloudFormation deploys it as an omitted member. Not every
 * list belongs here: an empty one can carry meaning (Glue `CreateTableDefaultPermissions`).
 */
export const REFUSED_EMPTY_LISTS: Readonly<Record<string, RefusedEmptyLists>> = {
  'AWS::AutoScaling::AutoScalingGroup': { createAndUpdate: ['AvailabilityZones'] },
  'AWS::CertificateManager::Certificate': { create: ['SubjectAlternativeNames'] },
  'AWS::CloudTrail::Trail': {
    create: ['Tags'],
    createAndUpdate: ['InsightSelectors[].EventCategories'],
  },
  'AWS::DynamoDB::GlobalTable': {
    create: ['LocalSecondaryIndexes'],
    createAndUpdate: [GSI_NON_KEY],
  },
  'AWS::DynamoDB::Table': {
    create: [
      'GlobalSecondaryIndexes',
      'LocalSecondaryIndexes',
      'LocalSecondaryIndexes[].Projection.NonKeyAttributes',
    ],
    createAndUpdate: [GSI_NON_KEY, 'VectorIndexes[].Projection.NonKeyAttributes'],
  },
  'AWS::DLM::LifecyclePolicy': { createAndUpdate: ['PolicyDetails.Schedules[].ShareRules'] },
  'AWS::EC2::NatGateway': { create: ['AvailabilityZoneAddresses'] },
  'AWS::ElastiCache::CacheCluster': { create: ['SnapshotArns'] },
  'AWS::FSx::FileSystem': { create: ['Tags'] },
  'AWS::S3::Bucket': { createAndUpdate: ['WebsiteConfiguration.RoutingRules'] },
  'AWS::SecretsManager::Secret': { create: ['ReplicaRegions'] },
};

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function dropEmptyAt(value: unknown, path: readonly string[]): unknown {
  const [head, ...rest] = path;
  if (head === undefined || !isBag(value)) return value;
  const each = head.endsWith('[]');
  const key = each ? head.slice(0, -2) : head;
  const member = value[key];
  if (rest.length === 0) {
    if (!Array.isArray(member) || member.length > 0) return value;
    const { [key]: _dropped, ...kept } = value;
    return kept;
  }
  if (!each) {
    const next = dropEmptyAt(member, rest);
    return next === member ? value : { ...value, [key]: next };
  }
  if (!Array.isArray(member)) return value;
  const next = member.map((entry) => dropEmptyAt(entry, rest));
  return next.every((entry, i) => entry === member[i]) ? value : { ...value, [key]: next };
}

/** A budget's filter nests without limit, so no row can name its `And` / `Or`. */
function withoutEmptyOperands(expression: unknown): unknown {
  if (!isBag(expression)) return expression;
  const out: Bag = {};
  for (const [key, value] of Object.entries(expression)) {
    if (key === 'Not') out[key] = withoutEmptyOperands(value);
    else if ((key !== 'And' && key !== 'Or') || !Array.isArray(value)) out[key] = value;
    else if (value.length > 0) out[key] = value.map(withoutEmptyOperands);
  }
  return out;
}

/** Returns the same object when nothing is dropped. What state records stays as declared. */
export function withoutRefusedEmptyLists(
  resourceType: string,
  properties: Record<string, unknown>,
  operation: 'create' | 'update'
): Record<string, unknown> {
  const budget = properties['Budget'];
  if (
    resourceType === 'AWS::Budgets::Budget' &&
    isBag(budget) &&
    isBag(budget['FilterExpression'])
  ) {
    const { FilterExpression, ...rest } = budget;
    const filter = withoutEmptyOperands(FilterExpression) as Bag;
    // A filter of empty operands alone is a budget without one.
    const isGone =
      Object.keys(filter).length === 0 && Object.keys(FilterExpression as Bag).length > 0;
    return { ...properties, Budget: isGone ? rest : { ...budget, FilterExpression: filter } };
  }
  if (!Object.hasOwn(REFUSED_EMPTY_LISTS, resourceType)) return properties;
  const { create = [], createAndUpdate = [] } = REFUSED_EMPTY_LISTS[resourceType]!;
  const rows = operation === 'create' ? [...create, ...createAndUpdate] : createAndUpdate;
  return rows.reduce<Bag>((bag, path) => dropEmptyAt(bag, path.split('.')) as Bag, properties);
}

/** AWS fills these in from another property, so what it reads back is no answer to the empty list. */
const DERIVED_BY_AWS: ReadonlySet<string> = new Set(['AvailabilityZones']);

function keptWhereRead(sent: unknown, stripped: unknown, read: unknown): unknown {
  if (sent === stripped) return sent;
  if (Array.isArray(sent) && Array.isArray(stripped)) {
    const live = Array.isArray(read) ? (read as unknown[]) : [];
    return sent.map((entry, i) => keptWhereRead(entry, stripped[i], live[i]));
  }
  if (!isBag(sent) || !isBag(stripped)) return stripped;
  const live = isBag(read) ? read : {};
  return Object.fromEntries(
    Object.entries(sent)
      .filter(
        ([key]) => Object.hasOwn(stripped, key) || (live[key] != null && !DERIVED_BY_AWS.has(key))
      )
      .map(([key, value]) => [
        key,
        Object.hasOwn(stripped, key) ? keptWhereRead(value, stripped[key], live[key]) : value,
      ])
  );
}

/**
 * For comparing only: `sent` without the empty lists a request leaves out, where `read` omits them
 * too. One AWS still holds entries in stays, or a stale read or an edit would go unseen.
 */
export function emptyListsAsRead<T extends Readonly<Bag>>(
  resourceType: string,
  sent: T,
  read: Readonly<Bag> | undefined
): T {
  return keptWhereRead(sent, withoutRefusedEmptyLists(resourceType, sent, 'create'), read) as T;
}
