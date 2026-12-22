/**
 * Property twin of `specs/tla/inline-parent` (`ObjectMatchesRecords`, go-to-k/cdkd#8920): one SNS
 * subscription declared by an `AWS::SNS::Subscription` record or by its topic's `Subscription`,
 * moved between the two or removed by a deploy that may fail after any step, then rolled back. The
 * real providers run against one fake topic; at the end it holds the subscription exactly when a
 * record declares it.
 */
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';

const aws = vi.hoisted(() => ({ subs: new Map<string, string>(), minted: 0 }));
const TOPIC = 'arn:aws:sns:us-east-1:000000000000:t';
const send = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, string> }) => {
    switch (cmd.constructor.name) {
      case 'SubscribeCommand': {
        const endpoint = cmd.input['Endpoint']!;
        const held = [...aws.subs].find(([, e]) => e === endpoint)?.[0];
        const arn = held ?? `${cmd.input['TopicArn']}:sub-${++aws.minted}`;
        aws.subs.set(arn, endpoint);
        return { SubscriptionArn: arn };
      }
      case 'UnsubscribeCommand':
        aws.subs.delete(cmd.input['SubscriptionArn']!);
        return {};
      case 'ListSubscriptionsByTopicCommand':
        return { Subscriptions: [...aws.subs].map(([SubscriptionArn, Endpoint]) => ({ SubscriptionArn, Protocol: 'sqs', Endpoint })) };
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
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8920);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 80);
const SUB = 'AWS::SNS::Subscription';
type Place = 'child' | 'parent' | 'none';

beforeEach(() => {
  aws.subs.clear();
  aws.minted = 0;
});

const scenario = fc
  .record({
    from: fc.constantFrom<Place>('child', 'parent'),
    to: fc.constantFrom<Place>('child', 'parent', 'none'),
    /** Deploy steps that finish before the failure; `undefined`: the deploy succeeds. */
    failAfter: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
    childFirst: fc.boolean(),
  })
  .filter(({ from, to }) => from !== to);

it('the topic holds the subscription exactly when a record declares it (#8920)', async () => {
  const subscriptions = new SNSSubscriptionProvider();
  const topics = new SNSTopicProvider();
  await fc.assert(
    fc.asyncProperty(scenario, async ({ from, to, failAfter, childFirst }) => {
      aws.subs.clear();
      const endpoint = 'arn:aws:sqs:us-east-1:000000000000:q';
      const child = { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: endpoint };
      const topicProps = (at: Place) => (at === 'parent' ? { Subscription: [{ Protocol: 'sqs', Endpoint: endpoint }] } : {});
      const records: Record<string, ResourceState> = {};
      const put = (id: string, resourceType: string, physicalId: string, properties: Record<string, unknown>): void => {
        records[id] = { resourceType, physicalId, properties, attributes: {}, dependencies: [] } as unknown as ResourceState;
      };
      const create = async () => {
        const made = await subscriptions.create('Child', SUB, child);
        put('Child', SUB, made.physicalId, child);
      };
      const remove = async () => {
        await subscriptions.delete('Child', records['Child']!.physicalId, SUB, child);
        delete records['Child'];
      };
      const writeTopic = async (at: Place) => {
        await topics.update('Parent', TOPIC, 'AWS::SNS::Topic', topicProps(at), records['Parent']!.properties);
        put('Parent', 'AWS::SNS::Topic', TOPIC, topicProps(at));
      };

      put('Parent', 'AWS::SNS::Topic', TOPIC, {});
      if (from === 'child') await create();
      else await writeTopic('parent');

      const before = { ...records };
      const steps: Array<() => Promise<void>> = [];
      if ((from === 'parent') !== (to === 'parent')) steps.push(() => writeTopic(to));
      if (to === 'child') steps.push(create);
      if (from === 'child') steps.push(remove);
      const deleting = new Set(from === 'child' ? ['Child'] : []);
      await withStackRecords(deployStackRecordsView(records, before, deleting), async () => {
        for (const step of steps.slice(0, failAfter ?? steps.length)) await step();
      });
      if (failAfter !== undefined) {
        await withStackRecords(replayStackRecordsView(records), async () => {
          const revert = async () => {
            const now = records['Parent']!.properties['Subscription'] !== undefined;
            if (now !== (from === 'parent')) await writeTopic(from);
          };
          const undoCreate = async () => {
            if (from === 'parent' && records['Child']) await remove();
          };
          for (const step of childFirst ? [undoCreate, revert] : [revert, undoCreate]) await step();
          if (from === 'child' && !records['Child']) await create();
        });
      }
      const declared =
        records['Child'] !== undefined || records['Parent']!.properties['Subscription'] !== undefined;
      expect([...aws.subs.values()]).toEqual(declared ? [endpoint] : []);
    }),
    { seed: SEED, numRuns: NUM_RUNS }
  );
});
