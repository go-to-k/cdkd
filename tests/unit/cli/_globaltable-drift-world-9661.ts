/** `cdkd drift` on one `TableV2` table of two Regions, with DynamoDB in memory. */
import { PolicyNotFoundException } from '@aws-sdk/client-dynamodb';
import { vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

export type Bag = Record<string, unknown>;
export interface Tag {
  Key: string;
  Value: string;
}
type Command = { constructor: { name: string }; input: Bag };

export const TYPE = 'AWS::DynamoDB::GlobalTable';
export const LOCAL = 'us-east-1';
export const REMOTE = 'eu-west-1';
const MODE = 'GlobalTableSettingsReplicationMode';

export interface RegionWorld {
  stream: string | undefined;
  /** By ARN: the table's and each stream's. */
  tags: Map<string, Tag[]>;
  tableClass?: string;
  isProtected?: boolean;
  kmsKey?: string;
}
export interface World {
  regions: Record<string, RegionWorld>;
  mode: string | undefined;
  calls: { region: string; name: string; input: Bag }[];
  /** An error for a call. */
  refuse: ((region: string, name: string, input: Bag) => Error | undefined) | undefined;
  /** Answers of a tag list that lag the writes, oldest first. */
  staleTags: Map<string, Tag[][]>;
}

export const tableArn = (region: string): string =>
  `arn:aws:dynamodb:${region}:123456789012:table/gt`;
export const streamArn = (region: string, label = 'one'): string =>
  `${tableArn(region)}/stream/${label}`;

export function newWorld(replicas: string[], mode?: string): World {
  return {
    regions: Object.fromEntries(
      replicas.map((region) => [region, { stream: streamArn(region), tags: new Map() }])
    ),
    mode,
    calls: [],
    refuse: undefined,
    staleTags: new Map(),
  };
}

export async function answer(world: World, region: string, command: Command): Promise<unknown> {
  const { input } = command;
  const { name } = command.constructor;
  world.calls.push({ region, name, input });
  const refusal = world.refuse?.(region, name, input);
  if (refusal !== undefined) throw refusal;
  const here = world.regions[region]!;
  const arn = input['ResourceArn'] as string;
  const tags = here?.tags.get(arn) ?? [];
  switch (name) {
    case 'DescribeTableCommand':
      return {
        Table: {
          ...{ TableName: 'gt', TableArn: tableArn(region), TableId: 'id', TableStatus: 'ACTIVE' },
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          DeletionProtectionEnabled: here.isProtected ?? false,
          ...(here.tableClass && { TableClassSummary: { TableClass: here.tableClass } }),
          ...(here.kmsKey && {
            SSEDescription: { Status: 'ENABLED', SSEType: 'KMS', KMSMasterKeyArn: here.kmsKey },
          }),
          ...(here.stream !== undefined && {
            LatestStreamArn: here.stream,
            StreamSpecification: { StreamEnabled: true, StreamViewType: 'NEW_AND_OLD_IMAGES' },
          }),
          ...(world.mode !== undefined && { [MODE]: world.mode }),
          Replicas: Object.entries(world.regions)
            .filter(([one]) => one !== region)
            .map(([RegionName, { tableClass, kmsKey }]) => ({
              ...{ RegionName, ReplicaStatus: 'ACTIVE' },
              ...(tableClass && { ReplicaTableClassSummary: { TableClass: tableClass } }),
              ...(kmsKey && { KMSMasterKeyId: kmsKey }),
            })),
        },
      };
    case 'DescribeContinuousBackupsCommand':
      return {
        ContinuousBackupsDescription: {
          PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: 'DISABLED' },
        },
      };
    case 'DescribeContributorInsightsCommand':
      return { ContributorInsightsStatus: 'DISABLED' };
    case 'DescribeKinesisStreamingDestinationCommand':
      return { KinesisDataStreamDestinations: [] };
    case 'GetResourcePolicyCommand':
      throw new PolicyNotFoundException({ message: 'no policy', $metadata: {} });
    case 'ListTagsOfResourceCommand':
      return { Tags: world.staleTags.get(arn)?.shift() ?? tags };
    case 'TagResourceCommand': {
      const set = input['Tags'] as Tag[];
      const kept = tags.filter(({ Key }) => !set.some((one) => one.Key === Key));
      here.tags.set(arn, [...kept, ...set]);
      return {};
    }
    case 'UntagResourceCommand': {
      const keys = input['TagKeys'] as string[];
      here.tags.set(arn, tags.filter(({ Key }) => !keys.includes(Key)));
      return {};
    }
    case 'UpdateTableCommand':
      if (typeof input[MODE] === 'string') {
        world.mode = input[MODE] === 'DISABLED' ? undefined : input[MODE];
      }
      if ((input['StreamSpecification'] as Bag | undefined)?.['StreamEnabled'] === true) {
        for (const [name, one] of Object.entries(world.regions)) one.stream ??= streamArn(name, 'two');
      }
      return {};
    default:
      return {};
  }
}

export const stackOf = (resource: ResourceState): StackState =>
  ({
    ...{ version: 3, stackName: 'TestStack', region: LOCAL, outputs: {}, lastModified: 0 },
    resources: { T: resource },
  }) as unknown as StackState;

/** Runs `run`, returning the exit code and what it wrote to stdout. */
export async function exitOf(
  exit: { mockClear(): unknown; mock: { calls: unknown[][] } },
  run: () => Promise<unknown>
): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(((chunk: string) => (out.push(String(chunk)), true)) as never);
  exit.mockClear();
  await run().catch((error: unknown) => {
    if (!(error instanceof Error && error.message.startsWith('__exit__'))) out.push(String(error));
  });
  write.mockRestore();
  return { code: (exit.mock.calls.at(-1)?.[0] as number | undefined) ?? 0, out: out.join('') };
}
