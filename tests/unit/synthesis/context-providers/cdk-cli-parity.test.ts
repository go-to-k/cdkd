import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * Runs the CDK CLI's own context providers (from the toolkit-lib that cdk-local depends on) and
 * cdkd's against one fake AWS, over a generated set of resources and queries.
 */

type Api = (input: Record<string, any>) => any;
const aws = vi.hoisted(() => {
  const requests: string[] = [];
  // Undefined keys and the filter order say nothing to AWS.
  const spelled = (input: Record<string, any>) =>
    JSON.stringify(input, (key, value) =>
      key === 'Filters' && Array.isArray(value)
        ? value.length === 0
          ? undefined
          : [...value].sort((a, b) => a.Name.localeCompare(b.Name))
        : value !== null && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
          : value
    );
  return {
    api: {} as Record<string, any>,
    clientConfigs: [] as Record<string, any>[],
    requests,
    call(op: string, input: Record<string, any>) {
      requests.push(`${op} ${spelled(input)}`);
      return aws.api[op](input);
    },
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});

function fakeClient() {
  return class {
    constructor(config: Record<string, any>) {
      aws.clientConfigs.push(config);
    }
    async send(command: { constructor: { name: string }; input: Record<string, any> }) {
      const op = command.constructor.name.replace(/Command$/, '');
      return aws.call(op[0]!.toLowerCase() + op.slice(1), command.input);
    }
    destroy() {}
  };
}
vi.mock('@aws-sdk/client-ec2', async (original) => ({
  ...(await original<object>()),
  EC2Client: fakeClient(),
}));
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (original) => ({
  ...(await original<object>()),
  ElasticLoadBalancingV2Client: fakeClient(),
}));
vi.mock('@aws-sdk/client-route-53', async (original) => ({
  ...(await original<object>()),
  Route53Client: fakeClient(),
}));
vi.mock('@aws-sdk/client-kms', async (original) => ({
  ...(await original<object>()),
  KMSClient: fakeClient(),
}));
vi.mock('@aws-sdk/client-ssm', async (original) => ({
  ...(await original<object>()),
  SSMClient: fakeClient(),
}));
vi.mock('@aws-sdk/client-cloudcontrol', async (original) => ({
  ...(await original<object>()),
  CloudControlClient: fakeClient(),
}));

import { ContextProviderRegistry } from '../../../../src/synthesis/context-providers/index.js';

const fromCdkLocal = createRequire(
  realpathSync(join(import.meta.dirname, '../../../../node_modules/cdk-local/package.json'))
);
const cliDir = join(dirname(fromCdkLocal.resolve('@aws-cdk/toolkit-lib')), 'context-providers');
const cli = (file: string): Record<string, any> => fromCdkLocal(join(cliDir, `${file}.js`));

const CLI_PROVIDERS: Record<string, any> = {
  ami: cli('ami').AmiContextProviderPlugin,
  'availability-zones': cli('availability-zones').AZContextProviderPlugin,
  'cc-api-provider': cli('cc-api-provider').CcApiContextProviderPlugin,
  'endpoint-service-availability-zones': cli('endpoint-service-availability-zones')
    .EndpointServiceAZContextProviderPlugin,
  'hosted-zone': cli('hosted-zones').HostedZoneContextProviderPlugin,
  'key-provider': cli('keys').KeyContextProviderPlugin,
  'load-balancer': cli('load-balancers').LoadBalancerContextProviderPlugin,
  'load-balancer-listener': cli('load-balancers').LoadBalancerListenerContextProviderPlugin,
  'security-group': cli('security-groups').SecurityGroupContextProviderPlugin,
  ssm: cli('ssm-parameters').SSMContextProviderPlugin,
  'vpc-provider': cli('vpcs').VpcNetworkContextProviderPlugin,
};

const ENV = { account: '111122223333', region: 'us-east-1' };
const FAILED = 'lookup failed';

async function cliAnswer(provider: string, props: Record<string, unknown>): Promise<unknown> {
  const collect = (op: string, items: string, input: Record<string, any>) => {
    const all: unknown[] = [];
    let Marker: string | undefined;
    do {
      const page = aws.call(op, { ...input, Marker });
      all.push(...page[items]);
      Marker = page.NextMarker;
    } while (Marker);
    return all;
  };
  const service = new Proxy(
    {
      paginateDescribeLoadBalancers: async (i: any) =>
        collect('describeLoadBalancers', 'LoadBalancers', i),
      paginateDescribeListeners: async (i: any) => collect('describeListeners', 'Listeners', i),
    } as Record<string, Api>,
    { get: (own, op: string) => own[op] ?? (async (input: any) => aws.call(op, input)) }
  );
  // `then` stays undefined: an awaited Proxy that answers it never settles.
  const sdk = new Proxy({}, { get: (_, key) => (key === 'then' ? undefined : () => service) });
  const io = { debug: async () => {}, info: async () => {} };
  const plugin = new CLI_PROVIDERS[provider]({ forEnvironment: async () => ({ sdk }) }, io);
  try {
    return JSON.parse(JSON.stringify(await plugin.getValue({ ...ENV, ...props })));
  } catch {
    return FAILED;
  }
}

async function cdkdAnswer(provider: string, props: Record<string, unknown>): Promise<unknown> {
  const answers = await new ContextProviderRegistry({ callerAccount: ENV.account }).resolve([
    { key: 'k', provider, props: { ...ENV, ...props } },
  ]);
  const value = answers['k'] as { $providerError?: string } | undefined;
  return value?.$providerError === undefined ? JSON.parse(JSON.stringify(value)) : FAILED;
}

/** Compares every query and returns how many were answered, so a dead generator is visible. */
async function compareAll(provider: string, queries: Record<string, unknown>[]): Promise<number> {
  let answered = 0;
  for (const query of queries) {
    aws.requests.length = 0;
    const expected = await cliAnswer(provider, query);
    const asked = aws.requests.splice(0);
    expect(await cdkdAnswer(provider, query), JSON.stringify(query)).toEqual(expected);
    // The fake ignores some inputs, so a dropped filter shows only here.
    expect(aws.requests, JSON.stringify(query)).toEqual(asked);
    if (expected !== FAILED) answered++;
  }
  return answered;
}

function combinations<T extends Record<string, readonly unknown[]>>(
  space: T
): { [K in keyof T]: T[K][number] }[] {
  return Object.entries(space).reduce<any[]>(
    (all, [key, values]) => all.flatMap((c) => values.map((value) => ({ ...c, [key]: value }))),
    [{}]
  );
}

const defined = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

const matches = (filters: { Name: string; Values: string[] }[] = [], read: Record<string, any>) =>
  filters.every((f) => f.Values.includes(String(read[f.Name])));

beforeEach(() => {
  aws.api = {};
});

describe('context lookups answer what the CDK CLI answers', () => {
  it('has a provider for every lookup type the CDK CLI knows', () => {
    const { ContextProvider } = fromCdkLocal('@aws-cdk/cloud-assembly-schema');
    const types = Object.values<string>(ContextProvider).filter((t) => t !== 'plugin');
    expect(Object.keys(CLI_PROVIDERS).sort()).toEqual(types.sort());
    const registered = (new ContextProviderRegistry() as any).providers as Map<string, unknown>;
    expect([...registered.keys()].sort()).toEqual(types.sort());
  });

  it.each<[string, Record<string, unknown>]>([
    ['ami', {}],
    ['availability-zones', {}],
    ['cc-api-provider', { typeName: 'T', exactIdentifier: 'i', propertiesToReturn: ['a'] }],
    ['endpoint-service-availability-zones', { serviceName: 's' }],
    ['hosted-zone', { domainName: 'd' }],
    ['key-provider', { aliasName: 'alias/a' }],
    ['load-balancer', { loadBalancerArn: 'a' }],
    ['load-balancer-listener', { listenerArn: 'a' }],
    ['security-group', { securityGroupId: 'sg' }],
    ['ssm', { parameterName: 'p' }],
    ['vpc-provider', { filter: {} }],
  ])("%s calls AWS with another account's credentials when given them", async (type, props) => {
    const credentials = { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST' };
    const { providers } = new ContextProviderRegistry() as any;
    aws.clientConfigs.length = 0;
    // The fake answers nothing: only the client the provider builds matters.
    await (providers.get(type).resolve({ ...ENV, ...props }, credentials) as Promise<unknown>).catch(
      () => undefined
    );
    expect(aws.clientConfigs.map((c) => c['credentials'])).toEqual([credentials]);
    expect(aws.clientConfigs[0]).toMatchObject({ region: ENV.region });
  });

  it('vpc-provider', async () => {
    let answered = 0;
    const ROUTES: Record<string, object[]> = {
      none: [{ GatewayId: 'local', DestinationCidrBlock: '10.0.0.0/16' }],
      igw: [{ GatewayId: 'igw-1', DestinationCidrBlock: '0.0.0.0/0' }],
      nat: [{ NatGatewayId: 'nat-1', DestinationCidrBlock: '0.0.0.0/0' }],
      partialNat: [{ NatGatewayId: 'nat-1', DestinationCidrBlock: '10.9.0.0/16' }],
      tgw: [{ TransitGatewayId: 'tgw-1', DestinationCidrBlock: '0.0.0.0/0' }],
    };
    for (const c of combinations({
      typeTag: [undefined, 'Public', 'Private', 'Isolated', 'Other'],
      nameTag: [undefined, 'edge', 'private', 'public-lb', 'isolated-db'],
      publicIp: [true, false],
      route: Object.keys(ROUTES),
      table: ['own', 'main', 'missing'],
      azs: [
        ['a', 'b'],
        ['b', 'a'],
        ['a', 'c'],
      ],
    })) {
      const subnet = (id: string, az: string, tags: Record<string, unknown>, ip: boolean) => ({
        SubnetId: id,
        AvailabilityZone: `us-east-1${az}`,
        CidrBlock: `10.0.${id.length}.0/24`,
        MapPublicIpOnLaunch: ip,
        Tags: Object.entries(defined(tags)).map(([Key, Value]) => ({ Key, Value })),
      });
      const tags = { 'aws-cdk:subnet-type': c.typeTag, 'aws-cdk:subnet-name': c.nameTag, grp: 'g' };
      const subnets = [
        subnet('subnet-x1', c.azs[0]!, tags, c.publicIp),
        subnet('subnet-p1', 'a', { 'aws-cdk:subnet-type': 'Public', grp: 'p' }, true),
        subnet('subnet-x2', c.azs[1]!, tags, c.publicIp),
        subnet('subnet-p2', 'b', { 'aws-cdk:subnet-type': 'Public', grp: 'p' }, true),
      ];
      const own = (ids: string[]) => ids.map((SubnetId) => ({ SubnetId, Main: false }));
      aws.api = {
        describeVpcs: () => ({ Vpcs: [{ VpcId: 'vpc-1', CidrBlock: '10.0.0.0/16', OwnerId: '1' }] }),
        describeSubnets: () => ({ Subnets: subnets }),
        describeRouteTables: () => ({
          RouteTables: [
            {
              RouteTableId: 'rtb-p',
              Associations: own(['subnet-p1', 'subnet-p2']),
              Routes: ROUTES['igw'],
            },
            {
              RouteTableId: 'rtb-x',
              Associations:
                c.table === 'own'
                  ? own(['subnet-x1', 'subnet-x2'])
                  : c.table === 'main'
                    ? [{ Main: true }]
                    : [],
              Routes: ROUTES[c.route],
            },
          ],
        }),
        describeVpnGateways: () => ({ VpnGateways: [{ VpnGatewayId: 'vgw-1' }] }),
      };
      answered += await compareAll('vpc-provider', [
        { filter: { isDefault: 'true' }, returnAsymmetricSubnets: true },
        { filter: {}, returnAsymmetricSubnets: true, subnetGroupNameTag: 'grp' },
        { filter: {}, returnVpnGateways: false },
        { filter: {}, subnetGroupNameTag: 'absent' },
      ]);
    }
    expect(answered).toBeGreaterThan(500);
  });

  it('vpc-provider: the VPC and VPN gateway selection', async () => {
    let answered = 0;
    for (const c of combinations({ vpcs: [0, 1, 2], gateways: [0, 1, 2] })) {
      aws.api = {
        describeVpcs: () => ({
          Vpcs: Array.from({ length: c.vpcs }, (_, i) => ({ VpcId: `vpc-${i}` })),
        }),
        describeSubnets: () => ({ Subnets: [{ SubnetId: 's-1', AvailabilityZone: 'a' }] }),
        describeRouteTables: () => ({
          RouteTables: [{ RouteTableId: 'rtb-1', Associations: [{ Main: true }] }],
        }),
        describeVpnGateways: ({ Filters }: any) => ({
          VpnGateways: Array.from({ length: c.gateways }, (_, i) => ({
            VpnGatewayId: `vgw-${i}`,
            read: {
              'attachment.vpc-id': 'vpc-0',
              'attachment.state': 'attached',
              state: i === 0 ? 'available' : 'deleting',
            },
          })).filter((g) => matches(Filters, g.read)),
        }),
      };
      answered += await compareAll('vpc-provider', [
        { filter: { 'tag:Name': 'x' }, returnAsymmetricSubnets: true },
        { filter: {} },
      ]);
    }
    expect(answered).toBe(6);
  });

  it('load-balancer and load-balancer-listener', async () => {
    const lbs = [
      ['orders', 'application', 'ipv4', ['sg-1'], [80, 8080]],
      ['billing', 'application', 'dualstack', ['sg-2'], [80, 8080, 443]],
      ['edge', 'network', 'ipv4', undefined, [443]],
      ['twin', 'application', 'ipv4', [], [80]],
      ['twin', 'application', 'ipv4', ['sg-3'], [8443]],
    ].map(([service, Type, IpAddressType, SecurityGroups, ports], i) => ({
      LoadBalancerArn: `lb-${i}`,
      CanonicalHostedZoneId: `Z${i}`,
      DNSName: `lb-${i}.example.com`,
      VpcId: 'vpc-1',
      Type,
      IpAddressType,
      SecurityGroups,
      tags: [
        { Key: 'service', Value: service },
        { Key: 'team', Value: i < 2 ? 'a' : 'b' },
      ],
      ports: ports as number[],
    }));
    const page = (name: string, items: unknown[], Marker?: string) => {
      const start = Number(Marker ?? 0);
      const next = start + 2;
      return {
        [name]: items.slice(start, next),
        ...(next < items.length && { NextMarker: String(next) }),
      };
    };
    const listenersOf = (lb: (typeof lbs)[number]) =>
      lb.ports.map((Port) => ({
        ListenerArn: `${lb.LoadBalancerArn}/l-${Port}`,
        LoadBalancerArn: lb.LoadBalancerArn,
        Port,
        Protocol: Port === 80 || Port === 8080 ? 'HTTP' : 'HTTPS',
      }));
    const listenerByArn = (arn: string) => {
      const Listeners = lbs.flatMap(listenersOf).filter((l) => l.ListenerArn === arn);
      if (Listeners.length === 0) throw new Error('ListenerNotFound');
      return { Listeners };
    };
    aws.api = {
      describeLoadBalancers: ({ LoadBalancerArns, Marker }: any) =>
        page(
          'LoadBalancers',
          lbs.filter((lb) => !LoadBalancerArns || LoadBalancerArns.includes(lb.LoadBalancerArn)),
          Marker
        ),
      describeTags: ({ ResourceArns }: any) => ({
        TagDescriptions: lbs
          .filter((lb) => ResourceArns.includes(lb.LoadBalancerArn))
          .map((lb) => ({ ResourceArn: lb.LoadBalancerArn, Tags: lb.tags })),
      }),
      describeListeners: ({ LoadBalancerArn, ListenerArns, Marker }: any) =>
        ListenerArns
          ? listenerByArn(ListenerArns[0])
          : page(
              'Listeners',
              listenersOf(lbs.find((lb) => lb.LoadBalancerArn === LoadBalancerArn)!),
              Marker
            ),
    };
    const tag = (key: string, value: string) => ({ key, value });
    const base = {
      loadBalancerType: ['application', 'network'],
      loadBalancerArn: [undefined, 'lb-1', 'lb-2', 'lb-9'],
      loadBalancerTags: [
        undefined,
        [tag('service', 'orders')],
        [tag('service', 'billing'), tag('team', 'a')],
        [tag('service', 'billing'), tag('team', 'b')],
        [tag('service', 'twin')],
        [tag('team', 'b')],
        [tag('absent', 'x')],
      ],
    };
    expect(await compareAll('load-balancer', combinations(base).map(defined))).toBeGreaterThan(5);
    const answered = await compareAll(
      'load-balancer-listener',
      combinations({
        ...base,
        listenerArn: [undefined, 'lb-1/l-443', 'lb-9/l-1'],
        listenerPort: [undefined, 80, 443, 8443],
        listenerProtocol: [undefined, 'HTTP', 'HTTPS'],
      }).map(defined)
    );
    expect(answered).toBeGreaterThan(100);
  });

  it('load-balancer: reads tags 20 load balancers at a time, as AWS requires', async () => {
    const arns = Array.from({ length: 45 }, (_, i) => `lb-${i}`);
    aws.api = {
      describeLoadBalancers: () => ({
        LoadBalancers: arns.map((LoadBalancerArn) => ({ LoadBalancerArn, Type: 'application' })),
      }),
      describeTags: ({ ResourceArns }: any) => {
        if (ResourceArns.length > 20) throw new Error('ValidationError');
        return {
          TagDescriptions: ResourceArns.map((ResourceArn: string) => ({
            ResourceArn,
            Tags: [{ Key: 'n', Value: ResourceArn }],
          })),
        };
      },
    };
    const queries = ['lb-0', 'lb-20', 'lb-44'].map((value) => ({
      loadBalancerType: 'application',
      loadBalancerTags: [{ key: 'n', value }],
    }));
    expect(await compareAll('load-balancer', queries)).toBe(3);
  });

  it('hosted-zone', async () => {
    let answered = 0;
    const zone = (Id: string, Name: string, PrivateZone?: boolean, vpcs?: string[]) => ({
      Id: `/hostedzone/${Id}`,
      Name,
      ...(PrivateZone !== undefined && { Config: { PrivateZone } }),
      vpcs,
    });
    for (const zones of [
      [zone('A', 'example.com.', false)],
      [zone('A', 'example.com.')],
      [zone('A', 'example.com.', true, ['vpc-1'])],
      [zone('A', 'example.com.', false), zone('B', 'example.com.', true, ['vpc-1'])],
      [zone('A', 'example.com.', true, ['vpc-1']), zone('B', 'example.com.', true, ['vpc-2'])],
      [zone('A', 'example.com.', false), zone('B', 'example.com.', false)],
      [zone('A', 'example.com.', true), zone('B', 'example.net.', false)],
      [],
    ]) {
      aws.api = {
        listHostedZonesByName: ({ MaxItems }: any) => ({ HostedZones: zones.slice(0, MaxItems) }),
        getHostedZone: ({ Id }: any) => ({
          VPCs: zones.find((z) => z.Id === Id)?.vpcs?.map((VPCId) => ({ VPCId })),
        }),
      };
      answered += await compareAll(
        'hosted-zone',
        combinations({
          domainName: ['example.com', 'example.com.', 'Example.COM', 'other.com'],
          privateZone: [undefined, true, false],
          vpcId: [undefined, 'vpc-1', 'vpc-9'],
        }).map(defined)
      );
    }
    expect(answered).toBeGreaterThan(30);
  });

  it('security-group', async () => {
    let answered = 0;
    const v4 = { IpRanges: [{ CidrIp: '0.0.0.0/0' }] };
    const v6 = { Ipv6Ranges: [{ CidrIpv6: '::/0' }] };
    for (const egress of [
      undefined,
      [{ IpProtocol: '-1', ...v4 }],
      [{ IpProtocol: '-1', ...v6 }],
      [{ IpProtocol: '-1', ...v4, ...v6 }],
      [
        { IpProtocol: '-1', ...v4 },
        { IpProtocol: '-1', ...v6 },
      ],
      [
        { IpProtocol: 'tcp', ...v4 },
        { IpProtocol: '-1', ...v6 },
      ],
      [{ IpProtocol: '-1', IpRanges: [{ CidrIp: '10.0.0.0/8' }], ...v6 }],
    ]) {
      const groups = [
        ['sg-1', 'web', 'vpc-1'],
        ['sg-2', 'web', 'vpc-2'],
        ['sg-3', 'db', 'vpc-1'],
      ].map(([GroupId, name, vpc]) => ({
        GroupId,
        IpPermissionsEgress: egress,
        read: { 'group-name': name, 'vpc-id': vpc },
      }));
      aws.api = {
        describeSecurityGroups: ({ GroupIds, Filters }: any) => ({
          SecurityGroups: groups.filter(
            (g) => (!GroupIds || GroupIds.includes(g.GroupId)) && matches(Filters, g.read)
          ),
        }),
      };
      answered += await compareAll(
        'security-group',
        combinations({
          securityGroupId: [undefined, 'sg-1', 'sg-9'],
          securityGroupName: [undefined, 'web', 'db', 'none'],
          vpcId: [undefined, 'vpc-1', 'vpc-2'],
        }).map(defined)
      );
    }
    expect(answered).toBeGreaterThan(30);
  });

  it('key-provider', async () => {
    aws.api = {
      listAliases: ({ Marker }: any) =>
        Marker
          ? { Aliases: [{ AliasName: 'alias/app', TargetKeyId: 'key-1' }] }
          : { Aliases: [{ AliasName: 'alias/none' }], NextMarker: '2' },
    };
    const answered = await compareAll(
      'key-provider',
      combinations({
        aliasName: ['alias/app', 'app', 'alias/none', 'alias/other'],
        dummyValue: [undefined, null, 'x', {}, { keyId: 'dummy' }],
        ignoreErrorOnMissingContext: [undefined, true, false],
      }).map(defined)
    );
    expect(answered).toBeGreaterThan(15);
  });

  it('ssm', async () => {
    aws.api = {
      getParameter: ({ Name }: any) => {
        if (Name === '/a') return { Parameter: { Value: 'v' } };
        if (Name === '/empty') return { Parameter: { Value: '' } };
        throw Object.assign(new Error('x'), {
          name: Name === '/denied' ? 'AccessDeniedException' : 'ParameterNotFound',
        });
      },
    };
    const answered = await compareAll(
      'ssm',
      combinations({
        parameterName: ['/a', '/empty', '/denied', '/none'],
        dummyValue: [undefined, 'dummy'],
        ignoreErrorOnMissingContext: [undefined, true, false],
      }).map(defined)
    );
    expect(answered).toBe(13);
  });

  it('ami, availability-zones and endpoint-service-availability-zones', async () => {
    const image = (ImageId?: string, CreationDate?: string) => ({ ImageId, CreationDate });
    let answered = 0;
    for (const Images of [
      undefined,
      [image(undefined, '2026-01-01T00:00:00.000Z')],
      [image('ami-1')],
      [image('ami-1'), image('ami-2', '2025-01-01T00:00:00.000Z')],
      [
        image('ami-1', '2025-01-01T00:00:00.000Z'),
        image('ami-2', '2026-01-01T00:00:00.000Z'),
        image('ami-3', '2026-01-01T00:00:00.000Z'),
      ],
    ]) {
      aws.api = { describeImages: () => ({ Images }) };
      answered += await compareAll('ami', [{ filters: { name: ['x'] }, owners: ['amazon'] }]);
    }
    for (const AvailabilityZones of [
      undefined,
      [],
      [
        { ZoneName: 'us-east-1b', State: 'available' },
        { ZoneName: 'us-east-1c', State: 'impaired' },
        { ZoneName: 'us-east-1a', State: 'available' },
      ],
    ]) {
      aws.api = {
        describeAvailabilityZones: () => ({ AvailabilityZones }),
        describeVpcEndpointServices: () => ({
          ServiceDetails: AvailabilityZones && [
            { AvailabilityZones: AvailabilityZones.map((z) => z.ZoneName) },
          ],
        }),
      };
      answered += await compareAll('availability-zones', [{}]);
      answered += await compareAll('endpoint-service-availability-zones', [{ serviceName: 's' }]);
    }
    expect(answered).toBe(9);
  });

  it('cc-api-provider', async () => {
    const resources = ['a', 'b', 'b'].map((Name, i) => ({
      Identifier: `id-${i}`,
      Properties: JSON.stringify({ Name, Nested: { Size: i } }),
    }));
    aws.api = {
      getResource: ({ Identifier }: any) => {
        const ResourceDescription = resources.find((r) => r.Identifier === Identifier);
        if (ResourceDescription) return { ResourceDescription };
        throw Object.assign(new Error('x'), { name: 'ResourceNotFoundException' });
      },
      listResources: ({ NextToken }: any) =>
        NextToken
          ? { ResourceDescriptions: resources.slice(2) }
          : { ResourceDescriptions: resources.slice(0, 2), NextToken: '2' },
    };
    const answered = await compareAll(
      'cc-api-provider',
      combinations({
        typeName: ['AWS::X::Y'],
        exactIdentifier: [undefined, 'id-0', 'id-9'],
        propertyMatch: [undefined, { Name: 'a' }, { Name: 'b' }, { 'Nested.Size': 9 }],
        expectedMatchCount: [undefined, 'any', 'at-least-one', 'at-most-one', 'exactly-one'],
        propertiesToReturn: [['Name', 'Nested.Size'], ['Nested.Absent'], ['Absent.Size']],
        dummyValue: [undefined, [{ Name: 'dummy' }], {}],
        ignoreErrorOnMissingContext: [undefined, true],
      }).map(defined)
    );
    expect(answered).toBeGreaterThan(50);
  });
});
