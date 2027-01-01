import { expect, it } from 'vite-plus/test';
import { createCrossStackWriterLoader } from '../../../src/deployment/cross-stack-writers.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import type { StackDriftReport, DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';
import { deletedReferenceRefusals, deletedResourceIds } from '../../../src/cli/commands/drift/revert-deleted-refs.js';
import type { ResourceState } from '../../../src/types/state.js';

const region = 'us-east-1';
const arn = 'arn:aws:iam::example:role/orders';
const role = (physicalId: string): ResourceState => ({
  resourceType: 'AWS::IAM::Role', physicalId, properties: { RoleName: physicalId },
});
const gone = { ...role('orders'), attributes: { Arn: arn } };
const deleted = { kind: 'deleted', logicalId: 'Target', resourceType: gone.resourceType };

function report(stackName: string, resources: Record<string, ResourceState>, outcomes: unknown[], at = region) {
  return { stackName, region: at, state: { stackName, region: at, resources }, outcomes } as unknown as StackDriftReport;
}

it('distinguishes a recorded role ID from a string copied by another resource', () => {
  const id = 'AROAEXAMPLE';
  for (const key of ['RoleId', 'Value']) {
    const source = report('Source', {
      Target: { ...gone, attributes: { RoleId: id } },
      Other: { ...role('other'), attributes: { [key]: id } },
    }, [deleted]);
    expect(deletedResourceIds([source]).flatMap(row => row.ids)).toEqual(key === 'RoleId' ? [] : [id]);
  }
});

it.each([
  ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'CanonicalHostedZoneID', 'ZEXAMPLE', 'DNSName'],
  ['AWS::EC2::Subnet', 'AvailabilityZoneId', 'use1-az2', 'SubnetId'],
  ['AWS::RDS::DBSnapshot', 'EngineVersion', '16.4', 'DBSnapshotArn'],
])('keeps shared %s metadata distinct from a deleted endpoint', (resourceType, key, shared, unique) => {
  const target = { resourceType, physicalId: 'first', properties: {}, attributes: { [key]: shared, [unique]: 'gone.example' } };
  const other = { ...target, physicalId: 'second', attributes: { [key]: shared, [unique]: 'live.example' } };
  const row = { ...deleted, resourceType };
  const ids = (other: ResourceState) => deletedResourceIds([report('S', { Target: target, Other: other }, [row])])[0]!.ids;
  expect(ids(other)).toEqual(['gone.example', 'first']);
  expect(ids({ ...other, observedProperties: { [key]: shared } })).toEqual(['gone.example', 'first']);
  expect(ids({ ...other, properties: { [key]: shared } })).toEqual(['gone.example', 'first']);
  expect(ids({ ...other, observedProperties: { Copy: shared } })).toContain(shared);
  expect(ids({ ...other, resourceType: 'Custom::Lookup' })).toContain(shared);
});

it.each([
  { resourceType: 'AWS::EC2::Instance', properties: { SubnetId: 'subnet-a' },
    attributes: { AvailabilityZone: 'us-east-1a', PrivateIp: '10.0.0.5' }, own: '10.0.0.5' },
  { resourceType: 'AWS::RDS::DBProxy', properties: { VpcSubnetIds: ['subnet-a', 'subnet-b'] },
    attributes: { Endpoint: 'gone.example' }, own: 'gone.example' },
])('a deleted $resourceType does not own its network', ({ resourceType, properties, attributes, own }) => {
  const target = { resourceType, physicalId: 'gone', properties, attributes: { VpcId: 'vpc-a', ...attributes } };
  const vpc = { resourceType: 'AWS::EC2::VPC', physicalId: 'vpc-a', properties: {} };
  const subnet = { resourceType: 'AWS::EC2::Subnet', physicalId: 'subnet-a',
    properties: { AvailabilityZone: 'us-east-1a' }, attributes: { AvailabilityZone: 'us-east-1a' } };
  const source = report('S', { Target: target, Subnet: subnet, Network: vpc }, [{ ...deleted, resourceType }]);
  expect(deletedResourceIds([source])[0]!.ids).toEqual([own, 'gone']);
});

it('a stale IP on an instance cannot protect either segment of a released address', () => {
  const ip = '192.0.2.1';
  const allocation = 'eipalloc-abc';
  const target = { resourceType: 'AWS::EC2::EIP', physicalId: ip + '|' + allocation, properties: {},
    attributes: { PublicIp: ip, AllocationId: allocation } };
  const instance = { resourceType: 'AWS::EC2::Instance', physicalId: 'i-123', properties: {}, attributes: { PublicIp: ip } };
  const association = { resourceType: 'AWS::EC2::EIPAssociation', physicalId: 'eipassoc-abc', properties: {},
    attributes: { AllocationId: allocation } };
  const source = report('S', { Target: target, Instance: instance, Association: association }, [{ ...deleted, resourceType: target.resourceType }]);
  expect(deletedResourceIds([source])[0]!.ids).toEqual([ip, allocation, target.physicalId]);
});

it.each([
  ['Bedrock', 'Guardrail', 'GuardrailVersion', 'GuardrailIdentifier'],
  ['Bedrock', 'Prompt', 'PromptVersion', 'PromptArn'],
  ['Bedrock', 'Flow', 'FlowVersion', 'FlowArn'],
  ['Bedrock', 'Flow', 'FlowAlias', 'FlowArn'],
  ['VpcLattice', 'Service', 'Listener', 'ServiceIdentifier'],
  ['VpcLattice', 'Service', 'ServiceNetworkServiceAssociation', 'ServiceIdentifier'],
  ['VpcLattice', 'ServiceNetwork', 'ServiceNetworkServiceAssociation', 'ServiceNetworkIdentifier'],
  ['VpcLattice', 'ServiceNetwork', 'ServiceNetworkVpcAssociation', 'ServiceNetworkIdentifier'],
])('a surviving %s %s owns the ID reported by %s', (service, type, child, input) => {
  const id = 'abcd123';
  const parentArn = `arn:aws:${service.toLowerCase()}:us-east-1:example:${type.toLowerCase()}/${id}`;
  const childArn = parentArn + '/child';
  const qualified = type === 'Guardrail';
  const parent = { resourceType: `AWS::${service}::${type}`, physicalId: parentArn, properties: {},
    attributes: qualified ? { GuardrailId: id, GuardrailArn: parentArn } : { Id: id, Arn: parentArn } };
  const physicalId = child === 'GuardrailVersion' ? id + '|1' : child === 'FlowVersion' ? parentArn + '|1'
    : child === 'FlowAlias' ? childArn + '|' + parentArn : childArn;
  const version = child.endsWith('Version') ? { Version: '1' } : {};
  const own = child.endsWith('Version') ? ['1', physicalId] : [physicalId];
  const target = { resourceType: `AWS::${service}::${child}`, physicalId,
    properties: { [input]: parentArn }, attributes: { [type + 'Id']: id, ...version } };
  const row = { ...deleted, resourceType: target.resourceType };
  const source = report('S', { Target: target, Parent: parent }, [row]);
  expect(deletedResourceIds([source])[0]!.ids).toEqual(own);
  if (child.endsWith('Version')) {
    const peer = { ...target, physicalId: 'another:1', properties: { [input]: 'another' },
      attributes: { [type + 'Id']: 'another', Version: '1' } };
    expect(deletedResourceIds([report('S', { Target: target, Parent: parent, Peer: peer }, [row])])[0]!.ids).toEqual(own);
  }
  const captured = { ...parent, observedProperties: { ...parent.attributes } };
  expect(deletedResourceIds([report('S', { Target: target, Parent: captured }, [row])])[0]!.ids).toEqual(own);
  const both = report('S', source.state.resources, [row, { ...deleted, logicalId: 'Parent', resourceType: parent.resourceType }]);
  expect(deletedResourceIds([both])[0]!.ids).toContain(id);
  const echo = { ...captured, properties: { Copy: id } };
  expect(deletedResourceIds([report('S', { Target: target, Parent: echo }, [row])])[0]!.ids).toContain(id);
  const accepted = { ...parent, observedProperties: { ...parent.attributes, Copy: id } };
  expect(deletedResourceIds([report('S', { Target: target, Parent: accepted }, [row])])[0]!.ids).toContain(id);
});

it.each(['CloudWatchAlarmTemplate', 'EventBridgeRuleTemplate'])('recognizes the group of a MediaLive %s selected by name', child => {
  const resourceType = 'AWS::MediaLive::' + child;
  const target = { resourceType, physicalId: 'template', properties: { GroupIdentifier: 'group-name' },
    attributes: { GroupId: 'group-id' } };
  const group = { resourceType: resourceType + 'Group', physicalId: 'group', properties: { Name: 'group-name' },
    attributes: { Id: 'group-id' }, observedProperties: { Id: 'group-id' } };
  const ids = (parent: ResourceState) => deletedResourceIds([report('S', { Target: target, Parent: parent },
    [{ ...deleted, resourceType }])])[0]!.ids;
  expect(ids(group)).toEqual(['template']);
  expect(ids({ ...group, resourceType: 'AWS::MediaLive::Channel' })).toContain('group-id');
});

it.each([
  ['AWS::EC2::LaunchTemplate', 'LatestVersionNumber', '1'],
  ['AWS::EC2::LaunchTemplate', 'DefaultVersionNumber', '1'],
  ['AWS::BedrockAgentCore::Runtime', 'AgentRuntimeVersion', '1'],
  ['AWS::GreengrassV2::ComponentVersion', 'ComponentVersion', '1.0.0'],
  ['AWS::CloudFormation::ResourceVersion', 'VersionId', '00000001'],
  ['AWS::IAM::ManagedPolicy', 'DefaultVersionId', 'v1'],
  ['AWS::Bedrock::Prompt', 'Version', '1'],
  ['AWS::StepFunctions::StateMachine', 'StateMachineRevisionId', 'INITIAL'],
  ['AWS::Lambda::MicrovmImage', 'LatestActiveImageVersion', '1.0'],
  ['AWS::Lambda::MicrovmImage', 'LatestFailedImageVersion', '1.0'],
])('%s scopes %s to its own resource', (resourceType, key, value) => {
  const target = { resourceType, physicalId: 'first', properties: {}, attributes: { [key]: value } };
  const peer = { ...target, physicalId: 'second' };
  const source = report('S', { Target: target, Peer: peer }, [{ ...deleted, resourceType }]);
  expect(deletedResourceIds([source])[0]!.ids).toEqual([value, 'first']);
});

it('keeps read-only revisions local across the registry except for software releases and flags', () => {
  const shared = new Set([
    'IsDefaultVersion', 'SoftwareVersion', 'LatestAvailableVersion', 'ServerlessV2PlatformVersion',
    'FullEngineVersion', 'EngineVersion', 'DbVersion', 'DbServerVersion', 'StorageServerVersion',
    'ClusterVersion', 'EngineFullVersion', 'MlflowVersion', 'PendingSoftwareSetVersion',
  ]);
  const minimum = { Revision: 9, VersionNumber: 11, Version: 92, VersionId: 14, RevisionId: 7, VersionToken: 1 };
  const counts = new Map<string, number>();
  const types = new Set<string>();
  const sharedKeys = new Set<string>();
  for (const [resourceType, paths] of READ_ONLY_PATHS_SNAPSHOT) {
    for (const [key, ...rest] of paths) {
      if (!key || rest.length) continue;
      const suffix = Object.keys(minimum).find((suffix) => key.endsWith(suffix));
      if (!suffix) continue;
      counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
      types.add(resourceType);
      const target = { resourceType, physicalId: 'first', properties: {}, attributes: { [key]: '1' } };
      const peer = { ...target, physicalId: 'second' };
      const source = report('S', { Target: target, Peer: peer }, [{ ...deleted, resourceType }]);
      const ids = deletedResourceIds([source])[0]!.ids;
      if (!ids.includes('1')) sharedKeys.add(key);
      expect(ids.includes('1'), resourceType + '.' + key).toBe(!shared.has(key));
    }
  }
  expect(types.size).toBeGreaterThanOrEqual(121);
  expect(sharedKeys).toEqual(shared);
  for (const [suffix, floor] of Object.entries(minimum)) {
    expect(counts.get(suffix) ?? 0, suffix).toBeGreaterThanOrEqual(floor);
  }
});

it('a second function with the same version number cannot authorize an alias revert', () => {
  const version = (name: string) => ({
    resourceType: 'AWS::Lambda::Version', physicalId: `arn:aws:lambda:us-east-1:example:function:${name}:1`,
    properties: { FunctionName: name }, attributes: { Version: '1' },
  });
  const alias = { resourceType: 'AWS::Lambda::Alias', physicalId: 'alias', properties: { FunctionVersion: '1' }, dependencies: ['Target'] };
  const change = { logicalId: 'Alias', resourceType: alias.resourceType, kind: 'drifted', changes: [{ path: 'FunctionVersion' }],
    awsProperties: { FunctionVersion: '2' } } as unknown as DriftedOutcome;
  const target = version('orders');
  const source = report('S', { Target: target, Peer: version('billing'), Alias: alias },
    [{ ...deleted, resourceType: target.resourceType }, change]);
  expect(deletedReferenceRefusals([source], () => [], () => false).has(change)).toBe(true);
});

it('a version in an unselected stack cannot vouch for its deleted parent by copying its ID', () => {
  let checked = 0;
  for (const [resourceType, paths] of READ_ONLY_PATHS_SNAPSHOT) {
    const childType = resourceType + 'Version';
    const childPaths = READ_ONLY_PATHS_SNAPSHOT.get(childType);
    if (!childPaths) continue;
    for (const [key, ...rest] of paths) {
      if (!key || rest.length || !/id$/i.test(key) || !childPaths.some(p => p.length === 1 && p[0] === key)) continue;
      const id = 'abc123';
      const parent = { resourceType, physicalId: 'arn:aws:example:us-east-1:example:parent/' + id,
        attributes: { [key]: id }, properties: {} };
      const child = { resourceType: childType, physicalId: id + '|1',
        properties: { ParentIdentifier: parent.physicalId }, attributes: { [key]: id } };
      const source = report('S', { Target: parent }, [{ ...deleted, resourceType }]);
      source.crossStackWriters = { siblings: { child }, unreadableWriterStacks: [] };
      expect(deletedResourceIds([source])[0]!.ids, resourceType + '.' + key).toContain(id);
      source.crossStackWriters.siblings.owner = { ...parent, physicalId: 'other' };
      expect(deletedResourceIds([source])[0]!.ids, resourceType + '.' + key).not.toContain(id);
      checked++;
    }
  }
  expect(checked).toBeGreaterThanOrEqual(11);
});

it.each([
  ['AWS::Bedrock::AutomatedReasoningPolicy', 'PolicyId', 'AutomatedReasoningPolicyVersion', 'PolicyId'],
  ['AWS::RDS::DBInstance', 'DbiResourceId', 'DBSnapshot', 'DbiResourceId'],
  ['AWS::RDS::DBCluster', 'DBClusterResourceId', 'ClusterSnapshot', 'DbClusterResourceId'],
])('only %s owns its %s when a %s also records it', (resourceType, key, childType, copy) => {
  const id = 'db-ABC123';
  const parent = { resourceType, physicalId: 'parent', properties: {}, attributes: { [key]: id } };
  const child = { resourceType: resourceType.split('::').slice(0, 2).join('::') + '::' + childType,
    physicalId: 'child', properties: {}, attributes: { [copy]: id } };
  const ids = (target: ResourceState, other: ResourceState) => deletedResourceIds([report('S',
    { Target: target, Other: other }, [{ ...deleted, resourceType: target.resourceType }])])[0]!.ids;
  expect(ids(parent, child)).toContain(id);
  expect(ids(child, parent)).not.toContain(id);
});

it('a URL cannot shield a deleted function by forwarding its qualified ARN under the same key', () => {
  const fn = 'arn:aws:lambda:us-east-1:example:function:orders';
  const target = { resourceType: 'AWS::Lambda::Function', physicalId: 'orders', properties: {}, attributes: { FunctionArn: fn } };
  const url = { resourceType: 'AWS::Lambda::Url', physicalId: fn, properties: { TargetFunctionArn: 'orders' }, attributes: { FunctionArn: fn } };
  const source = report('S', { Target: target, URL: url }, [{ ...deleted, resourceType: target.resourceType }]);
  expect(deletedResourceIds([source])[0]!.ids).toContain(fn);
});

it('two trails can share a topic ARN, but neither owns the topic', () => {
  const topic = 'arn:aws:sns:us-east-1:example:orders';
  const trail = { resourceType: 'AWS::CloudTrail::Trail', physicalId: 'first', properties: { SnsTopicName: 'orders' },
    attributes: { SnsTopicArn: topic } };
  const other = { ...trail, physicalId: 'second' };
  const source = (target: ResourceState) => report('S', { Target: target, Other: other }, [{ ...deleted, resourceType: target.resourceType }]);
  expect(deletedResourceIds([source(trail)])[0]!.ids).toEqual(['first']);
  expect(deletedResourceIds([source({ resourceType: 'AWS::SNS::Topic', physicalId: topic,
    attributes: { TopicArn: topic }, properties: {} })])[0]!.ids).toEqual([topic]);
});

it.each([
  ['AWS::SQS::Queue', 'AWS::SQS::QueuePolicy', 'https://sqs.us-east-1.amazonaws.com/example/orders'],
  ['AWS::SNS::Topic', 'AWS::SNS::TopicPolicy', 'arn:aws:sns:us-east-1:example:orders'],
  ['AWS::Lambda::Function', 'AWS::Lambda::Url', 'arn:aws:lambda:us-east-1:example:function:orders'],
  ['AWS::SecretsManager::Secret', 'AWS::SecretsManager::ResourcePolicy', 'arn:aws:secretsmanager:us-east-1:example:secret:orders'],
])('a %s id used as the physical id of %s still names the deleted parent', (resourceType, childType, id) => {
  const target = { resourceType, physicalId: resourceType === 'AWS::Lambda::Function' ? 'orders' : id,
    properties: {}, attributes: id.startsWith('arn:') ? { Arn: id } : {} };
  for (const input of [id, 'orders']) {
    const child = { resourceType: childType, physicalId: id, properties: { Target: input } };
    const source = report('S', { Target: target }, [{ ...deleted, resourceType }]);
    source.crossStackWriters = { siblings: { child }, unreadableWriterStacks: [] };
    expect(deletedResourceIds([source]).flatMap(row => row.ids)).toContain(id);
  }
});

it('only a distinct owner can excuse a deleted identity across the reports and their writer snapshots', async () => {
  let checked = 0;
  for (const at of [region, 'us-west-2']) {
    for (const placement of ['same', 'other', 'writer']) {
      const cases: [string, Partial<ResourceState>, boolean][] = [
        ['declared', { attributes: { Arn: arn }, properties: { Target: [arn] } }, true],
        ['accepted', { attributes: { Arn: arn }, observedProperties: { Target: [arn] } }, true],
        ['output', { resourceType: 'AWS::CloudFormation::Stack', attributes: { 'Outputs.Exp': arn } }, true],
        ['forwarded', { attributes: { Links: [{ Role: arn }] } }, true],
        ['topic', { resourceType: 'AWS::CloudTrail::Trail', attributes: { SnsTopicArn: arn } }, true],
        ['handler', { resourceType: 'Custom::Lookup', attributes: { Arn: arn } }, true],
        ['data', { resourceType: 'AWS::CloudFormation::CustomResource', attributes: { Arn: arn } }, true],
        ['nested', { attributes: { Arn: [arn] } }, true],
        ['own', { attributes: { Arn: arn } }, false],
        ['qualified', { attributes: { RoleArn: arn } }, false],
        ['physical', { physicalId: arn, properties: {} }, false],
        ['physical input', { physicalId: arn, properties: { Target: [arn] } }, true],
        ['handler id', { resourceType: 'Custom::Lookup', physicalId: arn }, true],
        ['custom id', { resourceType: 'AWS::CloudFormation::CustomResource', physicalId: arn }, true],
        ['borrowed', { resourceType: 'AWS::X::Child', physicalId: arn }, true],
        ['malformed', { physicalId: [arn] as unknown as string }, true],
      ];
      for (const [source, fields, refuse] of cases) {
        const copy = { ...role('copy'), attributes: {}, ...fields };
        const reader = {
          ...role('reader'),
          properties: { Target: 'role=' + arn },
        };
        const change = {
          logicalId: 'Reader', resourceType: reader.resourceType, kind: 'drifted',
          changes: [{ path: 'Target' }], awsProperties: { Target: 'manual' },
        } as unknown as DriftedOutcome;
        const origin = report('Source', { Target: gone, Reader: reader }, [deleted, change]);
        const observer = report('Observer', { Parent: role('observer') }, [], at);
        const third = report('Third', { Copy: copy }, [], at);
        if (placement === 'same') origin.state.resources['Copy'] = copy;
        const loaded = [origin, ...(placement === 'writer' ? [third] : [])];
        const load = createCrossStackWriterLoader({
          getState: async name => ({ state: name === 'Source' ? origin.state : third.state, etag: 'test' }),
        }, loaded);
        observer.crossStackWriters = await load(observer.stackName, at, observer.state);
        expect(Object.values(observer.crossStackWriters.siblings)).toContainEqual(gone);
        if (placement === 'writer') expect(Object.values(observer.crossStackWriters.siblings)).toContainEqual(copy);
        const reports = [observer, origin, ...(placement === 'other' ? [third] : [])];
        const refused = deletedReferenceRefusals(reports, () => [], () => false);
        expect(refused.has(change), [at, placement, source].join('/')).toBe(refuse);
        checked++;
      }
    }
  }
  expect(checked).toBe(96);
});
