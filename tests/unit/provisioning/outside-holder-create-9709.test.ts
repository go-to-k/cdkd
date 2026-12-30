/**
 * go-to-k/cdkd#9709: AWS answers an identical create of these types with the object that exists.
 * One that no record of the stack names belongs to somebody else: the create is refused unsent, as
 * CloudFormation refuses it, or a later destroy would delete it.
 */
import { DescribeRouteTablesCommand } from '@aws-sdk/client-ec2';
import { GetJobCommand, GetTriggerCommand } from '@aws-sdk/client-glue';
import { DescribeDeliveriesCommand } from '@aws-sdk/client-cloudwatch-logs';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const aws = vi.hoisted(() => ({ send: (_command: unknown): Promise<unknown> => Promise.resolve({}) }));
const logger = vi.hoisted(() => {
  const l = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return l;
});
const client = vi.hoisted(() => ({
  send: (command: unknown) => aws.send(command),
  config: { region: () => Promise.resolve('us-east-1') },
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => new Proxy({}, { get: () => client }),
}));
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));

import {
  isRefusedBeforeApplying,
  priorAttemptLookup,
  withPriorAttempts,
} from '../../../src/deployment/prior-attempt-scope.js';
import {
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { GlueJobProvider, GlueTriggerProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { LogsDeliveryProvider } from '../../../src/provisioning/providers/logs-delivery-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const DEST = 'arn:aws:logs:us-east-1:123456789012:delivery-destination:d';

interface Case {
  provider: () => ResourceProvider;
  properties: Bag;
  physicalId: string;
  read: new (input: never) => { input: unknown };
  found: Bag;
  absent: () => Promise<Bag>;
  create: string;
}
const notFound = (): Promise<Bag> =>
  Promise.reject(Object.assign(new Error('no such'), { name: 'EntityNotFoundException' }));
const glue = (Provider: typeof GlueJobProvider | typeof GlueTriggerProvider) => (): ResourceProvider => {
  const provider = new Provider();
  provider.client = client as never;
  provider.createClient = client as never;
  return provider;
};

const CASES: Record<string, Case> = {
  'AWS::EC2::Route': {
    provider: () => new EC2Provider(),
    properties: { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'igw-1' },
    physicalId: 'rtb-1|10.1.0.0/16',
    read: DescribeRouteTablesCommand,
    found: { RouteTables: [{ Routes: [{ DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'igw-1', Origin: 'CreateRoute' }] }] },
    absent: async () => ({ RouteTables: [{ Routes: [{ DestinationCidrBlock: '10.9.0.0/16', Origin: 'CreateRoute' }] }] }),
    create: 'CreateRouteCommand',
  },
  'AWS::Glue::Job': {
    provider: glue(GlueJobProvider),
    properties: { Name: 'j', Role: 'r', Command: { Name: 'glueetl', ScriptLocation: 's3://b/x' } },
    physicalId: 'j',
    read: GetJobCommand,
    found: { Job: { Name: 'j' } },
    absent: notFound,
    create: 'CreateJobCommand',
  },
  'AWS::Glue::Trigger': {
    provider: glue(GlueTriggerProvider),
    properties: { Name: 't', Type: 'ON_DEMAND', Actions: [{ JobName: 'j' }] },
    physicalId: 't',
    read: GetTriggerCommand,
    found: { Trigger: { Name: 't', State: 'CREATED' } },
    absent: notFound,
    create: 'CreateTriggerCommand',
  },
  'AWS::Logs::Delivery': {
    provider: () => new LogsDeliveryProvider(),
    properties: { DeliverySourceName: 's', DeliveryDestinationArn: DEST },
    physicalId: 'dlv1',
    read: DescribeDeliveriesCommand,
    found: { deliveries: [{ id: 'dlv1', deliverySourceName: 's', deliveryDestinationArn: DEST }] },
    absent: async () => ({ deliveries: [{ id: 'dlv2', deliverySourceName: 's', deliveryDestinationArn: `${DEST}2` }] }),
    create: 'CreateDeliveryCommand',
  },
};

const view = (records: Partial<Record<'live' | 'previous', Record<string, ResourceState>>>): StackRecordsView =>
  ({
    live: () => Object.entries(records.live ?? {}),
    survivors: () => Object.entries(records.live ?? {}),
    ...(records.previous && { previous: () => Object.entries(records.previous!) }),
  }) as unknown as StackRecordsView;

describe.each(Object.keys(CASES))('create of %s', (type) => {
  const c = CASES[type]!;
  const record = { physicalId: c.physicalId, resourceType: type, properties: c.properties, attributes: {}, dependencies: [] } as unknown as ResourceState;
  let sent: string[];
  let read: () => Promise<Bag>;

  beforeEach(() => {
    vi.clearAllMocks();
    sent = [];
    read = async () => c.found;
    aws.send = async (command) => {
      if (command instanceof c.read) return read();
      sent.push((command as object).constructor.name);
      return { Return: true, Name: c.physicalId, delivery: { id: c.physicalId } };
    };
  });
  const create = (records: StackRecordsView, context: Bag = {}): Promise<unknown> =>
    withStackRecords(records, () => c.provider().create('Mine', type, c.properties, context as never));

  it('refuses, unsent, one that exists and no record names', async () => {
    const error = await create(view({})).then(() => undefined, (e: unknown) => e);
    expect(String((error as Error)?.message)).toContain('already exists. Nothing was sent');
    expect(isRefusedBeforeApplying(error, 'Mine')).toBe(true);
    expect(sent).not.toContain(c.create);
  });

  it.each(['live', 'previous'] as const)('goes on when a record of the stack names it (%s)', async (bag) => {
    await create(view({ [bag]: { Other: record } }));
    expect(sent).toContain(c.create);
  });

  it('refuses when the record that names it is of another type', async () => {
    await expect(create(view({ live: { Other: { ...record, resourceType: 'AWS::X::Y' } } }))).rejects.toThrow(/already exists/);
  });

  it('creates one that does not exist', async () => {
    read = c.absent;
    await create(view({}));
    expect(sent).toContain(c.create);
  });

  it('warns and goes on in a rollback, and when the read is denied', async () => {
    await create(view({}), { replayingState: true });
    expect(sent).toContain(c.create);
    sent = [];
    read = () => Promise.reject(Object.assign(new Error('no'), { name: 'AccessDeniedException' }));
    await create(view({}));
    expect(sent).toContain(c.create);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('takes its own object on the retry of a create whose answer was lost', async () => {
    let lost = true;
    read = () => (lost ? c.absent() : Promise.resolve(c.found));
    const answer = aws.send;
    aws.send = async (command) => {
      const out = await answer(command);
      if (lost && (command as object).constructor.name === c.create) {
        lost = false;
        throw Object.assign(new Error('internal'), { name: 'InternalFailure', $metadata: { httpStatusCode: 500 } });
      }
      return out;
    };
    await withPriorAttempts(priorAttemptLookup('Mine', async () => []), async () => {
      await expect(create(view({}))).rejects.toThrow(/internal|InternalFailure/i);
      await create(view({}));
    });
    expect(sent.filter((name) => name === c.create)).toHaveLength(2);
  });

  it('fails, unsent, when the read fails otherwise', async () => {
    read = () => Promise.reject(Object.assign(new Error('boom'), { name: 'InternalError' }));
    await expect(create(view({}))).rejects.toThrow(/could not check whether/);
    expect(sent).not.toContain(c.create);
  });
});

describe('an update that moves a route to another destination', () => {
  const type = 'AWS::EC2::Route';
  const at = (cidr: string): Bag => ({ RouteTableId: 'rtb-1', DestinationCidrBlock: cidr, GatewayId: 'igw-1' });
  const record = (cidr: string): ResourceState =>
    ({ physicalId: `rtb-1|${cidr}`, resourceType: type, properties: at(cidr), attributes: {}, dependencies: [] }) as unknown as ResourceState;
  let sent: string[];
  let routes: Bag[];
  beforeEach(() => {
    sent = [];
    routes = [];
    aws.send = async (command) => {
      if (command instanceof DescribeRouteTablesCommand) return { RouteTables: [{ Routes: routes }] };
      sent.push((command as object).constructor.name);
      return { Return: true };
    };
  });
  const move = (records: StackRecordsView): Promise<unknown> =>
    withStackRecords(records, () =>
      new EC2Provider().update('Mine', 'rtb-1|10.1.0.0/16', type, at('10.2.0.0/16'), at('10.1.0.0/16'))
    );

  it('deletes the old route, unless another record names it', async () => {
    await move(view({}));
    expect(sent).toEqual(['DeleteRouteCommand', 'CreateRouteCommand']);
    sent = [];
    await move(view({ live: { Other: record('10.1.0.0/16') } }));
    expect(sent).toEqual(['CreateRouteCommand']);
  });

  it('is refused, unsent, when a route no record names is there', async () => {
    routes = [{ DestinationCidrBlock: '10.2.0.0/16', GatewayId: 'igw-9', Origin: 'CreateRoute' }];
    await expect(move(view({}))).rejects.toThrow(/already exists/);
    expect(sent).toEqual([]);
    await move(view({ live: { Other: record('10.2.0.0/16') } }));
    expect(sent).toContain('CreateRouteCommand');
  });
});
