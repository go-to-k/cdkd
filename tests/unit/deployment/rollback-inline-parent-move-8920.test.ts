import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#8920: a failed deploy that declared a child's object in its parent AND replaced the
// child. One replay reverts both; the parent's revert must still find the old child's record.

const send = vi.fn();
const fakeClient = { send, config: { region: () => Promise.resolve('us-east-1') } };
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () =>
    new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : fakeClient) }),
}));

import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { INLINE_PARENT_RULES } from '../../../src/provisioning/inline-parent-holders.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const TOPIC = 'arn:aws:sns:us-east-1:000000000000:t';
const OLD_SUB = `${TOPIC}:11111111-2222-3333-4444-555555555555`;
const NEW_SUB = `${TOPIC}:66666666-2222-3333-4444-555555555555`;
const Q = 'arn:aws:sqs:us-east-1:000000000000:q';
const BLOCK = '2001:db8:0:1::/64';

interface Case {
  readonly parentId: string;
  readonly value: unknown;
  readonly old: { readonly id: string; readonly properties: Bag };
  readonly next: { readonly id: string; readonly properties: Bag };
  readonly providers: () => { parent: ResourceProvider; child: ResourceProvider };
}
const ec2AndCloudControl = () => ({ parent: new EC2Provider(), child: new CloudControlProvider() });
const CASES: Record<string, Case> = {
  'AWS::SNS::Subscription': {
    parentId: TOPIC,
    value: [{ Protocol: 'sqs', Endpoint: Q }],
    old: { id: OLD_SUB, properties: { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: Q } },
    next: { id: NEW_SUB, properties: { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: `${Q}2` } },
    providers: () => ({ parent: new SNSTopicProvider(), child: new SNSSubscriptionProvider() }),
  },
  'AWS::EC2::EIPAssociation': {
    parentId: '192.0.2.1|eipalloc-1',
    value: 'i-1',
    old: { id: 'eipassoc-1', properties: { AllocationId: 'eipalloc-1', InstanceId: 'i-1' } },
    next: { id: 'eipassoc-2', properties: { AllocationId: 'eipalloc-2', InstanceId: 'i-2' } },
    providers: ec2AndCloudControl,
  },
  'AWS::EC2::SubnetCidrBlock': {
    parentId: 'subnet-1',
    value: BLOCK,
    old: { id: 'subnet-cidr-assoc-1', properties: { SubnetId: 'subnet-1', Ipv6CidrBlock: BLOCK } },
    next: { id: 'subnet-cidr-assoc-2', properties: { SubnetId: 'subnet-2', Ipv6CidrBlock: '2001:db8:0:2::/64' } },
    providers: ec2AndCloudControl,
  },
  'AWS::EC2::VolumeAttachment': {
    parentId: 'i-1',
    value: [{ VolumeId: 'vol-1', Device: '/dev/sdf' }],
    old: { id: 'vol-1|i-1', properties: { InstanceId: 'i-1', VolumeId: 'vol-1', Device: '/dev/sdf' } },
    next: { id: 'vol-2|i-1', properties: { InstanceId: 'i-1', VolumeId: 'vol-2', Device: '/dev/sdg' } },
    providers: ec2AndCloudControl,
  },
};

const REMOVES = /^(Unsubscribe|Disassociate|Detach|DeleteResource)/;
const removes = (): unknown[] =>
  send.mock.calls
    .filter(([cmd]) => REMOVES.test(cmd.constructor.name))
    .map(([{ input }]) => input.Identifier ?? input.SubscriptionArn ?? input);

function answer(name: string): unknown {
  switch (name) {
    case 'ListSubscriptionsByTopicCommand':
      return {
        Subscriptions: [
          { SubscriptionArn: OLD_SUB, Protocol: 'sqs', Endpoint: Q },
          { SubscriptionArn: NEW_SUB, Protocol: 'sqs', Endpoint: `${Q}2` },
        ],
      };
    case 'DescribeAddressesCommand':
      return { Addresses: [{ AssociationId: 'eipassoc-1', AllocationId: 'eipalloc-1', InstanceId: 'i-1' }] };
    case 'DescribeSubnetsCommand':
      return {
        Subnets: [
          {
            SubnetId: 'subnet-1',
            Ipv6CidrBlockAssociationSet: [
              { AssociationId: 'subnet-cidr-assoc-1', Ipv6CidrBlock: BLOCK, Ipv6CidrBlockState: { State: 'associated' } },
            ],
          },
        ],
      };
    case 'DescribeInstancesCommand':
      return { Reservations: [{ Instances: [{ InstanceId: 'i-1', State: { Name: 'running' } }] }] };
    case 'DescribeVolumesCommand':
      return {
        Volumes: [{ VolumeId: 'vol-1', Attachments: [{ InstanceId: 'i-1', VolumeId: 'vol-1', State: 'attached', Device: '/dev/sdf' }] }],
      };
    case 'DeleteResourceCommand':
    case 'GetResourceRequestStatusCommand':
      return { ProgressEvent: { OperationStatus: 'SUCCESS', RequestToken: 't' } };
    default:
      return {};
  }
}

beforeEach(() => {
  send.mockReset();
  send.mockImplementation(async (cmd: { constructor: { name: string } }) => answer(cmd.constructor.name));
});

it('has a case for every rule', () => {
  expect(Object.keys(CASES).sort()).toEqual(Object.keys(INLINE_PARENT_RULES).sort());
});

describe.each(Object.keys(CASES))('%s: one replay reverts the parent and the replaced child', (type) => {
  it('re-adopts the old child first, so the parent leaves its object alone', async () => {
    const { parentId, value, old, next, providers } = CASES[type]!;
    const { parent: parentType, key } = INLINE_PARENT_RULES[type]!;
    const record = (resourceType: string, physicalId: string, properties: Bag, dependencies: string[] = []) =>
      ({ resourceType, physicalId, properties, attributes: {}, dependencies, provisionedBy: 'sdk' }) as unknown as ResourceState;
    const state = {
      Parent: record(parentType, parentId, { [key]: value }),
      Child: record(type, next.id, next.properties, ['Parent']),
    } as Record<string, ResourceState>;

    // The marks the deploy journals for a delete that handed the object over.
    const run = new ReplacementRunState();
    run.noteOldDeleted('Child', { outcome: 'deleted', handedOver: true });
    const update = (logicalId: string, resourceType: string, previousState: ResourceState): CompletedOperation => ({
      logicalId,
      changeType: 'UPDATE',
      resourceType,
      provisionedBy: 'sdk',
      previousState,
      physicalId: state[logicalId]!.physicalId,
      properties: state[logicalId]!.properties,
      oldResourceRetained: run.retainedOldOnReplacement.has(logicalId),
      oldDeletedBeforeCreate: run.oldDeletedBeforeCreate.has(logicalId),
      ...(run.replacedOldMaySurvive.has(logicalId) && {
        oldResourceMaySurvive: run.replacedOldMaySurvive.get(logicalId),
      }),
    });
    const operations = [
      update('Parent', parentType, record(parentType, parentId, {})),
      update('Child', type, record(type, old.id, old.properties, ['Parent'])),
    ];

    const order: string[] = [];
    const { parent, child } = providers();
    for (const [name, provider] of [['Parent', parent], ['Child', child]] as const) {
      for (const method of ['create', 'update', 'delete'] as const) {
        const real = provider[method].bind(provider) as (...args: unknown[]) => Promise<never>;
        vi.spyOn(provider, method).mockImplementation((...args: unknown[]) => {
          order.push(`${method} ${name}`);
          return real(...args);
        });
      }
    }
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    const provider = (resourceType: string) => (resourceType === type ? child : parent);
    const result = await replayRollback(operations, state, 'S', {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: ({ resourceType }: { resourceType: string }) => ({ provider: provider(resourceType), provisionedBy: 'sdk' }),
        getProvider: provider,
      },
    } as unknown as RollbackExecutorContext);

    expect(logger.warn.mock.calls).toEqual([]);
    expect(result.failures).toBe(0);
    expect(order).toEqual(['delete Child', 'update Parent']);
    expect(removes()).toEqual([next.id]);
    expect(state['Child']).toMatchObject({ physicalId: old.id, properties: old.properties });
    expect(state['Parent']!.properties).toEqual({});
  });
});
