import {
  ACCOUNT,
  DECLARED_DEFAULT,
  createOnlyOf,
  paths,
  setOutputOverrides,
  type Bag,
  type Throw,
  type TypeCase,
} from './sdk-wire-harness.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';

/**
 * `AWS::DynamoDB::GlobalTable` (#3723), run by
 * `sdk-wire-coverage-18-globaltable.test.ts`. Its settle waits poll what the
 * last write left, so the fake is stateful across the calls of one provider
 * run: a ReplicaUpdates Create / Delete adds or removes the replica, a
 * DeletionProtectionEnabled write is what the next describe reads, and every
 * status reads ACTIVE, so each wait settles on its first poll.
 */

const fresh = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const TABLE = 'gt';
const TABLE_ARN = `arn:aws:dynamodb:us-east-1:${ACCOUNT}:table/${TABLE}`;
const STREAM_ARN = `${TABLE_ARN}/stream/2026-01-01T00:00:00.000`;

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v ?? {}) as Rec;
const DIMENSIONS = (scope: 'table' | 'index'): string[] => [
  `dynamodb:${scope}:ReadCapacityUnits`,
  `dynamodb:${scope}:WriteCapacityUnits`,
];

/**
 * The live global table a bag describes, as every DynamoDB / Application Auto
 * Scaling client reads it (the fake cannot tell regions apart, so the
 * deploy-region replica speaks for the table): ACTIVE, every index ACTIVE,
 * its table class, on-demand maxima, keys and deletion protection echoed, its
 * Kinesis destination and scaling targets registered.
 */
function armGlobalTable(_physicalId: string, bag: Bag): void {
  const declared = (bag['Replicas'] as Rec[] | undefined) ?? [];
  const local = declared.find((r) => r['Region'] === 'us-east-1') ?? {};
  const replicas = new Set<string>(declared.map((r) => String(r['Region'])));
  let deletionProtection =
    (local['DeletionProtectionEnabled'] ?? bag['DeletionProtectionEnabled']) === true;
  // What the last deploy left: the one replica that declares it, else AWS's
  // default (on). Every region's describe answers it alike, which holds while
  // only one replica of a bag declares it (go-to-k/cdkd#5570).
  let disassociationProtection =
    declared.find((r) => r['DisassociationProtectionEnabled'] !== undefined)?.[
      'DisassociationProtectionEnabled'
    ] ?? true;
  const gsis = (bag['GlobalSecondaryIndexes'] as Rec[] | undefined) ?? [];
  const localGsi = (name: unknown): Rec =>
    ((local['GlobalSecondaryIndexes'] as Rec[] | undefined) ?? []).find(
      (g) => g['IndexName'] === name
    ) ?? {};
  const ttl = bag['TimeToLiveSpecification'] as Rec | undefined;
  const sse = rec(bag['SSESpecification']);
  const keyOf = (r: Rec): unknown => rec(r['SSESpecification'])['KMSMasterKeyId'];
  const onDemand = (read: unknown, write: unknown): Rec => ({
    ...(rec(read)['MaxReadRequestUnits'] !== undefined && {
      MaxReadRequestUnits: rec(read)['MaxReadRequestUnits'],
    }),
    ...(rec(write)['MaxWriteRequestUnits'] !== undefined && {
      MaxWriteRequestUnits: rec(write)['MaxWriteRequestUnits'],
    }),
  });
  const kinesis = rec(local['KinesisStreamSpecification']);
  const destinations = new Map<string, unknown>();
  if (kinesis['StreamArn']) {
    destinations.set(String(kinesis['StreamArn']), kinesis['ApproximateCreationDateTimePrecision']);
  }
  const policies = new Map<string, string>();
  const insightsApplied = new Map<string, { enabled: boolean; mode: unknown }>();
  const scalingIds = [
    `table/${TABLE}`,
    ...gsis.map((g) => `table/${TABLE}/index/${String(g['IndexName'])}`),
  ];
  const scope = (id: string): 'table' | 'index' => (id.includes('/index/') ? 'index' : 'table');
  // Start below the declared targets. A successful registration adjusts
  // only this table's write capacity, never a GSI or read dimension.
  let writeUnits = 1;
  // The harness shares a DescribeTable response across clients. After
  // each replica update, model the regional view the waiter reads next.
  let readUnits = 1;
  const indexReads = new Map<unknown, number>();
  setOutputOverrides({
    RegisterScalableTargetCommand: (input) => {
      if (
        input['ResourceId'] === `table/${TABLE}` &&
        input['ScalableDimension'] === 'dynamodb:table:WriteCapacityUnits'
      ) {
        const min = Number(input['MinCapacity']);
        const max = Number(input['MaxCapacity']);
        // A removal probe can omit a bound (sent as zero). A wire double
        // records even that request, but an inverted range cannot scale.
        if (min <= max) writeUnits = Math.min(max, Math.max(writeUnits, min));
      }
      return {};
    },
    DescribeTableCommand: () => ({
      Table: {
        TableName: TABLE,
        TableArn: TABLE_ARN,
        TableStatus: 'ACTIVE',
        LatestStreamArn: STREAM_ARN,
        DeletionProtectionEnabled: deletionProtection,
        DisassociationProtectionEnabled: disassociationProtection,
        BillingModeSummary: { BillingMode: bag['BillingMode'] ?? 'PAY_PER_REQUEST' },
        TableClassSummary: { TableClass: local['TableClass'] ?? 'STANDARD' },
        OnDemandThroughput: onDemand(
          local['ReadOnDemandThroughputSettings'] ?? bag['ReadOnDemandThroughputSettings'],
          bag['WriteOnDemandThroughputSettings']
        ),
        ...(bag['WarmThroughput'] ? { WarmThroughput: { ...rec(bag['WarmThroughput']), Status: 'ACTIVE' } } : {}),
        ...(bag['BillingMode'] === 'PROVISIONED' || readUnits !== 1
          ? {
              // The initial capacity differs from every declared read.
              ProvisionedThroughput: { ReadCapacityUnits: readUnits, WriteCapacityUnits: writeUnits },
            }
          : {}),
        ...(bag['VectorIndexes']
          ? {
              VectorIndexes: (bag['VectorIndexes'] as Rec[]).map((v) => ({ ...v, IndexStatus: 'ACTIVE' })),
            }
          : {}),
        ...(bag['LocalSecondaryIndexes'] ? { LocalSecondaryIndexes: bag['LocalSecondaryIndexes'] } : {}),
        SSEDescription:
          sse['SSEEnabled'] === true
            ? { Status: 'ENABLED', SSEType: 'KMS', KMSMasterKeyArn: keyOf(local) }
            : { Status: 'DISABLED' },
        GlobalSecondaryIndexes: [
          ...gsis,
          // A varied probe may change an index name on only one side.
          ...[...indexReads.keys()].filter((name) => !gsis.some((g) => g['IndexName'] === name))
            .map((IndexName): Rec => ({ IndexName })),
        ].map((g) => ({
          IndexName: g['IndexName'],
          ...(indexReads.has(g['IndexName']) && {
            ProvisionedThroughput: { ReadCapacityUnits: indexReads.get(g['IndexName']) },
          }),
          IndexStatus: 'ACTIVE',
          KeySchema: g['KeySchema'],
          Projection: g['Projection'],
          OnDemandThroughput: onDemand(
            localGsi(g['IndexName'])['ReadOnDemandThroughputSettings'],
            g['WriteOnDemandThroughputSettings']
          ),
          ...(g['WarmThroughput'] ? { WarmThroughput: { ...rec(g['WarmThroughput']), Status: 'ACTIVE' } } : {}),
        })),
        Replicas: [...replicas].map((RegionName) => {
          const key = keyOf(declared.find((r) => r['Region'] === RegionName) ?? {});
          return {
            RegionName,
            ReplicaStatus: 'ACTIVE',
            ...(key !== undefined && { KMSMasterKeyId: key }),
          };
        }),
      },
    }),
    CreateTableCommand: () => ({
      TableDescription: { TableName: TABLE, TableArn: TABLE_ARN, TableStatus: 'CREATING' },
    }),
    UpdateTableCommand: (input) => {
      for (const u of (input['ReplicaUpdates'] as Record<string, Rec>[] | undefined) ?? []) {
        if (u['Create']) replicas.add(String(u['Create']['RegionName']));
        const update = u['Update'];
        if (update) {
          const read = rec(update['ProvisionedThroughputOverride'])['ReadCapacityUnits'];
          if (typeof read === 'number') readUnits = read;
          for (const g of (update['GlobalSecondaryIndexes'] as Rec[] | undefined) ?? []) {
            const units = rec(g['ProvisionedThroughputOverride'])['ReadCapacityUnits'];
            if (typeof units === 'number') indexReads.set(g['IndexName'], units);
          }
        }
        if (u['Delete']) replicas.delete(String(u['Delete']['RegionName']));
      }
      if (typeof input['DeletionProtectionEnabled'] === 'boolean') {
        deletionProtection = input['DeletionProtectionEnabled'];
      }
      if (typeof input['DisassociationProtectionEnabled'] === 'boolean') {
        disassociationProtection = input['DisassociationProtectionEnabled'];
      }
      return {};
    },
    DescribeTimeToLiveCommand: () => ({
      TimeToLiveDescription:
        ttl?.['Enabled'] === true
          ? { TimeToLiveStatus: 'ENABLED', AttributeName: ttl['AttributeName'] }
          : { TimeToLiveStatus: 'DISABLED' },
    }),
    PutResourcePolicyCommand: (input) => {
      policies.set(String(input['ResourceArn']), String(input['Policy']));
      return {};
    },
    GetResourcePolicyCommand: (input) => {
      const policy = policies.get(String(input['ResourceArn']));
      return policy === undefined ? {} : { Policy: policy };
    },
    // The wait after each Contributor Insights write reads the status that
    // write left (#7132); a table or index never written reads DISABLED.
    UpdateContributorInsightsCommand: (input) => {
      insightsApplied.set(String(input['IndexName'] ?? ''), {
        enabled: input['ContributorInsightsAction'] === 'ENABLE',
        mode: input['ContributorInsightsMode'],
      });
      return {};
    },
    DescribeContributorInsightsCommand: (input) => {
      const index = input['IndexName'];
      // Never written: what the last deploy (this bag) left.
      const spec = rec(
        index === undefined
          ? local['ContributorInsightsSpecification']
          : localGsi(index)['ContributorInsightsSpecification']
      );
      const live = insightsApplied.get(String(index ?? '')) ?? {
        enabled: spec['Enabled'] === true,
        mode: spec['Mode'],
      };
      return {
        ContributorInsightsStatus: live.enabled ? 'ENABLED' : 'DISABLED',
        ...(live.enabled && live.mode !== undefined && { ContributorInsightsMode: live.mode }),
      };
    },
    EnableKinesisStreamingDestinationCommand: (input) => {
      destinations.set(
        String(input['StreamArn']),
        rec(input['EnableKinesisStreamingConfiguration'])['ApproximateCreationDateTimePrecision']
      );
      return {};
    },
    UpdateKinesisStreamingDestinationCommand: (input) => {
      destinations.set(
        String(input['StreamArn']),
        rec(input['UpdateKinesisStreamingConfiguration'])['ApproximateCreationDateTimePrecision']
      );
      return {};
    },
    DisableKinesisStreamingDestinationCommand: (input) => {
      destinations.delete(String(input['StreamArn']));
      return {};
    },
    DescribeKinesisStreamingDestinationCommand: () => ({
      KinesisDataStreamDestinations: [...destinations].map(([StreamArn, precision]) => ({
        StreamArn,
        DestinationStatus: 'ACTIVE',
        ...(precision ? { ApproximateCreationDateTimePrecision: precision } : {}),
      })),
    }),
    // The live tags are what the previous deploy left on the deploy-region
    // replica. Only readCurrentState reads them (dynamodb-globaltable/read.ts):
    // create and update diff the recorded Tags, so no write path depends on it.
    ListTagsOfResourceCommand: () => ({ Tags: (local['Tags'] as unknown[] | undefined) ?? [] }),
    // Every target the provider asks after is registered with its policy: a
    // target the previous deploy did not declare is re-registered anyway,
    // since its previous settings differ (reconcile's registered && unchanged).
    DescribeScalableTargetsCommand: (input) => ({
      ScalableTargets: ((input['ResourceIds'] as string[] | undefined) ?? []).flatMap((ResourceId) =>
        DIMENSIONS(scope(ResourceId)).map((ScalableDimension) => ({
          ServiceNamespace: 'dynamodb',
          ResourceId,
          ScalableDimension,
          MinCapacity: 1,
          MaxCapacity: 10,
        }))
      ),
    }),
    DescribeScalingPoliciesCommand: () => ({
      ScalingPolicies: scalingIds.flatMap((ResourceId) =>
        DIMENSIONS(scope(ResourceId)).map((ScalableDimension) => ({
          PolicyName: `${ResourceId}-${ScalableDimension}`,
          ServiceNamespace: 'dynamodb',
          ResourceId,
          ScalableDimension,
          PolicyType: 'TargetTrackingScaling',
        }))
      ),
    }),
  });
}

const KEYS = {
  KeySchema: [
    { AttributeName: 'pk', KeyType: 'HASH' },
    { AttributeName: 'sk', KeyType: 'RANGE' },
  ],
  AttributeDefinitions: [
    { AttributeName: 'pk', AttributeType: 'S' },
    { AttributeName: 'sk', AttributeType: 'S' },
    { AttributeName: 'g', AttributeType: 'S' },
  ],
};
const POLICY = (sid: string): Record<string, unknown> => ({
  Version: '2012-10-17',
  Statement: [
    {
      Sid: sid,
      Effect: 'Allow',
      Principal: { AWS: `arn:aws:iam::${ACCOUNT}:root` },
      Action: 'dynamodb:GetItem',
      Resource: '*',
    },
  ],
});
const SCALING = (min: number, max: number): Record<string, unknown> => ({
  MinCapacity: min,
  MaxCapacity: max,
  SeedCapacity: min + 1,
  TargetTrackingScalingPolicyConfiguration: {
    TargetValue: 70,
    ScaleInCooldown: 60,
    ScaleOutCooldown: 90,
    DisableScaleIn: true,
  },
});
const LSI = [
  {
    IndexName: 'lsi',
    KeySchema: [
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'g', KeyType: 'RANGE' },
    ],
    Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['c'] },
  },
];

const PROVISIONED_BAG: Bag = {
  TableName: TABLE,
  ...fresh(KEYS),
  BillingMode: 'PROVISIONED',
  StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
  WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: SCALING(5, 20) },
  GlobalSecondaryIndexes: [
    {
      IndexName: 'gsi',
      KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
      Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['a', 'b'] },
      WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: SCALING(3, 9) },
      WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 },
      ReadProvisionedThroughputSettings: { ReadCapacityUnits: 6 },
    },
  ],
  LocalSecondaryIndexes: fresh(LSI),
  SSESpecification: { SSEEnabled: true, SSEType: 'KMS' },
  TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
  Replicas: [
    {
      Region: 'us-east-1',
      ReadProvisionedThroughputSettings: { ReadCapacityAutoScalingSettings: SCALING(4, 16) },
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi',
          ReadProvisionedThroughputSettings: { ReadCapacityAutoScalingSettings: SCALING(2, 8) },
          ContributorInsightsSpecification: { Enabled: true, Mode: 'THROTTLED_KEYS' },
        },
      ],
      ContributorInsightsSpecification: { Enabled: true, Mode: 'ACCESSED_AND_THROTTLED_KEYS' },
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: 10 },
      KinesisStreamSpecification: {
        StreamArn: `arn:aws:kinesis:us-east-1:${ACCOUNT}:stream/s`,
        ApproximateCreationDateTimePrecision: 'MICROSECOND',
      },
      SSESpecification: { KMSMasterKeyId: `arn:aws:kms:us-east-1:${ACCOUNT}:key/k` },
      DeletionProtectionEnabled: true,
      TableClass: 'STANDARD_INFREQUENT_ACCESS',
      Tags: [
        { Key: 'k1', Value: 'v1' },
        { Key: 'k2', Value: 'v2' },
      ],
    },
    {
      Region: 'us-west-2',
      ReadProvisionedThroughputSettings: { ReadCapacityUnits: 5 },
      SSESpecification: { KMSMasterKeyId: `arn:aws:kms:us-west-2:${ACCOUNT}:key/w` },
      GlobalSecondaryIndexes: [
        { IndexName: 'gsi', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 3 } },
      ],
    },
  ],
};

const ON_DEMAND_BAG: Bag = {
  TableName: TABLE,
  ...fresh(KEYS),
  BillingMode: 'PAY_PER_REQUEST',
  StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
  WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 50 },
  DeletionProtectionEnabled: true,
  GlobalSecondaryIndexes: [
    {
      IndexName: 'gsi',
      KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
      Projection: { ProjectionType: 'KEYS_ONLY' },
      WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 10 },
      ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 30 },
    },
  ],
  Replicas: [
    {
      Region: 'us-east-1',
      ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 100 },
      GlobalSecondaryIndexes: [
        { IndexName: 'gsi', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 20 } },
      ],
      ReplicaStreamSpecification: {
        Tags: [
          { Key: 's1', Value: 'v1' },
          { Key: 's2', Value: 'v2' },
        ],
      },
    },
    // go-to-k/cdkd#5570: a solo UpdateTable in the replica's own region.
    { Region: 'us-west-2', DisassociationProtectionEnabled: false },
  ],
};

/**
 * A replica resource policy is refused in the deploy that creates the replica
 * whenever the table has a cross-region replica (CloudFormation refuses it
 * too), so the policies ride on a single-region table, where create sends
 * them. `GlobalTableSettingsReplicationMode` rides here for the same reason:
 * CloudFormation refuses it unless the table has exactly one replica
 * (go-to-k/cdkd#5489).
 */
const SINGLE_REGION_BAG: Bag = {
  TableName: TABLE,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  BillingMode: 'PAY_PER_REQUEST',
  StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
  Replicas: [
    {
      Region: 'us-east-1',
      ResourcePolicy: { PolicyDocument: POLICY('table') },
      ReplicaStreamSpecification: { ResourcePolicy: { PolicyDocument: POLICY('stream') } },
      GlobalTableSettingsReplicationMode: 'ENABLED',
    },
  ],
};

/**
 * The table-level settings of go-to-k/cdkd#2762. The read blocks need settings
 * replication ENABLED, so these are single-region tables too; each billing mode
 * takes one block (CloudFormation refuses the on-demand one on PROVISIONED).
 */
const TABLE_LEVEL_BAG: Bag = {
  TableName: TABLE,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  BillingMode: 'PAY_PER_REQUEST',
  Replicas: [{ Region: 'us-east-1', GlobalTableSettingsReplicationMode: 'ENABLED' }],
  ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 50 },
  WarmThroughput: { ReadUnitsPerSecond: 13000, WriteUnitsPerSecond: 5000 },
  VectorIndexes: [
    {
      IndexName: 'vec',
      VectorAttribute: { AttributeName: 'embedding' },
      Dimensions: 3,
      DistanceFunction: 'COSINE',
      Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['title'] },
      SearchSchema: [{ AttributeName: 'pk', SearchSchemaElementType: 'HASH' }],
    },
  ],
};
const TABLE_LEVEL_PROVISIONED_BAG: Bag = {
  TableName: TABLE,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  BillingMode: 'PROVISIONED',
  Replicas: [{ Region: 'us-east-1', GlobalTableSettingsReplicationMode: 'ENABLED' }],
  ReadProvisionedThroughputSettings: { ReadCapacityUnits: 7 },
  WriteProvisionedThroughputSettings: { WriteCapacityUnits: 3 },
};

// The shape CloudFormation takes on a PROVISIONED table (go-to-k/cdkd#5604): the local
// replica holds a flat read, the write side auto-scales.
const LOCAL_REPLICA_READ_BAG: Bag = {
  TableName: TABLE,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  BillingMode: 'PROVISIONED',
  Replicas: [{ Region: 'us-east-1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 7 } }],
  WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: SCALING(2, 8) },
};

const S = 'dynamodb-globaltable-provider.ts';
const RS = 'dynamodb-replica-settings.ts';

/**
 * Every probe label the harness makes for `bag`: the three removal directions
 * for each path, and the two varies for each scalar leaf.
 */
function labelsOf(bag: Bag): string[] {
  const out: string[] = [];
  for (const p of paths(bag)) {
    let v: unknown = bag;
    for (const seg of p) v = (v as Record<string | number, unknown>)[seg];
    const label = p.join('.');
    out.push(`create:${label}`, `update-add:${label}`, `update-remove:${label}`);
    if (v === null || typeof v !== 'object') out.push(`create-vary:${label}`, `update-vary:${label}`);
  }
  return out;
}

/** `[directions, path pattern, value]`: every label of `bag` both match. */
type Rule<T> = [RegExp, RegExp, T];
function pick<T>(bag: Bag, rules: Rule<T>[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const label of labelsOf(bag)) {
    const [direction, path] = [label.slice(0, label.indexOf(':')), label.slice(label.indexOf(':') + 1)];
    const rule = rules.find(([d, pth]) => d.test(direction) && pth.test(path));
    if (rule && !(label in out)) out[label] = rule[2];
  }
  return out;
}

const ANY = /./;
const UPD = /^update-(add|remove)$/;
const REMOVE = /^update-remove$/;
const VARY_ON_UPDATE = /^update-vary$/;

const KEY_SCHEMA_REFUSED: Throw = {
  why: `update() refuses a KeySchema change before any call: DynamoDB cannot change a table's key, and the refusal names the replace flags (${S}:3554-3565)`,
  says: /KeySchema is immutable on AWS::DynamoDB::GlobalTable/,
};
const LSI_REFUSED: Throw = {
  why: `update() refuses a changed LocalSecondaryIndexes list before any call: DynamoDB has no API to change one (${S}:3566-3578)`,
  says: /LocalSecondaryIndexes is immutable on AWS::DynamoDB::GlobalTable/,
};
const ATTRIBUTE_REMOVAL_REFUSED: Throw = {
  why: `update() refuses removing an attribute a key schema still references (${S}:3606)`,
  says: /AttributeDefinitions removals are immutable .*key schema still references/,
};
const REPLICA_TAGS_REFUSED: Throw = {
  why: `a replica Tags entry without its Key or Value is refused before any call (${S}, refuseMalformedReplicaTags)`,
  says: /is not a list of tags with a non-empty string Key/,
};
const REPLICA_POLICY_ON_CREATE: Throw = {
  why: `a replica resource policy is refused in the deploy that creates the replica, as CloudFormation refuses it (measured 2026-10-27, ${S}:9346-9359); a previous template with no deploy-region replica is not one a deploy can leave`,
  says: /cannot be set in the deploy that creates the replica/,
};
const NO_KEY_FOR_REPLICA: Throw = {
  why: `a previous template without the deploy-region replica (or its SSESpecification) is not one a deploy can leave, and the update then finds no key for the replicas it re-keys (${S}:2382-2394)`,
  says: /no key is declared or reported for/,
};

const REQUIRED_ON_CREATE: Record<string, Throw> = {
  'create:KeySchema': {
    why: `create() refuses a table with no KeySchema before any call (${S}:699)`,
    says: /KeySchema is required for DynamoDB GlobalTable/,
  },
  'create:AttributeDefinitions': {
    why: `create() refuses a table with no AttributeDefinitions before any call (${S}:706)`,
    says: /AttributeDefinitions is required for DynamoDB GlobalTable/,
  },
};

/** The key-schema and attribute probes every bag makes alike. */
function keyThrows(bag: Bag): Record<string, Throw> {
  return {
    ...REQUIRED_ON_CREATE,
    ...pick(bag, [
      // A whole KeySchema added or removed is refused too (go-to-k/cdkd#8092).
      [UPD, /^KeySchema(\..*)?$/, KEY_SCHEMA_REFUSED],
      [REMOVE, /^AttributeDefinitions(\.\d+(\.AttributeName)?)?$/, ATTRIBUTE_REMOVAL_REFUSED],
    ]),
  };
}
const KEYS_SILENT =
  `KeySchema and AttributeDefinitions are required by the CloudFormation schema; UpdateTable carries AttributeDefinitions only beside a GSI Create (${S}:5438-5460), so these probes have nothing to send`;
function keySilent(bag: Bag): Record<string, string> {
  return pick(bag, [
    [/^update-add$/, /^AttributeDefinitions(\..*)?$/, KEYS_SILENT],
    [REMOVE, /^AttributeDefinitions\.\d+\.AttributeType$/, KEYS_SILENT],
    [VARY_ON_UPDATE, /^(KeySchema|AttributeDefinitions)\./, KEYS_SILENT],
  ]);
}

const BILLING_DEFAULT = `an absent BillingMode is PROVISIONED on create, the declared value, as CloudFormation creates it (CloudFormation A/B, go-to-k/cdkd#8877)`;
const BILLING_LIVE = `an added BillingMode is compared with the live mode, which already holds the declared value`;
const BILLING_KEPT = `a removed PROVISIONED keeps the live mode, as CloudFormation keeps the table PROVISIONED (CloudFormation A/B, go-to-k/cdkd#7538, billing-removal.ts)`;
const BILLING_NEEDS_CAPACITY: Throw = {
  why: `an absent BillingMode is PROVISIONED, on create and when a declared PAY_PER_REQUEST is removed, and CloudFormation refuses it without the capacity that mode needs (CloudFormation A/B, go-to-k/cdkd#8877, undeclared-billing.ts)`,
  says: /no BillingMode is declared, which means PROVISIONED \(CloudFormation's default\), and a PROVISIONED table needs WriteProvisionedThroughputSettings/,
};
const STREAM_FORCED = `a table with more than one replica needs a NEW_AND_OLD_IMAGES stream, so create() enables it without the block and update() cannot turn it off (go-to-k/cdkd#1723, ${S}:999-1030)`;
const STREAM_VIEW_DEFAULT = `an absent StreamViewType is NEW_AND_OLD_IMAGES (${S}:952-993), the declared value`;
const GSI_READ_SHADOWED = `the index-level read throughput is only the fallback of the deploy-region replica's own GlobalSecondaryIndexes entry, which this bag declares and which wins (${S}:10612-10618, 10770-10772, 10856); CFn precedence unmeasured`;
const GSI_SHAPE_WARNED = `the varied index KeySchema / Projection is refused before any call like its removal (CloudFormation fails it, go-to-k/cdkd#7743), so the vary sees no wire`;
const GSI_NAME_REFUSED: Throw = {
  why: 'A missing IndexName would delete the existing index before AWS rejects the replacement (#8362)',
  says: /every GlobalSecondaryIndexes entry must carry a string IndexName/,
};
const GSI_SHAPE_REFUSED: Throw = {
  why: `a same-named index whose KeySchema or Projection changed is refused before any call, as CloudFormation fails it ("Cannot update a GSI's KeySchema or Projection", go-to-k/cdkd#7743)`,
  says: /KeySchema or Projection changed, which DynamoDB cannot modify on an existing index/,
};
const TTL_NAME_REFUSED: Throw = {
  why: `TTL enabled with no AttributeName is refused before any call, as CloudFormation fails it ("You must specify an attribute name when enabling time to live", measured, go-to-k/cdkd#7743)`,
  says: /enables TimeToLive without an AttributeName/,
};
const SEED = `SeedCapacity is the initial capacity of a PAY_PER_REQUEST -> PROVISIONED switch only; a create starts at MinCapacity, as CloudFormation does (live-measured, go-to-k/cdkd#1427 / #1435, ${S}:10528-10557), and RegisterScalableTarget has no seed member`;
const LSI_VARY = `the varied LocalSecondaryIndexes entry is refused like its removal (${S}:3566-3578), so the vary sees no wire`;
const SSE_KEY_PASS = `the table's customer managed key goes through the replica-key pass on a table with cross-region replicas (measured, ${S}:4664-4676), which sends nothing while the declared key is the live one; SSEEnabled / SSEType with that key only re-spell the same encryption (an absent SSEEnabled is true, an absent SSEType with SSEEnabled is KMS, ${S}:9506-9520)`;

const REPLICA_READ_REMOVED: Throw = {
  why: `a replica of a PROVISIONED table must keep its read capacity (the block removed, or emptied of ReadCapacityUnits / ReadCapacityAutoScalingSettings): CloudFormation fails the removal ("You must specify ReadCapacityUnits or ReadCapacityAutoScalingSettings for each global table replica", measured on the deploy-region and a cross-region replica, go-to-k/cdkd#7749), so it is refused before any call`,
  says: /ReadProvisionedThroughputSettings no longer declares a read capacity, but every replica of a PROVISIONED table must declare its read capacity/,
};
const WRITE_SETTINGS_REMOVED: Throw = {
  why: `a table that stays PROVISIONED needs its write auto-scaling: CloudFormation refuses the removal ("You must specify write AutoScale settings", CloudFormation A/B, go-to-k/cdkd#7538), so it is refused before any call (billing-removal.ts)`,
  says: /cannot be removed from a table that stays PROVISIONED/,
};
const INDEX_WRITE_REMOVED: Throw = {
  why: `an index of a table that stays PROVISIONED needs its write auto-scaling: CloudFormation refuses the removal ("You must specify write AutoScale settings for the global table and each of its GSIs", CloudFormation A/B, go-to-k/cdkd#7872), so it is refused before any call (capacity-removal.ts)`,
  says: /GlobalSecondaryIndexes gsi: WriteProvisionedThroughputSettings cannot be removed from an index of a table that stays PROVISIONED/,
};
const INDEX_READ_EMPTIED: Throw = {
  why: `an index read block left with no capacity is refused even beside the replica index's own: CloudFormation fails it ("You must specify ReadCapacityUnits or ReadCapacityAutoScalingSettings for each global table replica and each of its GSIs", CloudFormation A/B, go-to-k/cdkd#7872), so it is refused before any call (capacity-removal.ts)`,
  says: /GlobalSecondaryIndexes gsi: ReadProvisionedThroughputSettings no longer declares a read capacity/,
};
const CROSS_REGION_INDEX_READ_REMOVED: Throw = {
  why: `a cross-region replica index of a PROVISIONED table must keep its read capacity: the index-level read reaches the deploy-region index only, so nothing would be sent and the old capacity kept while the record dropped it; CloudFormation fails the removal when no read covers the replica index ("You must specify ReadCapacityUnits or ReadCapacityAutoScalingSettings for each global table replica and each of its GSIs", CloudFormation A/B, go-to-k/cdkd#7872), so it is refused before any call (capacity-removal.ts); CFn beside an index-level read unmeasured`,
  says: /Replicas\[\]\.GlobalSecondaryIndexes us-west-2\/gsi: ReadProvisionedThroughputSettings no longer declares a read capacity/,
};
const PROVISIONED_THROWS: Record<string, Throw> = {
  ...keyThrows(PROVISIONED_BAG),
  ...pick(PROVISIONED_BAG, [
    [REMOVE, /^WriteProvisionedThroughputSettings(\.WriteCapacityAutoScalingSettings)?$/, WRITE_SETTINGS_REMOVED],
    [REMOVE, /^GlobalSecondaryIndexes\.0\.WriteProvisionedThroughputSettings(\.WriteCapacityAutoScalingSettings)?$/, INDEX_WRITE_REMOVED],
    [REMOVE, /^GlobalSecondaryIndexes\.0\.ReadProvisionedThroughputSettings\.ReadCapacityUnits$/, INDEX_READ_EMPTIED],
    [REMOVE, /^Replicas\.1\.GlobalSecondaryIndexes(\.0(\.IndexName|\.ReadProvisionedThroughputSettings(\.ReadCapacityUnits)?)?)?$/, CROSS_REGION_INDEX_READ_REMOVED],
    [UPD, /^LocalSecondaryIndexes(\..*)?$/, LSI_REFUSED],
    [REMOVE, /^Replicas\.\d+\.ReadProvisionedThroughputSettings(\.(ReadCapacityUnits|ReadCapacityAutoScalingSettings))?$/, REPLICA_READ_REMOVED],
    [/^(create|update-remove)$/, /^Replicas\.0\.KinesisStreamSpecification\.StreamArn$/, {
      why: `a replica Kinesis destination without its StreamArn is refused before any call (${RS}:105)`,
      says: /KinesisStreamSpecification\.StreamArn is required/,
    }],
    [/^(create|update-add|update-remove)$/, /^Replicas\.0\.Tags\.\d+\.(Key|Value)$/, REPLICA_TAGS_REFUSED],
    [/^update-add$/, /^Replicas\.0\.Region$/, NO_KEY_FOR_REPLICA],
    [REMOVE, /^GlobalSecondaryIndexes\.0\.IndexName$/, GSI_NAME_REFUSED],
    [UPD, /^GlobalSecondaryIndexes\.0\.(KeySchema|Projection)(\..*)?$/, GSI_SHAPE_REFUSED],
    [/^(create|update-remove)$/, /^TimeToLiveSpecification\.AttributeName$/, TTL_NAME_REFUSED],
  ]),
};
const PROVISIONED_SILENT: Record<string, string> = {
  ...keySilent(PROVISIONED_BAG),
  ...pick(PROVISIONED_BAG, [
    [VARY_ON_UPDATE, /^LocalSecondaryIndexes\./, LSI_VARY],
    [/^(create|create-vary|update-vary)$/, /SeedCapacity$/, SEED],
    [/^create$/, /^BillingMode$/, BILLING_DEFAULT],
    [REMOVE, /^BillingMode$/, BILLING_KEPT],
    // The emptied block is refused (INDEX_READ_EMPTIED); the removed one falls back to the replica index's.
    [/^(?!update-remove$)/, /^GlobalSecondaryIndexes\.0\.ReadProvisionedThroughputSettings/, GSI_READ_SHADOWED],
    [REMOVE, /^GlobalSecondaryIndexes\.0\.ReadProvisionedThroughputSettings$/, GSI_READ_SHADOWED],
    [/^create$/, /^SSESpecification\.SSEEnabled$/, `an absent SSEEnabled is true (${S}:9514), the declared value`],
    [/^update-add$/, /^SSESpecification\.(SSEEnabled|SSEType)$/, SSE_KEY_PASS],
    [/^update-(remove|vary)$/, /^SSESpecification\.SSEType$/, SSE_KEY_PASS],
    [/^create$/, /^StreamSpecification$/, STREAM_FORCED],
    [REMOVE, /^StreamSpecification$/, STREAM_FORCED],
    [/^create$/, /^StreamSpecification\.StreamViewType$/, STREAM_VIEW_DEFAULT],
    [/^create$/, /^TimeToLiveSpecification\.Enabled$/, `Enabled is required by the CloudFormation schema; an absent one reads as true (dynamodb-ttl.ts:30-36), so the reduced create sends the same enable`],
    [VARY_ON_UPDATE, /^GlobalSecondaryIndexes\.0\.(KeySchema|Projection)\./, GSI_SHAPE_WARNED],
  ]),
};

const ON_DEMAND_THROWS: Record<string, Throw> = {
  ...keyThrows(ON_DEMAND_BAG),
  ...pick(ON_DEMAND_BAG, [
    [/^(create|update-remove)$/, /^BillingMode$/, BILLING_NEEDS_CAPACITY],
    [/^create$/, /^Replicas\.0(\.Region)?$/, {
      why: `without the deploy-region entry (or its Region) the table has a single replica, and DynamoDB applies DisassociationProtectionEnabled only to a replica of a multi-Region global table (InternalFailure 500 on a single-Region one, integ 2026-10-30), so the declared value is refused before any call (${S}, disassociationProtectionRefusal; go-to-k/cdkd#5570)`,
      says: /only to a replica of a multi-Region \(MREC\) global table/,
    }],
    [/^(create|update-add|update-remove)$/, /^Replicas\.1\.Region$/, {
      why: `an entry without its Region names no second Region, so the table counts as single-Region and the declared DisassociationProtectionEnabled is refused before any call (${S}, isMultiRegionReplicaSet / disassociationProtectionRefusal; go-to-k/cdkd#5570); Region is required by the CloudFormation schema`,
      says: /only to a replica of a multi-Region \(MREC\) global table/,
    }],
    [/^(create|update-remove)$/, /^Replicas\.0\.ReplicaStreamSpecification\.Tags\.\d+\.(Key|Value)$/, {
      why: `a replica stream tag without its Key or Value is refused before any call (${RS}, readStreamTags; go-to-k/cdkd#5489)`,
      says: /ReplicaStreamSpecification\.Tags must be a list of tags/,
    }],
    [REMOVE, /^GlobalSecondaryIndexes\.0\.IndexName$/, GSI_NAME_REFUSED],
    [UPD, /^GlobalSecondaryIndexes\.0\.(KeySchema|Projection)(\..*)?$/, GSI_SHAPE_REFUSED],
  ]),
};
const ON_DEMAND_SILENT: Record<string, string> = {
  ...keySilent(ON_DEMAND_BAG),
  ...pick(ON_DEMAND_BAG, [
    [/^update-add$/, /^BillingMode$/, BILLING_LIVE],
    [/^create$/, /^StreamSpecification$/, STREAM_FORCED],
    [REMOVE, /^StreamSpecification$/, STREAM_FORCED],
    [/^create$/, /^StreamSpecification\.StreamViewType$/, STREAM_VIEW_DEFAULT],
    [ANY, /^GlobalSecondaryIndexes\.0\.ReadOnDemandThroughputSettings/, GSI_READ_SHADOWED],
    [VARY_ON_UPDATE, /^GlobalSecondaryIndexes\.0\.(KeySchema|Projection)\./, GSI_SHAPE_WARNED],
    [REMOVE, /^Replicas\.1\.DisassociationProtectionEnabled$/, `an UpdateTable that omits it leaves the replica's setting unchanged, so a removed value sends nothing and the replica keeps it, with a warning (${S}, convergeReplicaDisassociationProtection; go-to-k/cdkd#5570); CFn unmeasured`],
  ]),
};

const SINGLE_REGION_THROWS: Record<string, Throw> = {
  ...keyThrows(SINGLE_REGION_BAG),
  ...pick(SINGLE_REGION_BAG, [
    [/^(create|update-remove)$/, /^BillingMode$/, BILLING_NEEDS_CAPACITY],
    [/^(create|update-remove)$/, /PolicyDocument$/, {
      why: `a replica ResourcePolicy without its PolicyDocument is refused before any call (${RS}:132)`,
      says: /PolicyDocument must be a policy object or a JSON string/,
    }],
    [/^update-add$/, /^Replicas(\.0(\.Region)?)?$/, REPLICA_POLICY_ON_CREATE],
  ]),
};
const SINGLE_REGION_SILENT: Record<string, string> = {
  ...keySilent(SINGLE_REGION_BAG),
  ...pick(SINGLE_REGION_BAG, [
    [/^update-add$/, /^BillingMode$/, BILLING_LIVE],
    [/^create$/, /^StreamSpecification\.StreamViewType$/, STREAM_VIEW_DEFAULT],
    // A removed whole entry still sends one call: the recorded replication
    // mode is reset to DISABLED (go-to-k/cdkd#5489).
    [REMOVE, /^Replicas\.0\.Region$/, `Replicas is required by the CloudFormation schema, and the deploy-region replica is the table itself: no deployable template drops it`],
    [/vary$/, /^Replicas\.0\.Region$/, `any other Region makes the replica cross-region, whose ResourcePolicy is refused in the deploy that creates it (${S}:9346-9359), so the vary sees no wire`],
    [VARY_ON_UPDATE, /^Replicas\.0\.GlobalTableSettingsReplicationMode$/, `the update-vary base drops the whole replica entry, so the update re-creates the deploy-region replica, whose ResourcePolicy is refused in the deploy that creates it; the create-vary shows the varied mode reaching CreateTable, and the unit suite pins the UpdateTable (go-to-k/cdkd#5489)`],
  ]),
};

const TABLE_LEVEL_READ_NEEDS_MODE: Throw = {
  why: `a table-level read block without settings replication ENABLED is refused before any call, as CloudFormation refuses it (measured, go-to-k/cdkd#2762)`,
  says: /at the table level needs Replicas\[\]\.GlobalTableSettingsReplicationMode ENABLED/,
};
const VECTOR_SHAPE_REFUSED: Throw = {
  why: `update() refuses a changed definition of a same-name vector index before any call: UpdateTable's VectorIndexUpdates has Create and Delete only (go-to-k/cdkd#2762)`,
  says: /VectorIndexes vec changed definition, which DynamoDB cannot modify in place/,
};
const VECTOR_SHAPE_VARY = `the varied vector index member's parent is removed on the base side, so both sides change the index's definition and are refused (go-to-k/cdkd#2762), so the vary sees no wire`;
const MODE_VARY = `any other mode refuses the table-level read block (go-to-k/cdkd#2762), so the vary sees no wire; the single-region bag shows the mode reaching CreateTable`;
const NO_REGION_ENTRY = `the entry without its Region is the only replica of the bag, so the update sees one replica on each side and no change of its mode`;
const READ_CAPACITY_REMOVED: Throw = {
  why: `a PROVISIONED table needs a read capacity: removing the table-level block with no replica declaring one is refused before any call, as CloudFormation refuses it (measured 2026-11-01, go-to-k/cdkd#2762)`,
  says: /cannot be removed from a PROVISIONED table with no replica declaring its own/,
};
const WRITE_CAPACITY_REMOVED = `a removed literal write capacity leaves no value to send, so AWS keeps the capacity it holds (${S}, readTableCapacityChange)`;
const LOCAL_READ_REMOVED = `no read capacity is declared on the new side, so there is no value to send and AWS keeps the capacity it holds (${S}, readTableCapacityChange)`;
const WARM_KEPT = `a removed WarmThroughput sends nothing: DynamoDB refuses a decrease and has no unset, so the live value stays, as on AWS::DynamoDB::Table (go-to-k/cdkd#2762)`;

const TABLE_LEVEL_THROWS: Record<string, Throw> = {
  ...keyThrows(TABLE_LEVEL_BAG),
  ...pick(TABLE_LEVEL_BAG, [
    [/^(create|update-remove)$/, /^BillingMode$/, BILLING_NEEDS_CAPACITY],
    [/^(create|update-remove)$/, /^Replicas(\.0(\.GlobalTableSettingsReplicationMode)?)?$/, TABLE_LEVEL_READ_NEEDS_MODE],
    [UPD, /^VectorIndexes\.0\.(?!IndexName)/, VECTOR_SHAPE_REFUSED],
    [REMOVE, /^VectorIndexes\.0\.IndexName$/, {
      why: `an entry with no IndexName is refused before any call: read as undeclared, it would delete the recorded index (go-to-k/cdkd#2762)`,
      says: /every VectorIndexes entry must carry a string IndexName/,
    }],
  ]),
};
const TABLE_LEVEL_SILENT: Record<string, string> = {
  ...keySilent(TABLE_LEVEL_BAG),
  ...pick(TABLE_LEVEL_BAG, [
    [/^update-add$/, /^BillingMode$/, BILLING_LIVE],
    [/vary$/, /^Replicas\.0\.GlobalTableSettingsReplicationMode$/, MODE_VARY],
    [UPD, /^Replicas\.0\.Region$/, NO_REGION_ENTRY],
    [REMOVE, /^WarmThroughput(\..*)?$/, WARM_KEPT],
    [VARY_ON_UPDATE, /^VectorIndexes\.0\.(VectorAttribute|Projection|SearchSchema)\./, VECTOR_SHAPE_VARY],
  ]),
};
const TABLE_LEVEL_PROVISIONED_THROWS: Record<string, Throw> = {
  ...keyThrows(TABLE_LEVEL_PROVISIONED_BAG),
  ...pick(TABLE_LEVEL_PROVISIONED_BAG, [
    [REMOVE, /^ReadProvisionedThroughputSettings$/, READ_CAPACITY_REMOVED],
    [REMOVE, /^ReadProvisionedThroughputSettings\.ReadCapacityUnits$/, {
      why: `a table-level read block left with no capacity is refused, as CloudFormation fails it ("You must specify ReadCapacityUnits or ReadCapacityAutoScalingSettings for each global table replica and each of its GSIs", CloudFormation A/B, go-to-k/cdkd#7872)`,
      says: /^AWS::DynamoDB::GlobalTable L: ReadProvisionedThroughputSettings no longer declares a read capacity on a table that stays PROVISIONED/,
    }],
    [/^(create|update-remove)$/, /^Replicas(\.0(\.GlobalTableSettingsReplicationMode)?)?$/, TABLE_LEVEL_READ_NEEDS_MODE],
  ]),
};
const TABLE_LEVEL_PROVISIONED_SILENT: Record<string, string> = {
  ...keySilent(TABLE_LEVEL_PROVISIONED_BAG),
  ...pick(TABLE_LEVEL_PROVISIONED_BAG, [
    [/vary$/, /^Replicas\.0\.GlobalTableSettingsReplicationMode$/, MODE_VARY],
    [UPD, /^Replicas\.0\.Region$/, NO_REGION_ENTRY],
    [/^create$/, /^BillingMode$/, BILLING_DEFAULT],
    [REMOVE, /^BillingMode$/, BILLING_KEPT],
    [REMOVE, /^WriteProvisionedThroughputSettings(\..*)?$/, WRITE_CAPACITY_REMOVED],
    [VARY_ON_UPDATE, /^Replicas\.0\.Region$/, `the varied Region reads as a region added to a literal write side, refused before any call (go-to-k/cdkd#5604), so the vary sees no wire`],
  ]),
};

const LOCAL_REPLICA_READ_THROWS: Record<string, Throw> = {
  ...keyThrows(LOCAL_REPLICA_READ_BAG),
  ...pick(LOCAL_REPLICA_READ_BAG, [
    [REMOVE, /^WriteProvisionedThroughputSettings(\.WriteCapacityAutoScalingSettings)?$/, WRITE_SETTINGS_REMOVED],
    [REMOVE, /^Replicas\.0\.ReadProvisionedThroughputSettings(\.ReadCapacityUnits)?$/, REPLICA_READ_REMOVED],
  ]),
};
const LOCAL_REPLICA_READ_SILENT: Record<string, string> = {
  ...keySilent(LOCAL_REPLICA_READ_BAG),
  ...pick(LOCAL_REPLICA_READ_BAG, [
    [/^(create|create-vary|update-vary)$/, /SeedCapacity$/, SEED],
    [/^create$/, /^BillingMode$/, BILLING_DEFAULT],
    [REMOVE, /^BillingMode$/, BILLING_KEPT],
    [REMOVE, /^Replicas(\.0(\.Region)?)?$/, LOCAL_READ_REMOVED],
  ]),
};

const GLOBAL_TABLE_CASE: TypeCase = {
  resourceType: 'AWS::DynamoDB::GlobalTable',
  provider: () => new DynamoDBGlobalTableProvider(),
  physicalId: TABLE,
  createOnly: createOnlyOf('AWS::DynamoDB::GlobalTable'),
  arm: armGlobalTable,
  exempt: {
    TableType:
      'no API member: CloudFormation validates it and sends nothing, and a one-replica table declaring GlobalTableReplica reads back Regional (measured, go-to-k/cdkd#2762)',
    TableClass:
      'not an AWS::DynamoDB::GlobalTable property (CloudFormation refuses it, measured on go-to-k/cdkd#5355): the provider reads it only as the fallback of the deploy-region Replicas[].TableClass, which the provisioned bag carries (dynamodb-globaltable-provider.ts, 9524-9541)',
  },
  targets: [
    { path: ['Replicas', 0, 'Tags', 0], command: 'UntagResourceCommand', names: '"k1"', notNames: '"k2"' },
    { path: ['Replicas', 0, 'Tags', 1], command: 'UntagResourceCommand', names: '"k2"', notNames: '"k1"' },
  ],
  bags: [
    {
      name: 'provisioned',
      bag: fresh(PROVISIONED_BAG),
      expectedSilent: PROVISIONED_SILENT,
      expectedRemovalThrows: PROVISIONED_THROWS,
    },
    {
      name: 'on-demand',
      bag: fresh(ON_DEMAND_BAG),
      expectedSilent: ON_DEMAND_SILENT,
      expectedRemovalThrows: ON_DEMAND_THROWS,
    },
    {
      name: 'single-region',
      bag: fresh(SINGLE_REGION_BAG),
      expectedSilent: SINGLE_REGION_SILENT,
      expectedRemovalThrows: SINGLE_REGION_THROWS,
    },
    {
      name: 'table-level',
      bag: fresh(TABLE_LEVEL_BAG),
      expectedSilent: TABLE_LEVEL_SILENT,
      expectedRemovalThrows: TABLE_LEVEL_THROWS,
    },
    {
      name: 'table-level provisioned',
      bag: fresh(TABLE_LEVEL_PROVISIONED_BAG),
      expectedSilent: TABLE_LEVEL_PROVISIONED_SILENT,
      expectedRemovalThrows: TABLE_LEVEL_PROVISIONED_THROWS,
    },
    {
      name: 'local replica read',
      bag: fresh(LOCAL_REPLICA_READ_BAG),
      expectedSilent: LOCAL_REPLICA_READ_SILENT,
      expectedRemovalThrows: LOCAL_REPLICA_READ_THROWS,
    },
  ],
};

export const CASES_18_GLOBAL_TABLE: TypeCase[] = [GLOBAL_TABLE_CASE];
