/**
 * Property twin of `specs/tla/inline-parent` (`NothingUndeclared`, `DeclaredIsThere`,
 * go-to-k/cdkd#8920): one slot declared by a child record or by its parent's property, moved between
 * the two with the same or another value, or removed, by a deploy that may fail after any step and
 * is then rolled back. A child the deploy deleted is not re-created, as in cdkd. The real providers
 * run against a fake topic and a fake Elastic IP.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';

type Cmd = { constructor: { name: string }; input: Record<string, string> };
interface Association {
  readonly id: string;
  readonly instance: string;
}
/** `freshIds`: AWS answers a repeated association of the same instance with a new id. */
const aws = vi.hoisted(() => ({
  subs: new Map<string, string>(),
  address: undefined as Association | undefined,
  minted: 0,
  freshIds: false,
}));
const associate = vi.hoisted(() => (instance: string): string => {
  if (aws.address?.instance !== instance || aws.freshIds) {
    aws.address = { id: `eipassoc-${++aws.minted}`, instance };
  }
  return aws.address!.id;
});
const send = vi.hoisted(() =>
  vi.fn(async (cmd: Cmd) => {
    const { input } = cmd;
    switch (cmd.constructor.name) {
      case 'SubscribeCommand': {
        const endpoint = input['Endpoint']!;
        const held = [...aws.subs].find(([, e]) => e === endpoint)?.[0];
        const arn = held ?? `${input['TopicArn']}:sub-${++aws.minted}`;
        aws.subs.set(arn, endpoint);
        return { SubscriptionArn: arn };
      }
      case 'UnsubscribeCommand':
        aws.subs.delete(input['SubscriptionArn']!);
        return {};
      case 'ListSubscriptionsByTopicCommand':
        return { Subscriptions: [...aws.subs].map(([SubscriptionArn, Endpoint]) => ({ SubscriptionArn, Protocol: 'sqs', Endpoint })) };
      case 'AssociateAddressCommand':
        return { AssociationId: associate(input['InstanceId']!) };
      case 'DescribeAddressesCommand':
        return {
          Addresses: [
            aws.address && {
              AssociationId: aws.address.id,
              InstanceId: aws.address.instance,
              NetworkInterfaceId: aws.address.instance.replace('i-', 'eni-'),
            },
          ].filter(Boolean),
        };
      case 'DisassociateAddressCommand':
        if (aws.address?.id === input['AssociationId']) aws.address = undefined;
        return {};
      case 'DeleteResourceCommand':
        if (aws.address?.id === input['Identifier']) aws.address = undefined;
        return { ProgressEvent: { OperationStatus: 'SUCCESS', RequestToken: 't', Identifier: input['Identifier'] } };
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: { OperationStatus: 'SUCCESS', RequestToken: 't' } };
      default:
        return { Attributes: {} };
    }
  })
);
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () =>
    new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : { send, config: { region: async () => 'us-east-1' } }) }),
}));

import {
  deployStackRecordsView,
  replayStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8920);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 150);
type Bag = Record<string, unknown>;
type Value = 'a' | 'b';
interface Place {
  readonly by: 'child' | 'parent' | 'none';
  readonly v: Value;
}

interface Pair {
  readonly childType: string;
  readonly parentType: string;
  readonly parentId: string;
  readonly childProvider: () => Pick<ResourceProvider, 'delete'>;
  readonly parentProvider: () => ResourceProvider;
  readonly child: (v: Value, unnamed: boolean) => Bag;
  readonly parent: (v: Value) => Bag;
  readonly createChild: (v: Value) => Promise<string>;
  readonly live: () => Value[];
}
const TOPIC = 'arn:aws:sns:us-east-1:000000000000:t';
const queue = (v: Value): string => `arn:aws:sqs:us-east-1:000000000000:${v}`;
const PAIRS: Record<string, Pair> = {
  subscription: {
    childType: 'AWS::SNS::Subscription',
    parentType: 'AWS::SNS::Topic',
    parentId: TOPIC,
    childProvider: () => new SNSSubscriptionProvider(),
    parentProvider: () => new SNSTopicProvider(),
    child: (v) => ({ TopicArn: TOPIC, Protocol: 'sqs', Endpoint: queue(v) }),
    parent: (v) => ({ Subscription: [{ Protocol: 'sqs', Endpoint: queue(v) }] }),
    createChild: async (v) =>
      (await new SNSSubscriptionProvider().create('Child', 'AWS::SNS::Subscription', { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: queue(v) })).physicalId,
    live: () => [...aws.subs.values()].map((e) => e.at(-1) as Value),
  },
  address: {
    childType: 'AWS::EC2::EIPAssociation',
    parentType: 'AWS::EC2::EIP',
    parentId: '192.0.2.1|eipalloc-1',
    childProvider: () => new CloudControlProvider(),
    parentProvider: () => new EC2Provider(),
    child: (v, unnamed) => ({
      AllocationId: 'eipalloc-1',
      ...(unnamed ? { NetworkInterfaceId: `eni-${v}` } : { InstanceId: `i-${v}` }),
    }),
    parent: (v) => ({ InstanceId: `i-${v}` }),
    createChild: async (v) => associate(`i-${v}`),
    live: () => (aws.address ? [aws.address.instance.at(-1) as Value] : []),
  },
};

const place = (by: Place['by'], v: Value): Place => ({ by, v });
const scenario = fc
  .record({
    from: fc.constantFrom(place('child', 'a'), place('parent', 'a')),
    to: fc.constantFrom(place('child', 'a'), place('child', 'b'), place('parent', 'a'), place('parent', 'b'), place('none', 'a')),
    /** Deploy steps that finish before the failure; `undefined`: the deploy succeeds. */
    failAfter: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
    childFirst: fc.boolean(),
    unnamed: fc.boolean(),
    freshIds: fc.boolean(),
  })
  .filter(({ from, to }) => from.by !== to.by);

describe.each(Object.entries(PAIRS))('%s', (_name, pair) => {
  it('AWS holds only what a record declares, and all of it unless another value took its place (#8920)', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ from, to, failAfter, childFirst, unnamed, freshIds }) => {
        aws.subs.clear();
        aws.address = undefined;
        aws.freshIds = freshIds;
        const records: Record<string, ResourceState> = {};
        const put = (id: string, resourceType: string, physicalId: string, properties: Bag): void => {
          records[id] = { resourceType, physicalId, properties, attributes: {}, dependencies: [] } as unknown as ResourceState;
        };
        const create = async (v: Value) =>
          put('Child', pair.childType, await pair.createChild(v), pair.child(v, unnamed));
        const remove = async () => {
          const { physicalId, properties } = records['Child']!;
          await pair.childProvider().delete('Child', physicalId, pair.childType, properties);
          delete records['Child'];
        };
        const parentAt = (at: Place): Bag => (at.by === 'parent' ? pair.parent(at.v) : {});
        const writeParent = async (at: Place) => {
          await pair.parentProvider().update('Parent', pair.parentId, pair.parentType, parentAt(at), records['Parent']!.properties);
          put('Parent', pair.parentType, pair.parentId, parentAt(at));
        };

        put('Parent', pair.parentType, pair.parentId, {});
        if (from.by === 'child') await create(from.v);
        else await writeParent(from);

        const steps: Array<() => Promise<void>> = [];
        if (from.by === 'parent' || to.by === 'parent') steps.push(() => writeParent(to));
        if (to.by === 'child') steps.push(() => create(to.v));
        if (from.by === 'child') steps.push(remove);
        const done = steps.slice(0, failAfter ?? steps.length);
        const deleting = new Set(from.by === 'child' ? ['Child'] : []);
        await withStackRecords(deployStackRecordsView(records, { ...records }, deleting), async () => {
          for (const step of done) await step();
        });
        if (failAfter !== undefined) {
          await withStackRecords(replayStackRecordsView(records), async () => {
            const revert = async () => {
              if (Object.keys(records['Parent']!.properties).length !== Object.keys(parentAt(from)).length) await writeParent(from);
            };
            const undoCreate = async () => {
              if (from.by === 'parent' && records['Child']) await remove();
            };
            for (const step of childFirst ? [undoCreate, revert] : [revert, undoCreate]) await step();
          });
        }

        const after = failAfter === undefined ? to : from;
        const declared = after.by === 'none' || (after.by === 'child' && !records['Child']) ? [] : [after.v];
        const live = pair.live();
        expect(declared).toEqual(expect.arrayContaining(live));
        const displaced = failAfter !== undefined && from.by === 'child' && to.by === 'parent' && to.v !== from.v;
        if (!displaced) expect(live).toEqual(declared);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
