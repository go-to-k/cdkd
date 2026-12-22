import { afterEach, beforeEach, describe, it, expect, vi } from 'vite-plus/test';

// go-to-k/cdkd#8897: Cloud Control's read model shows a Classic ELB policy's
// InstancePorts / LoadBalancerPorts as [] whatever ELB attaches, so the settle
// of a re-sent Policies list never saw the sent ports and re-sent until its
// bound, failing a rollback AWS had already applied. The list is compared
// without the port lists, and the attachments are read from ELB itself.

import {
  confirmLateApplyRevert,
  confirmedUpdate,
} from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import {
  holdsDesiredAttachments,
  type ClassicElbAttachments,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';

const TYPE = 'AWS::ElasticLoadBalancing::LoadBalancer';

const desired = {
  Listeners: [{ LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP', PolicyNames: ['st'] }],
  LBCookieStickinessPolicy: [{ PolicyName: 'st', CookieExpirationPeriod: '60' }],
  Policies: [
    {
      PolicyName: 'pp',
      PolicyType: 'ProxyProtocolPolicyType',
      Attributes: [{ Name: 'ProxyProtocol', Value: 'true' }],
      InstancePorts: ['80'],
    },
  ],
};

/** What Cloud Control reads back for the restored load balancer. */
const readModel = {
  ...desired,
  Policies: [
    {
      PolicyName: 'pp',
      PolicyType: 'ProxyProtocolPolicyType',
      Attributes: [{ Name: 'ProxyProtocol', Value: 'true' }],
      InstancePorts: [],
      LoadBalancerPorts: [],
    },
  ],
};

const restored = (): ClassicElbAttachments => ({
  backend: new Map([['80', ['pp']]]),
  listener: new Map([['80', ['st']]]),
});

function input(over: Partial<Parameters<typeof confirmLateApplyRevert>[0]>) {
  let clock = 0;
  return {
    logicalId: 'Lb',
    resourceType: TYPE,
    physicalId: 'lb-1',
    desired,
    context: { replayingState: true, unsettledProperties: new Set(['Policies']) },
    first: { physicalId: 'lb-1', wasReplaced: false },
    read: async () => structuredClone(readModel),
    resend: vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false })),
    sleep: async () => undefined,
    pause: async (ms: number) => {
      clock += ms;
      return true;
    },
    now: () => clock,
    debug: vi.fn(),
    warn: vi.fn(),
    ...over,
  } as Parameters<typeof confirmLateApplyRevert>[0];
}

describe('a Classic ELB Policies revert is confirmed without the read model ports (go-to-k/cdkd#8897)', () => {
  it('confirms once ELB attaches the restored policies, with no re-send', async () => {
    const run = input({ attachmentsHeld: async () => true });
    const result = await confirmLateApplyRevert(run);
    expect(run.resend).not.toHaveBeenCalled();
    expect(result.leftUnsettled ?? []).toEqual([]);
  });

  it('re-sends and fails the revert while ELB does not attach them', async () => {
    const run = input({ attachmentsHeld: async () => false });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb.*Policies/);
    expect(run.resend).toHaveBeenCalled();
  });

  it('still compares the rest of each policy: a changed attribute is not held', async () => {
    const run = input({
      attachmentsHeld: async () => true,
      read: async () => ({
        ...readModel,
        Policies: [{ ...readModel.Policies[0], Attributes: [{ Name: 'ProxyProtocol', Value: 'false' }] }],
      }),
    });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb/);
  });

});

describe('holdsDesiredAttachments (go-to-k/cdkd#8897)', () => {
  it('holds the exact attachments', () => {
    expect(holdsDesiredAttachments(desired, restored())).toBe(true);
  });

  it('does not hold a policy taken off its port', () => {
    expect(
      holdsDesiredAttachments(desired, { ...restored(), backend: new Map([['80', []]]) })
    ).toBe(false);
  });

  it('does not hold a managed policy attached where the template does not attach it', () => {
    expect(
      holdsDesiredAttachments(desired, { ...restored(), backend: new Map([['80', ['pp']], ['81', ['pp']]]) })
    ).toBe(false);
  });

  it('ignores a policy the template never names (an HTTPS default SSL policy)', () => {
    expect(
      holdsDesiredAttachments(desired, {
        ...restored(),
        listener: new Map([['80', ['st', 'ELBSecurityPolicy-2016-08']]]),
      })
    ).toBe(true);
  });
});

describe('confirmedUpdate reads the attachments from ELB (go-to-k/cdkd#8897)', () => {
  function provider(describe: ClassicElbPolicyClient['describe']) {
    const destroy = vi.fn();
    const client = { describe, destroy } as unknown as ClassicElbPolicyClient;
    return {
      destroy,
      value: {
        readCcResourceModel: async () => structuredClone(readModel),
        sleep: async (ms: number) => {
          vi.setSystemTime(Date.now() + ms);
        },
        cloudControlClient: { config: { region: async () => 'us-east-1' } },
        buildClassicElbClient: vi.fn(async () => client),
      },
    };
  }

  const ids = (resourceType = TYPE) => ({
    logicalId: 'Lb',
    resourceType,
    physicalId: 'lb-1',
    desired,
    context: { replayingState: true, unsettledProperties: new Set(['Policies']) },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('confirms the revert from DescribeLoadBalancers and destroys the client', async () => {
    const p = provider(async (name) => (name === 'lb-1' ? restored() : undefined));
    const run = vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false }));
    await expect(confirmedUpdate(p.value, ids(), run)).resolves.toMatchObject({ physicalId: 'lb-1' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(p.value.buildClassicElbClient).toHaveBeenCalledTimes(1);
    expect(p.destroy).toHaveBeenCalledTimes(1);
  });

  it('a failed DescribeLoadBalancers is never read as attached', async () => {
    const p = provider(async () => {
      throw new Error('Throttling');
    });
    const run = vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false }));
    await expect(confirmedUpdate(p.value, ids(), run)).rejects.toThrow(/Failed to restore Lb/);
    expect(run.mock.calls.length).toBeGreaterThan(1);
    expect(p.destroy).toHaveBeenCalledTimes(1);
  });

  it('builds no ELB client for another type', async () => {
    const p = provider(async () => restored());
    const run = vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false }));
    await confirmedUpdate(
      { ...p.value, readCcResourceModel: async () => ({ Policies: desired.Policies }) },
      ids('AWS::Some::Other'),
      run
    );
    expect(p.value.buildClassicElbClient).not.toHaveBeenCalled();
  });
});
