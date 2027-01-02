import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { ARRAY_ELEMENT_FILLED_DEFAULTS } from '../../../src/analyzer/drift-array-element-members.js';
import {
  ARN_LIST_READ_AS_NAMES,
  EMPTY_OMITTED_PATHS,
  OFF_OMITTED,
  ZERO_OMITTED_PATHS,
  ENUM_CASE_PATHS,
  LOCAL_ONLY_TYPES,
  RESOURCE_NAME_KEYS,
} from '../../../src/analyzer/drift-aws-spellings.js';
import type { ContainerDefinition } from '@aws-sdk/client-ecs';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { camelToPascalCaseKeys } from '../../../src/provisioning/providers/agentcore-case-convert.js';
import { containerDefinitionsToCfn } from '../../../src/provisioning/providers/ecs/task-definition-to-cfn.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import { computeDriftChanges, ownArnsOf } from '../../../src/cli/commands/drift/compare-changes.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import {
  UNMARKED_UNORDERED_LISTS,
  measuredUnorderedPathsOf,
} from '../../../src/provisioning/positional-list-classification.js';

/**
 * go-to-k/cdkd#8994: every row that says "AWS only spells or fills this differently" is driven from
 * its own table, both ways: the respelled value is no drift, and any other value still is.
 */
const ACCOUNT = '000000000000';
const OWN = [`arn:aws:svc:us-east-1:${ACCOUNT}:thing/self`];

/** Drift paths against a template baseline and a snapshot, which must reach the same verdict. */
function drift(
  resourceType: string,
  state: Record<string, unknown>,
  aws: Record<string, unknown>,
  ownArns: readonly string[] = OWN
): string[] {
  const [template = [], snapshot = []] = [false, true].map((unionWalkObjects) =>
    calculateResourceDrift(state, aws, {
      resourceType,
      unionWalkObjects,
      declaredProperties: state,
      ownArns,
    }).map((d) => d.path)
  );
  expect(template.length > 0, 'the template baseline agrees with the snapshot').toBe(
    snapshot.length > 0
  );
  return [...template, ...snapshot];
}

/** `value` at `path`, `*` being the one element of a list; `beside` joins the last container. */
function at(path: readonly string[], value: unknown, beside: Record<string, unknown>): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) return value;
  if (segment === '*') return [at(rest, value, beside)];
  if (rest.length > 0) return { [segment]: at(rest, value, beside) };
  return value === undefined ? { ...beside } : { ...beside, [segment]: value };
}
const bag = (path: readonly string[], value: unknown, beside: Record<string, unknown> = {}) =>
  at(path, value, beside) as Record<string, unknown>;

describe('members AWS fills in list elements', () => {
  const rows = Object.entries(ARRAY_ELEMENT_FILLED_DEFAULTS).flatMap(([type, list]) =>
    list.flatMap((row) => (row.values ?? []).map((value) => ({ type, path: row.path, value })))
  );

  it('covers the types measured for #8994', () => {
    const types = new Set(rows.map((r) => r.type));
    for (const type of [
      'AWS::S3::Bucket',
      'AWS::Backup::BackupPlan',
      'AWS::SSM::PatchBaseline',
      'AWS::ECS::TaskDefinition',
    ]) {
      expect(types).toContain(type);
    }
  });

  it.each(rows)('$type $path: the filled value is no drift, another one is', (row) => {
    const beside = { Marker: 'kept' };
    const state = bag(row.path, undefined, beside);
    expect(drift(row.type, state, bag(row.path, row.value, beside))).toEqual([]);
    expect(drift(row.type, state, bag(row.path, 'changed-outside', beside))).not.toEqual([]);
  });

  it('has a case here, in the #8430, #8997 or #9183 test for every derived row', () => {
    const derived = Object.entries(ARRAY_ELEMENT_FILLED_DEFAULTS).flatMap(([type, list]) =>
      list.filter((row) => row.derived !== undefined).map((row) => `${type} ${row.path.at(-1)}`)
    );
    expect(derived.sort()).toEqual([
      'AWS::CodeBuild::Project Name',
      'AWS::ECS::TaskDefinition HostPort',
      'AWS::EFS::FileSystem Region',
      'AWS::EMR::InstanceGroupConfig Dimensions',
      'AWS::ElasticLoadBalancing::LoadBalancer InstanceProtocol',
      'AWS::ElasticLoadBalancingV2::Listener ForwardConfig',
      'AWS::ElasticLoadBalancingV2::Listener TargetGroupArn',
      'AWS::ElasticLoadBalancingV2::ListenerRule ForwardConfig',
      'AWS::ElasticLoadBalancingV2::ListenerRule TargetGroupArn',
      'AWS::Lightsail::Instance AccessFrom',
      'AWS::Lightsail::Instance AttachedTo',
      'AWS::Lightsail::Instance CidrListAliases',
      'AWS::Lightsail::Instance Cidrs',
      'AWS::Lightsail::Instance Ipv6Cidrs',
    ]);
  });

  it.each([
    ['awsvpc', {}, { HostPort: 80, Protocol: 'tcp' }, true],
    ['host', {}, { HostPort: 80, Protocol: 'tcp' }, true],
    ['bridge', {}, { HostPort: 0, Protocol: 'tcp' }, true],
    ['bridge', {}, { HostPort: 80, Protocol: 'tcp' }, false],
    [undefined, {}, { HostPort: 0, Protocol: 'tcp' }, true],
    [undefined, {}, { HostPort: 80, Protocol: 'tcp' }, false],
    ['awsvpc', {}, { HostPort: 0, Protocol: 'tcp' }, false],
    ['awsvpc', {}, { HostPort: 8080, Protocol: 'tcp' }, false],
    ['awsvpc', {}, { HostPort: 80, Protocol: 'udp' }, false],
    ['bridge', { HostPort: 8080 }, { HostPort: 0 }, false],
  ])('ECS %s port mapping %j read as %j: clean is %s', (NetworkMode, sent, read, clean) => {
    const wrap = (mapping: object) => ({
      NetworkMode,
      ContainerDefinitions: [{ PortMappings: [{ ContainerPort: 80, ...mapping }] }],
    });
    expect(drift('AWS::ECS::TaskDefinition', wrap(sent), wrap(read)).length === 0).toBe(clean);
  });
});

describe('list-element values that follow another property (#9186)', () => {
  it.each([
    ['project', true],
    ['other', false],
  ])('an unnamed CodeBuild artifact read as %s: clean is %s', (name, clean) => {
    const project = (artifact: object) => ({ Name: 'project', SecondaryArtifacts: [artifact] });
    const sent = { Type: 'S3', ArtifactIdentifier: 'a' };
    const found = drift('AWS::CodeBuild::Project', project(sent), project({ ...sent, Name: name }));
    expect(found.length === 0).toBe(clean);
  });

  it.each([
    [{ SourceSecurityGroupId: 'sg-1' }, true],
    [{ SourceSecurityGroupId: 'sg-2' }, false],
    [{ CidrIp: '192.0.2.0/24' }, false],
  ])('an ingress rule from sg-1 read as %j with its owner: clean is %s', (source, clean) => {
    const group = (rule: object) => ({ SecurityGroupIngress: [{ IpProtocol: 'tcp', ...rule }] });
    const live = group({ ...source, SourceSecurityGroupOwnerId: ACCOUNT });
    const found = drift('AWS::EC2::SecurityGroup', group({ SourceSecurityGroupId: 'sg-1' }), live);
    expect(found.length === 0).toBe(clean);
  });

  it.each([
    ['AWS::DynamoDB::GlobalTable', 'GlobalSecondaryIndexes.*.ReadOnDemandThroughputSettings'],
    ['AWS::DynamoDB::GlobalTable', 'GlobalSecondaryIndexes.*.WriteOnDemandThroughputSettings'],
    ['AWS::DynamoDB::GlobalTable', 'Replicas.*.GlobalSecondaryIndexes.*.ReadOnDemandThroughputSettings'],
    ['AWS::DynamoDB::Table', 'GlobalSecondaryIndexes.*.OnDemandThroughput'],
    ['AWS::ECS::Service', 'ServiceConnectConfiguration.Services.*.Timeout'],
    ['AWS::Glue::Trigger', 'Actions.*.NotificationProperty'],
  ])('%s: an empty %s, which AWS drops, is no drift', (type, path) => {
    const beside = { Marker: 'kept' };
    const [sent, read, set] = [{}, undefined, { Outside: 1 }].map((v) => bag(path.split('.'), v, beside));
    expect(drift(type, sent!, read!)).toEqual([]);
    expect(drift(type, sent!, set!)).not.toEqual([]);
  });

  it('spells the strategies of each EMR task fleet as its own template entry', () => {
    const fleets = (...strategies: string[]) => ({
      Instances: {
        TaskInstanceFleets: strategies.map((AllocationStrategy) => ({
          LaunchSpecifications: { SpotSpecification: { AllocationStrategy } },
        })),
      },
    });
    const sent = fleets('lowest-price', 'diversified');
    expect(drift('AWS::EMR::Cluster', sent, fleets('LOWEST_PRICE', 'DIVERSIFIED'))).toEqual([]);
    expect(drift('AWS::EMR::Cluster', sent, fleets('LOWEST_PRICE', 'LOWEST_PRICE'))).not.toEqual([]);
  });

  it('keeps the owner of every rule beside a change, which --accept records whole', () => {
    const type = 'AWS::EC2::SecurityGroup';
    const group = (...rules: object[]) => ({ SecurityGroupIngress: rules });
    const cidr = { IpProtocol: 'tcp', CidrIp: '192.0.2.0/24' };
    const rule = (SourceSecurityGroupId: string, FromPort: number, owner?: string) => ({
      IpProtocol: 'tcp',
      SourceSecurityGroupId,
      FromPort,
      ...(owner && { SourceSecurityGroupOwnerId: owner }),
    });
    const foreign = rule('sg-9', 1, '999999999999');
    const sent = group(rule('sg-1', 1), foreign, cidr, rule('sg-1', 2));
    const read = [rule('sg-1', 2, ACCOUNT), cidr, foreign, rule('sg-1', 1, ACCOUNT)];
    const compare = (aws: object, state: Record<string, unknown> = sent) =>
      calculateResourceDrift(state, aws as Record<string, unknown>, {
        resourceType: type,
        declaredProperties: sent,
        unorderedPaths: ['SecurityGroupIngress'],
      });
    expect(compare(group(...read))).toEqual([]);
    expect(compare(group(...read), group(...read))).toEqual([]);
    const outside = [...read, { ...cidr, CidrIp: '198.51.100.0/24' }];
    const awsValue = compare(group(...outside))[0]?.awsValue as object[];
    expect(awsValue).toHaveLength(outside.length);
    expect(awsValue).toEqual(expect.arrayContaining(outside));
    const moved = [rule('sg-1', 2, '999999999999'), ...read.slice(1)];
    expect(compare(group(...moved), group(...read))).not.toEqual([]);
  });

  it.each([
    [{ AvailabilityZoneName: 'us-west-2a' }, { Region: 'us-west-2' }, true],
    [{ AvailabilityZoneName: 'us-west-2a' }, { Region: 'us-east-2' }, false],
    [{ Region: 'us-west-2' }, { Region: 'us-east-2' }, false],
  ])('an EFS replica sent as %j and read as %j: clean is %s', (sent, read, clean) => {
    const state = (item: object) => ({ ReplicationConfiguration: { Destinations: [item] } });
    const live = state({ FileSystemId: 'fs-1', ...read });
    const found = calculateResourceDrift(state({ ...sent, AvailabilityZoneName: undefined }), live, {
      resourceType: 'AWS::EFS::FileSystem',
      declaredProperties: state(sent),
    });
    expect(found.length === 0).toBe(clean);
  });

  it.each([
    [[{ Key: 'JobFlowId', Value: 'j-1' }], true],
    [[{ Key: 'JobFlowId', Value: 'j-2' }], false],
  ])('an EMR alarm read with dimensions %j: clean is %s', (Dimensions, clean) => {
    const group = (alarm: object) => ({
      JobFlowId: 'j-1',
      AutoScalingPolicy: { Rules: [{ Trigger: { CloudWatchAlarmDefinition: alarm } }] },
    });
    const sent = { MetricName: 'm' };
    const found = drift('AWS::EMR::InstanceGroupConfig', group(sent), group({ ...sent, Dimensions }));
    expect(found.length === 0).toBe(clean);
  });
});

describe('enum members in another letter case', () => {
  const rows = Object.entries(ENUM_CASE_PATHS).flatMap(([type, paths]) =>
    paths.map((path) => ({ type, path }))
  );

  it.each(rows)('$type $path', ({ type, path }) => {
    expect(drift(type, bag(path, 'renderingFailure'), bag(path, 'RENDERING_FAILURE'))).toEqual([]);
    expect(drift(type, bag(path, 'renderingFailure'), bag(path, 'BOUNCE'))).not.toEqual([]);
  });

  it('reports an event type removed or added beside respelled ones', () => {
    const type = 'AWS::SES::ConfigurationSetEventDestination';
    const events = (list: string[]) => ({ EventDestination: { MatchingEventTypes: list } });
    const sent = events(['send', 'bounce']);
    expect(drift(type, sent, events(['BOUNCE', 'SEND']))).toEqual([]);
    expect(drift(type, sent, events(['SEND']))).not.toEqual([]);
    expect(drift(type, sent, events(['BOUNCE', 'SEND', 'OPEN']))).not.toEqual([]);
  });

  it('folds no other type', () => {
    expect(drift('AWS::SQS::Queue', { Type: 'managed' }, { Type: 'MANAGED' })).not.toEqual([]);
  });
});

describe('members sent empty that the read omits', () => {
  const rows = Object.entries(EMPTY_OMITTED_PATHS).flatMap(([type, paths]) =>
    paths.map((path) => ({ type, path }))
  );

  it.each(rows)('$type $path', ({ type, path }) => {
    const beside = { Marker: 'kept' };
    for (const empty of [{}, []]) {
      expect(drift(type, bag(path, empty, beside), bag(path, undefined, beside))).toEqual([]);
    }
    const held = { Value: 'x' };
    expect(drift(type, bag(path, held, beside), bag(path, undefined, beside))).not.toEqual([]);
    expect(drift(type, bag(path, [], beside), bag(path, [held], beside))).not.toEqual([]);
    if (!path.includes('*')) {
      expect(drift(type, bag(path, {}, beside), bag(path, held, beside))).not.toEqual([]);
    }
  });

  const zeros = Object.entries(ZERO_OMITTED_PATHS).flatMap(([type, paths]) =>
    paths.map((path) => ({ type, path }))
  );

  it.each(zeros)('$type $path left out as 0', ({ type, path }) => {
    const beside = { Marker: 'kept' };
    const absent = bag(path, undefined, beside);
    for (const zero of [0, '0']) expect(drift(type, bag(path, zero, beside), absent)).toEqual([]);
    expect(drift(type, bag(path, 7, beside), absent)).not.toEqual([]);
    expect(drift(type, bag(path, 0, beside), bag(path, 7, beside))).not.toEqual([]);
  });

  const offs = Object.entries(OFF_OMITTED).flatMap(([type, row]) =>
    Object.entries(row).map(([key, off]) => ({
      type,
      key,
      off: Object.fromEntries(
        Object.entries(off).map(([member, value]) => [
          member,
          typeof value === 'symbol' ? 'any' : value,
        ])
      ),
    }))
  );

  it.each(offs)('$type $key left out as off (#9554)', ({ type, key, off }) => {
    const beside = { Marker: 'kept' };
    const absent = bag([key], undefined, beside);
    const on = { Status: 'ENABLED' };
    expect(drift(type, bag([key], off, beside), absent)).toEqual([]);
    expect(drift(type, bag([key], on, beside), absent)).not.toEqual([]);
    expect(drift(type, bag([key], { ...off, Other: 'x' }, beside), absent)).not.toEqual([]);
    expect(drift(type, bag([key], off, beside), bag([key], on, beside))).not.toEqual([]);
  });

  it('takes every container member the ECS read drops when empty', () => {
    const empty = {
      command: [],
      credentialSpecs: [],
      dependsOn: [],
      dnsSearchDomains: [],
      dnsServers: [],
      dockerLabels: {},
      dockerSecurityOptions: [],
      entryPoint: [],
      environment: [],
      environmentFiles: [],
      extraHosts: [],
      firelensConfiguration: { type: 'fluentbit', options: {} },
      links: [],
      linuxParameters: { capabilities: { add: [], drop: [] }, devices: [], tmpfs: [] },
      logConfiguration: { logDriver: 'awslogs', options: {}, secretOptions: [] },
      mountPoints: [],
      portMappings: [],
      resourceRequirements: [],
      secrets: [],
      systemControls: [],
      ulimits: [],
      volumesFrom: [],
    } satisfies Partial<ContainerDefinition>;
    const read = (definition: object) => ({
      ContainerDefinitions: containerDefinitionsToCfn.call(new ECSProvider(), [
        { name: 'c', ...definition } as ContainerDefinition,
      ]),
    });
    const type = 'AWS::ECS::TaskDefinition';
    const sent = (definition: object) => ({
      ContainerDefinitions: [camelToPascalCaseKeys({ name: 'c', ...definition })],
    });
    for (const [key, value] of Object.entries(empty)) {
      expect(drift(type, sent({ [key]: value }), read({ [key]: value })), key).toEqual([]);
    }
    const kept = { linuxParameters: { ...empty.linuxParameters, initProcessEnabled: true } };
    expect(drift(type, sent(kept), read(kept))).toEqual([]);
    const add = { linuxParameters: { capabilities: { add: ['SYS_PTRACE'], drop: [] } } };
    expect(drift(type, sent(add), read(add))).toEqual([]);
    expect(drift(type, sent(add), read(kept))).not.toEqual([]);
  });

  it('still reports an empty marker object swapped for another', () => {
    const action = (kind: string) => ({ DefaultAction: { [kind]: {} } });
    expect(drift('AWS::WAFv2::WebACL', action('Block'), action('Allow'))).not.toEqual([]);
  });
});

describe('lists AWS returns in its own order', () => {
  const rows = Object.keys(UNMARKED_UNORDERED_LISTS).flatMap((type) =>
    measuredUnorderedPathsOf(type).map((path) => ({ type, path }))
  );

  it.each(rows)('$type $path', ({ type, path }) => {
    const list = (values: string[]) => {
      const segments = path.replace(/\[\]$/, '').split('.');
      return segments.reduceRight<unknown>(
        (value, key) => ({ [key]: value }),
        values
      ) as Record<string, unknown>;
    };
    expect(drift(type, list(['z', 'a', 'm']), list(['a', 'm', 'z']))).toEqual([]);
    expect(drift(type, list(['z', 'a', 'm']), list(['a', 'z']))).not.toEqual([]);
    expect(drift(type, list(['z', 'a', 'm']), list(['a', 'm', 'x']))).not.toEqual([]);
  });
});

describe('a name and the ARN of the same resource', () => {
  const arn = (resource: string, account = ACCOUNT, region = 'us-east-1', partition = 'aws') =>
    `arn:${partition}:svc:${region}:${account}:${resource}`;
  const rows = Object.entries(RESOURCE_NAME_KEYS).flatMap(([type, keys]) =>
    Object.entries(keys).flatMap(([key, prefixes]) =>
      prefixes.map((prefix) => ({ type, key, prefix, name: prefix === '' ? 'alias/x' : 'x-1' }))
    )
  );
  const scoped = rows.filter((r) => !LOCAL_ONLY_TYPES.has(r.type));

  it.each(rows)('$type $key ($prefix): either spelling, sent or read', (row) => {
    const { type, key, prefix, name } = row;
    const own = arn(`${prefix}${name}`);
    expect(drift(type, { [key]: name }, { [key]: own })).toEqual([]);
    expect(drift(type, { [key]: own }, { [key]: name })).toEqual([]);
    expect(drift(type, { [key]: name }, { [key]: arn(`${prefix}${name}2`) })).not.toEqual([]);
    expect(drift(type, { [key]: name }, { [key]: arn(`other/${name}`) })).not.toEqual([]);
    expect(drift(type, { [key]: name }, { [key]: `${name}2` })).not.toEqual([]);
    expect(drift(type, { [key]: '' }, { [key]: arn(prefix) })).not.toEqual([]);
  });

  it.each(scoped)('$type $key ($prefix): not from elsewhere', ({ type, key, prefix, name }) => {
    const resource = `${prefix}${name}`;
    for (const other of [
      arn(resource, '1'.repeat(12)),
      arn(resource, ACCOUNT, 'eu-west-1'),
      arn(resource, ACCOUNT, 'us-east-1', 'aws-cn'),
    ]) {
      expect(drift(type, { [key]: name }, { [key]: other })).not.toEqual([]);
      expect(drift(type, { [key]: other }, { [key]: name })).not.toEqual([]);
    }
    expect(drift(type, { [key]: name }, { [key]: arn(resource) }, [])).not.toEqual([]);
  });

  const lists = Object.entries(ARN_LIST_READ_AS_NAMES).flatMap(([type, paths]) =>
    paths.map(({ path, prefix }) => {
      const end = path.lastIndexOf('*');
      return { type, path: path.slice(0, end), member: path[end + 1], prefix };
    })
  );
  it.each(lists)('$type $path: ARNs read back as names', ({ type, path, member, prefix }) => {
    const items = (values: string[]) =>
      member === undefined ? values : values.map((value) => ({ [member]: value }));
    const list = (...values: string[]) => bag(path, items(values), { Marker: 'kept' });
    const [a, b] = [arn(`${prefix}/a`), arn(`${prefix}/b`)];
    expect(drift(type, list(a, `${b}:*`), list('/a', '/b'), [])).toEqual([]);
    expect(drift(type, list(a), list('/b'), [])).not.toEqual([]);
    expect(drift(type, list(a), list('/a', '/b'), [])).not.toEqual([]);
    expect(drift(type, list(a, b), list('/a'), [])).not.toEqual([]);
    expect(drift(type, list(a), list(arn(`${prefix}/a`, '1'.repeat(12))), [])).not.toEqual([]);
    expect(drift(type, list('/a'), list(a), [])).not.toEqual([]);
  });

  it('reads a KMS alias target without an ARN of its own', () => {
    const target = (value: string) => ({ TargetKeyId: value });
    const key = arn('key/1234-abcd');
    expect(drift('AWS::KMS::Alias', target(key), target('1234-abcd'), [])).toEqual([]);
    expect(drift('AWS::KMS::Alias', target(key), target('9999-abcd'), [])).not.toEqual([]);
  });

  it.each([
    ['fam', 'fam:7', true],
    ['fam:7', 'fam:7', true],
    ['fam:7', 'fam:8', false],
    ['fam', 'fam-2:7', false],
  ])('task definition %s against %s: the same is %s', (sent, read, same) => {
    const found = drift(
      'AWS::ECS::Service',
      { TaskDefinition: sent },
      { TaskDefinition: arn(`task-definition/${read}`) }
    );
    expect(found.length === 0).toBe(same);
  });

  it('keeps a function version apart from the function', () => {
    const state = { FunctionName: 'fn' };
    const read = { FunctionName: arn('function:fn:3') };
    expect(drift('AWS::Lambda::Alias', state, read)).not.toEqual([]);
  });

  it.each([
    ['AWS::Lambda::Function', (v: string) => ({ Environment: { Variables: { T: v } } })],
    ['AWS::Lambda::Alias', (v: string) => ({ Description: v })],
    ['AWS::ECS::Service', (v: string) => ({ Tags: [{ Key: 'k', Value: v }] })],
    ['AWS::Events::Rule', (v: string) => ({ EventPattern: { source: [v] } })],
  ])('compares free-form data in %s verbatim', (type, wrap) => {
    expect(drift(type, wrap('orders'), wrap(arn('table/orders')))).not.toEqual([]);
    expect(drift(type, wrap('orders'), wrap(arn('function:orders')))).not.toEqual([]);
  });
});

describe('a user pool schema', () => {
  const standard = (name: string, over: Record<string, unknown> = {}) => ({
    Name: name,
    AttributeDataType: 'String',
    DeveloperOnlyAttribute: false,
    Mutable: true,
    Required: false,
    StringAttributeConstraints: { MinLength: '0', MaxLength: '2048' },
    ...over,
  });
  const plan = standard('custom:plan', {
    StringAttributeConstraints: { MinLength: '1', MaxLength: '5' },
  });
  const read = [
    standard('sub', { Required: true }),
    plan,
    standard('email', { Required: true }),
    standard('name'),
  ];
  const sentPlan = {
    Name: 'plan',
    AttributeDataType: 'String',
    Mutable: true,
    StringAttributeConstraints: { MinLength: 1, MaxLength: '5' },
  };
  const sent = [{ Name: 'email', Required: true, Mutable: true }, sentPlan];
  const compare = (state: unknown, aws: unknown) =>
    drift('AWS::Cognito::UserPool', { Schema: state }, { Schema: aws });

  it('is no drift against the declared attributes', () => {
    expect(compare(sent, read)).toEqual([]);
  });

  it('reports a custom attribute added outside, a missing one and a differing one', () => {
    expect(compare(sent, [...read, standard('custom:extra')])).not.toEqual([]);
    expect(compare(sent, [...read, standard('dev:custom:extra')])).not.toEqual([]);
    expect(
      compare(
        sent,
        read.filter((a) => a !== plan)
      )
    ).not.toEqual([]);
    expect(
      compare(
        sent,
        read.map((a) => (a === plan ? { ...a, Mutable: false } : a))
      )
    ).not.toEqual([]);
  });

  it('reports a standard attribute another pool requires or freezes', () => {
    expect(compare(sent, [...read, standard('phone_number', { Required: true })])).not.toEqual([]);
    expect(compare(sent, [...read, standard('nickname', { Mutable: false })])).not.toEqual([]);
  });

  it('reports a declared attribute AWS requires though the template does not say so', () => {
    const email = (Required: boolean) => [read[0], standard('email', { Required })];
    expect(compare([{ Name: 'email' }], email(false))).toEqual([]);
    expect(compare([{ Name: 'email' }], email(true))).not.toEqual([]);
  });

  it('reports a declared attribute AWS froze though the template does not say so', () => {
    const name = (Mutable: boolean) => [read[0], standard('name', { Mutable })];
    expect(compare([{ Name: 'name', Required: false }], name(true))).toEqual([]);
    expect(compare([{ Name: 'name', Required: false }], name(false))).not.toEqual([]);
  });

  it('matches a developer-only attribute by its own prefix', () => {
    const dev = { Name: 'level', DeveloperOnlyAttribute: true };
    const live = (name: string) => standard(name, { DeveloperOnlyAttribute: true });
    expect(compare([dev], [read[0], live('dev:custom:level')])).toEqual([]);
    expect(compare([dev], [read[0], live('custom:level')])).not.toEqual([]);
  });

  it('leaves a baseline read from AWS as it is', () => {
    expect(compare(read, read.filter((a) => a.Name !== 'name'))).not.toEqual([]);
    expect(compare(read, read)).toEqual([]);
    expect(compare(read, [...read, standard('custom:extra')])).not.toEqual([]);
  });
});

describe('a container the read omits (#8993)', () => {
  const ignorePaths = ['Code.ZipFile', 'Code.S3Bucket'];
  const found = (type: string, state: Record<string, unknown>, aws: Record<string, unknown>) =>
    calculateResourceDrift(state, aws, { resourceType: type, ignorePaths }).map((d) => d.path);
  const FUNCTION = 'AWS::Lambda::Function';

  it('is no drift when every member of a function Code is unreadable', () => {
    expect(found(FUNCTION, { Code: { ZipFile: 'x' } }, {})).toEqual([]);
    expect(found(FUNCTION, { Code: { ZipFile: 'x', S3Bucket: 'b' } }, {})).toEqual([]);
  });

  it('is drift when a readable member went with it, or it was sent empty', () => {
    expect(found(FUNCTION, { Code: { ZipFile: 'x', ImageUri: 'i' } }, {})).toEqual(['Code']);
    expect(found(FUNCTION, { Code: { ImageUri: 'i' } }, {})).toEqual(['Code']);
    expect(found(FUNCTION, { Code: {} }, {})).toEqual(['Code']);
  });

  it('is no drift under the paths the Lambda provider itself names', () => {
    const paths = new LambdaFunctionProvider().getDriftUnknownPaths();
    for (const Code of [{ ZipFile: 'x' }, { S3Bucket: 'b', S3Key: 'k' }]) {
      expect(
        calculateResourceDrift({ Code }, {}, { resourceType: FUNCTION, ignorePaths: paths })
      ).toEqual([]);
    }
  });

  it.each([
    ['template', { LoginProfile: { Password: 'p' } }],
    ['snapshot', { LoginProfile: { PasswordResetRequired: false } }],
  ])('reports a console login deleted outside cdkd against the %s', (_baseline, state) => {
    const declared = { LoginProfile: { Password: 'p' } };
    const paths = new IAMUserGroupProvider().getDriftUnknownPaths('AWS::IAM::User', declared);
    expect(paths).toContain('LoginProfile.PasswordResetRequired');
    expect(
      calculateResourceDrift(state, {}, { resourceType: 'AWS::IAM::User', ignorePaths: paths }).map(
        (d) => d.path
      )
    ).toEqual(['LoginProfile']);
  });
});

/** The pairs read on real AWS (us-east-1, 2026-12-23): they guard the rows themselves. */
describe('the measured pairs', () => {
  const rule = { RuleName: 'd', TargetBackupVault: 'v' };
  const key = { ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' } };
  const patch = { ApproveAfterDays: 7 };
  const client = (list: string, values: string[]) => ({ [list]: values });
  const policy = (Cookies: string[]) => ({
    CachePolicyConfig: {
      ParametersInCacheKeyAndForwardedToOrigin: { CookiesConfig: { Cookies } },
    },
  });
  const origin = (Cookies: string[]) => ({
    OriginRequestPolicyConfig: { CookiesConfig: { Cookies } },
  });
  const local = (service: string, resource: string) =>
    `arn:aws:${service}:us-east-1:${ACCOUNT}:${resource}`;
  const scopes = (...names: string[]) => ({
    Scopes: names.map((n) => ({ ScopeName: n, ScopeDescription: n })),
  });
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    [
      'AWS::Backup::BackupPlan',
      { BackupPlan: { BackupPlanRule: [rule] } },
      {
        BackupPlan: {
          BackupPlanRule: [
            {
              ...rule,
              CompletionWindowMinutes: 10080,
              StartWindowMinutes: 480,
              ScheduleExpression: 'cron(0 5 ? * * *)',
              ScheduleExpressionTimezone: 'Etc/UTC',
              RecoveryPointTags: {},
              CopyActions: [],
            },
          ],
        },
      },
    ],
    [
      'AWS::S3::Bucket',
      { BucketEncryption: { ServerSideEncryptionConfiguration: [key] } },
      {
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            {
              ...key,
              BucketKeyEnabled: false,
              BlockedEncryptionTypes: { EncryptionType: ['SSE-C'] },
            },
          ],
        },
      },
    ],
    [
      'AWS::SSM::PatchBaseline',
      { ApprovalRules: { PatchRules: [patch] } },
      {
        ApprovalRules: {
          PatchRules: [{ ...patch, EnableNonSecurity: false, ComplianceLevel: 'UNSPECIFIED' }],
        },
      },
    ],
    [
      'AWS::Batch::ComputeEnvironment',
      { Type: 'managed', State: 'enabled', ComputeResources: { Type: 'fargate' } },
      { Type: 'MANAGED', State: 'ENABLED', ComputeResources: { Type: 'FARGATE' } },
    ],
    [
      'AWS::SES::ConfigurationSetEventDestination',
      { EventDestination: { MatchingEventTypes: ['send', 'renderingFailure'] } },
      { EventDestination: { MatchingEventTypes: ['RENDERING_FAILURE', 'SEND'] } },
    ],
    ['AWS::Lambda::Function', { DeadLetterConfig: {} }, {}],
    ['AWS::Scheduler::Schedule', { Target: { Arn: 'a', SqsParameters: {} } }, { Target: { Arn: 'a' } }],
    ['AWS::CloudFront::CachePolicy', policy(['session', 'lang', 'ab']), policy(['ab', 'session', 'lang'])],
    [
      'AWS::CloudFront::OriginRequestPolicy',
      origin(['session', 'lang', 'ab']),
      origin(['ab', 'session', 'lang']),
    ],
    [
      'AWS::ECS::Service',
      { Cluster: 'c', TaskDefinition: 'f:1' },
      { Cluster: local('ecs', 'cluster/c'), TaskDefinition: local('ecs', 'task-definition/f:1') },
    ],
    ['AWS::Lambda::Alias', { FunctionName: 'f' }, { FunctionName: local('lambda', 'function:f') }],
    [
      'AWS::Lambda::Url',
      { TargetFunctionArn: 'f' },
      { TargetFunctionArn: local('lambda', 'function:f') },
    ],
    ['AWS::Cognito::UserPoolResourceServer', scopes('w', 'm', 'a'), scopes('a', 'w', 'm')],
    [
      'AWS::Cognito::UserPoolClient',
      client('SupportedIdentityProviders', ['Google', 'COGNITO', 'Facebook']),
      client('SupportedIdentityProviders', ['COGNITO', 'Facebook', 'Google']),
    ],
    [
      'AWS::Cognito::UserPoolClient',
      client('CallbackURLs', ['z', 'a', 'm']),
      client('CallbackURLs', ['a', 'm', 'z']),
    ],
  ])('%s', (type, sent, read) => {
    expect(drift(type, sent, read)).toEqual([]);
  });
});

describe('legacy S3 replication selectors', () => {
  const type = 'AWS::S3::Bucket';
  const rule = (scope: object) => ({
    ReplicationConfiguration: { Rules: [{ Status: 'Disabled', ...scope }] },
  });

  it('accepts only the omitted prefix default alongside a generated rule ID', () => {
    const filled = rule({ Id: 'generated', Prefix: '' });
    expect(drift(type, rule({}), filled)).toEqual([]);
    expect(drift(type, rule({}), rule({ Id: 'generated', Prefix: 'outside/' }))).not.toEqual([]);
    expect(drift(type, rule({ Prefix: 'archive/' }), filled)).not.toEqual([]);
    expect(drift(type, rule({ Id: 'declared' }), filled)).not.toEqual([]);
    expect(drift(type, rule({}), rule({ Status: 'Enabled', Prefix: '' }))).not.toEqual([]);
  });

  it('detects the loss of an observed empty prefix even when the template omits it', () => {
    const changes = calculateResourceDrift(rule({ Prefix: '' }), rule({}), {
      resourceType: type,
      unionWalkObjects: true,
      declaredProperties: rule({}),
    });
    expect(changes).not.toEqual([]);
  });
});

describe('a value AWS filled in that a baseline can also hold', () => {
  const encryption = (extra: object) => ({
    BucketEncryption: {
      ServerSideEncryptionConfiguration: [
        { ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' }, ...extra },
      ],
    },
  });
  const blocked = (...EncryptionType: string[]) =>
    encryption({ BlockedEncryptionTypes: { EncryptionType } });
  const compare = (snapshot: Record<string, unknown>, aws: Record<string, unknown>) =>
    calculateResourceDrift(snapshot, aws, {
      resourceType: 'AWS::S3::Bucket',
      unionWalkObjects: true,
      declaredProperties: encryption({}),
    }).map((change) => change.path);

  it('reports SSE-C no longer blocked against a snapshot that holds the block', () => {
    expect(compare(blocked('SSE-C'), blocked('SSE-C'))).toEqual([]);
    expect(compare(blocked('SSE-C'), encryption({}))).not.toEqual([]);
    expect(compare(blocked('SSE-C'), blocked('NONE'))).not.toEqual([]);
    expect(compare(encryption({}), blocked('NONE'))).not.toEqual([]);
  });

  it.each([
    ['another algorithm', { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
    ['a bucket key turned on', { BucketKeyEnabled: true }],
  ])('keeps the block in what --accept records beside %s', (_what, change) => {
    const live = encryption({ BlockedEncryptionTypes: { EncryptionType: ['SSE-C'] }, ...change });
    for (const unionWalkObjects of [false, true]) {
      const [drifted] = calculateResourceDrift(encryption({}), live, {
        resourceType: 'AWS::S3::Bucket',
        unionWalkObjects,
        declaredProperties: encryption({}),
      });
      expect(JSON.stringify(drifted?.awsValue)).toContain('SSE-C');
    }
  });

  it('reports a multi-Region key alias naming another Region', () => {
    const id = 'mrk-1234';
    const arn = `arn:aws:kms:us-west-2:${ACCOUNT}:key/${id}`;
    expect(drift('AWS::KMS::Alias', { TargetKeyId: arn }, { TargetKeyId: id })).not.toEqual([]);
  });

  it('reads the network mode from the template, not from AWS', () => {
    const task = (mapping: object) => ({
      ContainerDefinitions: [{ PortMappings: [{ ContainerPort: 80, ...mapping }] }],
    });
    expect(
      drift('AWS::ECS::TaskDefinition', task({}), {
        NetworkMode: 'host',
        ...task({ HostPort: 80, Protocol: 'tcp' }),
      })
    ).not.toEqual([]);
  });
});

describe('the ARNs that name the scope of a bare name', () => {
  it('takes the resource itself, never another ARN it records', () => {
    const own = 'arn:aws:ecs:us-east-1:000000000000:service/c/s';
    const other = 'arn:aws:sns:us-east-1:222222222222:t';
    expect(ownArnsOf({ physicalId: own, attributes: { SnsTopicArn: other } })).toEqual([own]);
    expect(ownArnsOf({ physicalId: 'p', attributes: { Arn: own, Name: 'p' } })).toEqual([own]);
    expect(ownArnsOf({ physicalId: 'p' })).toEqual([]);
  });

  const project = (EncryptionKey: string) => ({ EncryptionKey });
  const keyArn = `arn:aws:kms:us-east-1:${ACCOUNT}:key/1234`;
  const Arn = `arn:aws:codebuild:us-east-1:${ACCOUNT}:project/p`;

  it.each([
    [{ Arn }, []],
    [{}, ['EncryptionKey']],
  ])('reaches the comparator of cdkd drift (attributes %j)', async (attributes, expected) => {
    const changes = await computeDriftChanges({
      resource: {
        physicalId: 'p',
        resourceType: 'AWS::CodeBuild::Project',
        properties: project('1234'),
        attributes,
      },
      logicalId: 'Project',
      provider: {} as ResourceProvider,
      comparisonBaseline: project('1234'),
      aws: project(keyArn),
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path)).toEqual(expected);
  });

  it.each([
    [[Arn], []],
    [undefined, ['EncryptionKey']],
  ])('reaches the check after a revert (own ARNs %j)', (ownArns, expected) => {
    const paths = sentDiffPaths(
      project('1234'),
      project(keyArn),
      ['EncryptionKey'],
      {},
      'AWS::CodeBuild::Project',
      project('1234'),
      undefined,
      'p',
      ownArns
    );
    expect(paths).toEqual(expected);
  });
});
