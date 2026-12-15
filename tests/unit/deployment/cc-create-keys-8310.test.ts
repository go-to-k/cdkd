import { readFileSync } from 'node:fs';
import { UNREVIEWED_HELD_KEY_TYPES } from '../../../src/provisioning/unreviewed-safety.generated.js';
import { describe, expect, it, vi } from 'vite-plus/test';
import { declaredCreateKey } from '../../../src/provisioning/cloud-control/create-held-key.js';
import { CcCreateKeys } from '../../../src/deployment/cc-create-keys.js';
import { isNameCollisionErrorFrom } from '../../../src/deployment/retryable-errors.js';
import {
  replayFailedOperations,
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  deployStackRecordsView,
  getStackRecords,
  replayStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import { refuseHeldCreateKey } from '../../../src/provisioning/cloud-control/create-held-key.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const type = 'AWS::Logs::LogGroup';
function row(physicalId: string, resourceType = type): ResourceState {
  return { resourceType, physicalId, properties: { RetentionInDays: 1 }, attributes: {} };
}
const api = 'a'.repeat(26);
const account = '1'.repeat(12);
const apiArn = `arn:aws:appsync:us-east-1:${account}:apis/${api}`;

describe('CC create holders (#8310)', () => {
  it.each([false, true])('an unreadable orphan list or row never leaves a usable partial index (row=%s)', (badRow) => {
    const state = { orphans: (badRow ? [null] : {}) as never };
    const keys = new CcCreateKeys({}, undefined, { state });
    for (const id of ['A', 'B']) {
      expect(() => keys.holder(type, 'name', id)).toThrow('unreadable orphan records');
    }
  });

  // Explicit forms for the SDK intersection. A newly routed type needs a
  // decision about the SDK's saved address before this list can grow.
  const sameAddress: [string, string, string][] = [
    ['AWS::ApiGateway::RestApi', 'RestApiId', '8m8v2biz9e'],
    ['AWS::ApiGatewayV2::Api', 'ApiId', 'aaabbcc55e'],
    ['AWS::AutoScaling::AutoScalingGroup', 'AutoScalingGroupName', 'workers'],
    ['AWS::BedrockAgentCore::Runtime', 'AgentRuntimeId', 'testAgent-abc1234567'],
    ['AWS::CloudWatch::Alarm', 'AlarmName', 'queue-alarm'],
    ['AWS::Cognito::UserPool', 'UserPoolId', 'us-east-1_abcdef'],
    ['AWS::Connect::Instance', 'Arn', `arn:aws:connect:us-east-1:${account}:instance/abc`],
    ['AWS::DynamoDB::GlobalTable', 'TableName', 'global'],
    ['AWS::DynamoDB::Table', 'TableName', 'table'],
    ['AWS::EC2::Instance', 'InstanceId', 'i-abc'],
    ['AWS::EC2::SecurityGroup', 'Id', 'sg-abc'],
    ['AWS::EC2::Subnet', 'SubnetId', 'subnet-abc'],
    ['AWS::EC2::SubnetNetworkAclAssociation', 'AssociationId', 'aclassoc-abc'],
    ['AWS::EC2::SubnetRouteTableAssociation', 'Id', 'rtbassoc-abc'],
    ['AWS::EC2::VPC', 'VpcId', 'vpc-abc'],
    ['AWS::ECR::Repository', 'RepositoryName', 'repo'],
    ['AWS::ECS::TaskDefinition', 'TaskDefinitionArn', `arn:aws:ecs:us-east-1:${account}:task-definition/worker:1`],
    ['AWS::EFS::FileSystem', 'FileSystemId', 'fs-abc'],
    ['AWS::ElasticLoadBalancingV2::Listener', 'ListenerArn', `arn:aws:elasticloadbalancing:us-east-1:${account}:listener/app/load/l1/l2`],
    ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'LoadBalancerArn', `arn:aws:elasticloadbalancing:us-east-1:${account}:loadbalancer/app/load/l1`],
    ['AWS::ElasticLoadBalancingV2::TargetGroup', 'TargetGroupArn', `arn:aws:elasticloadbalancing:us-east-1:${account}:targetgroup/target/t1`],
    ['AWS::Events::Rule', 'Arn', `arn:aws:events:us-east-1:${account}:rule/schedule`],
    ['AWS::Kinesis::Stream', 'Name', 'stream'],
    ['AWS::Kinesis::StreamConsumer', 'ConsumerARN', `arn:aws:kinesis:us-east-1:${account}:stream/stream/consumer/consumer:42`],
    ['AWS::Lambda::WebFunctionRevision', 'RevisionArn', `arn:aws:lambda:us-east-1:${account}:function:fn:1`],
    ['AWS::Lightsail::Alarm', 'AlarmName', 'alarm'],
    ['AWS::Logs::DeliveryDestination', 'Name', 'dest'],
    ['AWS::Logs::DeliverySource', 'Name', 'source'],
    ['AWS::Logs::LogGroup', 'LogGroupName', '/aws/lambda/fn'],
    ['AWS::S3::Bucket', 'BucketName', 'first-bucket'],
    ['AWS::S3::BucketPolicy', 'Bucket', 'policy-bucket'],
    ['AWS::S3Express::DirectoryBucket', 'BucketName', 'dir--use1-az1--x-s3'],
    ['AWS::S3Tables::TableBucket', 'TableBucketARN', `arn:aws:s3tables:us-east-1:${account}:bucket/tables`],
    ['AWS::SNS::Subscription', 'Arn', `arn:aws:sns:us-east-1:${account}:topic:uuid`],
    ['AWS::SNS::Topic', 'TopicArn', `arn:aws:sns:us-east-1:${account}:topic`],
    ['AWS::SSM::Parameter', 'Name', '/test/value'],
    ['AWS::SecretsManager::Secret', 'Id', `arn:aws:secretsmanager:us-east-1:${account}:secret:test-abcdef`],
  ];
  type SdkCase = [string, string, Record<string, unknown>, Record<string, unknown>, string];
  const sdkCases: SdkCase[] = [
    ...sameAddress.filter(([kind]) => UNREVIEWED_HELD_KEY_TYPES.has(kind))
      .map(([kind, field, sdkId]): SdkCase => [
        kind, sdkId, {}, {}, declaredCreateKey(kind, { [field]: sdkId }) ?? 'missing CC address',
      ]),
    ['AWS::IAM::InstanceProfile', 'Profile', {}, {}, 'profile'],
    ['AWS::IAM::ManagedPolicy', 'arn:aws:iam::' + account + ':policy/Policy', {}, {}, 'arn:aws:iam::' + account + ':policy/policy'],
    ['AWS::ApiGateway::Account', 'imported', {}, {}, 'ApiGatewayAccount'],
    ['AWS::EC2::SecurityGroupIngress', 'sg-a|tcp|80|80', {}, { Id: 'sgr-12345678' }, 'sgr-12345678'],
    ['AWS::Lambda::Function', 'function-arn', {}, { FunctionName: 'fn' }, 'fn'],
    ['AWS::Events::EventBus', 'bus-arn', {}, { Name: 'bus' }, 'bus'],
    ['AWS::ElastiCache::CacheCluster', 'Cluster', {}, {}, 'cluster'],
    ['AWS::RDS::DBInstance', 'Instance', {}, {}, 'instance'],
    ['AWS::Neptune::DBCluster', 'Cluster', {}, {}, 'cluster'],
    ['AWS::Neptune::DBInstance', 'Instance', {}, {}, 'instance'],
    ['AWS::IAM::Group', 'Operator', {}, {}, 'OPERATOR'],
    ['AWS::IAM::User', 'User', {}, {}, 'USER'],
    ['AWS::EC2::EIP', '192.0.2.1|eipalloc-abc', {}, {}, '192.0.2.1|eipalloc-abc'],
    ['AWS::ApiGateway::Method', 'api|resource|GET', {}, {}, 'api|resource|GET'],
    ['AWS::RDS::DBCluster', 'Prod', {}, {}, 'prod'],
    ['AWS::IAM::Role', 'Operator', {}, {}, 'OPERATOR'],
    ['AWS::ApiGateway::Stage', 'prod', { RestApiId: 'api' }, {}, 'api|prod'],
    ['AWS::ApiGateway::Deployment', 'd', { RestApiId: 'api' }, {}, 'd|api'],
    ['AWS::AppSync::GraphQLApi', api, {}, {}, apiArn],
    ['AWS::CloudTrail::Trail', `arn:aws:cloudtrail:us-east-1:${account}:trail/my-trail`, {}, {}, 'my-trail'],
    ['AWS::KMS::Key', `arn:aws:kms:us-east-1:${account}:key/mrk-abcd`, {}, {}, 'mrk-abcd'],
    ['AWS::ServiceDiscovery::Service', `arn:aws:servicediscovery:us-east-1:${account}:service/srv-xyz`, {}, {}, 'srv-xyz'],
    ['AWS::CodeBuild::Project', `arn:aws:codebuild:us-east-1:${account}:project/a-project`, {}, {}, 'a-project'],
    ['AWS::Route53::HostedZone', '/hostedzone/ZABC', {}, {}, 'ZABC'],
    ['AWS::Budgets::Budget', 'monthly', {}, {}, `arn:aws:budgets::${account}:budget/monthly`],
    ['AWS::CodeCommit::Repository', 'my-repo', {}, { RepositoryId: 'uuid' }, 'uuid'],
    ['AWS::EC2::VPCGatewayAttachment', 'igw-abc|vpc-x', {}, {}, 'IGW|vpc-x'],
    ['AWS::EMR::InstanceFleetConfig', 'if-1', { ClusterId: 'j' }, {}, 'j|if-1'],
    ['AWS::EMR::InstanceGroupConfig', 'ig-1', { JobFlowId: 'j' }, {}, 'ig-1|j'],
    ['AWS::Lambda::Permission', 'statement', { FunctionName: 'fn' }, {}, 'fn|statement'],
    ['AWS::Lambda::Permission', 's', { FunctionName: `arn:aws:lambda:us-east-1:${account}:function:fn:v1` }, {}, 'fn:v1|s'],
    ['AWS::Lambda::Permission', 's', { FunctionName: 'fn' }, {}, `${account}:function:fn|s`],
    ['AWS::S3Tables::Table', 'bucket|ns|name', {}, { TableARN: 'table-arn' }, 'table-arn'],
    ['AWS::Route53::RecordSet', 'z|n|A', { HostedZoneId: 'z', Name: 'n', Type: 'A', SetIdentifier: 'a' }, {}, 'n|z|A|a'],
    ['AWS::Route53::RecordSet', 'Z|www.example.|A', { HostedZoneName: 'example.', Name: 'WWW.example', Type: 'A', SetIdentifier: 'Blue' }, {}, 'www.example.|Z|A|Blue'],
    ['AWS::Route53::RecordSet', 'Z|a|b.|A', { HostedZoneName: 'b.', Name: 'a|b', Type: 'A' }, {}, 'a\\174b.|/hostedzone/Z|A|'],
  ];
  it('covers every remaining held-key candidate with a registered SDK provider', () => {
    const { tier1 } = JSON.parse(readFileSync(new URL('../../../docs/_generated/provider-coverage.json', import.meta.url), 'utf8')) as { tier1: string[] };
    const sdk = tier1.filter(t => UNREVIEWED_HELD_KEY_TYPES.has(t));
    expect(sdk.filter(t => !sdkCases.some(([kind]) => kind === t))).toEqual([]);
  });

  it.each(sdkCases.filter(([t]) => UNREVIEWED_HELD_KEY_TYPES.has(t)))('indexes %s under its CC address', (resourceType, physicalId, properties, attributes, cc) => {
    const record = { resourceType, physicalId, properties, attributes, provisionedBy: 'sdk' as const };
    const keys = new CcCreateKeys({ Original: record });
    expect(keys.holder(resourceType, cc, 'New')).toBe('Original');
    expect(keys.holder(resourceType, physicalId, 'New')).toBe('Original');
    if (resourceType === 'AWS::ApiGateway::Account') {
      expect(keys.holder(resourceType, 'any', 'New')).toBe('Original');
    } else expect(keys.holder(resourceType, cc + '2', 'New')).toBeUndefined();
  });

  it('keeps function qualifiers and weighted set identifiers distinct and rejects false zone anchors', () => {
    const rr = 'AWS::Route53::RecordSet';
    const perm = 'AWS::Lambda::Permission';
    const records = {
      Weighted: { ...row('Z|a|b.|A', rr), properties: { Name: 'a|b', Type: 'A', SetIdentifier: 'Blue' } },
      Legacy: { ...row('Z|x|y|A', rr), properties: { Name: 'Z|x|y|A', Type: 'A' } },
      OtherType: { ...row('Z|target|AAAA', rr), properties: { Name: 'target', Type: 'A' } },
      Permission: { ...row('s', perm), properties: { FunctionName: 'fn:alias' } },
    };
    const keys = new CcCreateKeys(records);
    expect(keys.holder(rr, 'a|b|Z|A|Blue', 'New')).toBe('Weighted');
    expect(keys.holder(rr, 'a|b|Z|A|blue', 'New')).toBeUndefined();
    expect(keys.holder(rr, 'Z|x|y|A|Z|A|', 'New')).toBeUndefined();
    expect(keys.holder(rr, 'target|Z|A|', 'New')).toBeUndefined();
    expect(keys.holder(perm, `arn:aws:lambda:us-east-1:${account}:function:fn:other|s`, 'New')).toBeUndefined();
    expect(keys.holder(perm, 'fn|s', 'New')).toBeUndefined();
  });

  it('matches escaped ASCII except a literal dot or backslash inside a label', () => {
    const rr = 'AWS::Route53::RecordSet';
    for (let code = 33; code <= 126; code++) {
      const escaped = 'a\\' + code.toString(8).padStart(3, '0') + 'b.example.|Z1|A|';
      const literal = 'a' + String.fromCharCode(code) + 'b.example.|Z1|A|';
      const keys = new CcCreateKeys({ Held: row(escaped, rr) });
      const distinct = code === 46 || code === 92;
      expect(keys.holder(rr, literal, 'New'), escaped).toBe(distinct ? undefined : 'Held');
    }
  });

  it('checks all interpretations before reserving an ambiguous record and on resume', () => {
    const rr = 'AWS::Route53::RecordSet';
    const raw = 'a|Z1|A|b.example.|Z2|A|';
    const first = 'a.|Z1|A|b.example.|Z2|A|';
    const second = 'a\\174z1\\174a\\174b.example.|Z2|A|';
    const keys = new CcCreateKeys({ Held: row(second, rr) });
    expect(keys.holder(rr, raw, 'New')).toBe('Held');
    expect(keys.holder(rr, first, 'Other')).toBeUndefined();
    const pending = new CcCreateKeys({}, undefined, {
      resumes: new Map([['Pending', { resourceType: rr, identifier: raw }]]),
    });
    expect(pending.holder(rr, second, 'New')).toBe('Pending');
    const overlapping = new CcCreateKeys({}, undefined, {
      resumes: new Map([
        ['Earlier', { resourceType: rr, identifier: raw }],
        ['Later', { resourceType: rr, identifier: second }],
      ]),
    });
    for (const id of ['Earlier', 'Later']) expect(overlapping.holder(rr, second, id)).toBeDefined();
    const fromState = new CcCreateKeys({ Held: row(raw, rr) });
    expect(fromState.holder(rr, second, 'New')).toBe('Held');
    expect(fromState.holder(rr, first, 'New')).toBe('Held');
  });

  it('folds a pending reservation too, but distinguishes API scopes, types and stack views', () => {
    const iam = 'AWS::IAM::User';
    const stage = 'AWS::ApiGateway::Stage';
    const keys = new CcCreateKeys({
      Stage: { ...row('prod', stage), properties: { RestApiId: 'one' } },
      User: { ...row('rewritten', iam), properties: { UserName: 'name' } },
    });
    expect(keys.holder(iam, 'name', 'A')).toBeUndefined();
    expect(keys.holder(iam, 'NAME', 'B')).toBe('A');
    expect(keys.holder(stage, 'two|prod', 'B')).toBeUndefined();
    expect(keys.holder(type, 'name', 'B')).toBeUndefined();
    expect(new CcCreateKeys({}).holder(iam, 'NAME', 'B')).toBeUndefined();
  });

  it('builds lazily after an SDK write, preserving the pre-deploy record', () => {
    const before = { Own: row('old') };
    const records = { ...before };
    const keys = deployStackRecordsView(records, before, new Set()).ccCreateKeys!;
    records.Own = row('new');
    expect(keys.holder(type, 'old', 'Sibling')).toBe('Own');
    expect(keys.holder(type, 'new', 'Sibling')).toBe('Own');
    expect(keys.holder(type, 'old', 'Own', true)).toMatch(/prior copy/);
    expect(keys.holder(type, 'new', 'Own', true)).toBeUndefined();
    expect(keys.holder(type, 'new', 'Own')).toBe('Own');
  });

  it('only a sole active holder licenses delete-first, and a pre-delete check reserves the key', () => {
    const records = { Own: row('held'), Sibling: row('held') };
    for (const both of [records, { Sibling: records.Sibling, Own: records.Own }]) {
      const view = deployStackRecordsView(both, both, new Set());
      expect(view.ccCreateKeys!.holder(type, 'held', 'Own', true)).toBe('Sibling');
      const failure = vi.fn(() => withStackRecords(view, () => refuseHeldCreateKey('Own', type, 'held', 'before')));
      expect(failure).toThrow('Sibling holds');
      expect(isNameCollisionErrorFrom(failure.mock.results[0]!.value, 'Own')).toBe(false);
    }
    const active = { Own: row('held') };
    const keys = new CcCreateKeys(active);
    expect(keys.holder(type, 'held', 'Own', true)).toBeUndefined();
    expect(keys.holder(type, 'held', 'Own')).toBe('Own');
    expect(keys.holder(type, 'fresh', 'Own', true)).toBeUndefined();
    expect(keys.holder(type, 'fresh', 'Sibling')).toBe('Own');
  });

  it('does not free an orphan or a different superseded copy when the caller confirms its own gone', () => {
    const old = { logicalId: 'Own', state: row('held'), supersededAt: 1, heldForConsumers: true as const };
    const state = {
      supersededResources: [old, { ...old, state: row('other') }],
      orphans: [{ logicalId: 'Own', state: row('orphan'), orphanedAt: 1 }],
    };
    const keys = new CcCreateKeys({}, new Set(['Own']), { state });
    expect(keys.holder(type, 'held', 'Own', true)).toMatch(/superseded/);
    expect(keys.holder(type, 'orphan', 'Own', true)).toMatch(/orphan/);
    keys.confirmGone('Own', row('held'));
    expect(keys.holder(type, 'held', 'Own')).toBeUndefined();
    expect(keys.holder(type, 'other', 'Own')).toMatch(/superseded/);
    expect(keys.holder(type, 'orphan', 'Own')).toMatch(/orphan/);
  });

  it('retains replay orphans even if the first CC create follows removal from the live bag', () => {
    const records: Record<string, ResourceState> = {
      Flag: row('flag'), Policy: { ...row('policy'), deletionPolicy: 'Retain' }, Removed: row('gone'),
    };
    const keys = replayStackRecordsView(records, new Set(['Flag'])).ccCreateKeys!;
    for (const id of Object.keys(records)) delete records[id];
    expect(keys.holder(type, 'flag', 'New')).toMatch(/Flag/);
    expect(keys.holder(type, 'policy', 'Policy')).toMatch(/retained/);
    expect(keys.holder(type, 'gone', 'New')).toBeUndefined();
  });

  it('an absent row frees only the exact copy whose delete was confirmed', () => {
    const records: Record<string, ResourceState> = { Own: row('first') };
    const view = replayStackRecordsView(records);
    const keys = view.ccCreateKeys!;
    expect(keys.holder(type, 'first', 'Own', true)).toBeUndefined();
    expect(view.recordMovedId!('Own', 'next', {})).toBe(true);
    expect(keys.holder(type, 'next', 'Sibling')).toBe('Own');
    const removed = records['Own']!;
    delete records['Own'];
    expect(keys.holder(type, 'next', 'Own')).toMatch(/prior copy/);
    keys.confirmDeleted('Own', removed);
    expect(keys.holder(type, 'next', 'Own')).toBeUndefined();
    expect(keys.holder(type, 'first', 'Own')).toMatch(/prior copy/);
  });

  it('protects a pending resume from siblings and a journaled remnant from all creates', () => {
    const keys = new CcCreateKeys({}, undefined, {
      resumes: new Map([['Own', { resourceType: type, identifier: 'pending' }]]),
      failedOps: [{ logicalId: 'Own', resourceType: type, physicalId: 'old', physicalIdRecoveredFromError: true }],
    });
    expect(keys.holder(type, 'pending', 'Other')).toBe('Own');
    expect(keys.holder(type, 'pending', 'Own')).toBeUndefined();
    expect(keys.holder(type, 'old', 'Own')).toMatch(/journaled/);
  });
});

describe('replay writes update a previously built index (#8310)', () => {
  it.each(['reverse', 'failed replacement', 'readopt', 'revert', 'failed update'] as const)('%s', async (kind) => {
    let keys: CcCreateKeys | undefined;
    const observe = () => {
      keys = getStackRecords()!.ccCreateKeys!;
      keys.holder(type, 'prime', 'Other');
    };
    const provider = {
      create: vi.fn(async () => { observe(); return { physicalId: 'created', attributes: {} }; }),
      update: vi.fn(async () => { observe(); return { physicalId: 'restored', attributes: {}, wasReplaced: true }; }),
      delete: vi.fn(async () => { observe(); }),
    };
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
      captureObservedState: false,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
      ccCreateHistory: { state: { orphans: [{ logicalId: 'Held', state: row('orphan'), orphanedAt: 1 }] } },
    };
    const old = row('previous');
    const failed = kind.startsWith('failed');
    const update = kind === 'revert' || kind === 'failed update';
    const current = { ...row(failed ? 'previous' : 'current'), properties: { RetentionInDays: 7 } };
    const records = { Own: current };
    const op = {
      logicalId: 'Own', resourceType: type, changeType: 'UPDATE' as const, physicalId: current.physicalId,
      previousState: old, provisionedBy: 'sdk' as const,
    };
    const result = await withStackScope({ stackName: 'S', stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      failed
        ? replayFailedOperations([{ ...op, attemptedProperties: current.properties, oldDeletedBeforeCreate: !update }], records, 'S', ctx)
        : replayRollback([{ ...op, ...(update && { wasReplaced: false }), oldResourceRetained: kind === 'readopt' }], records, 'S', ctx)
    );
    expect(result.failures).toBe(0);
    expect(keys!.holder(type, 'orphan', 'Other')).toMatch(/orphan/);
    const expected = kind === 'readopt' ? 'previous' : update ? 'restored' : 'created';
    expect(records.Own.physicalId).toBe(expected);
    expect(keys!.holder(type, expected, 'Other')).toBe('Own');
  });
});

describe('CC reverse replacement (#8310)', () => {
  it.each(['own', 'sibling', 'collision'] as const)('checks the key before deleting an %s resource', async (kind) => {
    const id = 'database';
    const db = 'AWS::RDS::DBInstance';
    const previousState = { ...row(kind === 'collision' ? 'Database' : id, db), properties: { DBInstanceIdentifier: id, Engine: 'mysql' } };
    const current = {
      ...row(id, db),
      deletionPolicy: 'Retain' as const,
      updateReplacePolicy: 'Delete' as const,
      properties: { DBInstanceIdentifier: id, Engine: 'postgres' },
    };
    const records = { Own: current, ...(kind === 'sibling' && { Sibling: current }) };
    const provider = {
      refuseCreate: vi.fn(() => refuseHeldCreateKey('Own', db, id, 'beforeDelete')),
      create: vi.fn(async () => {
        refuseHeldCreateKey('Own', db, id, 'before');
        return { physicalId: id, attributes: {} };
      }),
      delete: vi.fn(async () => undefined),
    };
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
      captureObservedState: false,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) } as never,
    };
    const result = await replayRollback([{
      logicalId: 'Own', resourceType: db, changeType: 'UPDATE', physicalId: id,
      previousState, properties: current.properties, provisionedBy: 'cc-api', oldResourceRetained: false,
      oldDeletedBeforeCreate: kind !== 'collision',
    }], records, 'S', ctx);
    expect(provider.refuseCreate).toHaveBeenCalledOnce();
    expect(provider.delete).toHaveBeenCalledTimes(kind === 'sibling' ? 0 : 1);
    expect(provider.create).toHaveBeenCalledTimes(kind === 'sibling' ? 0 : kind === 'collision' ? 2 : 1);
    expect(result.failures).toBe(kind === 'sibling' ? 1 : 0);
  });
});

describe('replacement history (#8310)', () => {
  const old = { ...row('old'), updateReplacePolicy: 'Retain' as const };
  const op = {
    logicalId: 'Own', resourceType: type, physicalId: 'new', changeType: 'UPDATE' as const,
    previousState: old, provisionedBy: 'sdk' as const,
  };
  const segment = { timestamp: 1, initialDeploy: false, reason: 'auto-rollback-clean' as const };

  it.each([true, false, undefined])('protects the completed replacement from every segment (retained=%s)', (oldResourceRetained) => {
    const keys = new CcCreateKeys({ Own: row('new') }, undefined, { segments: [
      { ...segment, operations: [{ ...op, oldResourceRetained }] },
      { ...segment, operations: [] },
    ] });
    if (oldResourceRetained === false) {
      expect(keys.holder(type, 'old', 'Other')).toBeUndefined();
    } else {
      expect(keys.holder(type, 'old', 'Other')).toMatch(/retained/);
      expect(keys.holder(type, 'old', 'Own', true)).toMatch(/retained/);
    }
    expect(keys.holder(type, 'fresh', 'Other')).toBeUndefined();
  });

  it.each(['deferred', 'unconfirmed', 'kept'] as const)('checks the journal before releasing a %s survivor', (oldResourceMaySurvive) => {
    const keys = new CcCreateKeys({}, undefined, { segments: [
      { ...segment, operations: [{ ...op, oldResourceRetained: false, oldResourceMaySurvive }] },
    ] });
    expect(keys.holder(type, 'old', 'Other')).toMatch(/superseded/);
    keys.confirmGone('Own', old);
    expect(keys.holder(type, 'old', 'Own')).toBeUndefined();
  });

  it.each([
    ['AWS::ApiGateway::Stage', 'RestApiId'],
    ['AWS::Lambda::Permission', 'FunctionName'],
  ])('releases only the confirmed parent of an SDK %s', (kind, parent) => {
    const scoped = (value?: string) => ({
      ...row('prod', kind), properties: value ? { [parent]: value } : {},
    });
    const state = { supersededResources: ['a', 'b'].map(value => ({
      logicalId: 'Own', supersededAt: 1, state: scoped(value),
    })) };
    const keys = new CcCreateKeys({}, undefined, { state });
    for (const value of [undefined, '****']) {
      keys.confirmGone('Own', scoped(value));
      expect(keys.holder(kind, 'a|prod', 'Own', true)).toMatch(/superseded/);
    }
    keys.confirmGone('Own', scoped('a'));
    expect(keys.holder(kind, 'a|prod', 'Own')).toBeUndefined();
    expect(keys.holder(kind, 'b|prod', 'Own', true)).toMatch(/superseded/);
    expect(keys.holder(kind, 'b|prod', 'Other')).toMatch(/superseded/);
  });

  it('does not release an ingress rule under the same group and ports but a different source', () => {
    const kind = 'AWS::EC2::SecurityGroupIngress';
    const rule = (CidrIp: string, Id: string) => ({
      ...row('sg-a|tcp|80|80', kind), properties: { CidrIp }, attributes: { Id },
    });
    const first = rule('192.0.2.0/24', 'sgr-12345678');
    const next = rule('198.51.100.0/24', 'sgr-12345679');
    const state = { supersededResources: [first, next].map(state => ({ logicalId: 'Own', supersededAt: 1, state })) };
    const keys = new CcCreateKeys({}, undefined, { state });
    keys.confirmGone('Own', { ...first });
    expect(keys.holder(kind, first.attributes.Id, 'Own')).toBeUndefined();
    expect(keys.holder(kind, next.attributes.Id, 'Own', true)).toMatch(/superseded/);
  });

  it('recognizes a normalized alias on the active SDK row', () => {
    const kind = 'AWS::Lambda::Permission';
    const record = { ...row('statement', kind), properties: { FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:fn' } };
    const keys = new CcCreateKeys({ Own: record });
    expect(keys.holder(kind, 'fn|statement', 'Own')).toBe('Own');
    expect(keys.holder(kind, 'fn|statement', 'Own', true)).toBeUndefined();
  });

  it.each([true, false])('retains the new copy through a reversal and the next replay (readopt=%s)', async (oldResourceRetained) => {
    const records: Record<string, ResourceState> = { Own: { ...row('new'), updateReplacePolicy: 'Retain' } };
    const provider = {
      create: vi.fn(async () => ({ physicalId: 'old', attributes: {} })),
      delete: vi.fn(async () => undefined),
    };
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
      captureObservedState: false,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
      ccCreateHistory: { retained: new Map() },
    };
    let held: string | undefined;
    const result = await withStackScope({ stackName: 'S', stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      replayRollback([{ ...op, oldResourceRetained }], records, 'S', ctx, {
        afterOp: () => { held = getStackRecords()!.ccCreateKeys!.holder(type, 'new', 'Other'); },
      })
    );
    expect(result.failures).toBe(0);
    expect(records['Own']!.physicalId).toBe('old');
    expect(provider.delete).not.toHaveBeenCalled();
    expect(held).toMatch(/retained/);
    const later = replayStackRecordsView(records, undefined, [], ctx.ccCreateHistory).ccCreateKeys!;
    expect(later.holder(type, 'new', 'Own', true)).toMatch(/retained/);
  });
});

it('keeps another weighted Route53 member under the same SDK address (#8310)', () => {
  const kind = 'AWS::Route53::RecordSet';
  const member = (SetIdentifier: string) => ({
    ...row('Z1|example.org.|A', kind),
    properties: { Name: 'example.org.', HostedZoneId: 'Z1', Type: 'A', SetIdentifier },
  });
  const state = { supersededResources: ['red', 'blue'].map(set => ({
    logicalId: 'Own', supersededAt: 1, state: member(set),
  })) };
  const keys = new CcCreateKeys({}, undefined, { state });
  keys.confirmGone('Own', row('Z1|example.org.|A', kind));
  expect(keys.holder(kind, 'example.org.|Z1|A|red', 'Own')).toMatch(/superseded/);
  const gone = member('red');
  gone.properties.HostedZoneId = '/hostedzone/Z1';
  keys.confirmGone('Own', gone);
  expect(keys.holder(kind, 'example.org.|Z1|A|red', 'Own')).toBeUndefined();
  expect(keys.holder(kind, 'example.org.|Z1|A|blue', 'Own', true)).toMatch(/superseded/);
});

it.each(['--orphan', 'Retain', 'Delete'])('carries a rolled-back CREATE into the next replay only when kept (%s) (#8310)', async (policy) => {
  const records: Record<string, ResourceState> = { Own: {
    ...row('created'), deletionPolicy: policy === 'Retain' ? 'Retain' : 'Delete', updateReplacePolicy: 'Retain',
  } };
  const provider = { delete: vi.fn(async () => undefined) };
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
    captureObservedState: false,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    ccCreateHistory: { retained: new Map() },
  };
  const result = await withStackScope({ stackName: 'S', stackInstanceId: undefined, nameGenerations: new Map() }, () =>
    replayRollback([{ changeType: 'CREATE', logicalId: 'Own', physicalId: 'created', resourceType: type, provisionedBy: 'sdk' }], records, 'S', ctx, {
      orphanLogicalIds: new Set(policy === '--orphan' ? ['Own'] : []),
    })
  );
  expect(result.failures).toBe(0);
  expect(records['Own']).toBeUndefined();
  const later = replayStackRecordsView(records, undefined, [], ctx.ccCreateHistory).ccCreateKeys!;
  const held = later.holder(type, 'created', 'Own', true);
  if (policy === 'Delete') expect(held).toBeUndefined();
  else expect(held).toMatch(/retained/);
});

it('protects a legacy replacement under the same StageName but a different API (#8310)', () => {
  const kind = 'AWS::ApiGateway::Stage';
  const previousState = { ...row('prod', kind), properties: { RestApiId: 'a' }, updateReplacePolicy: 'Retain' as const };
  const op = { changeType: 'UPDATE' as const, logicalId: 'Own', resourceType: kind, physicalId: 'prod', previousState, properties: { RestApiId: 'b' } };
  const keys = new CcCreateKeys({}, undefined, { completedOps: [op] });
  expect(keys.holder(kind, 'a|prod', 'Own', true)).toMatch(/retained/);
  expect(keys.holder(kind, 'b|prod', 'Other')).toBeUndefined();
});

it('protects a completed retained copy during a replay before readoption (#8310)', async () => {
  let held: string | undefined;
  const provider = {
    delete: vi.fn(async () => { held = getStackRecords()!.ccCreateKeys!.holder(type, 'old', 'Other'); }),
  };
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
    captureObservedState: false,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
  };
  const result = await withStackScope({ stackName: 'S', stackInstanceId: undefined, nameGenerations: new Map() }, () =>
    replayRollback([{
      changeType: 'UPDATE', logicalId: 'Own', physicalId: 'new', resourceType: type, provisionedBy: 'sdk',
      previousState: row('old'), oldResourceRetained: true,
    }], { Own: row('new') }, 'S', ctx)
  );
  expect(result.failures).toBe(0);
  expect(held).toMatch(/retained/);
});
