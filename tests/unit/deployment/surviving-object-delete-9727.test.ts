/**
 * No delete removes an object that another surviving record of the stack, or of its nested tree,
 * names: for every registered type and every Cloud Control type, at every kind of delete, with the
 * other record in the same stack, the parent, a child or a sibling (go-to-k/cdkd#9727).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

interface Command {
  readonly constructor: { readonly name: string };
  readonly input: Record<string, unknown>;
}
const aws = vi.hoisted(() => ({
  sent: [] as Array<{ name: string; input: Record<string, unknown> }>,
  answers: {} as Record<string, (input: Record<string, unknown>) => unknown>,
}));
const client = vi.hoisted(() => ({
  send: async (command: Command): Promise<unknown> => {
    const name = command.constructor.name;
    aws.sent.push({ name, input: command.input });
    return aws.answers[name]?.(command.input) ?? {};
  },
  config: { region: async () => 'us-east-1' },
  middlewareStack: { add: () => undefined },
  destroy: () => undefined,
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () =>
    new Proxy({}, { get: (_target, key) => (key === 'then' ? undefined : client) }),
}));
vi.mock('@aws-sdk/client-route-53', async () => ({
  ...(await vi.importActual<object>('@aws-sdk/client-route-53')),
  Route53Client: vi.fn(function () {
    return client;
  }),
}));
vi.mock('@aws-sdk/client-ecs', async () => ({
  ...(await vi.importActual<object>('@aws-sdk/client-ecs')),
  ECSClient: vi.fn(function () {
    return client;
  }),
}));
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async () => ({
  ...(await vi.importActual<object>('@aws-sdk/client-elastic-load-balancing-v2')),
  ElasticLoadBalancingV2Client: vi.fn(function () {
    return client;
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async () => ({
  ...(await vi.importActual<object>('@aws-sdk/client-cloudformation')),
  CloudFormationClient: vi.fn(function () {
    return client;
  }),
}));
vi.mock('@aws-sdk/client-pipes', async () => ({
  ...(await vi.importActual<object>('@aws-sdk/client-pipes')),
  PipesClient: vi.fn(function () {
    return client;
  }),
}));
vi.mock('@aws-sdk/client-lakeformation', async () => ({
  ...(await vi.importActual<object>('@aws-sdk/client-lakeformation')),
  LakeFormationClient: vi.fn(function () {
    return client;
  }),
}));
// The slot holds the deleted record's value.
vi.mock('../../../src/provisioning/cloud-control/parent-slot.js', async (original) => ({
  ...(await original<object>()),
  readParentSlot: async () => ({ kind: 'holds' }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});

import { HELD_KEY_CREATES } from '../../../scripts/held-key-creates.ts';
import { CLOUD_CONTROL_SLOTS } from '../../../scripts/parent-slot-classification.ts';
import { isInlinePolicyClaimedByCompletedWriter } from '../../../src/deployment/inline-policy-claims.js';
import {
  NestedCleanupQueue,
  withNestedCleanupQueue,
} from '../../../src/deployment/nested-cleanup-scope.js';
import { claimedAcrossStacks } from '../../../src/deployment/inline-policy-claims/other-stacks.js';
import { treeRecordsFor } from '../../../src/deployment/stack-tree-records.js';
import { getLogger } from '../../../src/utils/logger.js';
import { leavingSharedIds, updateLeavingSharedIds } from '../../../src/deployment/same-id-holder.js';
import {
  ID_NOT_WHOLE_TYPES,
  PROVIDER_SETTLED_SHARED_TYPES,
  REPLACED_IN_UPDATE_TYPES,
  TREE_SHARED_TYPES,
} from '../../../src/deployment/shared-id-types.js';
import {
  deployStackRecordsView,
  destroyStackRecordsView,
  getStackRecords,
  replayStackRecordsView,
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { INLINE_PARENT_RULES } from '../../../src/provisioning/inline-parent-holders.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { DELETE_FIRST_ROWS, type DeleteFirstCase } from './_in-update-delete-first-rows.js';
import { ROWS as CREATE_FIRST_ROWS } from './_in-update-replace-rows.js';

type Bag = Record<string, unknown>;
type Records = Record<string, ResourceState>;
type Layer = 'sdk' | 'cc-api';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());
const SDK_TYPES = registry.getRegisteredTypes().slice().sort();

const record = (
  resourceType: string,
  physicalId: string,
  properties: Bag = {},
  provisionedBy: Layer = 'sdk'
): ResourceState =>
  ({ resourceType, physicalId, properties, attributes: {}, dependencies: [], provisionedBy }) as ResourceState;
const ROW = 'AWS::CloudFormation::Stack';
const row = (name: string): ResourceState => record(ROW, `arn:cdkd:${name}`);

/** Where the deleted record is, and where the one that outlives it. */
const PLACES = {
  'the same stack': ['P', 'P'],
  'the parent': ['P~C', 'P'],
  'a child': ['P', 'P~C'],
  'a sibling': ['P~C', 'P~D'],
} as const;
type Place = keyof typeof PLACES;
const STACKS = ['P', 'P~C', 'P~D'] as const;
const ROWS: Record<string, Records> = { P: { C: row('P~C'), D: row('P~D') }, 'P~C': {}, 'P~D': {} };

const deploying = (after: Records, before: Records): StackRecordsView =>
  deployStackRecordsView(
    after,
    before,
    new Set(Object.keys(before).filter((id) => !Object.hasOwn(after, id))),
    () => false,
    undefined,
    (id) => !Object.hasOwn(before, id)
  );

interface Scene {
  readonly view: StackRecordsView;
  /** The other stacks, as the deploy runs them; without it, only their saved states. */
  readonly views?: Record<string, StackRecordsView>;
  readonly saved?: Record<string, Records>;
}

/** Each kind of delete, given the deleted record `old` in `from` and what outlives it in `to`. */
const ROUTES: Record<string, (old: ResourceState, kept: Records, from: string, to: string) => Scene> = {
  'a deploy that removes it': (old, kept, from, to) => {
    const after = (stack: string): Records => ({ ...ROWS[stack], ...(stack === to && kept) });
    const before = (stack: string): Records => ({ ...ROWS[stack], ...(stack === from && { Old: old }) });
    const views = Object.fromEntries(STACKS.map((s) => [s, deploying(after(s), before(s))]));
    return { view: views[from]!, views };
  },
  'the cleanup after a replacement': (old, kept, from, to) => {
    const moved = { Old: { ...old, physicalId: 'another-id', properties: {} } };
    const after = (stack: string): Records => ({ ...ROWS[stack], ...(stack === from && moved), ...(stack === to && kept) });
    const before = (stack: string): Records => ({ ...ROWS[stack], ...(stack === from && { Old: old }) });
    const views = Object.fromEntries(STACKS.map((s) => [s, deploying(after(s), before(s))]));
    return { view: views[from]!, views };
  },
  'the rollback of the create that took it over': (old, kept, from, to) => {
    const before = (stack: string): Records => ({ ...ROWS[stack], ...(stack === to && kept) });
    const now = (stack: string): Records => ({ ...ROWS[stack], ...(stack === from && { Old: old }) });
    const views = Object.fromEntries(STACKS.map((s) => [s, deploying(now(s), before(s))]));
    return { view: replayStackRecordsView({ ...now(from), ...before(from) }), views };
  },
  'a later `cdkd rollback`': (old, kept, from, to) => {
    const saved = Object.fromEntries(
      STACKS.map((s) => [s, { ...ROWS[s], ...(s === from && { Old: old }), ...(s === to && kept) }])
    );
    return { view: replayStackRecordsView(saved[from]!), saved };
  },
  'the retried delete of an old copy': (_old, kept, from, to) => {
    const saved = Object.fromEntries(STACKS.map((s) => [s, { ...ROWS[s], ...(s === to && kept) }]));
    const own = Object.entries(saved[from]!);
    return { view: { stackName: from, live: () => own, survivors: () => own }, saved };
  },
  'the removal of its whole nested stack': (old, kept, from, to) => {
    const own = { ...ROWS[from], Old: old, ...(from === to && retained(kept)) };
    const saved = Object.fromEntries(STACKS.map((s) => [s, { ...ROWS[s], ...(s === to && kept) }]));
    const views = Object.fromEntries(
      STACKS.filter((s) => s !== from).map((s) => [s, deploying(saved[s]!, ROWS[s]!)])
    );
    return { view: destroyStackRecordsView(own), views, saved };
  },
};
const retained = (records: Records): Records =>
  Object.fromEntries(
    Object.entries(records).map(([id, r]) => [id, { ...r, deletionPolicy: 'Retain' as const }])
  );

const READ = /^(Get|List|Describe|BatchGet|Head)/;

interface Asked {
  readonly context?: Bag;
  /** A write that gives the object the survivor's settings. */
  readonly keeps?: (command: string, input: Bag) => boolean;
}

/** The writes AWS receives when `old` is deleted, and why the delete failed if it did. */
async function writesOf(
  provider: Pick<ResourceProvider, 'delete'>,
  old: ResourceState,
  { view, views, saved }: Scene,
  from: string,
  { context, keeps = () => false }: Asked = {}
): Promise<string[]> {
  const nested = {
    parentStackName: from,
    parentRegion: 'us-east-1',
    stateBackend: {
      getState: async (name: string) =>
        saved?.[name] === undefined ? null : { state: { resources: saved[name] }, etag: 'e' },
    },
  } as unknown as NestedStackProviderContext;
  const run = (): Promise<unknown> =>
    withNestedStackContext(nested, () =>
      withStackRecords(view, () =>
        leavingSharedIds(provider as ResourceProvider, old).delete(
          'Old',
          old.physicalId,
          old.resourceType,
          old.properties,
          { recordedAttributes: old.attributes, ...context } as never
        )
      )
    );
  aws.sent = [];
  let failure: string[] = [];
  const fail = (error: unknown): void => {
    failure = [`failed: ${String(error)}`];
  };
  if (views === undefined) await run().catch(fail);
  else {
    const queue = new NestedCleanupQueue();
    for (const [name, bound] of Object.entries(views)) queue.tree.views.set(name, bound);
    await withNestedCleanupQueue(queue, run).catch(fail);
  }
  const writes = aws.sent.filter(({ name, input }) => !READ.test(name) && !keeps(name, input));
  return [...writes.map(({ name }) => name), ...failure];
}

const CASES = Object.keys(ROUTES).flatMap((route) =>
  (Object.keys(PLACES) as Place[]).map((place) => [route, place] as const)
);

/** Every kind of delete and place where the write reaches AWS although `kept` outlives it. */
async function lost(
  provider: Pick<ResourceProvider, 'delete'>,
  old: ResourceState,
  kept: ResourceState,
  { places = Object.keys(PLACES) as Place[], ...asked }: Asked & { places?: readonly Place[] } = {}
): Promise<string[]> {
  const out: string[] = [];
  for (const [route, place] of CASES) {
    if (!places.includes(place)) continue;
    const [from, to] = PLACES[place];
    const writes = await writesOf(provider, old, ROUTES[route]!(old, { Kept: kept }, from, to), from, asked);
    if (writes.length > 0) out.push(`${route}, kept by ${place}: ${writes.join(' ')}`);
  }
  return out;
}

/** The kinds of delete that write nothing although no record outlives the object. */
async function silent(
  provider: Pick<ResourceProvider, 'delete'>,
  old: ResourceState,
  other?: ResourceState
): Promise<string[]> {
  const out: string[] = [];
  for (const route of Object.keys(ROUTES)) {
    for (const from of ['P', 'P~C']) {
      const writes = await writesOf(provider, old, ROUTES[route]!(old, other ? { Other: other } : {}, from, 'P~D'), from);
      if (writes.length === 0 || writes.some((write) => write.startsWith('failed'))) {
        out.push([`${route} in ${from}`, ...writes].join(': '));
      }
    }
  }
  return out;
}

const SUBSCRIPTION = 'arn:aws:sns:us-east-1:123456789012:t:4efc3a86-d9be-4898-b1b8-20825611e30b';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:t';
const QUEUE = 'https://sqs.us-east-1.amazonaws.com/123456789012/q';
const POLICY = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 's3:List*', Resource: '*' }] };
const ADMIN = { DataLakePrincipalIdentifier: 'arn:aws:iam::123456789012:role/r' };
const RECORD_SET = { Name: 'a.example.com', Type: 'TXT', TTL: '60', ResourceRecords: ['"v"'] };

interface Shared {
  readonly id: string;
  readonly properties: Bag;
  /** The other record's id, when AWS names the same object under another. */
  readonly keptId?: string;
  /** The code that asks who else names the object, outside `src/deployment/same-id-holder.ts`. */
  readonly asks: { readonly file: string; readonly marker: string };
  /** Its delete sends nothing at all. */
  readonly noOp?: true;
  readonly attributes?: Bag;
  readonly answers?: Record<string, (input: Bag) => unknown>;
  readonly keeps?: Asked['keeps'];
}
const P = 'src/provisioning/providers';

/** The types the engine does not decide by id, with what their provider's delete reads. */
const SETTLED_BY_PROVIDER: Record<string, Shared> = {
  'AWS::ApiGateway::Account': {
    id: 'ApiGatewayAccount',
    properties: { CloudWatchRoleArn: 'arn:aws:iam::123456789012:role/r' },
    asks: { file: `${P}/apigateway/account.ts`, marker: 'held-key guard: sends nothing' },
    noOp: true,
  },
  'AWS::AppSync::GraphQLSchema': {
    id: 'api-1|schema',
    properties: { ApiId: 'api-1', Definition: 'type Query { a: String }' },
    asks: { file: `${P}/appsync/errors-delete.ts`, marker: 'is deleted with its API, skipping' },
    noOp: true,
  },
  'AWS::BedrockAgentCore::Browser': {
    id: 'aws.browser.v1',
    properties: {},
    asks: { file: `${P}/agentcore-browser-provider.ts`, marker: 'No-op delete for' },
    noOp: true,
  },
  'AWS::BedrockAgentCore::CodeInterpreter': {
    id: 'aws.codeinterpreter.v1',
    properties: {},
    asks: { file: `${P}/agentcore-code-interpreter-provider.ts`, marker: 'No-op delete for' },
    noOp: true,
  },
  'AWS::CloudWatch::AnomalyDetector': {
    id: 'N|M|Average',
    properties: { Namespace: 'N', MetricName: 'M', Stat: 'Average' },
    asks: { file: `${P}/cloudwatch-anomaly-detector-provider.ts`, marker: 'await settleSharedSlot({' },
  },
  'AWS::EC2::SecurityGroupIngress': {
    id: 'sg-1|tcp|443|443',
    properties: { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' },
    asks: { file: `${P}/ec2/sg-ingress-update.ts`, marker: 'const holder = this.survivingIngressHolder(' },
    answers: { RevokeSecurityGroupIngressCommand: () => ({ Return: true }) },
    keeps: (command) => command === 'UpdateSecurityGroupRuleDescriptionsIngressCommand',
  },
  'AWS::EC2::SubnetNetworkAclAssociation': {
    id: 'aclassoc-1',
    keptId: 'aclassoc-2',
    properties: { SubnetId: 'subnet-1', NetworkAclId: 'acl-1' },
    asks: { file: `${P}/ec2/network-acl.ts`, marker: 'await settleHeldSubnetAssociation.call(' },
    answers: {
      DescribeNetworkAclsCommand: (input) => {
        const text = JSON.stringify(input);
        return text.includes('"default"')
          ? { NetworkAcls: [{ NetworkAclId: 'acl-0', IsDefault: true, VpcId: 'vpc-1' }] }
          : {
              NetworkAcls: [
                {
                  NetworkAclId: 'acl-1',
                  VpcId: 'vpc-1',
                  Associations: ['aclassoc-1', 'aclassoc-2'].map((NetworkAclAssociationId) => ({
                    NetworkAclAssociationId,
                    NetworkAclId: 'acl-1',
                    SubnetId: 'subnet-1',
                  })),
                },
              ],
            };
      },
    },
    keeps: (_command, { NetworkAclId }) => NetworkAclId === 'acl-1',
  },
  'AWS::EC2::VPCGatewayAttachment': {
    id: 'igw-1|vpc-1',
    properties: { VpcId: 'vpc-1', InternetGatewayId: 'igw-1' },
    asks: { file: `${P}/ec2/gateway-attachment.ts`, marker: ': survivingHolderOfPhysicalId(resourceType' },
  },
  'AWS::EC2::VPNGatewayRoutePropagation': {
    id: 'Old',
    keptId: 'Kept',
    properties: { VpnGatewayId: 'vgw-1', RouteTableIds: ['rtb-1'] },
    asks: { file: `${P}/ec2-vpn-gateway-route-propagation-provider.ts`, marker: 'const held = membersHeldBySurvivors(' },
  },
  'AWS::ECS::Service': {
    id: 'arn:aws:ecs:us-east-1:123456789012:service/c/s',
    properties: { Cluster: 'c', ServiceName: 's' },
    asks: { file: `${P}/ecs/service-delete.ts`, marker: ': survivingHolderOfPhysicalId(resourceType' },
    answers: { DescribeServicesCommand: () => ({ services: [{ status: 'INACTIVE' }] }) },
  },
  'AWS::ElasticLoadBalancingV2::Listener': {
    id: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/l/1/2',
    properties: { Port: 80 },
    asks: { file: `${P}/elbv2/listener.ts`, marker: 'const holder = survivingHolderOfPhysicalId(' },
  },
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': {
    id: 'Old',
    keptId: 'Kept',
    properties: { ListenerArn: 'l', Certificates: [{ CertificateArn: 'c' }] },
    asks: { file: `${P}/elbv2-listener-certificate-provider.ts`, marker: 'const held = membersHeldBySurvivors(' },
  },
  'AWS::IAM::UserToGroupAddition': {
    id: 'Old',
    keptId: 'Kept',
    properties: { GroupName: 'g', Users: ['u'] },
    asks: { file: `${P}/iam-user-group/user-to-group-addition.ts`, marker: 'const held = membersHeldBySurvivors(' },
  },
  'AWS::LakeFormation::DataLakeSettings': {
    id: '123456789012',
    properties: { Admins: [ADMIN] },
    attributes: { 'cdkd:AddedSettings': JSON.stringify({ all: { Admins: [ADMIN.DataLakePrincipalIdentifier] } }) },
    answers: {
      GetDataLakeSettingsCommand: () => ({
        DataLakeSettings: aws.sent.findLast(({ name }) => name === 'PutDataLakeSettingsCommand')?.input['DataLakeSettings'] ?? {
          DataLakeAdmins: [ADMIN],
        },
      }),
    },
    asks: { file: `${P}/lakeformation-data-lake-settings/ownership.ts`, marker: 'const others = otherSurvivingRecordsOfType(' },
  },
  'AWS::Lambda::EventInvokeConfig': {
    id: 'fn|$LATEST',
    properties: { FunctionName: 'fn', Qualifier: '$LATEST', MaximumRetryAttempts: 1 },
    asks: { file: `${P}/lambda-event-invoke-config-provider.ts`, marker: 'await settleSharedSlot({' },
  },
  'AWS::SNS::Subscription': {
    id: SUBSCRIPTION,
    properties: { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q' },
    asks: { file: `${P}/sns-subscription-provider.ts`, marker: 'const holder = otherSurvivingRecordsOfType(' },
  },
  'AWS::SNS::TopicPolicy': {
    id: TOPIC,
    properties: { Topics: [TOPIC], PolicyDocument: POLICY },
    asks: { file: `${P}/sns-topic-policy-provider.ts`, marker: 'return settleSharedPolicyTarget({' },
    answers: { GetTopicAttributesCommand: () => ({ Attributes: { Owner: '123456789012', TopicArn: TOPIC } }) },
  },
  'AWS::SQS::QueuePolicy': {
    id: QUEUE,
    properties: { Queues: [QUEUE], PolicyDocument: POLICY },
    asks: { file: `${P}/sqs-queue-policy-provider.ts`, marker: 'return settleSharedPolicyTarget({' },
  },
  'AWS::Route53::RecordSet': {
    id: 'Z1|a.example.com|TXT',
    properties: { HostedZoneId: 'Z1', ...RECORD_SET },
    asks: { file: `${P}/route53/record-holder.ts`, marker: 'const slot = slotAmong(' },
  },
  'AWS::Route53::RecordSetGroup': {
    id: 'Z1|Old',
    keptId: 'Z1|Kept',
    properties: { HostedZoneId: 'Z1', RecordSets: [RECORD_SET] },
    asks: { file: `${P}/route53/record-holder.ts`, marker: 'const slot = slotAmong(' },
  },
};
const LIVE_RECORD_SETS = {
  ListResourceRecordSetsCommand: () => ({
    ResourceRecordSets: [{ Name: 'a.example.com.', Type: 'TXT', TTL: 60, ResourceRecords: [{ Value: '"v"' }] }],
  }),
};

/** Asks through its delete context, so its cases are below. */
const ASKS_BY_CONTEXT = ['AWS::IAM::Policy'];

beforeEach(() => {
  aws.answers = {};
});

describe('a type whose provider, not the engine, decides', () => {
  it('has a row for every such type, naming code that is there', () => {
    const exceptions = [...PROVIDER_SETTLED_SHARED_TYPES, ...ID_NOT_WHOLE_TYPES].sort();
    expect([...Object.keys(SETTLED_BY_PROVIDER), ...ASKS_BY_CONTEXT].sort()).toEqual(exceptions);
    for (const [type, { asks }] of Object.entries(SETTLED_BY_PROVIDER)) {
      const source = readFileSync(join(import.meta.dirname, '../../..', asks.file), 'utf8');
      expect(source, `${type}: ${asks.file}`).toContain(asks.marker);
      const guard = HELD_KEY_CREATES[type]!.guard;
      if (guard !== undefined && 'file' in guard) expect(asks.file, type).toBe(guard.file);
    }
  });

  it.each(Object.keys(SETTLED_BY_PROVIDER))('%s: its delete leaves the object', async (type) => {
    const { id, keptId = id, properties, attributes = {}, answers, noOp, keeps } = SETTLED_BY_PROVIDER[type]!;
    aws.answers = { ...LIVE_RECORD_SETS, ...answers };
    const provider = registry.getProvider(type);
    if ('writeLoop' in provider) Object.assign(provider.writeLoop as object, { sleep: async () => undefined });
    const old = { ...record(type, id, properties), attributes };
    expect(await lost(provider, old, record(type, keptId, properties), { keeps })).toEqual([]);
    expect(await silent(provider, old)).toHaveLength(noOp ? Object.keys(ROUTES).length * 2 : 0);
  });
});

const engineDecides = (type: string): boolean =>
  !PROVIDER_SETTLED_SHARED_TYPES.has(type) && !ID_NOT_WHOLE_TYPES.has(type);

describe('a type the engine decides', () => {
  const raw = {
    delete: async (_id: string, physicalId: string) => {
      await client.send({ constructor: { name: 'DeleteCommand' }, input: { physicalId } });
    },
  } as unknown as ResourceProvider;

  it.each(SDK_TYPES.filter(engineDecides))('%s', async (type) => {
    const old = record(type, 'id-1');
    const places: Place[] | undefined = TREE_SHARED_TYPES.has(type) ? undefined : ['the same stack'];
    expect(await lost(raw, old, record(type, 'id-1'), places && { places })).toEqual([]);
    expect(await silent(raw, old, record(type, 'id-2'))).toEqual([]);
  });

  it('asks the other stacks unless no create can answer with an object that exists', () => {
    const unasked = SDK_TYPES.filter((type) => !TREE_SHARED_TYPES.has(type));
    expect(unasked.length).toBeGreaterThan(100);
    const reachable = unasked.filter((type) => {
      const ledger = HELD_KEY_CREATES[type];
      return !(
        ledger?.verdict === 'refuses' ||
        ledger?.verdict === 'unique' ||
        // The create refuses a name any resource outside its own stack holds.
        ledger?.guard?.kind === 'name-refusal'
      );
    });
    expect(reachable).toEqual([]);
  });
});

describe('a type on Cloud Control, whose create may overwrite what exists', () => {
  const CC_TYPES = Object.keys(CLOUD_CONTROL_SLOTS).sort();
  const cc = (type: string, id: string): ResourceState => record(type, id, {}, 'cc-api');

  it('reads a real population', () => expect(CC_TYPES.length).toBeGreaterThan(400));

  it.each(CC_TYPES)('%s', async (type) => {
    aws.answers = CC_ANSWERS;
    const provider = new CloudControlProvider();
    const id = type === 'AWS::CloudFormation::HookTypeConfig' ? HOOK : 'a|b';
    expect(await lost(provider, cc(type, id), cc(type, id))).toEqual([]);
    expect(await silent(provider, cc(type, id), cc(type, 'a|c'))).toEqual([]);
  });
});
const DONE = { ProgressEvent: { OperationStatus: 'SUCCESS', RequestToken: 't', Identifier: 'a|b' } };
const HOOK = 'arn:aws:cloudformation:us-east-1:123456789012:type-configuration/hook/A-B-C/default';
const CC_ANSWERS = {
  BatchDescribeTypeConfigurationsCommand: () => ({
    TypeConfigurations: [{ Configuration: '{"CloudFormationConfiguration":{"HookConfiguration":{}}}' }],
  }),
  DeleteResourceCommand: () => DONE,
  GetResourceRequestStatusCommand: () => DONE,
};

/** An object that is a resource of its own in one stack and a property of its parent in another. */
const HELD_BY_A_PROPERTY: Record<string, { id: string; properties: Bag; layer?: Layer; parent: ResourceState; without: Bag }> = {
  'AWS::SNS::Subscription': {
    id: SUBSCRIPTION,
    properties: { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: 'q' },
    layer: 'sdk',
    parent: record('AWS::SNS::Topic', TOPIC, { Subscription: [{ Protocol: 'sqs', Endpoint: 'q' }] }),
    without: {},
  },
  'AWS::EC2::EIPAssociation': {
    id: 'eipassoc-1',
    properties: { AllocationId: 'eipalloc-1', InstanceId: 'i-1' },
    parent: record('AWS::EC2::EIP', '192.0.2.1|eipalloc-1', { InstanceId: 'i-1' }),
    without: { InstanceId: 'i-2' },
  },
  'AWS::EC2::SubnetCidrBlock': {
    id: 'subnet-cidr-assoc-1',
    properties: { SubnetId: 'subnet-1', Ipv6CidrBlock: '2001:db8::/64' },
    parent: record('AWS::EC2::Subnet', 'subnet-1', { Ipv6CidrBlock: '2001:db8::/64' }),
    without: {},
  },
  'AWS::EC2::VolumeAttachment': {
    id: 'vol-1|i-1',
    properties: { VolumeId: 'vol-1', InstanceId: 'i-1' },
    parent: record('AWS::EC2::Instance', 'i-1', { Volumes: [{ VolumeId: 'vol-1' }] }, 'cc-api'),
    without: {},
  },
  'AWS::EC2::SecurityGroupEgress': {
    id: 'sgr-1',
    properties: { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' },
    parent: record('AWS::EC2::SecurityGroup', 'sg-1', {
      SecurityGroupEgress: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' }],
    }),
    without: { SecurityGroupEgress: [] },
  },
  'AWS::EC2::SecurityGroupIngress': {
    ...SETTLED_BY_PROVIDER['AWS::EC2::SecurityGroupIngress']!,
    layer: 'sdk',
    parent: record('AWS::EC2::SecurityGroup', 'sg-1', {
      SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' }],
    }),
    without: {},
  },
};

describe('an object another stack declares as a property of its parent', () => {
  it('has a row for every such type', () => {
    expect(Object.keys(HELD_BY_A_PROPERTY)).toEqual(expect.arrayContaining(Object.keys(INLINE_PARENT_RULES)));
  });

  it.each(Object.keys(HELD_BY_A_PROPERTY))('%s', async (type) => {
    const { id, properties, layer = 'cc-api', parent, without } = HELD_BY_A_PROPERTY[type]!;
    aws.answers = CC_ANSWERS;
    const provider = layer === 'sdk' ? registry.getProvider(type) : new CloudControlProvider();
    const old = record(type, id, properties, layer);
    expect(await lost(provider, old, parent)).toEqual([]);
    expect(await silent(provider, old, { ...parent, properties: without })).toEqual([]);
  });
});

describe('an inline IAM policy', () => {
  const NAME = 'p';
  const HOLDERS: Record<string, ResourceState> = {
    'AWS::IAM::Policy': record('AWS::IAM::Policy', NAME, { PolicyName: NAME, Roles: ['r'], PolicyDocument: POLICY }),
    'AWS::IAM::RolePolicy': record('AWS::IAM::RolePolicy', `${NAME}|r`, { PolicyName: NAME, RoleName: 'r', PolicyDocument: POLICY }, 'cc-api'),
    'AWS::IAM::Role': record('AWS::IAM::Role', 'r', { Policies: [{ PolicyName: NAME, PolicyDocument: POLICY }] }),
  };
  const providerOf = (type: string) =>
    type === 'AWS::IAM::Policy' ? registry.getProvider(type) : new CloudControlProvider();
  const pairs = ['AWS::IAM::Policy', 'AWS::IAM::RolePolicy'].flatMap((type) =>
    Object.keys(HOLDERS).map((holder) => [type, holder] as const)
  );

  it.each(pairs)('of %s that %s of another stack declares is left', async (type, holder) => {
    aws.answers = CC_ANSWERS;
    const places: Place[] = ['the parent', 'a child', 'a sibling'];
    expect(await lost(providerOf(type), HOLDERS[type]!, HOLDERS[holder]!, { places })).toEqual([]);
    const other = { ...HOLDERS[holder]!, physicalId: 'x|y', properties: {} };
    expect(await silent(providerOf(type), HOLDERS[type]!, other)).toEqual([]);
  });

  it.each([['the same document', POLICY, 0], ['another document', { Statement: [] }, 1]] as const)(
    'left for a record with %s warns only when they differ',
    async (_name, PolicyDocument, warnings) => {
      const [from, to] = PLACES['a child'];
      const old = HOLDERS['AWS::IAM::Policy']!;
      const kept = { ...old, properties: { ...old.properties, PolicyDocument } };
      const scene = ROUTES['a later `cdkd rollback`']!(old, { Kept: kept }, from, to);
      expect(await writesOf(providerOf('AWS::IAM::Policy'), old, scene, from)).toEqual([]);
      const warned = vi.mocked(getLogger().warn).mock.calls.map(([line]) => String(line));
      expect(warned.filter((line) => line.includes('may still hold the document'))).toHaveLength(warnings);
    }
  );

  it.each(pairs.filter(([type, holder]) => type !== holder))(
    'of %s that %s of the same stack has written is left',
    async (type, holder) => {
      aws.answers = CC_ANSWERS;
      const inlinePolicyClaimed = (kind: 'role' | 'user' | 'group', principal: string, name: string): boolean =>
        isInlinePolicyClaimedByCompletedWriter(
          { selfLogicalId: 'Old', writers: new Map([['Kept', 'create']]), changes: new Map(), stateResources: { Kept: HOLDERS[holder]! } },
          kind,
          principal,
          name
        );
      const asked = { places: ['the same stack'] as const, context: { inlinePolicyClaimed } };
      expect(await lost(providerOf(type), HOLDERS[type]!, HOLDERS[holder]!, asked)).toEqual([]);
    }
  );
});

describe('an update that takes an inline policy off its principal', () => {
  const role = (policies: unknown[]): Bag => ({ RoleName: 'r', AssumeRolePolicyDocument: POLICY, Policies: policies });
  const policy = (name: string, document: unknown = POLICY): Bag => ({ PolicyName: name, Roles: ['r'], PolicyDocument: document });
  const OTHER = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sqs:*', Resource: '*' }] };
  const CASES: Record<string, { type: string; id: string; previous: (document: unknown) => Bag; desired: Bag }> = {
    'a role that drops it': {
      type: 'AWS::IAM::Role',
      id: 'r',
      previous: (document) => role([{ PolicyName: 'p', PolicyDocument: document }]),
      desired: role([]),
    },
    'a policy resource that is renamed': {
      type: 'AWS::IAM::Policy',
      id: 'p',
      previous: (document) => policy('p', document),
      desired: policy('q'),
    },
  };
  const sent = async (
    { type, id, previous, desired }: (typeof CASES)[string],
    [from, to]: readonly [string, string],
    replaying: boolean,
    kept: Records,
    document: unknown = POLICY
  ): Promise<string[]> => {
    aws.sent = [];
    aws.answers = { GetRolePolicyCommand: () => ({ PolicyDocument: encodeURIComponent(JSON.stringify(document)) }) };
    const now = (s: string): Records => ({ ...ROWS[s], ...(s === from && { Old: record(type, id, previous(document)) }) });
    // On a rollback the other stack has already moved on, and goes back to `kept`.
    const views = Object.fromEntries(
      STACKS.map((s) => [
        s,
        replaying
          ? deploying(now(s), { ...now(s), ...(s === to && kept) })
          : deploying({ ...now(s), ...(s === to && kept) }, now(s)),
      ])
    );
    const queue = new NestedCleanupQueue();
    for (const [name, view] of Object.entries(views)) queue.tree.views.set(name, view);
    const nested = { parentStackName: from, parentRegion: 'us-east-1' } as never;
    await withNestedCleanupQueue(queue, () =>
      withNestedStackContext(nested, () =>
        withStackRecords(replaying ? replayStackRecordsView(now(from)) : views[from], () =>
          updateLeavingSharedIds(registry.getProvider(type)).update('Old', id, type, desired, previous(document), {} as never)
        )
      )
    );
    return aws.sent
      .filter(({ input }) => input['PolicyName'] === 'p')
      .filter(({ name }) => !READ.test(name))
      .map(({ name, input }) => `${name} ${String(input['PolicyDocument'] ?? '')}`.trim());
  };
  const KEPT: Record<string, Records> = {
    'AWS::IAM::Policy': { Kept: record('AWS::IAM::Policy', 'p', policy('p')) },
    'AWS::IAM::Role': { Kept: record('AWS::IAM::Role', 'r', role([{ PolicyName: 'p', PolicyDocument: POLICY }])) },
  };
  const rows = Object.keys(CASES).flatMap((name) =>
    (['the parent', 'a child', 'a sibling'] as const).flatMap((place) =>
      Object.keys(KEPT).flatMap((holder) =>
        [false, true].map((replaying) => ({ name, place, holder, replaying }))
      )
    )
  );

  it.each(rows)('$name, declared by $holder in $place (rollback: $replaying)', async ({ name, place, holder, replaying }) => {
    const update = CASES[name]!;
    expect(await sent(update, PLACES[place], replaying, KEPT[holder]!)).toEqual([]);
    expect(await sent(update, PLACES[place], replaying, {})).toEqual(['DeleteRolePolicyCommand']);
  });

  it('a member that leaves the principals of a policy resource', async () => {
    const two = (document: unknown): Bag => ({ ...policy('p', document), Users: ['u'], Groups: ['g'] });
    const drop = { type: 'AWS::IAM::Policy', id: 'p', previous: two, desired: { ...policy('p'), Users: ['v'], Groups: ['h'] } };
    const removed = (writes: string[]): string[] => writes.filter((write) => write.startsWith('Delete')).sort();
    const kept = { Kept: record('AWS::IAM::Policy', 'p', two(POLICY)) };
    expect(removed(await sent(drop, PLACES['a child'], false, kept))).toEqual([]);
    expect(removed(await sent(drop, PLACES['a child'], false, {}))).toEqual(['DeleteGroupPolicyCommand', 'DeleteUserPolicyCommand']);
  });

  it.each([['with its lists', policy('p')], ['without its lists', {}], ['with null lists', { Roles: null }]] as const)('an older record with the id <policy>:<principal>, %s, still declares it', async (_name, bag) => {
    const kept = { Kept: record('AWS::IAM::Policy', 'p:r', bag) };
    expect(await sent(CASES['a role that drops it']!, PLACES['a child'], false, kept)).toEqual([]);
  });

  it.each(Object.keys(CASES))('%s: a kept policy with another document is warned about, never rewritten', async (name) => {
    expect(await sent(CASES[name]!, PLACES['a child'], true, KEPT['AWS::IAM::Policy']!, OTHER)).toEqual([]);
    expect(getLogger().warn).toHaveBeenCalledWith(expect.stringContaining('may still hold the document'));
  });
});

describe('an inline policy that another stack is writing now', () => {
  const POLICY_ROW = { PolicyName: 'p', Roles: ['r'], PolicyDocument: POLICY };
  const inline = (names: string[]): Bag => ({
    RoleName: 'r',
    Policies: names.map((PolicyName) => ({ PolicyName, PolicyDocument: POLICY })),
  });
  /** Whether the claim holds while the child writes `after` over `before`. */
  const claimedDuring = async (
    type: string,
    before: Bag | undefined,
    after: Bag | undefined,
    { id = type === 'AWS::IAM::Policy' ? 'p' : 'r', principal = 'r' } = {}
  ): Promise<{ claimed: boolean | undefined; warned: boolean }> => {
    const nested = { C: record(ROW, 'arn:cdkd:P~C') };
    const child = deployStackRecordsView(
      before ? { Busy: record(type, id, before) } : {},
      before ? { Busy: record(type, id, before) } : {},
      new Set(),
      () => true,
      () => [{ logicalId: 'Busy', resourceType: type, properties: () => after, settled: Promise.resolve(true) }]
    );
    const queue = new NestedCleanupQueue();
    const own = deploying(nested, nested);
    queue.tree.views.set('P', own);
    queue.tree.views.set('P~C', child);
    const records = await withNestedCleanupQueue(queue, () =>
      withNestedStackContext({ parentStackName: 'P', parentRegion: 'us-east-1' } as never, () =>
        withStackRecords(own, () => treeRecordsFor('AWS::IAM::Policy', 'sdk'))
      )
    );
    const removed = { logicalId: 'Old', resourceType: 'AWS::IAM::Policy', properties: POLICY_ROW };
    const across = claimedAcrossStacks(records, removed, undefined);
    const claimed = across?.claimed('role', principal, 'p');
    across?.warnOfOtherDocuments();
    return { claimed, warned: vi.mocked(getLogger().warn).mock.calls.length > 0 };
  };

  it.each([
    ['a role whose update keeps it', 'AWS::IAM::Role', inline(['p']), inline(['p']), true],
    ['a role whose update drops it', 'AWS::IAM::Role', inline(['p']), inline([]), false],
    ['a role whose new values are not known yet', 'AWS::IAM::Role', inline(['p']), undefined, true],
    ['a role being created', 'AWS::IAM::Role', undefined, inline(['p']), false],
    ['a policy being created', 'AWS::IAM::Policy', undefined, POLICY_ROW, true],
    ['a policy being renamed away', 'AWS::IAM::Policy', POLICY_ROW, { ...POLICY_ROW, PolicyName: 'q' }, false],
  ] as const)('%s', async (_name, type, before, after, claimed) => {
    expect(await claimedDuring(type, before, after)).toEqual({ claimed, warned: false });
  });

  it.each([
    ['a prefixed role', { RoleName: 'r' }, { RoleName: 'r' }, { id: 'S-r', principal: 'S-r' }],
    ['a redacted name with unknown new values', { RoleName: '***' }, undefined, {}],
  ] as const)('%s is found by its recorded id', async (_name, before, after, ids) => {
    const { Policies } = inline(['p']);
    const { claimed } = await claimedDuring('AWS::IAM::Role', { ...before, Policies }, after && { ...after, Policies }, ids);
    expect(claimed).toBe(true);
  });

  it.each([
    ['this deploy wrote it', { Statement: [] }, { Statement: ['new'] }, false],
    ['nothing changed there', { Statement: [] }, { Statement: [] }, true],
  ] as const)('warns about another document only when it may not be live: %s', async (_name, before, after, warned) => {
    const bag = (PolicyDocument: unknown): Bag => ({ ...POLICY_ROW, PolicyDocument });
    expect(await claimedDuring('AWS::IAM::Policy', bag(before), bag(after))).toEqual({ claimed: true, warned });
  });

  it.each(['update', 'delete'] as const)('is asked for again right before the removal of an %s', async (operation) => {
    aws.sent = [];
    aws.answers = {};
    let asked = 0;
    const context = { inlinePolicyClaimed: () => ++asked > 1 } as never;
    const provider = registry.getProvider('AWS::IAM::Policy');
    await (operation === 'update'
      ? provider.update('Old', 'p', 'AWS::IAM::Policy', { ...POLICY_ROW, Roles: ['s'] }, POLICY_ROW, context)
      : provider.delete('Old', 'p', 'AWS::IAM::Policy', POLICY_ROW, context));
    expect(asked).toBeGreaterThan(1);
    expect(aws.sent.map(({ name }) => name)).not.toContain('DeleteRolePolicyCommand');
  });
});

describe('a step of a Cloud Control delete that changes other resources', () => {
  const KEY = 'arn:aws:kms:us-east-1:123456789012:key/k-1';
  it.each(['the same stack', 'a child'] as const)('looks only at its own stack: a pipe in %s', async (place) => {
    const [from, to] = PLACES[place];
    aws.answers = {
      ...CC_ANSWERS,
      DescribePipeCommand: () => ({
        Name: 'pipe',
        CurrentState: 'RUNNING',
        KmsKeyIdentifier: KEY,
      }),
    };
    const key = record('AWS::KMS::Key', 'k-1', {}, 'cc-api');
    const pipe = { Pipe: record('AWS::Pipes::Pipe', 'pipe', { KmsKeyIdentifier: KEY }) };
    const scene = ROUTES['a deploy that removes it']!(key, pipe, from, to);
    await writesOf(new CloudControlProvider(), key, scene, from);
    const read = aws.sent.some(({ name }) => name === 'DescribePipeCommand');
    expect(read).toBe(place === 'the same stack');
    expect(aws.sent.map(({ name }) => name)).toContain('DeleteResourceCommand');
  });
});

describe('a stack that runs beside the one that deletes', () => {
  it('counts what it records after the question was first asked', async () => {
    const row = Object.values(DELETE_FIRST_ROWS).flat().find(({ name }) => name === 'a moved destination')!;
    const nestedRow = record(ROW, 'arn:cdkd:P~C');
    const child: Records = {};
    const queue = new NestedCleanupQueue();
    const own = deploying({ C: nestedRow, Old: record(row.type, row.physicalId, row.desired) }, { C: nestedRow, Old: record(row.type, row.physicalId, row.previous) });
    queue.tree.views.set('P', own);
    let survivors: string[] = [];
    const provider = {
      update: async () => {
        child['Taken'] = record(row.type, row.physicalId, row.previous);
        queue.tree.views.set('P~C', deploying(child, {}));
        survivors = [...getStackRecords()!.survivors()].map(([id]) => id);
      },
    } as unknown as ResourceProvider;
    await withNestedCleanupQueue(queue, () =>
      withNestedStackContext({ parentStackName: 'P', parentRegion: 'us-east-1', stateBackend: { getState: async () => null } } as never, () =>
        withStackRecords({ ...own, stackName: 'P' }, () =>
          updateLeavingSharedIds(provider).update('Old', row.physicalId, row.type, row.desired, row.previous)
        )
      )
    );
    expect(survivors).toContain('P~C/Taken');
  });
});

describe('a replacement inside update()', () => {
  /** EC2 sees the same rule before and after, so there is no old object. */
  const SAME_OBJECT = /^(a protocol respelled|the same rule with a redacted description)/;
  /** The removals `update()` sends from `from`, while `kept` in `to` outlives the old object. */
  const removals = async (
    row: DeleteFirstCase,
    kept: Records,
    [from, to]: readonly [string, string] = PLACES['the same stack']
  ): Promise<string[]> => {
    const { type, physicalId, desired, previous } = row;
    aws.sent = [];
    aws.answers = {
      ListResourceRecordSetsCommand: () => ({
        ResourceRecordSets: [
          { Name: 'a.example.com.', Type: 'A', TTL: 60, ResourceRecords: [{ Value: '192.0.2.1' }] },
        ],
      }),
    };
    const views = Object.fromEntries(
      STACKS.map((s) => [
        s,
        deploying(
          { ...ROWS[s], ...(s === from && { Old: record(type, physicalId, desired) }), ...(s === to && kept) },
          { ...ROWS[s], ...(s === from && { Old: record(type, physicalId, previous) }) }
        ),
      ])
    );
    const queue = new NestedCleanupQueue();
    for (const [name, view] of Object.entries(views)) queue.tree.views.set(name, view);
    const nested = { parentStackName: from, parentRegion: 'us-east-1' } as never;
    const failure = await withNestedCleanupQueue(queue, () =>
      withNestedStackContext(nested, () =>
        withStackRecords(views[from], () =>
          updateLeavingSharedIds(registry.getProvider(type)).update('Old', physicalId, type, desired, previous, {} as never)
        )
      )
    ).then(() => '', String);
    // The rows' ids are placeholders, which an update that keeps the rule parses at its end.
    if (!SAME_OBJECT.test(row.name)) expect(failure).toBe('');
    return aws.sent
      .filter(
        ({ name, input }) =>
          /^(Delete|Revoke|Unsubscribe)/.test(name) || JSON.stringify(input).includes('"Action":"DELETE"')
      )
      .map(({ name }) => name);
  };
  const cases = Object.values(DELETE_FIRST_ROWS).flat();

  it.each(cases)('$type: $name', async (row) => {
    const kept = record(row.type, row.physicalId, row.previous);
    // SNS refuses the re-created subscription while another record's old one is left.
    const places = row.type === 'AWS::SNS::Subscription' ? [PLACES['the same stack']] : Object.values(PLACES);
    for (const place of places) {
      expect(await removals(row, { Kept: kept }, place), place.join(' ')).toEqual([]);
    }
    expect(await removals(row, {})).toHaveLength(SAME_OBJECT.test(row.name) ? 0 : 1);
  });

  it('asks the other stacks for every type that deletes first, but a subscription, and for record groups', () => {
    const asked = [...REPLACED_IN_UPDATE_TYPES].filter((type) => type !== 'AWS::Route53::RecordSetGroup');
    expect(asked).toHaveLength(REPLACED_IN_UPDATE_TYPES.size - 1);
    expect([...asked, 'AWS::SNS::Subscription'].sort()).toEqual([...new Set(cases.map(({ type }) => type))].sort());
  });

  it('is sent by a deploy and by a rollback through that check', () => {
    const files = ['deploy-engine/update-in-place.ts', 'rollback-executor/replay-retry.ts'];
    for (const file of files) {
      const text = readFileSync(join(import.meta.dirname, '../../../src/deployment', file), 'utf8');
      expect(text).toMatch(/updateLeavingSharedIds\(\w+\)/);
      expect(text).not.toMatch(/[pP]rovider\.update\(/);
    }
  });

  it('that creates first is of a type whose old object no other record can name', () => {
    const types = Object.values(CREATE_FIRST_ROWS).map(({ type }) => type);
    expect(types.length).toBeGreaterThan(3);
    const shared = types.filter((type) => !/^(refuses|unique)$/.test(HELD_KEY_CREATES[type]?.verdict ?? ''));
    expect(shared).toEqual([]);
  });
});

describe('a rolled back rename of a record whose old name another stack took', () => {
  const TYPE = 'AWS::Route53::RecordSet';
  const txt = (name: string, value: string): Bag => ({
    HostedZoneId: 'Z1', Name: `${name}.example.com`, Type: 'TXT', TTL: '60', ResourceRecords: [`"${value}"`],
  });
  const row = (name: string, value: string): ResourceState => record(TYPE, `Z1|${name}.example.com|TXT`, txt(name, value));
  const provider = (): ResourceProvider => registry.getProvider(TYPE);

  type Step = 'rename' | 'create';
  /** A replacement is rolled back by a create of the old copy and a delete of the new one. */
  const recreate = async (now: ResourceState): Promise<void> => {
    await provider().create('Own', TYPE, txt('own', 'one'), { replayingState: true } as never);
    await leavingSharedIds(provider(), now).delete('Own', now.physicalId, TYPE, now.properties);
  };
  const story = async (
    by: 'update' | 'create',
    taken: string,
    order: readonly Step[],
    how: 'rename' | 'group' | undefined
  ): Promise<void> => {
    type Change = { Action: string; ResourceRecordSet: { Name: string; ResourceRecords: { Value: string }[] } };
    const zone = new Map<string, Change['ResourceRecordSet']>();
    const key = (name: string): string => name.replace(/\.$/, '');
    aws.answers = {
      ListResourceRecordSetsCommand: () => ({ ResourceRecordSets: [...zone.values()] }),
      ChangeResourceRecordSetsCommand: (input: Bag) => {
        const next = new Map(zone);
        for (const { Action, ResourceRecordSet: set } of (input['ChangeBatch'] as { Changes: Change[] }).Changes) {
          const live = next.has(key(set.Name));
          if (Action === 'CREATE' ? live : Action === 'DELETE' && !live) throw new Error(`${Action} refused: ${set.Name}`);
          if (Action === 'DELETE') next.delete(key(set.Name));
          else next.set(key(set.Name), { ...set, Name: `${key(set.Name)}.` });
        }
        zone.clear();
        for (const [name, set] of next) zone.set(name, set);
        return { ChangeInfo: { Id: 'C1', Status: 'INSYNC' } };
      },
    };
    for (const [name, value] of [['renamed', 'one'], ['own', taken]] as const) {
      zone.set(`${name}.example.com`, { Name: `${name}.example.com.`, Type: 'TXT', TTL: 60, ResourceRecords: [{ Value: `"${value}"` }] } as never);
    }
    const nested = { C: record(ROW, 'arn:cdkd:P~C') };
    const parentNow: Records = { ...nested, Own: row('renamed', 'one') };
    const GROUP = 'AWS::Route53::RecordSetGroup';
    const groupOf = (...members: Bag[]): Bag => ({
      HostedZoneId: 'Z1',
      RecordSets: members.map(({ HostedZoneId: _zone, ...member }) => member),
    });
    const keep = txt('keep', 'k');
    const child = {
      rename: { before: row('child', 'c'), now: row('own', taken) },
      group: {
        before: record(GROUP, 'Z1|Taken', groupOf(keep)),
        now: record(GROUP, 'Z1|Taken', groupOf(keep, txt('own', taken))),
      },
    };
    if (how === 'group') {
      zone.set('keep.example.com', { Name: 'keep.example.com.', Type: 'TXT', TTL: 60, ResourceRecords: [{ Value: '"k"' }] } as never);
    }
    const before = how === undefined ? undefined : child[how].before;
    const childNow: Records = { Taken: how === undefined ? row('own', taken) : child[how].now };
    const queue = new NestedCleanupQueue();
    queue.tree.views.set('P', deploying(parentNow, { ...nested, Own: row('own', 'one') }));
    queue.tree.views.set('P~C', deploying(childNow, before ? { Taken: before } : {}));
    const undo = {
      rename: () =>
        withNestedStackContext({ parentStackName: 'P', parentRegion: 'us-east-1' } as never, () =>
          withStackRecords(replayStackRecordsView(parentNow), () =>
            by === 'create'
              ? recreate(parentNow['Own']!)
              : updateLeavingSharedIds(provider()).update(
              'Own', parentNow['Own']!.physicalId, TYPE, txt('own', 'one'), txt('renamed', 'one'), { replayingState: true } as never
            )
          )
        ),
      create: async () => {
        await withNestedStackContext({ parentStackName: 'P~C', parentRegion: 'us-east-1' } as never, () =>
          withStackRecords(replayStackRecordsView(childNow), async () => {
            const { physicalId, resourceType, properties } = childNow['Taken']!;
            const acting = registry.getProvider(resourceType);
            if (before === undefined) {
              await leavingSharedIds(acting, childNow['Taken']!).delete('Taken', physicalId, resourceType, properties);
              return;
            }
            await updateLeavingSharedIds(acting).update(
              'Taken', physicalId, resourceType, before.properties, properties, { replayingState: true } as never
            );
          })
        );
        if (before) childNow['Taken'] = before;
        else delete childNow['Taken'];
      },
    };
    await withNestedCleanupQueue(queue, async () => {
      for (const step of order) await undo[step]();
    });
    expect([...zone].map(([name, set]) => [name, set.ResourceRecords[0]!.Value])).toEqual(
      expect.arrayContaining([['own.example.com', '"one"']])
    );
    const others = how === undefined ? [] : [how === 'group' ? 'keep.example.com' : 'child.example.com'];
    expect([...zone.keys()].sort()).toEqual([...others, 'own.example.com'].sort());
  };

  it.each<[string, string, readonly Step[], 'rename' | 'group' | undefined]>([
    ['the rename first', 'one', ['rename', 'create'], undefined],
    ['the create first', 'one', ['create', 'rename'], undefined],
    ['the rename first, another value', 'two', ['rename', 'create'], undefined],
    ['the create first, another value', 'two', ['create', 'rename'], undefined],
    ['the rename first, taken by a rename', 'two', ['rename', 'create'], 'rename'],
    ['the other rename first', 'two', ['create', 'rename'], 'rename'],
    ['the rename first, taken by a group', 'two', ['rename', 'create'], 'group'],
    ['the group first', 'two', ['create', 'rename'], 'group'],
  ])('%s', async (_name, taken, order, how) => {
    for (const by of ['update', 'create'] as const) await story(by, taken, order, how);
  });


  it.each([
    ['created with Retain, in the same deploy', { deletionPolicy: 'Retain' }, false, false],
    ['created with Retain, read from its saved state', { deletionPolicy: 'Retain' }, false, true],
    ['renamed under UpdateReplacePolicy: Retain', { updateReplacePolicy: 'Retain' }, true, false],
  ] as const)('never writes over a record that stays after the rollback: %s', async (_name, policy, renamed, saved) => {
    aws.sent = [];
    aws.answers = { ChangeResourceRecordSetsCommand: () => ({ ChangeInfo: { Id: 'C1', Status: 'INSYNC' } }) };
    const nested = { C: record(ROW, 'arn:cdkd:P~C') };
    const now: Records = { ...nested, Own: row('renamed', 'one') };
    const childNow: Records = { Taken: { ...row('own', 'two'), ...policy } };
    const childBefore: Records = renamed ? { Taken: { ...row('child', 'two'), ...policy } } : {};
    const context = {
      parentStackName: 'P',
      parentRegion: 'us-east-1',
      stateBackend: { getState: async (stack: string) => ({ state: { resources: stack === 'P' ? now : childNow } }) },
    } as never;
    const undo = (): Promise<unknown> =>
      withNestedStackContext(context, () =>
        withStackRecords(replayStackRecordsView(now), () =>
          provider().create('Own', TYPE, txt('own', 'one'), { replayingState: true } as never)
        )
      );
    const queue = new NestedCleanupQueue();
    queue.tree.views.set('P', deploying(now, { ...nested, Own: row('own', 'one') }));
    queue.tree.views.set('P~C', deploying(childNow, childBefore));
    await (saved ? undo() : withNestedCleanupQueue(queue, undo));
    const batch = aws.sent.find(({ name }) => name === 'ChangeResourceRecordSetsCommand')!.input['ChangeBatch'] as { Changes: { Action: string }[] };
    expect(batch.Changes.map(({ Action }) => Action)).toEqual(['CREATE']);
  });

  it.each(['a nested tree', 'no tree'])('never writes over an equal record that nothing in the deploy left (%s)', async (scope) => {
    aws.sent = [];
    aws.answers = {
      ListResourceRecordSetsCommand: () => ({
        ResourceRecordSets: ['own', 'renamed'].map((name) => ({
          Name: `${name}.example.com.`, Type: 'TXT', TTL: 60, ResourceRecords: [{ Value: '"one"' }],
        })),
      }),
      ChangeResourceRecordSetsCommand: () => ({ ChangeInfo: { Id: 'C1', Status: 'INSYNC' } }),
    };
    const now: Records = { Own: row('renamed', 'one') };
    const queue = new NestedCleanupQueue();
    queue.tree.views.set('P', deploying(now, { Own: row('own', 'one') }));
    queue.tree.views.set('P~C', deploying({}, {}));
    const undo = (): Promise<unknown> =>
      withStackRecords(replayStackRecordsView(now), () =>
        updateLeavingSharedIds(provider()).update(
          'Own', now['Own']!.physicalId, TYPE, txt('own', 'one'), txt('renamed', 'one'), { replayingState: true } as never
        )
      );
    await (scope === 'no tree'
      ? undo()
      : withNestedCleanupQueue(queue, () =>
          withNestedStackContext({ parentStackName: 'P', parentRegion: 'us-east-1' } as never, undo)
        ));
    const batch = aws.sent.find(({ name }) => name === 'ChangeResourceRecordSetsCommand')!.input['ChangeBatch'] as { Changes: { Action: string }[] };
    expect(batch.Changes.map(({ Action }) => Action)).toEqual(['DELETE', 'CREATE']);
  });
});

describe('an update of a record group', () => {
  const GROUP = 'AWS::Route53::RecordSetGroup';
  const member = (name: string, ttl = '60'): Bag => ({ Name: `${name}.example.com`, Type: 'TXT', TTL: ttl, ResourceRecords: ['"one"'] });
  const live = (name: string): Bag => ({ Name: `${name}.example.com.`, Type: 'TXT', TTL: 60, ResourceRecords: [{ Value: '"one"' }] });
  const byId = { HostedZoneId: 'Z1' };
  /** The names deleted by the parent's update, and the saved states it read. */
  const update = async (desired: Bag[], kept: Records): Promise<{ deleted: string[]; read: string[] }> => {
    aws.sent = [];
    aws.answers = {
      ListResourceRecordSetsCommand: () => ({ ResourceRecordSets: ['keep', 'own'].map(live) }),
      ListHostedZonesByNameCommand: () => {
        throw new Error('the zone is known by its id');
      },
      ChangeResourceRecordSetsCommand: () => ({ ChangeInfo: { Id: 'C1', Status: 'INSYNC' } }),
    };
    const read: string[] = [];
    const previous = { ...byId, RecordSets: [member('keep'), member('own')] };
    const rows = { C: record(ROW, 'arn:cdkd:P~C'), Group: record(GROUP, 'Z1|Group', previous) };
    const own = deploying(rows, rows);
    const queue = new NestedCleanupQueue();
    queue.tree.views.set('P', own);
    const getState = async (stack: string): Promise<unknown> => {
      read.push(stack);
      return { state: { resources: Object.fromEntries(Object.entries(kept)) } };
    };
    await withNestedCleanupQueue(queue, () =>
      withNestedStackContext({ parentStackName: 'P', parentRegion: 'us-east-1', stateBackend: { getState } } as never, () =>
        withStackRecords(own, () =>
          updateLeavingSharedIds(registry.getProvider(GROUP)).update(
            'Group', 'Z1|Group', GROUP, { ...byId, RecordSets: desired }, previous, {} as never
          )
        )
      )
    );
    const changes = aws.sent
      .filter(({ name }) => name === 'ChangeResourceRecordSetsCommand')
      .flatMap(({ input }) => (input['ChangeBatch'] as { Changes: { Action: string; ResourceRecordSet: { Name: string } }[] }).Changes);
    return { deleted: changes.filter(({ Action }) => Action === 'DELETE').map(({ ResourceRecordSet: { Name } }) => Name.replace(/\.$/, '')), read };
  };
  const HELD: Record<string, Records> = {
    'a record': { Kept: record('AWS::Route53::RecordSet', 'Z1|own.example.com|TXT', { ...byId, ...member('own') }) },
    'a group that knows its zone by name': {
      Kept: record(GROUP, 'Z1|Kept', { HostedZoneName: 'example.com.', RecordSets: [member('own')] }),
    },
  };

  it.each(Object.keys(HELD))('leaves a dropped member that %s of another stack names', async (holder) => {
    expect((await update([member('keep')], HELD[holder]!)).deleted).toEqual([]);
  });

  it('deletes a dropped member nobody names, and reads no other stack when none is dropped', async () => {
    expect(await update([member('keep')], {})).toEqual({ deleted: ['own.example.com'], read: ['P~C'] });
    expect(await update([member('keep'), member('own', '300')], {})).toEqual({ deleted: [], read: [] });
  });
});
