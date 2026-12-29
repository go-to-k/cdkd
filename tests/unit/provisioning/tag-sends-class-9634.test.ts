/**
 * go-to-k/cdkd#9634: what an update's plans say it did not send decides whether `drift --revert` may
 * touch the property, so a plan must never leave out a tag its provider sends again.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { isTagListKey } from '../../../src/cli/commands/drift/revert-merge.js';
import {
  collectingTagSends, OWN_TAGS, tagHolderAt, tagsNotSentIn, tagsRemovedIn, type TagSend,
} from '../../../src/provisioning/tag-sends.js';
import { NESTED_TAG_HOLDERS } from '../../../src/deployment/nested-tags.js';
import { isWriteCommand } from '../../../src/utils/accepted-writes.js';
import { loadProviderRegistries } from '../_provider-registries.js';

type Bag = Record<string, unknown>;
type Tags = Record<string, string>;
const schemas = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../fixtures/cfn-registry-tag-schemas.json'), 'utf8')
) as { types: Record<string, { tagging?: { tagProperty?: string }; properties?: Record<string, { type?: string }> }> };
const { realAws } = loadProviderRegistries();
const FROM: Tags = { color: 'red', team: 'kept-value' };
const TO: Tags = { color: 'blue', team: 'kept-value' };

const handledTagKeyOf = (type: string): string | undefined =>
  [...(realAws.getProvider(type).handledProperties?.get(type) ?? [])].find(isTagListKey);
const rows = realAws.getRegisteredTypes().flatMap((type) => {
  const { tagging, properties } = schemas.types[type] ?? {};
  const key =
    tagging?.tagProperty?.replace('/properties/', '') ?? Object.keys(properties ?? {}).find(isTagListKey) ?? handledTagKeyOf(type);
  if (key === undefined || !isTagListKey(key)) return [];
  const isMap = properties?.[key]?.type === 'object';
  const spell = (tags: Tags): unknown =>
    isMap ? tags : Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
  return [{ type, key, spell }];
});

/** The settled state of the type under test, where it is not one of the usual ones. */
let state: string | undefined;
/** Members AWS answers with for one case. */
let held: Bag = {};
/** An answer to any call: ARNs, a settled state, and one of everything it lists. */
const answer: object = new Proxy({}, {
  get: (_target, name) => {
    if (typeof name !== 'string') return undefined;
    if (Object.hasOwn(held, name)) return held[name];
    if (/arn$/i.test(name)) return 'arn:aws:any:us-east-1:123456789012:kind/id-1';
    if (name === 'rolloutState') return 'COMPLETED';
    if (/(status|state)$/i.test(name)) return state ?? (name === 'CacheClusterStatus' || /^DB/.test(name) ? 'available' : 'ACTIVE');
    if (/^(LockToken|ruleVersion|detectorVersionId)$/.test(name)) return '1';
    if (name === 'detectorId') return 'id-1';
    if (name === 'Account') return '123456789012';
    if (/(token|marker|tags|taglist|members|tasks|failures)$/i.test(name)) return undefined;
    if (/^[A-Za-z].*s$/.test(name)) return [answer];
    return /^[A-Z][A-Za-z]*(Cluster|Pool|System|Description|Summary)$|^Table$|^(deliverySource|deliveryDestination|delivery|graphqlApi|vectorBucket|Policy|Service|WebACL|Distribution|DistributionConfig)$|^Configuration$|^repositoryMetadata$|^rule$|^service$|^CacheSubnetGroup$/.test(name) ? answer : undefined;
  },
});

/** What some updates ask for before they write tags. */
const NEEDS: Record<string, { id?: string; properties?: Bag; state?: string }> = {
  'AWS::IAM::ManagedPolicy': {
    id: 'arn:aws:iam::123456789012:policy/p',
    properties: { ManagedPolicyName: 'p', PolicyDocument: { Version: '2012-10-17', Statement: [] } },
  },
  'AWS::Lambda::EventSourceMapping': { state: 'Enabled' },
  'AWS::IAM::InstanceProfile': { properties: { Roles: ['r'] } },
  'AWS::Lambda::NetworkConnector': {
    properties: { Configuration: { VpcEgressConfiguration: { SubnetIds: ['s'], SecurityGroupIds: ['g'] } }, OperatorRole: 'r' },
  },
  'AWS::SSM::Parameter': { properties: { Value: 'v', Type: 'String' } },
  'AWS::Connect::Instance': { properties: { Attributes: { InboundCalls: true, OutboundCalls: true } } },
  'AWS::DynamoDB::GlobalTable': { properties: { BillingMode: 'PAY_PER_REQUEST' } },
  'AWS::EC2::EIP': { id: '192.0.2.1|eipalloc-1' },
  'AWS::FraudDetector::Detector': {
    id: 'arn:aws:any:us-east-1:123456789012:kind/id-1',
    properties: {
      DetectorId: 'id-1', EventType: { Name: 'e' },
      Rules: [{ RuleId: 'r', Expression: 'x > 1', Language: 'DETECTORPL', Outcomes: [{ Name: 'o' }] }],
    },
  },
  'AWS::ApiGateway::Stage': { properties: { RestApiId: 'a', StageName: 's' } },
  'AWS::ApiGatewayV2::Stage': { properties: { ApiId: 'a', StageName: 's' } },
  'AWS::RDS::DBProxyTargetGroup': { properties: { DBProxyName: 'p', TargetGroupName: 'default' } },
  'AWS::AppConfig::Environment': { id: 'app|env', properties: { ApplicationId: 'app', Name: 'n' } },
  'AWS::BedrockAgentCore::Runtime': {
    properties: { RoleArn: 'arn:aws:iam::123456789012:role/r', AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: 'u' } }, NetworkConfiguration: { NetworkMode: 'PUBLIC' } },
  },
  'AWS::Glue::Connection': { properties: { CatalogId: '123456789012', ConnectionInput: { Name: 'id-1', ConnectionType: 'NETWORK' } } },
  'AWS::S3Tables::Table': { id: 'arn:aws:s3tables:us-east-1:123456789012:bucket/b|n|t' },
  'AWS::S3Vectors::VectorBucket': { id: 'b' },
  'AWS::Budgets::Budget': { properties: { Budget: { BudgetName: 'b', BudgetType: 'COST', TimeUnit: 'MONTHLY' } } },
  'AWS::WAFv2::WebACL': { id: 'n|id|REGIONAL', properties: { Scope: 'REGIONAL', DefaultAction: { Allow: {} } } },
};

const sent: { name: string; text: string }[] = [];
const base = Object.getPrototypeOf(S3Client.prototype) as { send: unknown };
const realSend = base.send;
beforeAll(() => {
  vi.useFakeTimers();
  vi.stubEnv('AWS_REGION', 'us-east-1');
  base.send = (command: { input: unknown; constructor: { name: string } }) => {
    sent.push({ name: command.constructor.name, text: JSON.stringify(command.input) ?? '' });
    return Promise.resolve(answer);
  };
});
afterAll(() => {
  base.send = realSend;
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** They send every declared tag, or what AWS lacks. Their plans say nothing, so the whole property counts. */
const SENDS_EVERY_TAG = [
  'AWS::Budgets::Budget', 'AWS::CodeBuild::Project', 'AWS::CodeCommit::Repository', 'AWS::Cognito::UserPool',
  'AWS::ElastiCache::SubnetGroup', 'AWS::Route53::HostedZone', 'AWS::S3::Bucket',
];
/** The answers above get these to no tag write; none may say anything either. */
const NOT_REACHED = ['AWS::CloudFormation::Stack', 'AWS::IAM::InstanceProfile'];
/** Makes a detector version, with tags of its own. */
const MAKES_ANOTHER = 'CreateDetectorVersionCommand';
const reached = { every: [] as string[], none: [] as string[] };

/** Runs the update that changes `color`, and reads its calls. */
async function runUpdate(
  type: string, key: string, spell: (tags: Tags) => unknown, holder: string = OWN_TAGS
): Promise<{ notSent: ReadonlySet<string> | undefined; isSent: boolean; isResent: boolean; sends: TagSend[] }> {
  sent.length = 0;
  const sends: TagSend[] = [];
  const { id = 'id-1', properties = {} } = NEEDS[type] ?? {};
  state = NEEDS[type]?.state;
  const context = { maskSecrets: (text: string) => text, changedProperties: new Set([key]) } as never;
  const update = collectingTagSends(sends, async () => {
    const [to, from] = [TO, FROM].map((tags) => ({ ...properties, [key]: spell(tags) }));
    await realAws.getProvider(type).update('R', id, type, to!, from!, context);
  });
  // A wait the answers never end, or a refusal, still leaves the writes made so far.
  await Promise.race([update.catch(() => undefined), vi.advanceTimersByTimeAsync(60_000)]);
  const writes = sent
    .filter(({ name }) => name !== MAKES_ANOTHER && isWriteCommand('AnyClient', name))
    .map(({ text }) => text);
  return {
    isResent: writes.some((text) => text.includes(TO['team']!)),
    isSent: writes.some((text) => text.includes(TO['color']!)),
    notSent: tagsNotSentIn(sends, holder, new Map(Object.entries(TO))),
    sends,
  };
}

describe('a tag the plans of an update leave out is in no write of it', () => {
  it.each(rows)('$type $key', async ({ type, key, spell }) => {
    held = {};
    const { notSent, isSent, isResent } = await runUpdate(type, key, spell);
    if (!isSent) reached.none.push(type);
    else if (isResent) reached.every.push(type);
    expect(notSent).toEqual(isSent && !isResent ? new Set(['team']) : undefined);
  });

  it('has a row for every registered type whose provider handles tags', () => {
    const covered = new Set(rows.map(({ type }) => type));
    const handles = realAws.getRegisteredTypes().filter((type) => handledTagKeyOf(type) !== undefined);
    expect(handles.length).toBeGreaterThan(80);
    expect(handles.filter((type) => !covered.has(type))).toEqual([]);
  });

  it('covers every type but the ones named here', () => {
    expect(rows.length).toBeGreaterThan(90);
    expect(reached.every.sort()).toEqual(SENDS_EVERY_TAG);
    expect(reached.none.sort().join()).toEqual(NOT_REACHED.join());
  });
});

describe('the same for tags inside another property', () => {
  const list = (tags: Tags): Bag[] => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
  const rule = (tags: Bag, outcome: Bag = {}): Bag[] => [
    { RuleId: 'r', Expression: 'x > 1', Language: 'DETECTORPL', Outcomes: [{ Name: 'o', ...outcome }], ...tags },
  ];
  const NESTED: Record<string, Record<string, (tags: Tags) => unknown>> = {
    'AWS::DynamoDB::GlobalTable': {
      'Replicas[Region]': (tags) => [{ Region: 'us-east-1', Tags: list(tags) }],
      'Replicas[Region].ReplicaStreamSpecification': (tags) => [
        { Region: 'us-east-1', ReplicaStreamSpecification: { Tags: list(tags) } },
      ],
    },
    'AWS::DynamoDB::Table': {
      StreamSpecification: (tags) => ({ StreamViewType: 'KEYS_ONLY', Tags: list(tags) }),
    },
    'AWS::FraudDetector::Detector': {
      EventType: (tags) => ({ Name: 'n', Inline: true, Tags: list(tags) }),
      'EventType.EntityTypes[Name]': (tags) => ({ Name: 'n', Inline: true, EntityTypes: [{ Name: 'n', Inline: true, Tags: list(tags) }] }),
      'EventType.EventVariables[Name]': (tags) => ({ Name: 'n', Inline: true, EventVariables: [{ Name: 'n', Inline: true, Tags: list(tags) }] }),
      'EventType.Labels[Name]': (tags) => ({ Name: 'n', Inline: true, Labels: [{ Name: 'n', Inline: true, Tags: list(tags) }] }),
      'Rules[RuleId]': (tags) => rule({ Tags: list(tags) }),
      'Rules[RuleId].Outcomes[Name]': (tags) => rule({}, { Inline: true, Tags: list(tags) }),
    },
  };
  const places = [...NESTED_TAG_HOLDERS].flatMap(([type, paths]) => paths.map((path) => [type, path] as const));

  it.each(places)('%s %s', async (type, path) => {
    const isOutcome = path.endsWith('Outcomes[Name]');
    held = {
      name: isOutcome ? 'o' : 'n',
      ...(path === 'EventType' && { eventVariables: [], entityTypes: [], labels: [] }),
      StreamSpecification: { StreamEnabled: true, StreamViewType: 'KEYS_ONLY' },
      ...{ ruleId: 'r', expression: 'x > 1', language: 'DETECTORPL' },
      ...(!isOutcome && { outcomes: ['o'] }),
    };
    const ids: Record<string, string> = { Region: 'us-east-1', RuleId: 'r' };
    const holder = tagHolderAt(...path.split('.').map((part) => {
      const [name = '', by] = part.replace(']', '').split('[');
      return by === undefined ? name : ([name, ids[by] ?? (isOutcome ? 'o' : 'n')] as const);
    }));
    const { notSent, isSent, isResent } = await runUpdate(type, path.split(/[.[]/)[0]!, NESTED[type]![path]!, holder);
    expect({ isSent, isResent, notSent }).toEqual({ isSent: true, isResent: false, notSent: new Set(['team']) });
  });
});

describe('each part has its own plan', () => {
  const list = (tags: Tags): Bag[] => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
  const names = new Set(Object.keys(TO));
  const [local, remote] = ['us-east-1', 'eu-west-1'].map((region) => tagHolderAt(['Replicas', region]));

  it.each([
    ['the local', local!, remote!, (tags: Tags) => [tags, FROM]],
    ['another', remote!, local!, (tags: Tags) => [FROM, tags]],
  ] as const)('of two replicas, where the tags of %s one change', async (_name, changed, other, tagsOf) => {
    held = { RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' };
    const { sends } = await runUpdate('AWS::DynamoDB::GlobalTable', 'Replicas', (tags) => {
      const [here, there] = tagsOf(tags);
      return [{ Region: 'us-east-1', Tags: list(here!) }, { Region: 'eu-west-1', Tags: list(there!) }];
    });
    expect(tagsNotSentIn(sends, changed, new Map(Object.entries(TO)))).toEqual(new Set(['team']));
    expect(tagsNotSentIn(sends, other, new Map(Object.entries(FROM)))).toEqual(names);
    expect(tagsRemovedIn(sends, other, names)).toEqual(new Set());
  });

  it.each<[string, string, string, string, Bag, (tags: Tags) => unknown]>([
    ['a stream', 'AWS::DynamoDB::Table', 'StreamSpecification', tagHolderAt('StreamSpecification'),
      { StreamSpecification: { StreamEnabled: true, StreamViewType: 'KEYS_ONLY' } },
      (tags) => ({ StreamViewType: tags === TO ? 'NEW_IMAGE' : 'KEYS_ONLY', Tags: list(TO) })],
    ['a replica', 'AWS::DynamoDB::GlobalTable', 'Replicas', remote!, { RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' },
      (tags) => [{ Region: 'us-east-1' }, ...(tags === TO ? [{ Region: 'eu-west-1', Tags: list(TO) }] : [])]],
    ['the stream of a new replica', 'AWS::DynamoDB::GlobalTable', 'Replicas', tagHolderAt(['Replicas', 'eu-west-1'], 'ReplicaStreamSpecification'),
      { RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' },
      (tags) => [{ Region: 'us-east-1' }, ...(tags === TO ? [{ Region: 'eu-west-1', ReplicaStreamSpecification: { Tags: list(TO) } }] : [])]],
    ['a rule version', 'AWS::FraudDetector::Detector', 'Rules', tagHolderAt(['Rules', 'r']),
      { name: 'n', ruleId: 'r', expression: 'x > 1', language: 'DETECTORPL', outcomes: ['o'] },
      (tags) => [{ RuleId: 'r', Expression: tags === TO ? 'x > 2' : 'x > 1', Language: 'DETECTORPL', Outcomes: [{ Name: 'o' }], Tags: list(TO) }]],
    ['an event type', 'AWS::FraudDetector::Detector', 'EventType', tagHolderAt('EventType'),
      { eventTypes: [] },
      (tags) => ({ Name: 'n', Inline: true, Tags: list(tags) })],
    ['an inline entity', 'AWS::FraudDetector::Detector', 'Rules', tagHolderAt(['Rules', 'r'], ['Outcomes', 'o']),
      { outcomes: [] },
      (tags) => [{ RuleId: 'r', Expression: 'x > 1', Language: 'DETECTORPL', Outcomes: [{ Name: 'o', Inline: true, Tags: list(tags) }] }]],
  ])('%s made anew lost the tags of the one before it', async (_name, type, key, holder, answers, spell) => {
    held = answers;
    const { sends } = await runUpdate(type, key, spell);
    expect(sends.filter((send) => send.holder === holder && send.isFresh === true)).not.toEqual([]);
    expect(tagsRemovedIn(sends, holder, names)).toBeUndefined();
    expect(tagsNotSentIn(sends, holder, new Map(Object.entries(TO)))).toEqual(new Set());
  });
});

it('an outcome two rules share is planned for both', async () => {
  held = { name: 'o', ruleId: 'r', expression: 'x > 1', language: 'DETECTORPL' };
  const { sends } = await runUpdate('AWS::FraudDetector::Detector', 'Rules', (tags) =>
    ['r', 's'].map((RuleId) => ({
      RuleId, Expression: 'x > 1', Language: 'DETECTORPL',
      Outcomes: [{ Name: 'o', Inline: true, Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) }],
    }))
  );
  for (const id of ['r', 's']) {
    const holder = tagHolderAt(['Rules', id], ['Outcomes', 'o']);
    expect(tagsNotSentIn(sends, holder, new Map(Object.entries(TO)))).toEqual(new Set(['team']));
  }
});

describe('what the plans say', () => {
  const plan = (from: Tags, to: Tags, holder: string = OWN_TAGS): TagSend => ({
    holder,
    declared: new Map(Object.entries(to)),
    set: new Map(Object.entries(to).filter(([name, value]) => from[name] !== value)),
    removed: new Set(Object.keys(from).filter((name) => !(name in to))),
  });
  const declared = new Map(Object.entries(TO));

  it.each<[string, TagSend[], string[] | undefined]>([
    ['one plan', [plan(FROM, TO)], ['team']],
    ['none, for a provider that sends every tag or a Cloud Control update', [], undefined],
    ['one for other tags, as those of a replica', [plan({}, { other: 'x' })], undefined],
    ['one for the same tags of a part', [plan(FROM, TO, '/Part')], undefined],
    ['a second one that sends every tag, after an unfinished update', [plan(FROM, TO), plan({}, TO)], []],
    ['a retry that sent another set', [plan(FROM, TO), plan(TO, { ...TO, team: 'old' })], []],
  ])('%s', (_name, sends, expected) => {
    expect(tagsNotSentIn(sends, OWN_TAGS, declared)).toEqual(expected && new Set(expected));
  });
});
