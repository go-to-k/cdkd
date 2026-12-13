import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#7433: a CREATE whose key an object OUTSIDE the stack already
// holds is refused before anything is sent, where CloudFormation refuses it
// (measured on the issue): an ELBv2 listener on a taken port (CreateListener
// hands the existing listener back on identical settings) and a subnet
// network ACL association on a subnet another owner moved off its VPC's
// default ACL. The stack's own holders (another record, its own record as a
// create-first replacement's old resource, a replayed journal's write on a
// rollback, its own leftover) still let the create go ahead.

const { ec2Send, childLogger } = vi.hoisted(() => ({
  ec2Send: vi.fn(),
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: ec2Send, config: { region: () => Promise.resolve('us-east-1') } },
    ec2SingleSend: { send: ec2Send },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import {
  destroyStackRecordsView,
  withReplacementHolder,
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import {
  isRefusedBeforeApplying,
  priorAttemptLookup,
  withPriorAttempts,
} from '../../../src/deployment/prior-attempt-scope.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { ResourceState } from '../../../src/types/state.js';

const LISTENER = 'AWS::ElasticLoadBalancingV2::Listener';
const LB_ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/lb/1';
const HELD_ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/held';
const LISTENER_PROPS = {
  LoadBalancerArn: LB_ARN,
  Port: 80,
  Protocol: 'HTTP',
  DefaultActions: [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } }],
};

const ASSOC = 'AWS::EC2::SubnetNetworkAclAssociation';
const ASSOC_PROPS = { SubnetId: 'subnet-1', NetworkAclId: 'acl-mine' };

const record = (resourceType: string, physicalId: string, properties = {}): ResourceState =>
  ({ resourceType, physicalId, properties }) as unknown as ResourceState;
const view = (records: Record<string, ResourceState>): StackRecordsView =>
  destroyStackRecordsView(records);
const replayView = (writes: Array<Record<string, unknown>>): StackRecordsView => ({
  ...destroyStackRecordsView({}),
  journaledWrites: () => writes as never,
});

async function rejected(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: unknown) => error as Error
  );
}

describe('ELBv2 Listener create on a port another listener holds (#7433)', () => {
  const elbSend = vi.fn();
  let provider: ELBv2Provider;

  /** DescribeListeners answers `listeners`; CreateListener answers `created`. */
  function answer(
    listeners: Array<{ Port?: number; ListenerArn?: string }> | Error,
    created = HELD_ARN
  ): void {
    elbSend.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DescribeListenersCommand') {
        return listeners instanceof Error
          ? Promise.reject(listeners)
          : Promise.resolve({ Listeners: listeners });
      }
      if (command.constructor.name === 'CreateListenerCommand') {
        return Promise.resolve({ Listeners: [{ ListenerArn: created }] });
      }
      return Promise.resolve({});
    });
  }
  const creates = (): number =>
    elbSend.mock.calls.filter(
      ([c]) => (c as { constructor: { name: string } }).constructor.name === 'CreateListenerCommand'
    ).length;

  beforeEach(() => {
    elbSend.mockReset();
    childLogger.warn.mockReset();
    provider = new ELBv2Provider();
    vi.spyOn(provider, 'getClient').mockReturnValue({ send: elbSend } as never);
  });

  it('refuses a listener another owner holds on the port, sending nothing', async () => {
    answer([{ Port: 443, ListenerArn: 'arn:other' }, { Port: 80, ListenerArn: HELD_ARN }]);
    const error = await rejected(provider.create('L', LISTENER, LISTENER_PROPS));
    expect(error.message).toContain(`A listener already exists on port 80 of load balancer ${LB_ARN}`);
    expect(error.message).toContain(HELD_ARN);
    expect(creates()).toBe(0);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(isRefusedBeforeApplying(error, 'L')).toBe(true);
  });

  it('creates on a free port, or one only another port is taken on', async () => {
    answer([{ Port: 443, ListenerArn: 'arn:other' }]);
    await provider.create('L', LISTENER, LISTENER_PROPS);
    expect(creates()).toBe(1);
  });

  it("creates over a listener another record of this stack holds (a construct moved)", async () => {
    answer([{ Port: 80, ListenerArn: HELD_ARN }]);
    await withStackRecords(view({ Old: record(LISTENER, HELD_ARN) }), () =>
      provider.create('L', LISTENER, LISTENER_PROPS)
    );
    expect(creates()).toBe(1);
  });

  it('matches only the listener ARN being replaced when the old record is in flight', async () => {
    answer([{ Port: 80, ListenerArn: HELD_ARN }]);
    const create = (arn: string) => withStackRecords(view({}), () =>
      withReplacementHolder('L', LISTENER, record(LISTENER, arn), () =>
        provider.create('L', LISTENER, LISTENER_PROPS)
      )
    );
    await rejected(create('arn:another'));
    expect(creates()).toBe(0);
    await create(HELD_ARN);
    expect(creates()).toBe(1);
  });

  it('refuses when a record of this stack holds ANOTHER listener', async () => {
    answer([{ Port: 80, ListenerArn: HELD_ARN }]);
    await withStackRecords(view({ Old: record(LISTENER, 'arn:another') }), () =>
      rejected(provider.create('L', LISTENER, LISTENER_PROPS))
    );
    expect(creates()).toBe(0);
  });

  it('creates over a replayed journal write only on a rollback replay', async () => {
    answer([{ Port: 80, ListenerArn: HELD_ARN }]);
    const journaled = replayView([{ resourceType: LISTENER, physicalId: HELD_ARN }]);
    await withStackRecords(journaled, () => rejected(provider.create('L', LISTENER, LISTENER_PROPS)));
    expect(creates()).toBe(0);
    await withStackRecords(journaled, () =>
      provider.create('L', LISTENER, LISTENER_PROPS, { replayingState: true })
    );
    expect(creates()).toBe(1);
  });

  it("creates over its own leftover: this dispatch's possibly-landed create, or a proven orphan", async () => {
    answer([{ Port: 80, ListenerArn: HELD_ARN }]);
    const landed = priorAttemptLookup('L', () => Promise.resolve([]));
    landed.notePossiblyLanded();
    await withPriorAttempts(landed, () => provider.create('L', LISTENER, LISTENER_PROPS));
    const orphaned = priorAttemptLookup(
      'L',
      () => Promise.resolve([]),
      () => Promise.resolve([HELD_ARN])
    );
    await withPriorAttempts(orphaned, () => provider.create('L', LISTENER, LISTENER_PROPS));
    expect(creates()).toBe(2);
    const other = priorAttemptLookup(
      'L',
      () => Promise.resolve([]),
      () => Promise.resolve(['arn:elsewhere'])
    );
    await withPriorAttempts(other, () => rejected(provider.create('L', LISTENER, LISTENER_PROPS)));
    expect(creates()).toBe(2);
  });

  it('records an ambiguous CreateListener failure, so the engine retry takes its listener back', async () => {
    let calls = 0;
    elbSend.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DescribeListenersCommand') {
        return Promise.resolve({ Listeners: calls > 0 ? [{ Port: 80, ListenerArn: HELD_ARN }] : [] });
      }
      if (command.constructor.name === 'CreateListenerCommand') {
        calls++;
        return calls === 1
          ? Promise.reject(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }))
          : Promise.resolve({ Listeners: [{ ListenerArn: HELD_ARN }] });
      }
      return Promise.resolve({});
    });
    const lookup = priorAttemptLookup('L', () => Promise.resolve([]));
    await withPriorAttempts(lookup, () => rejected(provider.create('L', LISTENER, LISTENER_PROPS)));
    expect(lookup.possiblyLanded()).toBe(true);
    await withPriorAttempts(lookup, () => provider.create('L', LISTENER, LISTENER_PROPS));
    expect(calls).toBe(2);
  });

  it('records no possibly-landed create when only a wiring step after an answered create fails', async () => {
    elbSend.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DescribeListenersCommand') return Promise.resolve({ Listeners: [] });
      if (command.constructor.name === 'CreateListenerCommand') {
        return Promise.resolve({ Listeners: [{ ListenerArn: HELD_ARN }] });
      }
      if (command.constructor.name === 'ModifyListenerAttributesCommand') {
        return Promise.reject(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }));
      }
      return Promise.resolve({});
    });
    const lookup = priorAttemptLookup('L', () => Promise.resolve([]));
    await withPriorAttempts(lookup, () =>
      rejected(
        provider.create('L', LISTENER, {
          ...LISTENER_PROPS,
          ListenerAttributes: [{ Key: 'routing.http.response.server.enabled', Value: 'false' }],
        })
      )
    );
    expect(lookup.possiblyLanded()).toBe(false);
  });

  it('keeps the evidence of a possibly-landed create when the next read then fails', async () => {
    answer(Object.assign(new Error('Rate exceeded'), { name: 'Throttling' }));
    const lookup = priorAttemptLookup('L', () => Promise.resolve([]));
    lookup.notePossiblyLanded();
    const error = await withPriorAttempts(lookup, () => rejected(provider.create('L', LISTENER, LISTENER_PROPS)));
    expect(isRefusedBeforeApplying(error, 'L')).toBe(false);
  });

  it('warns and creates when the read is denied (403)', async () => {
    answer(Object.assign(new Error('not authorized'), { name: 'AccessDenied' }));
    await provider.create('L', LISTENER, LISTENER_PROPS);
    expect(creates()).toBe(1);
    expect(childLogger.warn.mock.calls.join('\n')).toContain('elasticloadbalancing:DescribeListeners');
  });

  it('creates when the load balancer is not found (the create answers for itself)', async () => {
    answer(Object.assign(new Error('not found'), { name: 'LoadBalancerNotFoundException' }));
    await provider.create('L', LISTENER, LISTENER_PROPS);
    expect(creates()).toBe(1);
  });

  it('leaves any other read failure to the engine retry: nothing sent, no evidence', async () => {
    answer(Object.assign(new Error('Rate exceeded'), { name: 'Throttling' }));
    const error = await rejected(provider.create('L', LISTENER, LISTENER_PROPS));
    expect(creates()).toBe(0);
    expect(isMarkedNonRetryable(error)).toBe(false);
    expect(isRefusedBeforeApplying(error, 'L')).toBe(true);
  });
});

describe('Subnet network ACL association on a subnet another owner associated (#7433)', () => {
  let provider: EC2Provider;

  /** The subnet's current association: on `acl`, the VPC default or not. */
  function answer(acl: string, isDefault: boolean): void {
    ec2Send.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DescribeNetworkAclsCommand') {
        return Promise.resolve({
          NetworkAcls: [
            {
              NetworkAclId: acl,
              IsDefault: isDefault,
              Associations: [{ SubnetId: 'subnet-1', NetworkAclAssociationId: 'aclassoc-held' }],
            },
          ],
        });
      }
      if (command.constructor.name === 'ReplaceNetworkAclAssociationCommand') {
        return Promise.resolve({ NewAssociationId: 'aclassoc-new' });
      }
      return Promise.resolve({});
    });
  }
  const replaces = (): number =>
    ec2Send.mock.calls.filter(
      ([c]) =>
        (c as { constructor: { name: string } }).constructor.name ===
        'ReplaceNetworkAclAssociationCommand'
    ).length;

  beforeEach(() => {
    ec2Send.mockReset();
    provider = new EC2Provider();
  });

  it('replaces an association on the VPC default network ACL', async () => {
    answer('acl-default', true);
    await provider.create('A', ASSOC, ASSOC_PROPS);
    expect(replaces()).toBe(1);
  });

  it("refuses a subnet another owner put on a non-default network ACL, sending nothing", async () => {
    answer('acl-theirs', false);
    const error = await rejected(provider.create('A', ASSOC, ASSOC_PROPS));
    expect(error.message).toContain(
      'Subnet subnet-1 is already associated with network ACL acl-theirs (aclassoc-held)'
    );
    expect(replaces()).toBe(0);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(isRefusedBeforeApplying(error, 'A')).toBe(true);
  });

  it('replaces an association a record of this stack holds: another id, or its own (a replacement)', async () => {
    answer('acl-old', false);
    await withStackRecords(view({ Moved: record(ASSOC, 'aclassoc-held', { SubnetId: 'subnet-1' }) }), () =>
      provider.create('A', ASSOC, ASSOC_PROPS)
    );
    await withStackRecords(view({ A: record(ASSOC, 'aclassoc-held') }), () =>
      provider.create('A', ASSOC, ASSOC_PROPS)
    );
    expect(replaces()).toBe(2);
    await withStackRecords(view({ Other: record(ASSOC, 'aclassoc-y', { SubnetId: 'subnet-2' }) }), () =>
      rejected(provider.create('A', ASSOC, ASSOC_PROPS))
    );
    // A record naming the subnet under an association someone moved since is
    // not this association's holder.
    await withStackRecords(view({ Stale: record(ASSOC, 'aclassoc-old', { SubnetId: 'subnet-1' }) }), () =>
      rejected(provider.create('A', ASSOC, ASSOC_PROPS))
    );
    expect(replaces()).toBe(2);
  });

  it("takes back its own leftover only on the ACL it asks for", async () => {
    answer('acl-mine', false);
    const landed = priorAttemptLookup('A', () => Promise.resolve([]));
    landed.notePossiblyLanded();
    await withPriorAttempts(landed, () => provider.create('A', ASSOC, ASSOC_PROPS));
    expect(replaces()).toBe(1);
    // Without evidence the same association is still another owner's.
    await rejected(provider.create('A', ASSOC, ASSOC_PROPS));
    // Evidence names nothing on another ACL.
    answer('acl-theirs', false);
    const landedElsewhere = priorAttemptLookup('A', () => Promise.resolve([]));
    landedElsewhere.notePossiblyLanded();
    await withPriorAttempts(landedElsewhere, () => rejected(provider.create('A', ASSOC, ASSOC_PROPS)));
    expect(replaces()).toBe(1);
  });

  it('records an ambiguous replace, so the engine retry takes its association back', async () => {
    let calls = 0;
    ec2Send.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DescribeNetworkAclsCommand') {
        return Promise.resolve({
          NetworkAcls: [
            {
              NetworkAclId: calls > 0 ? 'acl-mine' : 'acl-default',
              IsDefault: calls === 0,
              Associations: [{ SubnetId: 'subnet-1', NetworkAclAssociationId: 'aclassoc-held' }],
            },
          ],
        });
      }
      if (command.constructor.name === 'ReplaceNetworkAclAssociationCommand') {
        calls++;
        return calls === 1
          ? Promise.reject(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }))
          : Promise.resolve({ NewAssociationId: 'aclassoc-new' });
      }
      return Promise.resolve({});
    });
    const lookup = priorAttemptLookup('A', () => Promise.resolve([]));
    await withPriorAttempts(lookup, () => rejected(provider.create('A', ASSOC, ASSOC_PROPS)));
    expect(lookup.possiblyLanded()).toBe(true);
    await withPriorAttempts(lookup, () => provider.create('A', ASSOC, ASSOC_PROPS));
    expect(calls).toBe(2);
  });

  it('replaces over a replayed journal write only on a rollback replay', async () => {
    answer('acl-old', false);
    const journaled = replayView([{ resourceType: ASSOC, physicalId: 'aclassoc-held' }]);
    await withStackRecords(journaled, () => rejected(provider.create('A', ASSOC, ASSOC_PROPS)));
    await withStackRecords(journaled, () =>
      provider.create('A', ASSOC, ASSOC_PROPS, { replayingState: true })
    );
    expect(replaces()).toBe(1);
  });
});
