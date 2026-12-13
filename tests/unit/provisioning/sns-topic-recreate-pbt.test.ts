/**
 * go-to-k/cdkd#8229, the property twin of `specs/tla/topic-recreate`'s
 * `NoUntrackedSubscription`: whatever sequence of same-name re-creates (each
 * deleting the old topic on the SDK route or through Cloud Control),
 * out-of-band and pending-confirmation subscriptions, and a final destroy, no
 * subscription of a deleted topic stays live.
 *
 * The fake SNS carries the measured trait: `DeleteTopic` leaves the topic's
 * subscriptions in the account-wide listing, and `ListSubscriptionsByTopic`
 * on a topic re-created under the name lists only the subscriptions made on
 * the new one. A pending-confirmation subscription cannot be unsubscribed and
 * expires on its own, so it is outside the invariant. The real
 * `SNSTopicProvider.delete` and `CloudControlProvider.delete` run against it.
 *
 * Replay a failure with the printed `{ seed, path, endOnFailure: true }`.
 * CDKD_PBT_SEED explores another seed and CDKD_PBT_RUNS sets the run count.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';

const { world } = vi.hoisted(() => ({
  world: {
    gen: 1,
    topicLive: true,
    nextId: 1,
    /** arn -> the topic generation it was made on, and whether it is pending. */
    subs: new Map<string, { gen: number; pending: boolean }>(),
  },
}));

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:named-topic';

function snsHandle(command: { constructor: { name: string }; input: any }): unknown {
  switch (command.constructor.name) {
    case 'ListSubscriptionsByTopicCommand': {
      if (!world.topicLive) {
        throw Object.assign(new Error('Topic does not exist'), { name: 'NotFoundException' });
      }
      return {
        Subscriptions: [...world.subs]
          .filter(([, s]) => s.gen === world.gen)
          .map(([arn, s]) => ({ SubscriptionArn: s.pending ? 'PendingConfirmation' : arn })),
      };
    }
    case 'UnsubscribeCommand':
      world.subs.delete(command.input.SubscriptionArn);
      return {};
    case 'DeleteTopicCommand':
      // The measured trait: the subscriptions outlive the topic.
      world.topicLive = false;
      return {};
    default:
      return {};
  }
}

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sns: {
      send: async (command: { constructor: { name: string }; input: any }) => snsHandle(command),
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudControl: {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'DeleteResourceCommand') {
          world.topicLive = false; // the handler sends DeleteTopic only
          return { ProgressEvent: { RequestToken: 'tok' } };
        }
        if (command.constructor.name === 'GetResourceRequestStatusCommand') {
          return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
        }
        return {};
      },
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => child,
  };
  return { getLogger: () => child };
});

import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

function intEnv(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer of at least ${min}, got ${JSON.stringify(raw)}`);
  }
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 8229, Number.MIN_SAFE_INTEGER);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 300);

type Op =
  | { kind: 'recreate'; route: 'sdk' | 'cc' }
  | { kind: 'outOfBand' }
  | { kind: 'pending' };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant('recreate' as const), route: fc.constantFrom('sdk', 'cc') }),
  fc.constant({ kind: 'outOfBand' } as const),
  fc.constant({ kind: 'pending' } as const)
);

function subscribe(pending: boolean): string {
  const arn = `${TOPIC}:sub-${world.nextId++}`;
  world.subs.set(arn, { gen: world.gen, pending });
  return arn;
}

async function deleteTopic(route: 'sdk' | 'cc'): Promise<void> {
  if (route === 'sdk') {
    await new SNSTopicProvider().delete('Topic', TOPIC, 'AWS::SNS::Topic');
    return;
  }
  const cc = new CloudControlProvider();
  vi.spyOn(cc as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue(
    undefined
  );
  await cc.delete('Topic', TOPIC, 'AWS::SNS::Topic', {}, { expectedRegion: 'us-east-1' });
}

/** Every live, non-pending subscription is on the live topic, and the stack's is live. */
function assertNoGhost(recorded: string | undefined): void {
  for (const [arn, s] of world.subs) {
    if (s.pending) continue;
    expect(world.topicLive && s.gen === world.gen, `${arn} outlived its topic`).toBe(true);
  }
  if (recorded !== undefined) expect(world.subs.has(recorded)).toBe(true);
}

describe('a named SNS topic re-created under its name leaves no subscription behind (go-to-k/cdkd#8229)', () => {
  it('holds NoUntrackedSubscription over every sequence of re-creates and a destroy', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 8 }), fc.constantFrom('sdk', 'cc'), async (ops, destroyRoute) => {
        world.gen = 1;
        world.topicLive = true;
        world.nextId = 1;
        world.subs.clear();
        let recorded: string | undefined = subscribe(false);
        for (const op of ops) {
          if (op.kind === 'outOfBand') subscribe(false);
          else if (op.kind === 'pending') subscribe(true);
          else {
            await deleteTopic(op.route);
            world.gen += 1;
            world.topicLive = true; // CreateTopic under the same name
            recorded = subscribe(false); // the engine re-creates the child
          }
          assertNoGhost(recorded);
        }
        // destroy: the subscription's own delete, then the topic's.
        world.subs.delete(recorded);
        recorded = undefined;
        await deleteTopic(destroyRoute);
        for (const [arn, s] of world.subs) {
          expect(s.pending, `${arn} outlived the destroy`).toBe(true);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
