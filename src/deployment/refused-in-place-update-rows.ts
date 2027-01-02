import { isDeepStrictEqual } from 'node:util';
import type { SchemaAttributeType } from '@aws-sdk/client-cognito-identity-provider';
import { isIntrinsicShaped } from '../provisioning/create-only-properties.js';
import { withoutRefusedEmptyLists } from '../provisioning/refused-empty-lists.js';

export type Bag = Record<string, unknown>;

export interface Refusal {
  /** What the message names. */
  readonly member: string;
  /**
   * `--replace` does not lift the refusal: the provider never replaces for it, or (`invalid`) no
   * create accepts the desired value either.
   */
  readonly neverReplaced?: 'provider' | 'invalid';
  /** CloudFormation was measured failing the same change. */
  readonly cloudFormationFails?: true;
  /** What to do instead, where a declaration keeps the resource. */
  readonly remedy?: string;
}

export interface RefusedUpdate {
  readonly property: string;
  /** The values that decide, when they are not the whole property on both sides. */
  readonly reads?: (desired: Bag, recorded: Bag) => readonly unknown[];
  /** Other properties the verdict reads: it waits while one of them still moves. */
  readonly siblings?: readonly string[];
  /** Other properties whose change alone can cause the refusal. */
  readonly causes?: readonly string[];
  /** Compared with the physical id, so it is judged even when the property did not change. */
  readonly againstPhysicalId?: true;
  /**
   * Must refuse only when the provider's `update()` is certain to. Load a provider module lazily:
   * a deploy without such a change must not pay for it.
   */
  readonly judge: (
    desired: Bag,
    recorded: Bag,
    physicalId: string
  ) => Refusal | undefined | Promise<Refusal | undefined>;
  /** The physical name is unique, so a retained old resource blocks a same-name replacement. */
  readonly nameHeld?: true;
  /** What both copies would need and AWS gives to one resource only. */
  readonly oldHolds?: (desired: Bag, recorded: Bag) => string | undefined;
}

/** Data a deleted resource takes with it, for types outside the stateful guard. */
export const DATA_DELETED_WITH: ReadonlyMap<string, string> = new Map([
  ['AWS::EC2::Instance', 'the data on its instance store and on volumes with DeleteOnTermination'],
]);

const asBag = (value: unknown): Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Bag) : {};

/** Key order and scalar spelling (`"80"` / `80`) differ between plan and update; never refuse on them. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, member]) => member !== undefined && member !== null)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, member]) => [key, canonical(member)])
    );
  }
  return value === undefined || value === null ? undefined : String(value);
}

const same = (a: unknown, b: unknown): boolean => isDeepStrictEqual(canonical(a), canonical(b));

const canonicalBag = (bag: Bag): Bag => asBag(canonical(bag));

const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** The provider refuses any difference, an addition and a removal included. */
const anyChange = (
  property: string,
  row: Pick<RefusedUpdate, 'nameHeld' | 'oldHolds'> = {}
): RefusedUpdate => ({
  property,
  ...row,
  judge: (desired, recorded) =>
    same(desired[property], recorded[property]) ? undefined : { member: property },
});

const removal = (
  property: string,
  refusal: Partial<Refusal>,
  row: Pick<RefusedUpdate, 'nameHeld' | 'oldHolds'> = {}
): RefusedUpdate => ({
  property,
  ...row,
  judge: (desired, recorded) =>
    recorded[property] != null && desired[property] == null
      ? { member: property, ...refusal }
      : undefined,
});

const movedBetweenDeclared = (property: string, refusal: Partial<Refusal> = {}): RefusedUpdate => ({
  property,
  judge: ({ [property]: next }, { [property]: previous }) =>
    next != null && previous != null && !same(next, previous)
      ? { member: property, ...refusal }
      : undefined,
});

const cognitoCreateTimeOnly = (property: string): RefusedUpdate => ({
  property,
  judge: async (desired, recorded) => {
    const { createTimeOnlyChanges } = await import('../provisioning/providers/cognito/shared.js');
    const part = (bag: Bag): Bag => ({ [property]: canonical(bag[property]) });
    return createTimeOnlyChanges(part(desired), part(recorded)).length > 0
      ? { member: property }
      : undefined;
  },
});

const graphqlApiImmutable = (property: string): RefusedUpdate => ({
  property,
  judge: async (desired, recorded) => {
    const [{ GRAPHQL_API_IMMUTABLE_PROPERTIES }, { firstImmutablePropertyChange }] =
      await Promise.all([
        import('../provisioning/providers/appsync/create-update.js'),
        import('../provisioning/immutable-property-guard.js'),
      ]);
    const specs = GRAPHQL_API_IMMUTABLE_PROPERTIES.filter(({ key }) => key === property);
    return firstImmutablePropertyChange(specs, canonicalBag(desired), canonicalBag(recorded))
      ? { member: property }
      : undefined;
  },
});

/** One row per destination key, so a switch is reported once, under the key it leaves. */
const firehoseDestinationLeft = (
  property: string,
  _index: number,
  all: readonly string[]
): RefusedUpdate => ({
  property,
  // Adding a destination beside the deployed one can switch to it.
  causes: all,
  // Only which destination is declared decides, never what it holds.
  reads: () => [],
  nameHeld: true,
  judge: async (desired, recorded) => {
    const [{ destinationKeyOf }, { refusesDestinationSwitch }] = await Promise.all([
      import('../provisioning/providers/firehose/core.js'),
      import('../provisioning/providers/firehose/update.js'),
    ]);
    const next = destinationKeyOf(desired);
    if (destinationKeyOf(recorded) !== property || next === undefined) return undefined;
    // Unresolved as a whole, it may still turn out not to be declared.
    if (isIntrinsicShaped(asBag(desired[next]))) return undefined;
    if (!refusesDestinationSwitch(next, property)) return undefined;
    const kept = desired[property];
    // A replacement would delete the stream, then fail: a create takes one destination.
    const both = kept != null && !isIntrinsicShaped(asBag(kept));
    return {
      ...(both && {
        neverReplaced: 'invalid' as const,
        remedy: `Declare one destination only: a delivery stream takes no second one. Keep ${property}, or remove it and replace the stream.`,
      }),
      member: 'The destination type',
      // cfn-verdict: plan-refused-firehose-http-switch (dated in scripts/cfn-verdicts.ts, #8006)
      ...([next, property].includes('HttpEndpointDestinationConfiguration') && {
        cloudFormationFails: true as const,
      }),
    };
  },
});

/** `updatable` can hold a secret, and AWS updates it in place, so the verdict leaves it out. */
const fsxVariant = (property: string, updatable?: string): RefusedUpdate => {
  const part = (bag: Bag): Bag => {
    const { [updatable ?? '']: _updatable, ...rest } = asBag(bag[property]);
    return canonicalBag(rest);
  };
  return {
    property,
    reads: (desired, recorded) => [part(desired), part(recorded)],
    judge: async (desired, recorded) => {
      const { immutableVariantChange, variantConfigKeyOf } =
        await import('../provisioning/providers/fsx-filesystem/variant-diff.js');
      if (variantConfigKeyOf(desired, recorded) !== property) return undefined;
      const member = immutableVariantChange(property, part(desired), part(recorded));
      if (member === undefined) return undefined;
      const { CLOSED_OBJECT_MEMBERS } =
        await import('../provisioning/closed-object-members.generated.js');
      const members = JSON.parse(
        CLOSED_OBJECT_MEMBERS.get('AWS::FSx::FileSystem') ?? '{}'
      ) as Record<string, string[] | undefined>;
      // An undeclared key is template text, which can come from a NoEcho parameter.
      return { member: members[property]?.includes(member) ? `${property}.${member}` : property };
    },
  };
};

const strings = (...values: unknown[]): string[] =>
  values.flat().filter((value): value is string => typeof value === 'string');

const entries = (value: unknown): Bag[] => (Array.isArray(value) ? value.map(asBag) : []);

/** The first thing both sides declare, which the old resource keeps from the new one. */
const sharedBy =
  (held: Readonly<Record<string, (bag: Bag) => string[]>>) =>
  (desired: Bag, recorded: Bag): string | undefined =>
    Object.keys(held).find((name) => {
      const before = new Set(held[name]!(recorded));
      return held[name]!(desired).some((value) => before.has(value));
    });

const instanceHolds = sharedBy({
  'its private IP address': (bag) => [
    ...strings(bag['PrivateIpAddress']),
    ...entries(bag['NetworkInterfaces']).flatMap((entry) =>
      strings(
        entry['PrivateIpAddress'],
        entries(entry['PrivateIpAddresses']).map((address) => address['PrivateIpAddress'])
      )
    ),
  ],
  'its IPv6 address': (bag) =>
    strings(
      [bag, ...entries(bag['NetworkInterfaces'])]
        .flatMap((holder) => entries(holder['Ipv6Addresses']))
        .map((address) => address['Ipv6Address'])
    ),
  'its network interface': (bag) =>
    strings(entries(bag['NetworkInterfaces']).map((entry) => entry['NetworkInterfaceId'])),
  'its volumes': (bag) => strings(entries(bag['Volumes']).map((entry) => entry['VolumeId'])),
});

const natGatewayHolds = sharedBy({
  'its Elastic IP addresses': (bag) =>
    strings(
      bag['AllocationId'],
      bag['SecondaryAllocationIds'],
      entries(bag['AvailabilityZoneAddresses'])
        .map((zone) => zone['AllocationIds'])
        .flat()
    ),
  'its private IP addresses': (bag) =>
    strings(bag['PrivateIpAddress'], bag['SecondaryPrivateIpAddresses']),
});

const sharesConsumerGroup = sharedBy({
  'its consumer group': (bag) =>
    strings(
      asBag(bag['SelfManagedKafkaEventSourceConfig'])['ConsumerGroupId'],
      asBag(bag['AmazonManagedKafkaEventSourceConfig'])['ConsumerGroupId']
    ),
});

/** Lambda refuses a second mapping of one function to one source; another topic is another source. */
const mappingHolds = (desired: Bag, recorded: Bag): string | undefined => {
  const group = sharesConsumerGroup(desired, recorded);
  if (group !== undefined) return group;
  const functionOf = ({ FunctionName: name }: Bag): string =>
    String(canonical(name)).replace(/^.*:function:/, '');
  const topics = strings(recorded['Topics']);
  const moved =
    topics.length > 0 &&
    strings(desired['Topics']).length > 0 &&
    !strings(desired['Topics']).some((topic) => topics.includes(topic));
  return moved || functionOf(desired) !== functionOf(recorded)
    ? undefined
    : 'its function and event source';
};

const kafkaConsumerGroupRemoved = async (
  property: string,
  desired: Bag,
  recorded: Bag
): Promise<Refusal | undefined> => {
  const { removesKafkaConsumerGroup } =
    await import('../provisioning/providers/lambda-eventsource/consumption-mode.js');
  // cfn-verdict: plan-refused-esm-kafka-removal (dated in scripts/cfn-verdicts.ts, #8006)
  return removesKafkaConsumerGroup(desired[property] ?? undefined, recorded[property])
    ? { member: property, cloudFormationFails: true }
    : undefined;
};

/**
 * Updates the provider refuses from the recorded and desired properties alone, before any call. The
 * diff plans them in place, so without this they fail mid-deploy.
 */
export const REFUSED_IN_PLACE_UPDATES: ReadonlyMap<string, readonly RefusedUpdate[]> = new Map<
  string,
  readonly RefusedUpdate[]
>([
  [
    'AWS::ApiGatewayV2::Integration',
    [
      {
        property: 'IntegrationSubtype',
        siblings: ['IntegrationUri'],
        judge: (desired, recorded) =>
          recorded['IntegrationSubtype'] != null &&
          desired['IntegrationSubtype'] == null &&
          desired['IntegrationUri'] == null
            ? {
                member: 'IntegrationSubtype',
                neverReplaced: 'provider',
                remedy:
                  'Keep IntegrationSubtype declared, or declare an IntegrationUri to make this a ' +
                  'URI-based integration.',
              }
            : undefined,
      },
    ],
  ],
  ['AWS::AppSync::GraphQLApi', [graphqlApiImmutable('ApiType'), graphqlApiImmutable('Visibility')]],
  [
    'AWS::AppSync::GraphQLSchema',
    // cfn-verdict: in-place-key-or-api-move (dated in scripts/cfn-verdicts.ts, #8006)
    [movedBetweenDeclared('ApiId', { cloudFormationFails: true })],
  ],
  [
    'AWS::Cognito::UserPool',
    [
      cognitoCreateTimeOnly('UsernameAttributes'),
      cognitoCreateTimeOnly('AliasAttributes'),
      cognitoCreateTimeOnly('UsernameConfiguration'),
      {
        property: 'Schema',
        judge: async (desired, recorded) => {
          const lists = [desired['Schema'] ?? [], recorded['Schema'] ?? []].map(canonical);
          const named = (list: unknown): list is SchemaAttributeType[] =>
            Array.isArray(list) && list.every((entry) => typeof asBag(entry)['Name'] === 'string');
          const [next, previous] = lists;
          // A malformed Schema keeps the provider's own message.
          if (!named(next) || !named(previous)) return undefined;
          const { planSchemaCustomAttributes } =
            await import('../provisioning/providers/cognito/update.js');
          const { immutableChanges } = planSchemaCustomAttributes(
            '',
            '',
            'AWS::Cognito::UserPool',
            next,
            previous
          );
          // Never name the attributes: a name can come from a NoEcho parameter.
          return immutableChanges.length > 0
            ? { member: 'Schema (other than adding a custom attribute)' }
            : undefined;
        },
      },
    ],
  ],
  ['AWS::DLM::LifecyclePolicy', [anyChange('DefaultPolicy')]],
  [
    'AWS::DynamoDB::GlobalTable',
    [
      {
        property: 'KeySchema',
        judge: (desired, recorded) =>
          same(desired['KeySchema'], recorded['KeySchema'])
            ? undefined
            : {
                member: 'KeySchema',
                // cfn-verdict: in-place-key-or-api-move (dated in scripts/cfn-verdicts.ts, #8006)
                cloudFormationFails: true,
                ...(desired['KeySchema'] == null && { neverReplaced: 'invalid' as const }),
              },
        nameHeld: true,
      },
      {
        property: 'LocalSecondaryIndexes',
        judge: async (desired, recorded) => {
          const sides = [desired, recorded].map((side) => side['LocalSecondaryIndexes'] ?? []);
          if (same(sides[0], sides[1])) return undefined;
          const { canonicalizeStaleIndexList } =
            await import('../provisioning/providers/dynamodb-table/indexes.js');
          return same(canonicalizeStaleIndexList(sides[0]), canonicalizeStaleIndexList(sides[1]))
            ? undefined
            : { member: 'LocalSecondaryIndexes' };
        },
        nameHeld: true,
      },
    ],
  ],
  [
    'AWS::EC2::Instance',
    [
      // cfn-verdict: plan-refused-ec2-instance-removals (dated in scripts/cfn-verdicts.ts, #8006)
      removal(
        'InstanceType',
        { neverReplaced: 'provider', cloudFormationFails: true },
        { oldHolds: instanceHolds }
      ),
      removal(
        'EbsOptimized',
        { neverReplaced: 'provider', cloudFormationFails: true },
        { oldHolds: instanceHolds }
      ),
      removal('Affinity', { neverReplaced: 'provider' }, { oldHolds: instanceHolds }),
      removal('HostId', { neverReplaced: 'provider' }, { oldHolds: instanceHolds }),
      removal('KernelId', { neverReplaced: 'provider' }, { oldHolds: instanceHolds }),
      removal('RamdiskId', { neverReplaced: 'provider' }, { oldHolds: instanceHolds }),
      {
        property: 'Tenancy',
        oldHolds: instanceHolds,
        judge: async ({ Tenancy: next }, { Tenancy: previous }) => {
          if (typeof next !== 'string' || typeof previous !== 'string') return undefined;
          const { refusesTenancyMove } =
            await import('../provisioning/providers/ec2/instance-update.js');
          return refusesTenancyMove(previous, next)
            ? { member: 'Tenancy (between two non-default tenancies)' }
            : undefined;
        },
      },
      {
        property: 'BlockDeviceMappings',
        oldHolds: instanceHolds,
        judge: async ({ BlockDeviceMappings: next }, { BlockDeviceMappings: previous }) => {
          const { dropsDeleteOnTermination } =
            await import('../provisioning/providers/ec2/instance-delete-on-termination.js');
          return dropsDeleteOnTermination(next, previous)
            ? {
                member: 'BlockDeviceMappings (removing Ebs.DeleteOnTermination)',
                neverReplaced: 'provider',
                cloudFormationFails: true,
              }
            : undefined;
        },
      },
      {
        property: 'PrivateDnsNameOptions',
        judge: async ({ PrivateDnsNameOptions: next }, { PrivateDnsNameOptions: previous }) => {
          const { dropsResourceNameHostname } =
            await import('../provisioning/providers/ec2/instance-support.js');
          return dropsResourceNameHostname(next, previous, 'AWS::EC2::Instance')
            ? {
                member: 'PrivateDnsNameOptions (removing HostnameType)',
                neverReplaced: 'provider',
                cloudFormationFails: true,
                remedy:
                  'Keep HostnameType declared, or declare ip-name, which stops and starts the ' +
                  'instance and loses the data on its instance store.',
              }
            : undefined;
        },
      },
    ],
  ],
  [
    'AWS::EC2::NatGateway',
    [
      anyChange('SecondaryAllocationIds', { oldHolds: natGatewayHolds }),
      anyChange('SecondaryPrivateIpAddresses', { oldHolds: natGatewayHolds }),
      anyChange('SecondaryPrivateIpAddressCount', { oldHolds: natGatewayHolds }),
      {
        property: 'AvailabilityZoneAddresses',
        oldHolds: natGatewayHolds,
        judge: (desired, recorded) => {
          const zones = (bag: Bag): unknown =>
            withoutRefusedEmptyLists('AWS::EC2::NatGateway', bag, 'create')[
              'AvailabilityZoneAddresses'
            ];
          return zones(recorded) != null && zones(desired) == null
            ? { member: 'AvailabilityZoneAddresses', neverReplaced: 'provider' }
            : undefined;
        },
      },
    ],
  ],
  [
    'AWS::EC2::Subnet',
    [
      {
        property: 'Ipv6CidrBlock',
        reads: (desired, recorded) =>
          [desired, recorded].flatMap((bag) => [bag['Ipv6CidrBlock'], bag['Ipv6Native']]),
        siblings: ['Ipv6Native'],
        judge: async (desired, recorded) => {
          const { swapsIpv6NativeBlock } = await import('../provisioning/providers/ec2/subnet.js');
          return swapsIpv6NativeBlock(canonicalBag(desired), canonicalBag(recorded))
            ? { member: 'Ipv6CidrBlock (of an IPv6-only subnet)' }
            : undefined;
        },
      },
    ],
  ],
  ['AWS::ECS::TaskDefinition', [anyChange('TrustedExecutionConfiguration')]],
  [
    'AWS::ElasticLoadBalancingV2::TargetGroup',
    [
      {
        property: 'TargetControlPort',
        judge: async ({ TargetControlPort: next }, { TargetControlPort: previous }) => {
          const { immutableTargetGroupChange } =
            await import('../provisioning/providers/elbv2/target-group.js');
          const part = (port: unknown): Bag => canonicalBag({ TargetControlPort: port });
          return immutableTargetGroupChange(part(next), part(previous), false) === undefined
            ? undefined
            : { member: 'TargetControlPort' };
        },
        nameHeld: true,
      },
    ],
  ],
  [
    'AWS::EMR::Cluster',
    [
      {
        property: 'Instances',
        judge: async ({ Instances: next }, { Instances: previous }) => {
          if (next == null) {
            const { emrClusterInstancesReplaced } =
              await import('../analyzer/replacement-rules/predicates.js');
            return emrClusterInstancesReplaced(previous, undefined)
              ? { member: 'Instances', neverReplaced: 'invalid' }
              : undefined;
          }
          const { removedCapacity } =
            await import('../provisioning/providers/emr-cluster/shared.js');
          const gone = removedCapacity(canonicalBag(asBag(previous)), canonicalBag(asBag(next)));
          if (gone === undefined) return undefined;
          const member = `Instances.${gone.path}.${gone.key}`;
          return {
            member,
            // cfn-verdict: plan-refused-emr-capacity-removal (dated in scripts/cfn-verdicts.ts, #8006)
            ...(gone.key === 'InstanceCount'
              ? { neverReplaced: 'invalid' as const }
              : { cloudFormationFails: true as const, remedy: `Declare ${member} (0 for none).` }),
          };
        },
      },
    ],
  ],
  [
    'AWS::FraudDetector::Detector',
    [
      {
        property: 'EventType',
        judge: async (desired, recorded) => {
          const { eventTypeChangeRefusal, readDetectorModel } =
            await import('../provisioning/providers/frauddetector-detector/model.js');
          const next = readDetectorModel(canonicalBag(desired));
          const previous = readDetectorModel(canonicalBag(recorded));
          if (typeof next === 'string' || typeof previous === 'string') return undefined;
          const refused = eventTypeChangeRefusal(next.eventType, previous.eventType);
          return refused === undefined ? undefined : { member: `EventType (${refused})` };
        },
        nameHeld: true,
      },
    ],
  ],
  [
    'AWS::FSx::FileSystem',
    [
      fsxVariant('LustreConfiguration'),
      fsxVariant('WindowsConfiguration', 'SelfManagedActiveDirectoryConfiguration'),
      fsxVariant('OntapConfiguration', 'FsxAdminPassword'),
      fsxVariant('OpenZFSConfiguration'),
    ],
  ],
  ['AWS::GameLift::GameServerGroup', [movedBetweenDeclared('GameServerGroupName')]],
  [
    'AWS::Glue::Database',
    [
      {
        property: 'CatalogId',
        // A move from or to the default catalog needs the account id, so the provider decides it.
        judge: async (desired, recorded) => {
          const { catalogIdForApi } = await import('../provisioning/providers/glue/ids-catalog.js');
          const next = catalogIdForApi(desired['CatalogId']);
          const previous = catalogIdForApi(recorded['CatalogId']);
          return next !== undefined && previous !== undefined && next !== previous
            ? { member: 'CatalogId' }
            : undefined;
        },
      },
      {
        property: 'DatabaseInput',
        // The provider compares with the physical id, never with the recorded name.
        againstPhysicalId: true,
        reads: (desired) => [asBag(desired['DatabaseInput'])['Name']],
        judge: (desired, _recorded, physicalId) => {
          const name = asBag(desired['DatabaseInput'])['Name'];
          return (typeof name === 'string' || Number.isSafeInteger(name)) &&
            name !== '' &&
            asciiLower(String(name)) !== asciiLower(physicalId)
            ? // cfn-verdict: glue-database-rename (dated in scripts/cfn-verdicts.ts, #8006)
              { member: 'DatabaseInput.Name', cloudFormationFails: true }
            : undefined;
        },
      },
    ],
  ],
  [
    'AWS::Glue::SecurityConfiguration',
    [
      {
        property: 'EncryptionConfiguration',
        judge: ({ EncryptionConfiguration: next }, { EncryptionConfiguration: previous }) =>
          same(next, previous)
            ? undefined
            : {
                member: 'EncryptionConfiguration',
                ...(next == null && { neverReplaced: 'invalid' as const }),
              },
        nameHeld: true,
      },
    ],
  ],
  [
    'AWS::KinesisFirehose::DeliveryStream',
    [
      'ExtendedS3DestinationConfiguration',
      'S3DestinationConfiguration',
      'HttpEndpointDestinationConfiguration',
      'RedshiftDestinationConfiguration',
      'ElasticsearchDestinationConfiguration',
      'AmazonopensearchserviceDestinationConfiguration',
      'SplunkDestinationConfiguration',
      'AmazonOpenSearchServerlessDestinationConfiguration',
      'IcebergDestinationConfiguration',
    ].map(firehoseDestinationLeft),
  ],
  [
    'AWS::Lambda::EventSourceMapping',
    [
      anyChange('Queues', { oldHolds: mappingHolds }),
      {
        property: 'Topics',
        oldHolds: mappingHolds,
        judge: ({ Topics: next }, { Topics: previous }) =>
          same(next, previous)
            ? undefined
            : {
                member: 'Topics',
                // cfn-verdict: plan-refused-esm-topics-change (dated in scripts/cfn-verdicts.ts, #8006)
                ...(next != null && previous != null && { cloudFormationFails: true as const }),
              },
      },
      {
        property: 'AmazonManagedKafkaEventSourceConfig',
        oldHolds: mappingHolds,
        judge: (desired, recorded) =>
          kafkaConsumerGroupRemoved('AmazonManagedKafkaEventSourceConfig', desired, recorded),
      },
      {
        property: 'SelfManagedKafkaEventSourceConfig',
        oldHolds: mappingHolds,
        judge: async (desired, recorded) => {
          const property = 'SelfManagedKafkaEventSourceConfig';
          const { consumptionModeCheck } =
            await import('../provisioning/providers/lambda-eventsource/consumption-mode.js');
          const removed = await kafkaConsumerGroupRemoved(property, desired, recorded);
          if (removed !== undefined) return removed;
          const mode = consumptionModeCheck(canonicalBag(desired), canonicalBag(recorded), {
            restoring: false,
          });
          return mode.kind === 'refuse' ? { member: `${property}.ConsumptionMode` } : undefined;
        },
      },
    ],
  ],
  [
    'AWS::Lambda::Function',
    [removal('AcceleratorConfig', { neverReplaced: 'provider' }, { nameHeld: true })],
  ],
  [
    'AWS::RDS::DBProxyEndpoint',
    [
      {
        ...anyChange('TargetRole', { nameHeld: true }),
        judge: (desired, recorded) =>
          same(desired['TargetRole'] ?? 'READ_WRITE', recorded['TargetRole'] ?? 'READ_WRITE')
            ? undefined
            : { member: 'TargetRole' },
      },
    ],
  ],
  [
    'AWS::Scheduler::Schedule',
    [
      {
        property: 'GroupName',
        judge: async (desired, recorded) => {
          const { scheduleGroupNameOf } =
            await import('../provisioning/providers/scheduler-schedule/group-name.js');
          return scheduleGroupNameOf(canonicalBag(desired)) ===
            scheduleGroupNameOf(canonicalBag(recorded))
            ? undefined
            : { member: 'GroupName' };
        },
      },
    ],
  ],
]);
