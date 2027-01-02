import { scalarTypeTreeFor } from '../../../src/provisioning/schema-scalar-coerce.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import {
  ARN_LIST_READ_AS_NAMES,
  FILLED_LIST_ELEMENTS,
  FILLED_WHEN_EMPTY,
  LOCAL_ONLY_TYPES,
  TAG_MAP_TYPES,
  TEXT_SPELLING_PATHS,
  type TextSpelling,
} from '../../../src/analyzer/drift-aws-spellings.js';
import { POLICY_TEXT_KEYS } from '../../../src/analyzer/drift-verbatim-paths.js';

/**
 * go-to-k/cdkd#8997: the rows added from the measurement of the integ fixtures, each driven both
 * ways from its own table: what AWS wrote is no drift, and any other value still is.
 */
type Bag = Record<string, unknown>;

/** Whether the template baseline and the snapshot each report a drift; both must agree. */
function drifted(type: string, state: Bag, aws: Bag, declared: Bag = state): boolean {
  const [template, snapshot] = [false, true].map(
    (unionWalkObjects) =>
      calculateResourceDrift(state, aws, {
        resourceType: type,
        unionWalkObjects,
        declaredProperties: declared,
      }).length > 0
  );
  expect(template, 'the template baseline agrees with the snapshot').toBe(snapshot);
  return template!;
}

const nest = (path: readonly string[], value: unknown): Bag =>
  path.reduceRight<unknown>((inner, key) => ({ [key === '*' ? 'Key1' : key]: inner }), value) as Bag;

describe('strings AWS stores in its own form', () => {
  const FORMS: Record<
    TextSpelling,
    { sent: unknown; read: unknown; others: unknown[] }
  > = {
    'lower-case': { sent: 'MyName', read: 'myname', others: ['myname2', 'MYNAME', 'MyNam'] },
    'trailing-dot': { sent: 'a.internal', read: 'a.internal.', others: ['b.internal.', 'a.internal..'] },
    'zone-name': {
      sent: 'Example.NET',
      read: 'example.net.',
      others: ['example.org.', 'example.net..', 'Example.NET.'],
    },
    'trailing-newline': { sent: 'KEY', read: 'KEY\n', others: ['KEY2\n', 'KEY\n\n', 'KEY '] },
    'full-version': { sent: '15', read: '15.17', others: ['16.1', '150.1', '1.5', '14'] },
    'cost-expression': {
      sent: '{"And":[{"Tags":{"Key":"team","Values":["a-1e123-1234567890123456"],"MatchOptions":null}},{"Tags":{"Key":"aws:x","Values":["b"]}}]}',
      read: '{\n "And" : [ {"Tags":{"Key":"user:team","Values":["a-1e123-1234567890123456"]}}, {"Tags":{"Key":"aws:x","Values":["b"]}} ]\n}',
      others: [
        '{"And":[{"Tags":{"Key":"user:team","Values":["a-1e123-1234567890123457"]}},{"Tags":{"Key":"aws:x","Values":["b"]}}]}',
        '{"And":[{"Tags":{"Key":"aws:team","Values":["a-1e123-1234567890123456"]}},{"Tags":{"Key":"aws:x","Values":["b"]}}]}',
        '{"Tags":{"Key":"user:team","Values":["a-1e123-1234567890123456"]}}',
        'not json',
      ],
    },
    'scalar-text': { sent: 1, read: '1', others: ['01', '2', 'true'] },
  };
  const rows = Object.entries(TEXT_SPELLING_PATHS).flatMap(([type, list]) =>
    list.map((row) => ({ type, ...row }))
  );

  it.each(rows)('$type $path ($as)', ({ type, path, as }) => {
    const { sent, read, others } = FORMS[as];
    expect(drifted(type, nest(path, sent), nest(path, read))).toBe(false);
    expect(drifted(type, nest(path, read), nest(path, read))).toBe(false);
    for (const other of others) {
      expect(drifted(type, nest(path, sent), nest(path, other)), String(other)).toBe(true);
    }
    // A snapshot in AWS's own spelling is not loosened the other way round.
    if (as !== 'scalar-text') {
      expect(drifted(type, nest(path, read), nest(path, sent))).toBe(true);
    }
    expect(drifted(type, nest(path, sent), {})).toBe(true);
  });

  it('keeps an exact version compared', () => {
    const version = (EngineVersion: string) => ({ EngineVersion });
    expect(drifted('AWS::RDS::DBInstance', version('15.4'), version('15.17'))).toBe(true);
    expect(drifted('AWS::RDS::DBInstance', version('15.1'), version('15.17'))).toBe(true);
    expect(drifted('AWS::RDS::DBInstance', version(''), version('15.17'))).toBe(true);
    expect(drifted('AWS::ElastiCache::CacheCluster', version('7.1'), version('7.1.0'))).toBe(false);
  });

  it('folds no other type', () => {
    expect(drifted('AWS::SQS::Queue', { QueueName: 'Q' }, { QueueName: 'q' })).toBe(true);
    expect(drifted('AWS::S3::Bucket', { DomainName: 'a' }, { DomainName: 'a.' })).toBe(true);
  });
});

describe('tags sent as a map and read as a list', () => {
  const list = (tags: Record<string, unknown>) =>
    Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));

  it.each([...TAG_MAP_TYPES])('%s', (type) => {
    const sent = { env: 'dev', team: 'data' };
    const Tags = (value: unknown) => ({ Tags: value });
    expect(drifted(type, Tags(sent), Tags(list({ team: 'data', env: 'dev' })))).toBe(false);
    expect(drifted(type, Tags(list(sent)), Tags(list(sent)))).toBe(false);
    expect(drifted(type, Tags(sent), Tags(list({ env: 'dev' })))).toBe(true);
    expect(drifted(type, Tags(sent), Tags(list({ env: 'prod', team: 'data' })))).toBe(true);
    expect(drifted(type, Tags(sent), Tags(list({ ...sent, added: 'x' })))).toBe(true);
    expect(drifted(type, Tags(sent), Tags([]))).toBe(true);
    expect(drifted(type, Tags(sent), {})).toBe(true);
  });
});

describe('a list sent empty that AWS fills', () => {
  const rows = Object.entries(FILLED_WHEN_EMPTY).flatMap(([type, keys]) =>
    Object.entries(keys).map(([key, value]) => ({ type, key, value }))
  );

  it.each(rows)('$type $key', ({ type, key, value }) => {
    expect(drifted(type, { [key]: [] }, { [key]: value })).toBe(false);
    expect(drifted(type, { [key]: [] }, { [key]: [{ ReadWriteType: 'WriteOnly' }] })).toBe(true);
    expect(drifted(type, { [key]: value }, { [key]: [] })).toBe(true);
    expect(drifted(type, { [key]: [{ ReadWriteType: 'WriteOnly' }] }, { [key]: value })).toBe(true);
  });
});

describe('list elements AWS adds beside the declared ones', () => {
  const rows = Object.entries(FILLED_LIST_ELEMENTS).flatMap(([type, list]) =>
    list.flatMap(({ path, within, elements }) =>
      elements.map((element) => ({ type, path, within, elements, element, name: element['Name'] }))
    )
  );
  const own = { Name: 'DECLARED', Status: 'ENABLED', Value: 'v' };
  type Row = (typeof rows)[number];
  const bagOf = ({ path, within }: Row, items: readonly unknown[]): Bag => {
    const [head, star, tail] = path;
    return star === undefined
      ? { [head!]: items }
      : { [head!]: [{ ...(within && { [within.key]: within.value }), [tail!]: items }] };
  };

  it.each(rows)('$type $name: as added no drift, changed or removed it is', (row) => {
    const { type, elements, element } = row;
    const sent = bagOf(row, [own]);
    const read = [...elements, own];
    expect(drifted(type, sent, bagOf(row, read))).toBe(false);
    const changed = read.map((e) => (e === element ? { ...element, Status: 'X', Value: 'X' } : e));
    expect(drifted(type, sent, bagOf(row, changed))).toBe(true);
    // A baseline that holds the element, declared or captured, keeps it compared.
    const held = bagOf(row, [own, element]);
    expect(drifted(type, held, bagOf(row, [own, element]))).toBe(false);
    expect(drifted(type, held, bagOf(row, [own]))).toBe(true);
    expect(
      drifted(type, held, bagOf(row, [own, { ...element, Status: 'X', Value: 'X' }]))
    ).toBe(true);
  });

  it.each(rows.filter((r) => r.element === r.elements[0]))(
    '$type: an unknown element, a lost one and a changed one are drift',
    (row) => {
      const sent = bagOf(row, [own]);
      const read = (...items: unknown[]) => bagOf(row, [...row.elements, ...items]);
      expect(drifted(row.type, sent, read(own, { Name: 'OTHER', Status: 'ENABLED' }))).toBe(true);
      expect(drifted(row.type, sent, read())).toBe(true);
      expect(drifted(row.type, sent, read({ ...own, Status: 'DISABLED' }))).toBe(true);
    }
  );

  it('keeps the added elements in what --accept records beside a real change', () => {
    const elements = FILLED_LIST_ELEMENTS['AWS::GuardDuty::Detector']![0]!.elements;
    const Features = [...elements, { ...own, Status: 'DISABLED' }];
    const [change] = calculateResourceDrift(
      { Features: [own] },
      { Features },
      { resourceType: 'AWS::GuardDuty::Detector' }
    );
    expect(change?.awsValue).toHaveLength(Features.length);
  });

  it('folds only the option it was measured on', () => {
    const { path, elements } = FILLED_LIST_ELEMENTS['AWS::RDS::OptionGroup']![0]!;
    const option = (OptionName: string, settings: unknown[]) => ({
      [path[0]!]: [{ OptionName, OptionSettings: settings }],
    });
    const type = 'AWS::RDS::OptionGroup';
    expect(drifted(type, option('OTHER', [own]), option('OTHER', [own, ...elements]))).toBe(true);
  });
});

describe('a policy held as JSON text', () => {
  const statement = {
    Sid: 'S',
    Effect: 'Allow',
    Principal: { Service: ['route53.amazonaws.com'] },
    Action: ['logs:PutLogEvents', 'logs:CreateLogStream'],
    Resource: '*',
  };
  const doc = (over: object = {}, beside: object = {}) =>
    JSON.stringify({ Version: '2012-10-17', Statement: [{ ...statement, ...over }], ...beside });

  it.each(Object.entries(POLICY_TEXT_KEYS).flatMap(([type, keys]) => keys.map((k) => [type, k])))(
    '%s %s',
    (type, key) => {
      const compare = (read: string) => drifted(type!, { [key!]: doc() }, { [key!]: read });
      expect(compare(doc({ Principal: { Service: 'route53.amazonaws.com' } }))).toBe(false);
      const reversed = { Action: [...statement.Action].reverse() };
      const unwrapped = { Principal: { Service: 'route53.amazonaws.com' }, ...reversed };
      expect(compare(doc(unwrapped))).toBe(false);
      expect(compare(doc({ Principal: { Service: 'other.amazonaws.com' } }))).toBe(true);
      expect(compare(doc({ Action: 'logs:PutLogEvents' }))).toBe(true);
      expect(compare(doc({ Principal: { AWS: 'route53.amazonaws.com' } }))).toBe(true);
      expect(compare(doc({ Principal: '*' }))).toBe(true);
      expect(compare(doc({ Effect: 'Deny' }))).toBe(true);
      expect(compare(doc({ Condition: { StringEquals: { a: 'b' } } }))).toBe(true);
      expect(compare(doc({}, { Version: '2008-10-17' }))).toBe(true);
      expect(compare('not json')).toBe(true);
    }
  );
});

describe('a name in the only account AWS accepts', () => {
  it('takes the types whose name can be from nowhere else', () => {
    expect([...LOCAL_ONLY_TYPES].sort()).toEqual([
      'AWS::EC2::Instance',
      'AWS::Glue::Crawler',
      'AWS::KMS::Alias',
    ]);
  });

  it('matches a global IAM ARN by name', () => {
    const role = (Role: string) => ({ Role });
    const arn = 'arn:aws:iam::000000000000:role/service-role/r';
    expect(drifted('AWS::Glue::Crawler', role(arn), role('service-role/r'))).toBe(false);
    expect(drifted('AWS::Glue::Crawler', role(arn), role('r'))).toBe(true);
  });
});

describe('a Lightsail disk', () => {
  const type = 'AWS::Lightsail::Instance';
  const bag = (disk: Bag): Bag => ({ InstanceName: 'i', Hardware: { Disks: [disk] } });
  const sent = { DiskName: 'd', Path: '/dev/xvdf' };
  const read = {
    ...sent,
    SizeInGb: '8',
    IOPS: 100,
    AttachedTo: 'i',
    AttachmentState: 'attached',
    IsSystemDisk: false,
  };

  it('is told apart by its name and path', () => {
    expect(drifted(type, bag(sent), bag(read))).toBe(false);
    expect(drifted(type, bag(sent), bag({ ...read, DiskName: 'e' }))).toBe(true);
    expect(drifted(type, bag(sent), bag({ ...read, Path: '/dev/xvdg' }))).toBe(true);
    expect(drifted(type, bag(sent), bag({ ...read, AttachedTo: 'j' }))).toBe(true);
    expect(drifted(type, bag(sent), bag({ ...read, AttachmentState: 'detached' }))).toBe(true);
    expect(drifted(type, bag({ ...sent, SizeInGb: '20' }), bag(read))).toBe(true);
  });

  it('keeps the size a snapshot holds compared: the disk can be replaced under its name', () => {
    const held = { ...sent, SizeInGb: '8', IOPS: 100 };
    expect(drifted(type, bag(held), bag(read), bag(sent))).toBe(false);
    expect(drifted(type, bag(held), bag({ ...read, SizeInGb: '32' }), bag(sent))).toBe(true);
    expect(drifted(type, bag(held), bag({ ...read, IOPS: 3000 }), bag(sent))).toBe(true);
  });

  it('keeps the size of every disk in what --accept records beside a changed one', () => {
    const disks = (...list: Bag[]): Bag => ({ Hardware: { Disks: list } });
    const second = { DiskName: 'e', Path: '/dev/xvdg' };
    const live = disks({ ...sent, SizeInGb: '8' }, { DiskName: 'f', Path: '/dev/xvdg' });
    const [change] = calculateResourceDrift(disks(sent, second), live, { resourceType: type });
    expect(JSON.stringify(change!.awsValue)).toContain('"SizeInGb":"8"');
    const left = disks({ ...sent, SizeInGb: '8' });
    const [removed] = calculateResourceDrift(disks(sent, second), left, { resourceType: type });
    expect(JSON.stringify(removed!.awsValue)).toContain('"SizeInGb":"8"');
  });
});

describe('a Lightsail port', () => {
  it('reads back restricted to the one source the template names, as measured', () => {
    const type = 'AWS::Lightsail::Instance';
    const ports = (...list: Bag[]): Bag => ({ Networking: { Ports: list } });
    const at = (port: number, over: Bag = {}): Bag => ({
      FromPort: port,
      ToPort: port,
      Protocol: 'tcp',
      ...over,
    });
    const read = (port: number, over: Bag): Bag => ({
      ...at(port),
      AccessDirection: 'inbound',
      AccessFrom: 'Custom',
      AccessType: 'public',
      CidrListAliases: [],
      Cidrs: [],
      Ipv6Cidrs: [],
      CommonName: '',
      ...over,
    });
    const everyone = {
      AccessFrom: 'Anywhere (0.0.0.0/0 and ::/0)',
      Cidrs: ['0.0.0.0/0'],
      Ipv6Cidrs: ['::/0'],
    };
    const own = [
      { CidrListAliases: ['lightsail-connect'] },
      { Ipv6Cidrs: ['2001:db8::/64'] },
      { Cidrs: ['192.0.2.44/32'] },
    ];
    const sent = ports(at(22, own[0]), at(80, own[1]), at(443), at(8080, own[2]));
    const live = [read(443, everyone), read(8080, own[2]!), read(80, own[1]!), read(22, own[0]!)];
    expect(drifted(type, sent, ports(...live))).toBe(false);
    live[1] = read(8080, { ...own[2], Ipv6Cidrs: ['::/0'] });
    expect(drifted(type, sent, ports(...live))).toBe(true);
    live[1] = read(8080, everyone);
    expect(drifted(type, sent, ports(...live))).toBe(true);
  });

  const type = 'AWS::Lightsail::Instance';
  const bag = (port: Bag): Bag => ({ InstanceName: 'i', Networking: { Ports: [port] } });
  const sent = { FromPort: 22, ToPort: 22, Protocol: 'tcp' };
  const open = {
    AccessFrom: 'Anywhere (0.0.0.0/0 and ::/0)',
    CidrListAliases: [],
    Cidrs: ['0.0.0.0/0'],
    Ipv6Cidrs: ['::/0'],
  };
  const beside = { AccessDirection: 'inbound', AccessType: 'public', CommonName: '' };

  it('is open to everyone only where the template names no source', () => {
    expect(drifted(type, bag(sent), bag({ ...sent, ...beside, ...open }))).toBe(false);
    const own = { ...sent, Cidrs: ['192.0.2.44/32'] };
    const read = { ...own, ...beside, AccessFrom: 'Custom', CidrListAliases: [], Ipv6Cidrs: [] };
    expect(drifted(type, bag(read), bag(read), bag(own))).toBe(false);
    for (const added of [{ Ipv6Cidrs: ['::/0'] }, { Cidrs: ['192.0.2.44/32', '0.0.0.0/0'] }]) {
      expect(drifted(type, bag(read), bag({ ...read, ...added }), bag(own))).toBe(true);
      expect(drifted(type, bag(own), bag({ ...read, ...added }), bag(own))).toBe(true);
    }
  });
});

describe('the qualifier of a function URL', () => {
  const type = 'AWS::Lambda::Url';
  const arn = 'arn:aws:lambda:us-east-1:123456789012:function:fn';
  const sent = { TargetFunctionArn: arn, Qualifier: 'live', AuthType: 'NONE' };
  const read = (target: string): Bag => ({ TargetFunctionArn: target, AuthType: 'NONE' });

  it('is read back at the end of the ARN', () => {
    expect(drifted(type, sent, read(`${arn}:live`))).toBe(false);
    expect(drifted(type, sent, read(`${arn}:other`))).toBe(true);
    expect(drifted(type, sent, read(`${arn}2:live`))).toBe(true);
    expect(drifted(type, { ...sent, Qualifier: '' }, read(`${arn}:live`))).toBe(true);
    const named = { ...sent, TargetFunctionArn: 'live' };
    const nameOf = (target: string) =>
      calculateResourceDrift(named, read(target), { resourceType: type, ownArns: [arn] });
    expect(nameOf(`${arn.replace(/fn$/, 'live')}:live`)).toEqual([]);
    expect(nameOf(`${arn}:live`)).toHaveLength(1);
    // A URL on the function itself, not on its alias.
    expect(nameOf(arn.replace(/fn$/, 'live')).map((d) => d.path)).toContain('Qualifier');
    expect(drifted(type, sent, read(arn))).toBe(true);
    const same = { ...sent, TargetFunctionArn: arn.replace(/fn$/, 'live') };
    expect(drifted(type, same, read(`${same.TargetFunctionArn}:live`))).toBe(false);
    const both = { ...sent, TargetFunctionArn: `${arn}:live` };
    expect(drifted(type, both, read(`${arn}:live`))).toBe(false);
    const { Qualifier: _none, ...unqualified } = sent;
    expect(drifted(type, unqualified, read(`${arn}:live`))).toBe(true);
  });
});

describe('the order AWS returns', () => {
  it('does not decide whether an added GuardDuty feature holds its default', () => {
    const type = 'AWS::GuardDuty::Detector';
    const sent = { Features: [{ Name: 'RDS_LOGIN_EVENTS', Status: 'ENABLED' }] };
    const agents = ['EKS_ADDON_MANAGEMENT', 'EC2_AGENT_MANAGEMENT', 'ECS_FARGATE_AGENT_MANAGEMENT'];
    const read = (status: string): Bag => ({
      Features: [
        {
          Status: 'DISABLED',
          AdditionalConfiguration: agents.map((Name) => ({ Status: status, Name })),
          Name: 'RUNTIME_MONITORING',
        },
        {
          Status: 'ENABLED',
          AdditionalConfiguration: [{ Name: 'RDS_DATA_RISK', Status: 'ENABLED' }],
          Name: 'RDS_LOGIN_EVENTS',
        },
      ],
    });
    expect(drifted(type, sent, read('DISABLED'))).toBe(false);
    expect(drifted(type, sent, read('ENABLED'))).toBe(true);
  });

  it('does not decide whether a declared GuardDuty feature is as declared', () => {
    const type = 'AWS::GuardDuty::Detector';
    const agent = (Name: string, Status = 'ENABLED'): Bag => ({ Name, Status });
    const feature = (...agents: Bag[]): Bag => ({
      Name: 'RUNTIME_MONITORING',
      Status: 'ENABLED',
      AdditionalConfiguration: agents,
    });
    const [ec2, eks] = [agent('EC2_AGENT_MANAGEMENT'), agent('EKS_ADDON_MANAGEMENT')];
    const added = { Name: 'S3_DATA_EVENTS', Status: 'ENABLED' };
    const sent = { Features: [feature(ec2, eks)] };
    expect(drifted(type, sent, { Features: [added, feature(eks, ec2)] })).toBe(false);
    const off = agent('EC2_AGENT_MANAGEMENT', 'DISABLED');
    expect(drifted(type, sent, { Features: [added, feature(eks, off)] })).toBe(true);
  });

  it('does not decide which option the added settings belong to', () => {
    const type = 'AWS::RDS::OptionGroup';
    const audit = { OptionName: 'MARIADB_AUDIT_PLUGIN', OptionSettings: [{ Name: 'SERVER_AUDIT_EVENTS', Value: 'CONNECT' }] };
    const cache = { OptionName: 'MEMCACHED', OptionSettings: [{ Name: 'CHUNK_SIZE', Value: '48' }] };
    const read = (logging: string): Bag => ({
      OptionConfigurations: [
        cache,
        {
          ...audit,
          OptionSettings: [
            { Name: 'SERVER_AUDIT_LOGGING', Value: logging },
            ...audit.OptionSettings,
          ],
        },
      ],
    });
    const sent = { OptionConfigurations: [audit, cache] };
    expect(drifted(type, sent, read('ON'))).toBe(false);
    expect(drifted(type, sent, read('OFF'))).toBe(true);
    const removed = { OptionConfigurations: (read('ON')['OptionConfigurations'] as Bag[]).slice(1) };
    const [change] = calculateResourceDrift(sent, removed, { resourceType: type });
    expect(JSON.stringify(change!.awsValue)).toContain('SERVER_AUDIT_LOGGING');
  });

  it('takes the settings of an audit option declared with none', () => {
    const type = 'AWS::RDS::OptionGroup';
    const bag = (over: Bag): Bag => ({
      OptionConfigurations: [{ OptionName: 'MARIADB_AUDIT_PLUGIN', ...over }],
    });
    const settings = (logging: string): Bag => ({
      OptionSettings: [{ Name: 'SERVER_AUDIT_LOGGING', Value: logging }],
    });
    expect(drifted(type, bag({}), bag(settings('ON')))).toBe(false);
    expect(drifted(type, bag({}), bag(settings('OFF')))).toBe(true);
  });

  it('gives a classic listener the instance protocol of its own protocol', () => {
    const type = 'AWS::ElasticLoadBalancing::LoadBalancer';
    const bag = (over: Bag): Bag => ({ Listeners: [{ LoadBalancerPort: '1', ...over }] });
    for (const Protocol of ['HTTP', 'HTTPS', 'TCP', 'SSL']) {
      for (const InstanceProtocol of ['HTTP', 'HTTPS', 'TCP', 'SSL']) {
        expect(drifted(type, bag({ Protocol }), bag({ Protocol, InstanceProtocol }))).toBe(
          Protocol !== InstanceProtocol
        );
      }
    }
    const read = { Protocol: 'http', InstanceProtocol: 'HTTP' };
    expect(drifted(type, bag({ Protocol: 'http' }), bag(read))).toBe(false);
  });

  it('does not keep the added settings beside a sibling option in another order', () => {
    const type = 'AWS::RDS::OptionGroup';
    const own = [{ Name: 'SERVER_AUDIT_EVENTS', Value: 'CONNECT' }];
    const groups = ['sg-aaaaaaaa', 'sg-bbbbbbbb'];
    const bag = (settings: Bag[], members: string[]): Bag => ({
      OptionConfigurations: [
        { OptionName: 'MARIADB_AUDIT_PLUGIN', OptionSettings: settings },
        { OptionName: 'MEMCACHED', VpcSecurityGroupMemberships: members },
      ],
    });
    const filled = [{ Name: 'SERVER_AUDIT_LOGGING', Value: 'ON' }, ...own];
    expect(drifted(type, bag(own, groups), bag(filled, groups.toReversed()))).toBe(false);
    expect(drifted(type, bag(own, groups), bag(filled, ['sg-aaaaaaaa', 'sg-c']))).toBe(true);
  });

  it('does not decide whether the methods of a cache behavior are the default', () => {
    const type = 'AWS::CloudFront::Distribution';
    const bag = (over: Bag): Bag => ({
      DistributionConfig: { CacheBehaviors: [{ PathPattern: '/a', ...over }] },
    });
    const read = (...methods: string[]) =>
      bag({ AllowedMethods: methods, CachedMethods: ['HEAD', 'GET'] });
    expect(drifted(type, bag({}), read('HEAD', 'GET'))).toBe(false);
    expect(drifted(type, bag({}), read('GET', 'HEAD', 'OPTIONS'))).toBe(true);
  });
});

/** Pairs read on real AWS (us-east-2 and us-west-2, 2026-12-23): they guard the rows themselves. */
describe('every value measured against AWS on an untouched stack', () => {
  const pairs = JSON.parse(
    readFileSync(
      new URL('../../fixtures/drift-measured-pairs-8997.json', import.meta.url),
      'utf8'
    )
  ) as Array<{
    type: string;
    region: string;
    path: string;
    template: unknown;
    aws?: unknown;
    /** AWS adds a member outside any list: only a comparison against a snapshot, which has it, sees it. */
    templateOnly?: true;
  }>;
  const nested = (path: string, value: unknown): Bag =>
    path.split('.').reduceRight<unknown>((v, key) => (v === undefined ? {} : { [key]: v }), value) as Bag;

  it('holds the pairs of about 45 types', () => {
    expect(new Set(pairs.map((p) => p.type)).size).toBeGreaterThanOrEqual(40);
  });

  it.each(pairs)('$type $path', async ({ type, region, path, template, aws, templateOnly }) => {
    const sentScalarTypes = await scalarTypeTreeFor(type);
    // Lightsail names the instance on each disk.
    const beside = { InstanceName: 'cdkm-integ-ccpatch-ls-i' };
    const ownArns = [`arn:aws:svc:${region}:123456789012:thing/self`];
    for (const unionWalkObjects of templateOnly ? [false] : [false, true]) {
      const state = { ...beside, ...nested(path, template) };
      const read = { ...beside, ...nested(path, aws) };
      const options = { resourceType: type, unionWalkObjects, declaredProperties: state, ownArns, sentScalarTypes };
      expect(calculateResourceDrift(state, read, options)).toEqual([]);
    }
  });
});

describe('the target groups of a VPC Lattice listener and rule (#9672)', () => {
  const group = (id: string, own = '123456789012') => `arn:aws:vpc-lattice:us-east-1:${own}:targetgroup/${id}`;
  const forward = (TargetGroupIdentifier: string) => ({ Forward: { TargetGroups: [{ TargetGroupIdentifier, Weight: 1 }] } });

  it.each([
    ['AWS::VpcLattice::Listener', 'DefaultAction'],
    ['AWS::VpcLattice::Rule', 'Action'],
  ])('%s %s: an ARN is read back as the id', (resourceType, key) => {
    const ownArns = ['arn:aws:vpc-lattice:us-east-1:123456789012:service/svc-1/listener/listener-1'];
    const drift = (sent: string, read: string) =>
      calculateResourceDrift({ [key]: forward(sent) }, { [key]: forward(read) }, { resourceType, ownArns });
    expect(drift(group('tg-1'), 'tg-1')).toEqual([]);
    expect(drift(group('tg-1'), 'tg-2')).toHaveLength(1);
  });
});

describe('the template of a Resilience Hub app', () => {
  const type = 'AWS::ResilienceHub::App';
  const common = {
    id: 'appcommon',
    name: 'appcommon',
    type: 'AWS::ResilienceHub::AppCommonAppComponent',
    resourceNames: [],
  };
  const body = (version: unknown, ...appComponents: Bag[]): Bag => ({
    AppTemplateBody: JSON.stringify({ version, resources: [], appComponents }),
  });

  it('gains only the common component', () => {
    const own = { ...common, id: 'own', name: 'own' };
    expect(drifted(type, body('2.0', own), body(2, own, common))).toBe(false);
    expect(drifted(type, body('2.0', common), body(2, common))).toBe(false);
    expect(drifted(type, body('2.0'), body(2, own, common))).toBe(true);
    expect(drifted(type, body('2.0'), body(2, { ...common, resourceNames: ['r'] }))).toBe(true);
    expect(drifted(type, body('2.0'), body(3, common))).toBe(true);
    expect(drifted(type, body('2.0', common), body(2))).toBe(true);
  });
});

describe('what tells one element from another', () => {
  it('is the protocol as well as the port, of a Lightsail port', () => {
    const type = 'AWS::Lightsail::Instance';
    const ports = (...Ports: Bag[]): Bag => ({ Networking: { Ports } });
    const port = (Protocol: string, over: Bag = {}): Bag => ({ Protocol, FromPort: 53, ToPort: 53, ...over });
    const open = { Cidrs: ['0.0.0.0/0'], Ipv6Cidrs: ['::/0'] };
    const sent = ports(port('tcp', { Cidrs: ['192.0.2.0/24'] }), port('udp'));
    const read = (udp: Bag) =>
      ports(port('tcp', { Cidrs: ['192.0.2.0/24'], Ipv6Cidrs: [] }), port('udp', udp));
    expect(drifted(type, sent, read(open))).toBe(false);
    expect(drifted(type, sent, read({ ...open, Cidrs: ['198.51.100.0/24'] }))).toBe(true);
  });

  it('is the name of a Lightsail disk, whatever its place', () => {
    const type = 'AWS::Lightsail::Instance';
    const disks = (...Disks: Bag[]): Bag => ({ Hardware: { Disks } });
    const [a, b] = [{ DiskName: 'a', Path: '/a' }, { DiskName: 'b', Path: '/b' }];
    const size = { SizeInGb: '8', IOPS: 100 };
    expect(drifted(type, disks(a, b), disks({ ...a, ...size }, { ...b, ...size }))).toBe(false);
    expect(drifted(type, disks(a, b), disks({ ...b, ...size }, { ...a, ...size }))).toBe(false);
    const own = { ...b, SizeInGb: '9' };
    expect(drifted(type, disks(a, own), disks({ ...a, ...size }, { ...b, ...size }))).toBe(true);
  });

  it('keeps a GuardDuty feature you declare at its default', () => {
    const type = 'AWS::GuardDuty::Detector';
    const own = { Name: 'S3_DATA_EVENTS', Status: 'ENABLED' };
    const added = { Name: 'EKS_AUDIT_LOGS', Status: 'ENABLED' };
    expect(drifted(type, { Features: [own] }, { Features: [added, own] })).toBe(false);
    const off = { ...own, Status: 'DISABLED' };
    expect(drifted(type, { Features: [own] }, { Features: [added, off] })).toBe(true);
  });

  it('is a number, for a version sent by its leading numbers', () => {
    const sent = { EngineVersion: 'aurora' };
    expect(drifted('AWS::RDS::DBCluster', sent, { EngineVersion: 'aurora.1' })).toBe(true);
  });
});

describe('the measured pairs', () => {
  const behavior = { PathPattern: '/api/*', TargetOriginId: 'o', ViewerProtocolPolicy: 'allow-all' };
  const origin = {
    Id: 'o',
    DomainName: 'legacy.example.com',
    CustomOriginConfig: { OriginProtocolPolicy: 'https-only' },
  };
  const distribution = (over: Bag) => ({ DistributionConfig: over });
  const container = { Name: 'main', Image: 'i', Essential: true };

  it.each<[string, Bag, Bag]>([
    [
      'AWS::CloudFront::Distribution',
      distribution({
        CacheBehaviors: [behavior],
        Origins: [origin, { Id: 's', DomainName: 'b.s3.amazonaws.com', S3OriginConfig: {} }],
      }),
      distribution({
        CacheBehaviors: [
          {
            ...behavior,
            TrustedSigners: { Enabled: false, Quantity: 0 },
            TrustedKeyGroups: { Enabled: false, Quantity: 0 },
            AllowedMethods: ['GET', 'HEAD'],
            CachedMethods: ['GET', 'HEAD'],
            SmoothStreaming: false,
            Compress: false,
            LambdaFunctionAssociations: { Quantity: 0 },
            FunctionAssociations: { Quantity: 0 },
            FieldLevelEncryptionId: '',
            GrpcConfig: { Enabled: false },
          },
        ],
        Origins: [
          {
            ...origin,
            OriginPath: '',
            CustomOriginConfig: {
              HTTPPort: 80,
              HTTPSPort: 443,
              OriginProtocolPolicy: 'https-only',
              OriginReadTimeout: 30,
              OriginKeepaliveTimeout: 5,
              OriginSSLProtocols: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
            },
            ConnectionAttempts: 3,
            ConnectionTimeout: 10,
            OriginShield: { Enabled: false },
            OriginAccessControlId: '',
            OriginCustomHeaders: { Quantity: 0 },
          },
          {
            Id: 's',
            DomainName: 'b.s3.amazonaws.com',
            OriginPath: '',
            S3OriginConfig: { OriginAccessIdentity: '', OriginReadTimeout: 30 },
            ConnectionAttempts: 3,
            ConnectionTimeout: 10,
            OriginShield: { Enabled: false },
            OriginAccessControlId: '',
            OriginCustomHeaders: { Quantity: 0 },
          },
        ],
      }),
    ],
    [
      'AWS::Batch::JobDefinition',
      { EcsProperties: { TaskProperties: [{ Containers: [container] }] } },
      {
        EcsProperties: {
          TaskProperties: [
            {
              Containers: [
                {
                  ...container,
                  MountPoints: [],
                  DependsOn: [],
                  Secrets: [],
                  Command: [],
                  Environment: [],
                  Ulimits: [],
                },
              ],
              PlatformVersion: 'LATEST',
              Volumes: [],
            },
          ],
        },
      },
    ],
    [
      'AWS::ElasticLoadBalancing::LoadBalancer',
      { Listeners: [{ InstancePort: '80', LoadBalancerPort: '80', Protocol: 'HTTP' }] },
      {
        Listeners: [
          {
            PolicyNames: [],
            InstancePort: '80',
            LoadBalancerPort: '80',
            Protocol: 'HTTP',
            InstanceProtocol: 'HTTP',
          },
        ],
      },
    ],
    [
      'AWS::GuardDuty::Detector',
      { Features: [{ Name: 'RDS_LOGIN_EVENTS', Status: 'ENABLED' }] },
      {
        Features: [
          {
            Status: 'DISABLED',
            AdditionalConfiguration: [{ Status: 'DISABLED', Name: 'EKS_ADDON_MANAGEMENT' }],
            Name: 'EKS_RUNTIME_MONITORING',
          },
          {
            Status: 'ENABLED',
            AdditionalConfiguration: [{ Status: 'ENABLED', Name: 'RDS_DATA_RISK' }],
            Name: 'RDS_LOGIN_EVENTS',
          },
          { Status: 'ENABLED', Name: 'S3_DATA_EVENTS' },
        ],
      },
    ],
    [
      'AWS::CertificateManager::AcmeEndpoint',
      { CertificateAuthority: { PublicCertificateAuthority: {} } },
      {},
    ],
    [
      'AWS::WAFv2::IPSet',
      { Addresses: ['192.0.2.0/24', '198.51.100.0/24'] },
      { Addresses: ['198.51.100.0/24', '192.0.2.0/24'] },
    ],
  ])('%s', (type, sent, read) => {
    expect(drifted(type, sent, read)).toBe(false);
  });

  it('reports a signer, a function and a header removed from a distribution', () => {
    const type = 'AWS::CloudFront::Distribution';
    const cases: [Bag, Bag][] = [
      [{ TrustedKeyGroups: ['g'] }, { TrustedKeyGroups: { Enabled: false, Quantity: 0 } }],
      [
        { FunctionAssociations: [{ EventType: 'viewer-request', FunctionARN: 'f' }] },
        { FunctionAssociations: { Quantity: 0 } },
      ],
      [{ Compress: true }, { Compress: false }],
    ];
    for (const [sent, read] of cases) {
      const wrap = (over: Bag) => distribution({ CacheBehaviors: [{ ...behavior, ...over }] });
      expect(drifted(type, wrap(sent), wrap(read)), JSON.stringify(sent)).toBe(true);
    }
    const header = { OriginCustomHeaders: [{ HeaderName: 'X-A', HeaderValue: 'a' }] };
    expect(
      drifted(
        type,
        distribution({ Origins: [{ ...origin, ...header }] }),
        distribution({ Origins: [{ ...origin, OriginCustomHeaders: { Quantity: 0 } }] })
      )
    ).toBe(true);
  });
});

describe('an ARN in a list AWS reads back as the name', () => {
  const rows = Object.entries(ARN_LIST_READ_AS_NAMES).flatMap(([type, paths]) =>
    paths.map(({ path, prefix }) => ({ type, path: path.join('.'), prefix }))
  );
  const bagAt = ([key, ...rest]: string[], value: unknown): unknown =>
    key === undefined ? value : key === '*' ? [bagAt(rest, value)] : { [key]: bagAt(rest, value) };

  it.each(rows)('$type $path', ({ type, path, prefix }) => {
    const at = (value: string): Bag => bagAt(path.split('.'), value) as Bag;
    const arn = `arn:aws:svc:us-east-1:111122223333:${prefix}one`;
    expect(drifted(type, at(arn), at('one'))).toBe(false);
    expect(drifted(type, at(arn), at('two'))).toBe(true);
  });
});
