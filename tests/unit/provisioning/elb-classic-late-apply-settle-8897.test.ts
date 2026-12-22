import { afterEach, beforeEach, describe, it, expect, vi } from 'vite-plus/test';
import {
  confirmLateApplyRevert,
  confirmedUpdate,
} from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import {
  classicElbPoliciesShown,
  holdsDesiredAttachments,
  type ClassicElbAttachments,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { unsettledAfterUpdateWithItems } from '../../../src/deployment/unsettled-convergence.js';

const TYPE = 'AWS::ElasticLoadBalancing::LoadBalancer';

const PP = {
  PolicyName: 'pp',
  PolicyType: 'ProxyProtocolPolicyType',
  Attributes: [{ Name: 'ProxyProtocol', Value: 'true' }],
};

/** The elb-classic-policy-detach fixture's HTTP template: both policies under `Policies`. */
const desired = {
  Listeners: [
    { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP', PolicyNames: ['st'] },
  ],
  Policies: [
    { ...PP, InstancePorts: ['80'] },
    {
      PolicyName: 'st',
      PolicyType: 'LBCookieStickinessPolicyType',
      Attributes: [{ Name: 'CookieExpirationPeriod', Value: '60' }],
      LoadBalancerPorts: ['80'],
    },
  ],
};

/** Its Cloud Control read model (measured): ports empty, the stickiness policy under its own key. */
const readModel = {
  Listeners: desired.Listeners,
  Policies: [{ ...PP, InstancePorts: [], LoadBalancerPorts: [] }],
  LBCookieStickinessPolicy: [{ PolicyName: 'st', CookieExpirationPeriod: '60' }],
};

const TLS12 = 'ELBSecurityPolicy-TLS-1-2-2017-01';
const DEFAULT_SSL = 'ELBSecurityPolicy-2016-08';

/** The fixture's HTTPS template. */
const httpsDesired = {
  Policies: [
    {
      PolicyName: 'ssl',
      PolicyType: 'SSLNegotiationPolicyType',
      Attributes: [{ Name: 'Reference-Security-Policy', Value: TLS12 }],
      LoadBalancerPorts: ['443'],
    },
    {
      PolicyName: 'stl',
      PolicyType: 'LBCookieStickinessPolicyType',
      Attributes: [{ Name: 'CookieExpirationPeriod', Value: '60' }],
      LoadBalancerPorts: ['80'],
    },
  ],
};

/** Its read model: the reference expanded, the ELB's default SSL policy listed, stickiness apart. */
const httpsReadModel = {
  Policies: [
    {
      PolicyName: 'ssl',
      PolicyType: 'SSLNegotiationPolicyType',
      Attributes: [
        { Name: 'Reference-Security-Policy', Value: TLS12 },
        { Name: 'Protocol-TLSv1.2', Value: 'true' },
        { Name: 'ECDHE-RSA-AES128-GCM-SHA256', Value: 'true' },
      ],
      InstancePorts: [],
      LoadBalancerPorts: [],
    },
    {
      PolicyName: DEFAULT_SSL,
      PolicyType: 'SSLNegotiationPolicyType',
      Attributes: [
        { Name: 'Reference-Security-Policy', Value: DEFAULT_SSL },
        { Name: 'Protocol-TLSv1', Value: 'true' },
      ],
      InstancePorts: [],
      LoadBalancerPorts: [],
    },
  ],
  LBCookieStickinessPolicy: [{ PolicyName: 'stl', CookieExpirationPeriod: '60' }],
};

const restored = (): ClassicElbAttachments => ({
  backend: new Map([['80', ['pp']]]),
  listener: new Map([['80', ['st']]]),
});

describe('classicElbPoliciesShown', () => {
  it('reads the HTTP read model as the template', () => {
    expect(classicElbPoliciesShown(desired, readModel)).toBe(true);
  });

  it('reads the HTTPS read model as the template', () => {
    expect(classicElbPoliciesShown(httpsDesired, httpsReadModel)).toBe(true);
  });

  it('a stickiness policy declared under its own key belongs to that key', () => {
    const own = {
      Policies: [PP],
      LBCookieStickinessPolicy: [{ PolicyName: 'st', CookieExpirationPeriod: '60' }],
    };
    expect(classicElbPoliciesShown(own, readModel)).toBe(true);
  });

  it('a changed attribute is not shown', () => {
    const live = {
      ...readModel,
      Policies: [{ ...readModel.Policies[0], Attributes: [{ Name: 'ProxyProtocol', Value: 'false' }] }],
    };
    expect(classicElbPoliciesShown(desired, live)).toBe(false);
  });

  it('a changed stickiness period is not shown', () => {
    const live = {
      ...readModel,
      LBCookieStickinessPolicy: [{ PolicyName: 'st', CookieExpirationPeriod: '90' }],
    };
    expect(classicElbPoliciesShown(desired, live)).toBe(false);
  });

  it('another SSL reference is not shown', () => {
    const live = {
      ...httpsReadModel,
      Policies: [
        {
          ...httpsReadModel.Policies[0],
          Attributes: [{ Name: 'Reference-Security-Policy', Value: 'ELBSecurityPolicy-TLS-1-1-2017-01' }],
        },
        httpsReadModel.Policies[1],
      ],
    };
    expect(classicElbPoliciesShown(httpsDesired, live)).toBe(false);
  });

  it('a policy the template does not name is not shown, a stickiness one included', () => {
    const extra = { PolicyName: 'extra', PolicyType: 'ProxyProtocolPolicyType', Attributes: [] };
    expect(classicElbPoliciesShown(desired, { ...readModel, Policies: [...readModel.Policies, extra] })).toBe(
      false
    );
    expect(
      classicElbPoliciesShown(desired, {
        ...readModel,
        LBCookieStickinessPolicy: [
          ...readModel.LBCookieStickinessPolicy,
          { PolicyName: 'st2', CookieExpirationPeriod: '90' },
        ],
      })
    ).toBe(false);
  });

  it('a missing policy is not shown', () => {
    expect(classicElbPoliciesShown(desired, { ...readModel, LBCookieStickinessPolicy: [] })).toBe(false);
  });
});

describe('holdsDesiredAttachments', () => {
  it('holds the exact attachments', () => {
    expect(holdsDesiredAttachments(desired, restored())).toBe(true);
  });

  it('does not hold a policy taken off its port', () => {
    expect(holdsDesiredAttachments(desired, { ...restored(), backend: new Map([['80', []]]) })).toBe(
      false
    );
  });

  it('does not hold a managed policy attached where the template does not attach it', () => {
    const live = { ...restored(), backend: new Map([['80', ['pp']], ['81', ['pp']]]) };
    expect(holdsDesiredAttachments(desired, live)).toBe(false);
  });

  it('does not hold a policy the previous side named and the template dropped', () => {
    const live = { ...restored(), listener: new Map([['80', ['st', 'st2']]]) };
    const previous = { LBCookieStickinessPolicy: [{ PolicyName: 'st2', CookieExpirationPeriod: '90' }] };
    expect(holdsDesiredAttachments(desired, live, previous)).toBe(false);
  });

  it('ignores a policy nobody names (an HTTPS listener default SSL policy)', () => {
    const live = { ...restored(), listener: new Map([['80', ['st', DEFAULT_SSL]]]) };
    expect(holdsDesiredAttachments(desired, live)).toBe(true);
  });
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

describe('a Classic ELB Policies revert is confirmed against its read model and ELB', () => {
  it('confirms once ELB attaches the restored policies, with no re-send', async () => {
    const run = input({ attachmentsHeld: async () => true });
    const result = await confirmLateApplyRevert(run);
    expect(run.resend).not.toHaveBeenCalled();
    expect(result.leftUnsettled ?? []).toEqual([]);
  });

  it('confirms the HTTPS shape', async () => {
    const run = input({
      desired: httpsDesired,
      read: async () => structuredClone(httpsReadModel),
      attachmentsHeld: async () => true,
    });
    await confirmLateApplyRevert(run);
    expect(run.resend).not.toHaveBeenCalled();
  });

  it('re-sends and fails the revert while ELB does not attach them', async () => {
    const run = input({ attachmentsHeld: async () => false });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb.*Policies/);
    expect(run.resend).toHaveBeenCalled();
  });

  it('an unread attachment is not held, and re-sends nothing', async () => {
    const run = input({ attachmentsHeld: async () => undefined });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb/);
    expect(run.resend).not.toHaveBeenCalled();
  });

  it('reads no attachment while another name is still off', async () => {
    const attachmentsHeld = vi.fn(async () => true);
    const run = input({
      context: { replayingState: true, unsettledProperties: new Set(['Policies', 'Scheme']) },
      desired: { ...desired, Scheme: 'internal' },
      read: async () => ({ ...structuredClone(readModel), Scheme: 'internet-facing' }),
      attachmentsHeld,
    });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb/);
    expect(attachmentsHeld).not.toHaveBeenCalled();
  });
});

describe('CloudControlProvider.unsettledValueSettled', () => {
  const provider = new CloudControlProvider();

  it('reads the Classic ELB Policies through classicElbPoliciesShown', () => {
    expect(provider.unsettledValueSettled(TYPE, 'Policies', desired, readModel.Policies, readModel)).toBe(
      true
    );
    expect(
      provider.unsettledValueSettled(TYPE, 'Policies', desired, [], { ...readModel, Policies: [] })
    ).toBe(false);
  });

  it('gives no verdict for another key, another type or no live bag', () => {
    expect(provider.unsettledValueSettled(TYPE, 'Listeners', desired, [], readModel)).toBeUndefined();
    expect(provider.unsettledValueSettled('AWS::SQS::Queue', 'Policies', desired, [], readModel)).toBeUndefined();
    expect(provider.unsettledValueSettled(TYPE, 'Policies', desired, [])).toBe(false);
  });
});

describe('confirmedUpdate reads the attachments from ELB', () => {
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

  const log = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  const ids = (l = log(), resourceType = TYPE) => ({
    logicalId: 'Lb',
    resourceType,
    physicalId: 'lb-1',
    desired,
    context: { replayingState: true, unsettledProperties: new Set(['Policies']) },
    log: l as never,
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

  it('a failed DescribeLoadBalancers is never read as attached, and re-sends nothing', async () => {
    const p = provider(async () => {
      throw new Error('Throttling');
    });
    const run = vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false }));
    await expect(confirmedUpdate(p.value, ids(), run)).rejects.toThrow(/Failed to restore Lb/);
    expect(run).toHaveBeenCalledTimes(1);
    expect(p.destroy).toHaveBeenCalledTimes(1);
  });

  it('warns once when the ELB client cannot be built', async () => {
    const p = provider(async () => restored());
    p.value.buildClassicElbClient.mockImplementation(async () => {
      throw new Error('no region');
    });
    const l = log();
    await expect(confirmedUpdate(p.value, ids(l), vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false })))).rejects.toThrow(
      /Failed to restore Lb/
    );
    expect(l.warn.mock.calls.filter(([m]) => String(m).includes('cannot read the Classic ELB'))).toHaveLength(1);
  });

  it('builds no ELB client for another type', async () => {
    const p = provider(async () => restored());
    await confirmedUpdate(
      { ...p.value, readCcResourceModel: async () => ({ Policies: desired.Policies }) },
      ids(log(), 'AWS::Some::Other'),
      vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false }))
    );
    expect(p.value.buildClassicElbClient).not.toHaveBeenCalled();
  });
});

describe('the record after the update keeps no Classic ELB Policies unsettled', () => {
  it('unsettledAfterUpdateWithItems settles the read-model spelling', async () => {
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'readCurrentState').mockResolvedValue(structuredClone(readModel));
    const args = {
      provider,
      logicalId: 'Lb',
      physicalId: 'lb-1',
      resourceType: TYPE,
      recordedProperties: {},
      names: new Set(['Policies']),
      desired,
    };
    await expect(unsettledAfterUpdateWithItems(args)).resolves.toMatchObject({ kept: [] });
    vi.spyOn(provider, 'readCurrentState').mockResolvedValue({ ...readModel, Policies: [] });
    await expect(unsettledAfterUpdateWithItems(args)).resolves.toMatchObject({ kept: ['Policies'] });
  });
});
