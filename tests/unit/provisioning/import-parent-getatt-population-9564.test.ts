import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { importOne } from '../../../src/cli/commands/import/import-one.js';
import { dispatchInRefOrder } from '../../../src/cli/commands/import/sibling-refs.js';
import type { ImportRow } from '../../../src/cli/commands/import/types.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import type { ResourceImportInput } from '../../../src/types/resource.js';

type Input = Record<string, any>;
type Aws = Record<string, (input: Input) => unknown>;

/** One place every service client's calls go through. */
const smithyClient = Object.getPrototypeOf(S3Client.prototype) as {
  send: (command: object) => Promise<unknown>;
};
const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());
const sdkTypes = [...(registry as unknown as { providers: Map<string, unknown> }).providers.keys()];

const ACCOUNT = '123456789012';
const arn = (service: string, rest: string): string => `arn:aws:${service}:us-east-1:${ACCOUNT}:${rest}`;
const when = (ok: boolean, answer: object = {}): object => {
  if (!ok) throw new Error('asked for another resource');
  return answer;
};
const cc = (id: string): Aws => ({
  GetResource: (i) =>
    when(i.Identifier === id, { ResourceDescription: { Identifier: id, Properties: '{}' } }),
});

interface Parent {
  id: string;
  aws: Aws;
}
const LISTENER = arn('elasticloadbalancing', 'listener/app/lb/1/2');
const TOPIC = arn('sns', 'topic');
const QUEUE = `https://sqs.us-east-1.amazonaws.com/${ACCOUNT}/q`;
const STREAM = arn('kinesis', 'stream/st');
const FUNCTION = arn('lambda', 'web-function/fn');
const DESTINATION = arn('logs', 'delivery-destination:dd');
const PARENTS: Record<string, Parent> = {
  'AWS::AppConfig::Application': { id: 'app1234', aws: cc('app1234') },
  'AWS::EC2::VPNGateway': { id: 'vgw-0a1', aws: cc('vgw-0a1') },
  'AWS::EC2::VPC': { id: 'vpc-0a1', aws: { DescribeVpcs: () => ({ Vpcs: [{ VpcId: 'vpc-0a1' }] }) } },
  'AWS::EC2::InternetGateway': {
    id: 'igw-0a1',
    aws: { DescribeInternetGateways: () => ({ InternetGateways: [{ InternetGatewayId: 'igw-0a1' }] }) },
  },
  'AWS::EC2::RouteTable': {
    id: 'rtb-0a1',
    aws: { DescribeRouteTables: () => ({ RouteTables: [{ RouteTableId: 'rtb-0a1' }] }) },
  },
  'AWS::EC2::NetworkAcl': {
    id: 'acl-0a1',
    aws: { DescribeNetworkAcls: () => ({ NetworkAcls: [{ NetworkAclId: 'acl-0a1' }] }) },
  },
  'AWS::ElasticLoadBalancingV2::Listener': {
    id: LISTENER,
    aws: { DescribeListeners: () => ({ Listeners: [{ ListenerArn: LISTENER }] }) },
  },
  'AWS::SNS::Topic': { id: TOPIC, aws: { GetTopicAttributes: () => ({ Attributes: {} }) } },
  'AWS::SQS::Queue': {
    id: QUEUE,
    aws: { GetQueueAttributes: () => ({ Attributes: { QueueArn: arn('sqs', 'q') } }) },
  },
  'AWS::Route53::HostedZone': { id: 'Z1', aws: { GetHostedZone: () => ({ HostedZone: { Id: 'Z1' } }) } },
  'AWS::EMR::Cluster': {
    id: 'j-2AXXXXXXGAPLF',
    aws: {
      DescribeCluster: () => ({ Cluster: { Id: 'j-2AXXXXXXGAPLF', Status: { State: 'WAITING' } } }),
    },
  },
  'AWS::Glue::Database': { id: 'db', aws: { GetDatabase: () => ({ Database: { Name: 'db' } }) } },
  'AWS::Lambda::WebFunction': { id: FUNCTION, aws: cc(FUNCTION) },
  'AWS::Logs::DeliveryDestination': {
    id: 'dd',
    aws: { GetDeliveryDestination: () => ({ deliveryDestination: { name: 'dd', arn: DESTINATION } }) },
  },
  'AWS::Kinesis::Stream': {
    id: 'st',
    aws: {
      DescribeStream: () => ({ StreamDescription: { StreamName: 'st', StreamARN: STREAM } }),
      DescribeStreamSummary: () => ({
        StreamDescriptionSummary: { StreamName: 'st', StreamARN: STREAM },
      }),
    },
  },
  'AWS::Events::EventBus': {
    id: 'bus',
    aws: { DescribeEventBus: () => ({ Name: 'bus', Arn: arn('events', 'event-bus/bus') }) },
  },
};

interface Child {
  property: string;
  parent: string;
  attribute: string;
  /** What the property takes: the import is compared with this literal written in the template. */
  value: string;
  /** Where the value goes, when the property is not the value itself. */
  wrap?: (value: unknown) => unknown;
  /** The other properties the lookup needs. */
  properties?: Input;
  /** Left out where the import reads the property only when no id is given. */
  cfnId?: string;
  aws?: Aws;
  /** `Ref` gives another value than this attribute. */
  refDiffers?: true;
}

const list = (value: unknown): unknown => [value];
const RECORDS: Aws = {
  ListResourceRecordSets: (i) =>
    when(i.HostedZoneId === 'Z1', {
      ResourceRecordSets: [
        { Name: 'www.example.com.', Type: 'A', TTL: 60, ResourceRecords: [{ Value: '203.0.113.5' }] },
      ],
    }),
};
const TABLES: Aws = {
  DescribeRouteTables: () => ({
    RouteTables: [{ RouteTableId: 'rtb-0a1', PropagatingVgws: [{ GatewayId: 'vgw-0a1' }] }],
  }),
};
const INTERNET_GATEWAY: Aws = {
  DescribeInternetGateways: (i) =>
    when(i.InternetGatewayIds?.[0] === 'igw-0a1', {
      InternetGateways: [
        { InternetGatewayId: 'igw-0a1', Attachments: [{ VpcId: 'vpc-0a1', State: 'available' }] },
      ],
    }),
};
const VPN_GATEWAY: Aws = {
  DescribeVpnGateways: (i) =>
    when(i.VpnGatewayIds?.[0] === 'vgw-0a1', {
      VpnGateways: [
        { VpnGatewayId: 'vgw-0a1', VpcAttachments: [{ VpcId: 'vpc-0a1', State: 'attached' }] },
      ],
    }),
};

/** Every property an SDK provider's import() reads that takes an attribute of another resource. */
const CHILDREN: Readonly<Record<string, readonly Child[]>> = {
  'AWS::AppConfig::Environment': [
    {
      property: 'ApplicationId',
      parent: 'AWS::AppConfig::Application',
      attribute: 'ApplicationId',
      value: 'app1234',
      cfnId: 'env1234',
      aws: { GetEnvironment: (i) => when(i.ApplicationId === 'app1234') },
    },
  ],
  'AWS::SQS::QueuePolicy': [
    { property: 'Queues', parent: 'AWS::SQS::Queue', attribute: 'QueueUrl', value: QUEUE, wrap: list, cfnId: 'S-Pol-1' },
  ],
  'AWS::SNS::TopicPolicy': [
    { property: 'Topics', parent: 'AWS::SNS::Topic', attribute: 'TopicArn', value: TOPIC, wrap: list, cfnId: TOPIC },
  ],
  'AWS::EC2::NetworkAclEntry': [
    {
      property: 'NetworkAclId',
      parent: 'AWS::EC2::NetworkAcl',
      attribute: 'Id',
      value: 'acl-0a1',
      properties: { RuleNumber: 100, Egress: true },
      cfnId: 'S-Entry-1',
      aws: {
        DescribeNetworkAcls: () => ({
          NetworkAcls: [{ NetworkAclId: 'acl-0a1', Entries: [{ RuleNumber: 100, Egress: true }] }],
        }),
      },
    },
  ],
  'AWS::EC2::VPNGatewayRoutePropagation': [
    {
      property: 'VpnGatewayId',
      parent: 'AWS::EC2::VPNGateway',
      attribute: 'VPNGatewayId',
      value: 'vgw-0a1',
      properties: { RouteTableIds: ['rtb-0a1'] },
      cfnId: 'S-Prop-1',
      aws: TABLES,
    },
    {
      property: 'RouteTableIds',
      parent: 'AWS::EC2::RouteTable',
      attribute: 'RouteTableId',
      value: 'rtb-0a1',
      wrap: list,
      properties: { VpnGatewayId: 'vgw-0a1' },
      cfnId: 'S-Prop-1',
      aws: TABLES,
    },
  ],
  'AWS::EC2::VPCGatewayAttachment': [
    {
      property: 'VpcId',
      parent: 'AWS::EC2::VPC',
      attribute: 'VpcId',
      value: 'vpc-0a1',
      properties: { InternetGatewayId: 'igw-0a1' },
      cfnId: 'IGW|vpc-0a1',
      aws: INTERNET_GATEWAY,
    },
    {
      property: 'InternetGatewayId',
      parent: 'AWS::EC2::InternetGateway',
      attribute: 'InternetGatewayId',
      value: 'igw-0a1',
      properties: { VpcId: 'vpc-0a1' },
      cfnId: 'IGW|vpc-0a1',
      aws: INTERNET_GATEWAY,
    },
    {
      property: 'VpnGatewayId',
      parent: 'AWS::EC2::VPNGateway',
      attribute: 'VPNGatewayId',
      value: 'vgw-0a1',
      properties: { VpcId: 'vpc-0a1' },
      cfnId: 'VGW|vpc-0a1',
      aws: VPN_GATEWAY,
    },
  ],
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': [
    {
      property: 'ListenerArn',
      parent: 'AWS::ElasticLoadBalancingV2::Listener',
      attribute: 'ListenerArn',
      value: LISTENER,
      properties: { Certificates: [{ CertificateArn: arn('acm', 'certificate/c') }] },
      cfnId: 'S-Cert-1',
      aws: {
        DescribeListenerCertificates: (i) =>
          when(i.ListenerArn === LISTENER, {
            Certificates: [{ CertificateArn: arn('acm', 'certificate/c') }],
          }),
      },
    },
  ],
  'AWS::EMR::InstanceFleetConfig': [
    {
      property: 'ClusterId',
      parent: 'AWS::EMR::Cluster',
      attribute: 'Id',
      value: 'j-2AXXXXXXGAPLF',
      properties: { InstanceFleetType: 'TASK' },
      cfnId: 'if-1',
      aws: { ListInstanceFleets: () => ({ InstanceFleets: [{ Id: 'if-1', InstanceFleetType: 'TASK' }] }) },
    },
  ],
  'AWS::EMR::InstanceGroupConfig': [
    {
      property: 'JobFlowId',
      parent: 'AWS::EMR::Cluster',
      attribute: 'Id',
      value: 'j-2AXXXXXXGAPLF',
      properties: { InstanceRole: 'TASK' },
      cfnId: 'ig-1',
      aws: { ListInstanceGroups: () => ({ InstanceGroups: [{ Id: 'ig-1', InstanceGroupType: 'TASK' }] }) },
    },
  ],
  'AWS::Route53::RecordSet': [
    {
      property: 'HostedZoneId',
      parent: 'AWS::Route53::HostedZone',
      attribute: 'Id',
      value: 'Z1',
      properties: { Name: 'www.example.com', Type: 'A' },
      cfnId: 'www.example.com',
      aws: RECORDS,
    },
  ],
  'AWS::Route53::RecordSetGroup': [
    {
      property: 'HostedZoneId',
      parent: 'AWS::Route53::HostedZone',
      attribute: 'Id',
      value: 'Z1',
      properties: {
        RecordSets: [{ Name: 'www.example.com', Type: 'A', TTL: '60', ResourceRecords: ['203.0.113.5'] }],
      },
      cfnId: 'S-Group-1',
      aws: RECORDS,
    },
  ],
  'AWS::Route53::HostedZone': [
    {
      property: 'VPCs',
      parent: 'AWS::EC2::VPC',
      attribute: 'VpcId',
      value: 'vpc-0a1',
      wrap: (VPCId) => [{ VPCId, VPCRegion: 'us-east-1' }],
      properties: { Name: 'example.com' },
      cfnId: 'Z1',
      aws: PARENTS['AWS::Route53::HostedZone']!.aws,
    },
  ],
  'AWS::Kinesis::StreamConsumer': [
    {
      property: 'StreamARN',
      parent: 'AWS::Kinesis::Stream',
      attribute: 'Arn',
      value: STREAM,
      properties: { ConsumerName: 'c' },
      cfnId: `${STREAM}/consumer/c:1`,
      aws: {
        DescribeStreamConsumer: () => ({
          ConsumerDescription: {
            ConsumerName: 'c',
            ConsumerARN: `${STREAM}/consumer/c:1`,
            StreamARN: STREAM,
          },
        }),
      },
      refDiffers: true,
    },
  ],
  'AWS::Events::Rule': [
    {
      property: 'EventBusName',
      parent: 'AWS::Events::EventBus',
      attribute: 'Name',
      value: 'bus',
      cfnId: 'bus|r',
      aws: { DescribeRule: (i) => when(i.EventBusName === 'bus', { Arn: arn('events', 'rule/bus/r') }) },
    },
  ],
  'AWS::Lambda::WebFunctionEndpoint': [
    {
      property: 'FunctionName',
      parent: 'AWS::Lambda::WebFunction',
      attribute: 'FunctionArn',
      value: FUNCTION,
      properties: { EndpointName: 'live' },
      aws: {
        GetWebFunctionEndpoint: (i) =>
          when(i.functionName === FUNCTION, { endpointArn: arn('lambda', 'web-function/fn/endpoint/live') }),
      },
    },
  ],
  'AWS::Logs::Delivery': [
    {
      property: 'DeliveryDestinationArn',
      parent: 'AWS::Logs::DeliveryDestination',
      attribute: 'Arn',
      value: DESTINATION,
      properties: { DeliverySourceName: 'src' },
      aws: {
        DescribeDeliveries: () => ({
          deliveries: [
            { id: 'd1', deliverySourceName: 'src', deliveryDestinationArn: DESTINATION },
          ],
        }),
      },
      refDiffers: true,
    },
  ],
};

/** Read by import(), but no attribute of another resource gives the value. */
const TAKES_NO_ATTRIBUTE: Readonly<Record<string, readonly string[]>> = {
  'AWS::EC2::NetworkAclEntry': ['RuleNumber', 'Egress'],
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': ['Certificates'],
  'AWS::Glue::Connection': ['ConnectionInput', 'CatalogId'],
  'AWS::Glue::Database': ['DatabaseInput', 'CatalogId'],
  'AWS::Glue::Table': ['DatabaseName', 'TableInput', 'CatalogId'],
  'AWS::IAM::Policy': ['Roles', 'Groups', 'Users'],
  'AWS::Kinesis::StreamConsumer': ['ConsumerName'],
  'AWS::Lambda::WebFunctionEndpoint': ['EndpointName'],
  'AWS::Logs::Delivery': ['DeliverySourceName'],
  'AWS::Route53::RecordSet': ['Type', 'SetIdentifier'],
  'AWS::Route53::RecordSetGroup': ['RecordSets', 'HostedZoneName'],
  'AWS::S3::BucketPolicy': ['Bucket'],
  'AWS::SSM::Parameter': ['Value'],
  'AWS::Scheduler::Schedule': ['GroupName'],
};

/** A resource's own name: `Name`, or `<type>Name` with a service prefix or suffix. */
const ownName = (type: string, property: string): boolean => {
  const kind = type.split('::')[2]!;
  const stem = property.replace(/(Name|Identifier|Id|Alias)$/, '');
  return property === 'Name' || (stem !== property && (kind.endsWith(stem) || stem.endsWith(kind))) || kind === property;
};

async function propertiesReadByImport(type: string): Promise<string[]> {
  const seen = new Set<string>();
  const ids = [undefined, 'x', 'IGW|vpc-1', 'VGW|vpc-1', 'a|b', arn('x', 'a/b')];
  for (const value of [undefined, 'x', ['x']]) {
    const note = (key: string | symbol): void => void (typeof key === 'string' && seen.add(key));
    const properties = new Proxy<Input>(
      {},
      {
        get: (_target, key) => (note(key), typeof key === 'string' ? value : undefined),
        has: (_target, key) => (note(key), value !== undefined),
        getOwnPropertyDescriptor: (_target, key) => (
          note(key), value === undefined ? undefined : { value, configurable: true, enumerable: true }
        ),
      }
    );
    for (const id of ids) {
      await registry
        .getProvider(type)
        .import?.({
          logicalId: 'R',
          resourceType: type,
          stackName: 'S',
          region: 'us-east-1',
          properties,
          ...(id && { knownPhysicalId: id, knownPhysicalIdFromCloudFormation: true }),
        } as ResourceImportInput)
        .catch(() => null);
    }
  }
  return [...seen];
}

const cases = Object.entries(CHILDREN).flatMap(([type, rows]) =>
  rows.map((row) => ({ type, ...row }))
);

describe('a child whose parent is named by an attribute of a resource in the same import', () => {
  afterEach(() => vi.restoreAllMocks());

  it('covers every property an import() reads to find its resource', async () => {
    vi.spyOn(smithyClient, 'send').mockImplementation(async () => ({}));
    const uncovered: string[] = [];
    let read = 0;
    for (const type of sdkTypes) {
      for (const property of await propertiesReadByImport(type)) {
        read++;
        const known =
          (CHILDREN[type] ?? []).some((row) => row.property === property) ||
          TAKES_NO_ATTRIBUTE[type]?.includes(property) ||
          ownName(type, property);
        if (!known) uncovered.push(`${type} ${property}`);
      }
    }
    expect(read).toBeGreaterThan(80);
    expect(uncovered).toEqual([]);
  });

  it.each(cases)('$type $property from $parent $attribute', async (child) => {
    const parent = PARENTS[child.parent]!;
    const wrap = child.wrap ?? ((value: unknown) => value);
    const run = async (reference: unknown): Promise<{ row: ImportRow; given: unknown }> => {
      let current = '';
      vi.spyOn(smithyClient, 'send').mockImplementation(async (command) => {
        const name = command.constructor.name.replace(/Command$/, '');
        const aws = current === 'Parent' ? parent.aws : (child.aws ?? {});
        return aws[name]?.((command as { input: Input }).input) ?? {};
      });
      const provider = registry.getProvider(child.type);
      const lookup = vi.spyOn(provider, 'import');
      const rows = await dispatchInRefOrder(
        // The child is written first: the order of the template must not matter.
        [
          {
            logicalId: 'Child',
            resource: {
              Type: child.type,
              Properties: { ...child.properties, [child.property]: wrap(reference) },
            },
          },
          { logicalId: 'Parent', resource: { Type: child.parent, Properties: {} } },
        ],
        new Map([
          ...(child.cfnId ? ([['Child', child.cfnId]] as const) : []),
          ['Parent', parent.id],
        ]),
        ({ logicalId, resource }, overrides, imported) => {
          current = logicalId;
          return importOne({
            logicalId,
            resource,
            stackName: 'S',
            region: 'us-east-1',
            providerRegistry: registry,
            override: logicalId === 'Child' ? child.cfnId : parent.id,
            overrides,
            imported,
            overrideFromCloudFormation: true,
          });
        }
      );
      expect(rows[1]).toMatchObject({ outcome: 'imported', physicalId: parent.id });
      const given = lookup.mock.calls.find(([input]) => input.logicalId === 'Child')?.[0].properties;
      vi.restoreAllMocks();
      return { row: rows[0]!, given };
    };
    const literal = await run(child.value);
    expect(literal.row.outcome, literal.row.reason).toBe('imported');
    expect(await run({ 'Fn::GetAtt': ['Parent', child.attribute] })).toEqual(literal);
    expect(await run({ 'Fn::GetAtt': `Parent.${child.attribute}` })).toEqual(literal);
    if (!child.refDiffers) expect(await run({ Ref: 'Parent' })).toEqual(literal);
  });
});
