import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { CreateTagsCommand, EC2Client } from '@aws-sdk/client-ec2';
import {
  DeleteListenerCommand,
  ElasticLoadBalancingV2Client,
} from '@aws-sdk/client-elastic-load-balancing-v2';

/**
 * go-to-k/cdkd#7656: the held-key foreign-holder creates (`foreignHolderRefusal`,
 * go-to-k/cdkd#7433) refuse after a read, which the wire harness's create
 * probes never trip (their reads answer no holder). This arms a foreign holder
 * per provider, as `sdk-wire-read-refuse-7632.test.ts` does for IAM, so
 * `refuseCreateMismatch`'s read-then-refuse branch sees them: `create()`
 * refuses after its read and before any write, and `refuseCreateAfterReads`,
 * awaited with the same armed read, must throw the same message and send no
 * write — on the template pass and on a state replay alike.
 */

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-ec2', (orig) => wrap(orig, 'EC2Client'));
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', (orig) =>
  wrap(orig, 'ElasticLoadBalancingV2Client')
);

const clients = { ec2: new EC2Client({}), credentialConfig: {} };
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => clients }));

import {
  record,
  refuseCreateMismatch,
  setOutputOverrides,
  type Bag,
  type Outcome,
} from './sdk-wire-harness.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import type { CreateContext, ResourceProvider } from '../../../src/types/resource.js';
import { withStackRecords, type StackRecordsView } from '../../../src/deployment/stack-records-scope.js';

/** The physical id the armed read answers as holding the key. */
function heldBy(c: { resourceType: string }): string {
  return c.resourceType === 'AWS::EC2::SubnetNetworkAclAssociation'
    ? 'aclassoc-other'
    : 'arn:listener/foreign';
}

/** No live record holds the key; only the replayed journal's write of it does. */
function journalHolds(c: { resourceType: string }): StackRecordsView {
  return {
    live: () => [],
    survivors: () => [],
    journaledWrites: () => [{ resourceType: c.resourceType, physicalId: heldBy(c) }],
  };
}

interface ArmCase {
  name: string;
  resourceType: string;
  provider: () => ResourceProvider;
  bag: Bag;
  /** Answers the read with a holder this stack does not own. */
  arm: () => void;
  /** The same read, plus the answers a create that goes ahead needs. */
  armCreate?: () => void;
  /** A write a misbehaving hook would send. */
  write: () => Promise<unknown>;
  says: RegExp;
}

const CASES: ArmCase[] = [
  {
    name: "another owner's listener holds the port (#7433)",
    resourceType: 'AWS::ElasticLoadBalancingV2::Listener',
    provider: () => new ELBv2Provider(),
    bag: {
      LoadBalancerArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/lb/1',
      Port: 80,
      Protocol: 'HTTP',
      DefaultActions: [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } }],
    },
    arm: () =>
      setOutputOverrides({
        DescribeListenersCommand: () => ({
          Listeners: [{ Port: 80, ListenerArn: 'arn:listener/foreign' }],
        }),
      }),
    armCreate: () =>
      setOutputOverrides({
        DescribeListenersCommand: () => ({
          Listeners: [{ Port: 80, ListenerArn: 'arn:listener/foreign' }],
        }),
        CreateListenerCommand: () => ({
          Listeners: [{ Port: 80, ListenerArn: 'arn:listener/foreign' }],
        }),
      }),
    write: () =>
      new ElasticLoadBalancingV2Client({}).send(
        new DeleteListenerCommand({ ListenerArn: 'arn:listener/x' })
      ),
    says: /A listener already exists on port 80 of load balancer/,
  },
  {
    name: "another owner associated the subnet with its network ACL (#7433)",
    resourceType: 'AWS::EC2::SubnetNetworkAclAssociation',
    provider: () => new EC2Provider(),
    bag: { NetworkAclId: 'acl-mine', SubnetId: 'subnet-1' },
    arm: () =>
      setOutputOverrides({
        DescribeNetworkAclsCommand: () => ({
          NetworkAcls: [
            {
              NetworkAclId: 'acl-other',
              IsDefault: false,
              Associations: [{ SubnetId: 'subnet-1', NetworkAclAssociationId: 'aclassoc-other' }],
            },
          ],
        }),
      }),
    write: () => clients.ec2.send(new CreateTagsCommand({ Resources: ['subnet-1'], Tags: [] })),
    says: /Subnet subnet-1 is already associated with network ACL acl-other \(aclassoc-other\)/,
  },
];

/** `create()` probed and then fenced, as the wire harness's create probes are. */
async function fenced(
  c: ArmCase,
  p: ResourceProvider,
  context: CreateContext | undefined
): Promise<{ outcome: Outcome; mismatch: string | undefined }> {
  const outcome = await record(() => {
    c.arm();
    return p.create('L', c.resourceType, structuredClone(c.bag), context);
  });
  const mismatch = await refuseCreateMismatch(p, c.resourceType, c.bag, outcome, false, context, c.arm);
  return { outcome, mismatch };
}

describe('the wire fence sees a foreign holder create() refuses after a read (#7656)', () => {
  afterEach(() => {
    setOutputOverrides(undefined);
  });

  const rows = CASES.flatMap((c) =>
    [
      { pass: 'template', context: undefined },
      { pass: 'state replay', context: { replayingState: true } as CreateContext },
    ].map((pass) => ({ ...c, ...pass }))
  );

  it.each(rows)('$resourceType, $name ($pass): refused by the hook alike', async (c) => {
    const { outcome, mismatch } = await fenced(c, c.provider(), c.context);
    // The premise: create() refused after its read, with no write sent.
    expect(outcome).toMatchObject({ threw: true });
    expect((outcome as { message: string }).message).toMatch(c.says);
    expect(mismatch).toBeUndefined();
  });

  it.each(CASES)('$resourceType, $name: a provider without the hook is reported', async (c) => {
    const real = c.provider();
    const without = Object.create(real, {
      refuseCreateAfterReads: { value: undefined },
    }) as ResourceProvider;
    const { mismatch } = await fenced(c, without, undefined);
    expect(mismatch).toMatch(/refused after \d+ read\(s\) and before any write/);
    expect(mismatch).toMatch(/refuseCreateAfterReads is not implemented$/);
  });

  it.each(CASES)('$resourceType, $name: a hook that writes is reported', async (c) => {
    const real = c.provider();
    const writing = Object.create(real, {
      refuseCreateAfterReads: { value: async () => void (await c.write()) },
    }) as ResourceProvider;
    const { mismatch } = await fenced(c, writing, undefined);
    expect(mismatch).toMatch(/^refuseCreateAfterReads made a write call: /);
  });

  it.each(CASES)(
    '$resourceType, $name: the copy the replacement deletes next is not a foreign holder',
    async (c) => {
      const holder = heldBy(c);
      const outcome = await record(() => {
        c.arm();
        return c.provider().refuseCreateAfterReads!('L', c.resourceType, structuredClone(c.bag), {
          replacedPhysicalId: holder,
          replacedResourceType: c.resourceType,
          replacedProperties: structuredClone(c.bag),
        });
      });
      expect(outcome).toEqual({ threw: false, wire: '' });
      // A copy of another type (a Type change) may name anything.
      const typeChanged = await record(() => {
        c.arm();
        return c.provider().refuseCreateAfterReads!('L', c.resourceType, structuredClone(c.bag), {
          replacedPhysicalId: holder,
          replacedResourceType: 'AWS::CloudFormation::CustomResource',
          replacedProperties: {},
        });
      });
      expect(typeChanged).toMatchObject({ threw: true });
      // ...and any other id still refuses.
      const other = await record(() => {
        c.arm();
        return c.provider().refuseCreateAfterReads!('L', c.resourceType, structuredClone(c.bag), {
          replacedPhysicalId: 'someone-else',
          replacedResourceType: c.resourceType,
          replacedProperties: structuredClone(c.bag),
        });
      });
      expect(other).toMatchObject({ threw: true });
      expect((other as { message: string }).message).toMatch(c.says);
    }
  );

  // On a state replay a replayed journal's write holding the key is this
  // stack's own, for the hook as for create(); on a template create it is not.
  it.each(CASES)(
    '$resourceType, $name: a replayed journal write holding the key is own on a state replay only',
    async (c) => {
      const hooked = (context: CreateContext | undefined) =>
        withStackRecords(journalHolds(c), () =>
          record(() => {
            c.arm();
            return c.provider().refuseCreateAfterReads!(
              'L',
              c.resourceType,
              structuredClone(c.bag),
              context
            );
          })
        );
      const created = (context: CreateContext | undefined) =>
        withStackRecords(journalHolds(c), () =>
          record(() => {
            (c.armCreate ?? c.arm)();
            return c.provider().create('L', c.resourceType, structuredClone(c.bag), context);
          })
        );
      // The premise: create() takes the replayed write as its own on a replay.
      const createReplay = await created({ replayingState: true });
      expect(createReplay).toMatchObject({ threw: false });
      expect(await hooked({ replayingState: true })).toEqual({ threw: false, wire: '' });
      const template = await hooked(undefined);
      expect(template).toMatchObject({ threw: true });
      expect((template as { message: string }).message).toMatch(c.says);
    }
  );
});
