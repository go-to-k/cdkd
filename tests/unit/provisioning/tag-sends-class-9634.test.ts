/**
 * go-to-k/cdkd#9634: what an update's plans say it did not send decides whether `drift --revert` may
 * touch the property, so a plan must never leave out a tag its provider sends again.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { isTagListKey } from '../../../src/cli/commands/drift/revert-merge.js';
import { collectingTagSends, tagsNotSentIn, type TagSend } from '../../../src/provisioning/tag-sends.js';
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

const rows = realAws.getRegisteredTypes().flatMap((type) => {
  const { tagging, properties } = schemas.types[type] ?? {};
  const key =
    tagging?.tagProperty?.replace('/properties/', '') ?? Object.keys(properties ?? {}).find(isTagListKey);
  if (key === undefined || !isTagListKey(key)) return [];
  const isMap = properties?.[key]?.type === 'object';
  const spell = (tags: Tags): unknown =>
    isMap ? tags : Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
  return [{ type, key, spell }];
});

/** An answer to any call: ARNs, a settled state, and one of everything it lists. */
const answer: object = new Proxy({}, {
  get: (_target, name) => {
    if (typeof name !== 'string') return undefined;
    if (/arn$/i.test(name)) return 'arn:aws:any:us-east-1:123456789012:kind/id-1';
    if (/(status|state)$/i.test(name)) return name === 'CacheClusterStatus' || /^DB/.test(name) ? 'available' : 'ACTIVE';
    if (name === 'LockToken') return 'l';
    if (name === 'Account') return '123456789012';
    if (/(token|marker|tags|taglist|members|tasks|failures)$/i.test(name)) return undefined;
    if (/^[A-Za-z].*s$/.test(name)) return [answer];
    return /^[A-Z][A-Za-z]*(Cluster|Pool|System|Description|Summary)$|^Table$|^(deliverySource|deliveryDestination|delivery|graphqlApi|vectorBucket|Policy|Service|WebACL|Distribution|DistributionConfig)$|^Configuration$/.test(name) ? answer : undefined;
  },
});

/** What some updates ask for before they write tags. */
const NEEDS: Record<string, { id?: string; properties?: Bag }> = {
  'AWS::IAM::InstanceProfile': { properties: { Roles: ['r'] } },
  'AWS::Lambda::NetworkConnector': {
    properties: { Configuration: { VpcEgressConfiguration: { SubnetIds: ['s'], SecurityGroupIds: ['g'] } }, OperatorRole: 'r' },
  },
  'AWS::SSM::Parameter': { properties: { Value: 'v', Type: 'String' } },
  'AWS::Connect::Instance': { properties: { Attributes: { InboundCalls: true, OutboundCalls: true } } },
  'AWS::EC2::EIP': { id: '192.0.2.1|eipalloc-1' },
  'AWS::FraudDetector::Detector': { properties: { DetectorId: 'd' } },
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
  'AWS::Budgets::Budget', 'AWS::CodeBuild::Project', 'AWS::Cognito::UserPool', 'AWS::Route53::HostedZone',
  'AWS::S3::Bucket',
];
/** The answers above get these to no tag write; none may say anything either. */
const NOT_REACHED = [
  'AWS::CloudFormation::Stack', 'AWS::CodeCommit::Repository', 'AWS::ECS::Service', 'AWS::ElastiCache::SubnetGroup',
  'AWS::FraudDetector::Detector', 'AWS::IAM::InstanceProfile', 'AWS::Lambda::EventSourceMapping',
];
const reached = { every: [] as string[], none: [] as string[] };

describe('a tag the plans of an update leave out is in no write of it', () => {
  it.each(rows)('$type $key', async ({ type, key, spell }) => {
    sent.length = 0;
    const sends: TagSend[] = [];
    const { id = 'id-1', properties = {} } = NEEDS[type] ?? {};
    const context = { maskSecrets: (text: string) => text, changedProperties: new Set([key]) } as never;
    const update = collectingTagSends(sends, async () => {
      const [to, from] = [TO, FROM].map((tags) => ({ ...properties, [key]: spell(tags) }));
      await realAws.getProvider(type).update('R', id, type, to!, from!, context);
    });
    // A wait the answers never end, or a refusal, still leaves the writes made so far.
    await Promise.race([update.catch(() => undefined), vi.advanceTimersByTimeAsync(60_000)]);
    const writes = sent.filter(({ name }) => isWriteCommand('AnyClient', name)).map(({ text }) => text);
    const isResent = writes.some((text) => text.includes(TO['team']!));
    const isSent = writes.some((text) => text.includes(TO['color']!));
    const notSent = tagsNotSentIn(sends, new Map(Object.entries(TO)));
    if (!isSent) reached.none.push(type);
    else if (isResent) reached.every.push(type);
    expect(notSent).toEqual(isSent && !isResent ? new Set(['team']) : undefined);
  });

  it('covers every type but the ones named here', () => {
    expect(rows.length).toBeGreaterThan(90);
    expect(reached.every.sort()).toEqual(SENDS_EVERY_TAG);
    expect(reached.none.sort()).toEqual(NOT_REACHED);
  });
});

describe('what the plans say', () => {
  const plan = (from: Tags, to: Tags): TagSend => ({
    declared: new Map(Object.entries(to)),
    set: new Map(Object.entries(to).filter(([name, value]) => from[name] !== value)),
  });
  const declared = new Map(Object.entries(TO));

  it.each<[string, TagSend[], string[] | undefined]>([
    ['one plan', [plan(FROM, TO)], ['team']],
    ['none, for a provider that sends every tag or a Cloud Control update', [], undefined],
    ['one for other tags, as those of a replica', [plan({}, { other: 'x' })], undefined],
    ['a second one that sends every tag, after an unfinished update', [plan(FROM, TO), plan({}, TO)], []],
    ['a retry that sent another set', [plan(FROM, TO), plan(TO, { ...TO, team: 'old' })], []],
  ])('%s', (_name, sends, expected) => {
    expect(tagsNotSentIn(sends, declared)).toEqual(expected && new Set(expected));
  });
});
