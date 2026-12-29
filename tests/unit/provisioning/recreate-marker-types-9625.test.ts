/**
 * go-to-k/cdkd#9625: every type in `RECREATE_MARKER_TYPES`, through its real provider over a faked
 * SDK. The marker proves a copy only if the call that CREATES the resource carries it, and it is
 * removed through the provider's own tag diff, which must write nothing else.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-cloudwatch-logs', (orig) => wrap(orig, 'CloudWatchLogsClient'));
vi.mock('@aws-sdk/client-docdb', (orig) => wrap(orig, 'DocDBClient'));
vi.mock('@aws-sdk/client-dynamodb', (orig) => wrap(orig, 'DynamoDBClient'));
vi.mock('@aws-sdk/client-ec2', (orig) => wrap(orig, 'EC2Client'));
vi.mock('@aws-sdk/client-ecr', (orig) => wrap(orig, 'ECRClient'));
vi.mock('@aws-sdk/client-eventbridge', (orig) => wrap(orig, 'EventBridgeClient'));
vi.mock('@aws-sdk/client-iam', (orig) => wrap(orig, 'IAMClient'));
vi.mock('@aws-sdk/client-kinesis', (orig) => wrap(orig, 'KinesisClient'));
vi.mock('@aws-sdk/client-lambda', (orig) => wrap(orig, 'LambdaClient'));
vi.mock('@aws-sdk/client-neptune', (orig) => wrap(orig, 'NeptuneClient'));
vi.mock('@aws-sdk/client-rds', (orig) => wrap(orig, 'RDSClient'));
vi.mock('@aws-sdk/client-sts', (orig) => wrap(orig, 'STSClient'));

import {
  addOutputOverrides,
  armFor,
  createOnlyOf,
  inputsOfOutcome,
  record,
  type Bag,
  type OutputOverride,
  type TypeCase,
} from './sdk-wire-harness.js';
import { CASES_2 } from './sdk-wire-cases-2.js';
import { CASES_4 } from './sdk-wire-cases-4.js';
import { CASES_15 } from './sdk-wire-cases-15.js';
import { CASES_16 } from './sdk-wire-cases-16.js';
import { CASES_18 } from './sdk-wire-cases-18.js';
import { CASES_19 } from './sdk-wire-cases-19.js';
import { LAMBDA_CASES } from './sdk-wire-cases-7-lambda.js';
import { CASES_IAM_SECRETS } from './sdk-wire-cases-iam-secrets.js';
import { EventBridgeBusProvider } from '../../../src/provisioning/providers/eventbridge-bus-provider.js';
import {
  carriesRecreateMarker,
  RECREATE_MARKER_TYPES,
  withRecreateMarker,
} from '../../../src/deployment/rollback-executor/recreate-marker.js';
import { RECREATE_MARKER_TAG_KEY } from '../../../src/deployment/rollback-executor/recreate-marker-tag.js';

const TOKEN = '0b7c2f1e-token';

const BUS_CASE: TypeCase = {
  resourceType: 'AWS::Events::EventBus',
  provider: () => new EventBridgeBusProvider(),
  physicalId: 'bus',
  createOnly: createOnlyOf('AWS::Events::EventBus'),
  exempt: {},
  targets: [],
  bags: [{ name: 'tagged', bag: { Name: 'bus', Tags: [{ Key: 'k1', Value: 'v1' }] } }],
};

const cases = [
  ...CASES_2,
  ...CASES_4,
  ...CASES_15,
  ...CASES_16,
  ...CASES_18,
  ...CASES_19,
  ...LAMBDA_CASES,
  ...CASES_IAM_SECRETS,
  BUS_CASE,
];

const LIST = [{ Key: RECREATE_MARKER_TAG_KEY, Value: TOKEN }];
const MAP = { [RECREATE_MARKER_TAG_KEY]: TOKEN };
const DB_TAGS = { ListTagsForResourceCommand: () => ({ TagList: LIST }) };
const dbReads = (id: string): Record<string, OutputOverride> => ({
  ...DB_TAGS,
  DescribeDBClustersCommand: () => ({
    DBClusters: [{ DBClusterIdentifier: id, DBClusterArn: 'arn:c', Status: 'available', Engine: 'e' }],
  }),
  DescribeDBInstancesCommand: () => ({
    DBInstances: [
      { DBInstanceIdentifier: id, DBInstanceArn: 'arn:i', DBInstanceStatus: 'available', Engine: 'e' },
    ],
  }),
  DescribeDBSubnetGroupsCommand: () => ({
    DBSubnetGroups: [{ DBSubnetGroupName: id, DBSubnetGroupArn: 'arn:g', Subnets: [] }],
  }),
});
/** Each service's own tag read, answering the marker the way AWS spells it. */
const TAG_READS = (type: string, id: string): Record<string, OutputOverride> => {
  if (/::(RDS|DocDB|Neptune)::/.test(type)) return dbReads(id);
  switch (type) {
    case 'AWS::IAM::Role':
      return { ListRoleTagsCommand: () => ({ Tags: LIST, IsTruncated: false }) };
    case 'AWS::IAM::User':
      return { GetUserCommand: () => ({ User: { UserName: id, Arn: 'arn:u', Tags: LIST } }) };
    case 'AWS::DynamoDB::Table':
      return { ListTagsOfResourceCommand: () => ({ Tags: LIST }) };
    case 'AWS::Kinesis::Stream':
      return { ListTagsForStreamCommand: () => ({ Tags: LIST, HasMoreTags: false }) };
    case 'AWS::Lambda::Function':
      return { GetFunctionCommand: () => ({ Configuration: { FunctionName: id }, Tags: MAP }) };
    case 'AWS::Logs::LogGroup':
      return {
        DescribeLogGroupsCommand: () => ({
          logGroups: [{ logGroupName: id, arn: `arn:aws:logs:us-east-1:123456789012:log-group:${id}:*` }],
        }),
        ListTagsForResourceCommand: () => ({ tags: MAP }),
      };
    case 'AWS::ECR::Repository':
      return {
        DescribeRepositoriesCommand: () => ({
          repositories: [{ repositoryName: id, repositoryArn: 'arn:r' }],
        }),
        ListTagsForResourceCommand: () => ({ tags: LIST }),
      };
    case 'AWS::Events::EventBus':
      return { ListTagsForResourceCommand: () => ({ Tags: LIST }) };
  }
  return {};
};

const CREATING_COMMAND = /^(Create|Put|Restore)/;

describe('the re-create marker through every listed provider (#9625)', () => {
  it('has a case for every listed type', () => {
    const covered = new Set(cases.map((c) => c.resourceType));
    expect([...RECREATE_MARKER_TYPES].filter((type) => !covered.has(type))).toEqual([]);
  });

  for (const type of RECREATE_MARKER_TYPES) {
    it(`${type}: a read finds the marker, and only its own token`, async () => {
      const c = cases.find((candidate) => candidate.resourceType === type)!;
      const target = { physicalId: c.physicalId, logicalId: 'L', resourceType: type };
      armFor({ physicalId: c.physicalId, arm: c.bags[0]!.arm ?? c.arm } as TypeCase, c.bags[0]!.bag);
      addOutputOverrides(TAG_READS(type, c.physicalId));
      expect(await carriesRecreateMarker(c.provider(), target, TOKEN)).toBe(true);
      expect(await carriesRecreateMarker(c.provider(), target, 'another-token')).toBe(false);
    });

    for (const c of cases.filter((candidate) => candidate.resourceType === type)) {
      for (const b of c.bags) {
        for (const tagged of [true, false]) {
          const { Tags, ...untagged } = b.bag;
          const bag: Bag = tagged ? { ...untagged, Tags: Tags ?? [] } : untagged;
          const arm = { arm: b.arm ?? c.arm, physicalId: c.physicalId };
          const name = `${type} (${b.name}, ${tagged ? 'its own tags' : 'no tags'})`;

          it(`${name}: the creating call carries the marker`, async () => {
            const marked = withRecreateMarker(bag, TOKEN)!;
            const provider = c.provider();
            const outcome = await record(() => {
              armFor(arm as TypeCase, {});
              return provider.create('L', type, structuredClone(marked), { replayingState: true });
            });
            const inputs = inputsOfOutcome(outcome).map(
              (line) => JSON.parse(line) as [string, unknown]
            );
            const creating = inputs.find(([command]) => CREATING_COMMAND.test(command));
            expect(creating, JSON.stringify(outcome)).toBeDefined();
            const sent = JSON.stringify(creating![1]);
            expect(sent).toContain(RECREATE_MARKER_TAG_KEY);
            expect(sent).toContain(TOKEN);
            // Nothing is written before the copy exists under its proof.
            expect(inputs[0]).toBe(creating);
          });

          it(`${name}: removing the marker writes only that tag`, async () => {
            const marked = withRecreateMarker(bag, TOKEN)!;
            const provider = c.provider();
            const outcome = await record(() => {
              armFor(arm as TypeCase, marked);
              return provider.update(
                'L',
                c.physicalId,
                type,
                structuredClone(bag),
                structuredClone(marked),
                { replayingState: true }
              );
            });
            expect(outcome).toMatchObject({ threw: false });
            const removals = inputsOfOutcome(outcome).filter((line) =>
              line.includes(RECREATE_MARKER_TAG_KEY)
            );
            expect(removals).toHaveLength(1);
            expect(removals[0]).toMatch(/^\["(Untag|RemoveTags)/);
            const settled = await record(() => {
              armFor(arm as TypeCase, bag);
              return provider.update(
                'L',
                c.physicalId,
                type,
                structuredClone(bag),
                structuredClone(bag),
                { replayingState: true }
              );
            });
            expect(inputsOfOutcome(outcome).filter((line) => line !== removals[0])).toEqual([
              ...inputsOfOutcome(settled),
            ]);
          });
        }
      }
    }
  }
});
