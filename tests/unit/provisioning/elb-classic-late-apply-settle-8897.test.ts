import { afterEach, beforeEach, describe, it, expect, vi } from 'vite-plus/test';
import {
  confirmLateApplyRevert,
  confirmedUpdate,
} from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import {
  classicElbPoliciesShown,
  holdsDesiredAttachments,
  keepUndeclaredLivePolicies,
  planClassicElbDetaches,
  type ClassicElbAttachments,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { unsettledAfterUpdateWithItems } from '../../../src/deployment/unsettled-convergence.js';
import { recordedUnsettledValues } from '../../../src/state/unsettled-properties.js';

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

  it('a read-back previous side listing the default SSL policy does not make it managed', () => {
    const live = {
      backend: new Map<string, string[]>(),
      listener: new Map([
        ['443', ['ssl', DEFAULT_SSL]],
        ['80', ['stl']],
      ]),
    };
    expect(holdsDesiredAttachments(httpsDesired, live, httpsReadModel, true)).toBe(true);
    expect(holdsDesiredAttachments(httpsDesired, live, httpsReadModel, false)).toBe(false);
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

  it('tolerates a live policy neither side names (kept out of band by the update)', async () => {
    const oob = { PolicyName: 'oob', PolicyType: 'ProxyProtocolPolicyType', Attributes: PP.Attributes };
    const run = input({
      previous: desired,
      read: async () => ({ ...structuredClone(readModel), Policies: [...readModel.Policies, oob] }),
      attachmentsHeld: async () => true,
    });
    await confirmLateApplyRevert(run);
    expect(run.resend).not.toHaveBeenCalled();
  });

  it('does not confirm while a policy only the failed update added is live', async () => {
    const added = { PolicyName: 'added', PolicyType: 'ProxyProtocolPolicyType', Attributes: PP.Attributes };
    const run = input({
      previous: { ...desired, Policies: readModel.Policies },
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Policies']),
        unsettledRecordedValues: { Policies: [...desired.Policies, added] },
      },
      read: async () => ({ ...structuredClone(readModel), Policies: [...readModel.Policies, added] }),
      attachmentsHeld: async () => true,
    });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb.*Policies/);
  });

  it('confirms a stickiness removal past a policy held before the failed update (go-to-k/cdkd#8921)', async () => {
    const ck = { PolicyName: 'ck', CookieExpirationPeriod: '30' };
    const oob = { PolicyName: 'oob-ck', CookieExpirationPeriod: '5' };
    const context = {
      replayingState: true,
      unsettledProperties: new Set(['LBCookieStickinessPolicy']),
      unsettledRecordedValues: { LBCookieStickinessPolicy: [ck] },
    };
    const plain = {
      Listeners: [{ LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP' }],
      Policies: [{ ...PP, InstancePorts: ['80'] }],
    };
    const run = (items?: ReadonlyMap<string, ReadonlySet<string>>) =>
      input({
        desired: plain,
        previous: { ...plain, LBCookieStickinessPolicy: [ck] },
        context: { ...context, ...(items !== undefined && { unsettledItems: items }) },
        read: async () => ({ Listeners: plain.Listeners, Policies: readModel.Policies, LBCookieStickinessPolicy: [oob] }),
        attachmentsHeld: async () => true,
      });
    const held = run(new Map([['LBCookieStickinessPolicy.heldBefore', new Set(['oob-ck'])]]));
    await confirmLateApplyRevert(held);
    expect(held.resend).not.toHaveBeenCalled();
    await expect(confirmLateApplyRevert(run())).rejects.toThrow(/Failed to restore Lb/);
  });

  it('a policy a record defines is confirmed gone despite older held-before evidence (go-to-k/cdkd#8921)', async () => {
    const added = { PolicyName: 'added', PolicyType: 'ProxyProtocolPolicyType', Attributes: PP.Attributes };
    const run = input({
      previous: { ...desired, Policies: readModel.Policies },
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Policies']),
        unsettledRecordedValues: { Policies: [...desired.Policies, added] },
        unsettledItems: new Map([['Policies.heldBefore', new Set(['added'])]]),
      },
      read: async () => ({ ...structuredClone(readModel), Policies: [...readModel.Policies, added] }),
      attachmentsHeld: async () => true,
    });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb.*Policies/);
  });

  it('a removed Policies is not confirmed while a previous-side policy is still live', async () => {
    const { Policies: _p, ...withoutPolicies } = desired;
    const run = input({
      desired: withoutPolicies,
      previous: desired,
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Policies']),
        unsettledRecordedValues: { Policies: desired.Policies },
      },
      read: async () => structuredClone(readModel),
      attachmentsHeld: async () => true,
    });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb.*Policies/);
  });

  it('a removal re-send names no policy cdkd never managed', async () => {
    const { Policies: _p, ...withoutPolicies } = desired;
    const oob = { PolicyName: 'oob', PolicyType: 'ProxyProtocolPolicyType', Attributes: PP.Attributes };
    const run = input({
      desired: withoutPolicies,
      previous: desired,
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Policies']),
        unsettledRecordedValues: { Policies: desired.Policies },
      },
      read: async () => ({ ...structuredClone(readModel), Policies: [...readModel.Policies, oob] }),
      attachmentsHeld: async () => true,
    });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb/);
    const sent = vi.mocked(run.resend).mock.calls.map(([previous]) =>
      ((previous?.['Policies'] ?? []) as { PolicyName: string }[]).map((p) => p.PolicyName)
    );
    expect(sent.length).toBeGreaterThan(0);
    for (const names of sent) expect(names).not.toContain('oob');
  });

  it('a record without Policies (recordedUnsettledValues gives nothing) manages no read-back policy', async () => {
    const oob = { PolicyName: 'oob', PolicyType: 'ProxyProtocolPolicyType', Attributes: PP.Attributes };
    const recorded = recordedUnsettledValues({ Listeners: desired.Listeners }, new Set(['Policies']), undefined);
    expect(recorded).toBeUndefined();
    const run = input({
      previous: { ...desired, Policies: [...readModel.Policies, oob] },
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Policies']),
        unsettledRecordedValues: recorded,
        unsettledForwardValues: { Policies: desired.Policies },
      },
      read: async () => ({ ...structuredClone(readModel), Policies: [...readModel.Policies, oob] }),
      attachmentsHeld: async () => true,
    });
    await confirmLateApplyRevert(run);
    expect(run.resend).not.toHaveBeenCalled();
  });

  it('reads the attachments on every poll, another name off or not', async () => {
    const attachmentsHeld = vi.fn(async () => true);
    const run = input({
      context: { replayingState: true, unsettledProperties: new Set(['Policies', 'Scheme']) },
      desired: { ...desired, Scheme: 'internal' },
      read: async () => ({ ...structuredClone(readModel), Scheme: 'internet-facing' }),
      attachmentsHeld,
    });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb/);
    expect(attachmentsHeld).toHaveBeenCalled();
  });

  describe('with Tags unsettled beside Policies', () => {
    const Tags = [{ Key: 'team', Value: 'a' }];
    // AWS adds its own tags, with more members than a key and a value.
    const system = { Key: 'aws:cloudformation:stack-name', Value: 'S', PropagateAtLaunch: true };
    const both = new Set(['Policies', 'Tags']);
    const tagged = (value: string) => ({
      ...structuredClone(readModel),
      Tags: [{ Key: 'team', Value: value }, system],
    });

    it('re-sends for the tags, and confirms only from an attachment read after that send', async () => {
      let sent = 0;
      const reads: number[] = [];
      const run = input({
        context: { replayingState: true, unsettledProperties: both },
        desired: { ...desired, Tags },
        read: async () => tagged(sent === 0 ? 'b' : 'a'),
        resend: vi.fn(async () => {
          sent += 1;
          return { physicalId: 'lb-1', wasReplaced: false, leftUnsettled: ['Policies', 'Tags'] };
        }),
        attachmentsHeld: async () => {
          reads.push(sent);
          return true;
        },
      });
      const result = await confirmLateApplyRevert(run);
      expect(run.resend).toHaveBeenCalledTimes(1);
      expect(reads.at(-1)).toBe(1);
      expect(result.leftUnsettled).toBeUndefined();
      // Neither list may skip the engine's own check on this ground.
      expect(result.confirmedLists).toBeUndefined();
    });

    it('keeps only Policies at the bound when AWS holds the tags but not the attachments', async () => {
      const run = input({
        context: { unsettledProperties: both },
        desired: { ...desired, Tags },
        read: async () => tagged('a'),
        attachmentsHeld: async () => false,
      });
      const result = await confirmLateApplyRevert(run);
      expect(result.leftUnsettled).toEqual(['Policies']);
      expect(result.confirmedLists).toBeUndefined();
    });
  });

  it('an unread attachment still lets another off name be re-sent', async () => {
    const run = input({
      context: { replayingState: true, unsettledProperties: new Set(['Policies', 'Scheme']) },
      desired: { ...desired, Scheme: 'internal' },
      read: async () => ({ ...structuredClone(readModel), Scheme: 'internet-facing' }),
      attachmentsHeld: async () => undefined,
    });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb/);
    expect(run.resend).toHaveBeenCalled();
  });

  it('keeps Policies at the bound when the last attachment read did not hold, another name off', async () => {
    let calls = 0;
    const run = input({
      context: { unsettledProperties: new Set(['Policies', 'Scheme']) },
      desired: { ...desired, Scheme: 'internal' },
      read: async () => ({ ...structuredClone(readModel), Scheme: 'internet-facing' }),
      attachmentsHeld: async () => (calls += 1) === 1,
    });
    const result = await confirmLateApplyRevert(run);
    expect([...(result.leftUnsettled ?? [])].sort()).toEqual(['Policies', 'Scheme']);
  });

  it('keeps Policies at the bound when the last re-send came after the last attachment read', async () => {
    const run = input({
      context: { unsettledProperties: new Set(['Policies', 'Scheme']) },
      desired: { ...desired, Scheme: 'internal' },
      read: async () => ({ ...structuredClone(readModel), Scheme: 'internet-facing' }),
      attachmentsHeld: async () => true,
    });
    const result = await confirmLateApplyRevert(run);
    expect(run.resend).toHaveBeenCalled();
    expect([...(result.leftUnsettled ?? [])].sort()).toEqual(['Policies', 'Scheme']);
  });

  it('a recorded value without Policies drops the read-back previous Policies from the managed names', async () => {
    const oob = { PolicyName: 'oob', PolicyType: 'ProxyProtocolPolicyType', Attributes: PP.Attributes };
    const run = input({
      previous: { ...desired, Policies: [...readModel.Policies, oob] },
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Policies']),
        unsettledRecordedValues: {},
        unsettledForwardValues: { Policies: desired.Policies },
      },
      read: async () => ({ ...structuredClone(readModel), Policies: [...readModel.Policies, oob] }),
      attachmentsHeld: async () => true,
    });
    await confirmLateApplyRevert(run);
    expect(run.resend).not.toHaveBeenCalled();
  });

  it('a rollback judges managed names by the recorded value, not the read-back previous side', async () => {
    const st = desired.Policies[1]!;
    const oob = { PolicyName: 'oob', PolicyType: 'ProxyProtocolPolicyType', Attributes: PP.Attributes };
    const target = { ...desired, Policies: [desired.Policies[0]!] };
    const readBack = { ...target, Policies: [...readModel.Policies, oob] };
    const added = input({
      desired: target,
      previous: readBack,
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Policies']),
        unsettledRecordedValues: { Policies: desired.Policies },
      },
      read: async () => structuredClone(readModel),
      attachmentsHeld: async () => true,
    });
    await expect(confirmLateApplyRevert(added)).rejects.toThrow(/Failed to restore Lb.*Policies/);
    const outOfBand = input({
      desired: { ...target, Listeners: [{ ...desired.Listeners[0]!, PolicyNames: [] }] },
      previous: readBack,
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Policies']),
        unsettledRecordedValues: { Policies: [...desired.Policies, st] },
      },
      read: async () => ({ ...structuredClone(readModel), Policies: [...readModel.Policies, oob], LBCookieStickinessPolicy: [] }),
      attachmentsHeld: async () => true,
    });
    await confirmLateApplyRevert(outOfBand);
    expect(outOfBand.resend).not.toHaveBeenCalled();
  });
});

describe('CloudControlProvider.unsettledValueSettled', () => {
  it('holds Policies only where its own settle confirmed the attachments, once', () => {
    const provider = new CloudControlProvider();
    expect(provider.unsettledValueSettled(TYPE, 'Policies', desired, [], readModel, 'lb-1')).toBeUndefined();
    provider.noteClassicElbAttachmentsHeld('lb-1', desired);
    expect(provider.unsettledValueSettled(TYPE, 'Policies', desired, [], readModel, 'lb-2')).toBeUndefined();
    expect(provider.unsettledValueSettled(TYPE, 'Policies', desired, [], readModel, 'lb-1')).toBe(true);
    expect(provider.unsettledValueSettled(TYPE, 'Policies', desired, [], readModel, 'lb-1')).toBeUndefined();
  });

  it('a confirmation of other attachments, or one taken back, does not count', () => {
    const provider = new CloudControlProvider();
    provider.noteClassicElbAttachmentsHeld('lb-1', { ...desired, Policies: [{ ...PP, InstancePorts: ['81'] }] });
    expect(provider.unsettledValueSettled(TYPE, 'Policies', desired, [], readModel, 'lb-1')).toBeUndefined();
    provider.noteClassicElbAttachmentsHeld('lb-1', desired);
    provider.noteClassicElbAttachmentsHeld('lb-1', undefined);
    expect(provider.unsettledValueSettled(TYPE, 'Policies', desired, [], readModel, 'lb-1')).toBeUndefined();
  });

  it('a caller with no ELB read (drift, the capture) gets no verdict over a shown read model', () => {
    const provider = new CloudControlProvider();
    provider.noteClassicElbAttachmentsHeld('lb-1', desired);
    expect(provider.unsettledValueSettled(TYPE, 'Policies', desired, [], readModel)).toBeUndefined();
  });

  it('a read model not showing the template is not held', () => {
    const provider = new CloudControlProvider();
    provider.noteClassicElbAttachmentsHeld('lb-1', desired);
    expect(
      provider.unsettledValueSettled(TYPE, 'Policies', desired, [], { ...readModel, Policies: [] }, 'lb-1')
    ).toBe(false);
    provider.noteClassicElbAttachmentsHeld('lb-1', desired);
    expect(provider.unsettledValueSettled(TYPE, 'Policies', desired, [], undefined, 'lb-1')).toBe(false);
  });

  it('gives no verdict for another key or type', () => {
    const provider = new CloudControlProvider();
    expect(provider.unsettledValueSettled(TYPE, 'Scheme', desired, 'x', readModel, 'lb-1')).toBeUndefined();
    expect(
      provider.unsettledValueSettled('AWS::SQS::Queue', 'Policies', desired, [], readModel, 'lb-1')
    ).toBeUndefined();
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
        noteClassicElbAttachmentsHeld: vi.fn(),
        noteClassicElbManagedNames: vi.fn(),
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
    expect(p.value.noteClassicElbAttachmentsHeld).toHaveBeenLastCalledWith('lb-1', desired);
    // The provider verdict on Listeners reads the names the update's sides managed (go-to-k/cdkd#8906).
    expect(p.value.noteClassicElbManagedNames).toHaveBeenLastCalledWith('lb-1', new Set(), undefined);
    expect(p.destroy).toHaveBeenCalledTimes(1);
  });

  it('an attachment the failed update made to a policy it did not create must be gone (go-to-k/cdkd#8906)', async () => {
    const left = (): ClassicElbAttachments => ({ ...restored(), listener: new Map([['80', ['st', 'x']]]) });
    const p = provider(async () => left());
    const run = vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false }));
    const attached = {
      ...ids(),
      context: { ...ids().context, classicElbAttachedPorts: new Map([['x', new Set(['80'])]]) },
    };
    await expect(confirmedUpdate(p.value, attached, run)).rejects.toThrow(/Failed to restore Lb/);
    expect(p.value.noteClassicElbManagedNames).toHaveBeenLastCalledWith(
      'lb-1',
      new Set(),
      new Map([['x', new Set(['80'])]])
    );
    const plain = provider(async () => left());
    await expect(confirmedUpdate(plain.value, ids(), run)).resolves.toMatchObject({ physicalId: 'lb-1' });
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

  it('a later failed DescribeLoadBalancers takes back what an earlier one confirmed', async () => {
    let calls = 0;
    const p = provider(async () => {
      calls += 1;
      if (calls > 1) throw new Error('Throttling');
      return restored();
    });
    const run = vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false }));
    await expect(confirmedUpdate(p.value, ids(), run)).rejects.toThrow(/Failed to restore Lb/);
    expect(p.value.noteClassicElbAttachmentsHeld).not.toHaveBeenCalledWith('lb-1', desired);
    expect(p.value.noteClassicElbAttachmentsHeld).toHaveBeenLastCalledWith('lb-1', undefined);
  });

  it('a settle that ends unconfirmed leaves no note behind', async () => {
    const p = provider(async () => restored());
    let reads = 0;
    p.value.readCcResourceModel = async () =>
      (reads += 1) === 1 ? structuredClone(readModel) : { ...structuredClone(readModel), Policies: [] };
    const run = vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false }));
    await expect(confirmedUpdate(p.value, ids(), run)).rejects.toThrow(/Failed to restore Lb/);
    expect(p.value.noteClassicElbAttachmentsHeld).not.toHaveBeenCalledWith('lb-1', desired);
    expect(p.value.noteClassicElbAttachmentsHeld).toHaveBeenLastCalledWith('lb-1', undefined);
  });

  it('a deploy that reaches the bound with Policies unheld leaves no note', async () => {
    const p = provider(async () => ({ backend: new Map(), listener: new Map() }));
    const run = vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false }));
    const deploy = { ...ids(), context: { unsettledProperties: new Set(['Policies']) } };
    const result = await confirmedUpdate(p.value, deploy, run);
    expect(result.leftUnsettled).toContain('Policies');
    expect(p.value.noteClassicElbAttachmentsHeld).toHaveBeenLastCalledWith('lb-1', undefined);
  });

  it('an update that throws before any attachment read clears an earlier note', async () => {
    const p = provider(async () => restored());
    const run = vi.fn(async () => {
      throw new Error('handler failed');
    });
    await expect(confirmedUpdate(p.value, ids(), run)).rejects.toThrow(/handler failed/);
    expect(p.value.noteClassicElbAttachmentsHeld).toHaveBeenLastCalledWith('lb-1', undefined);
  });

  it('a settle of other names notes no Policies confirmation', async () => {
    const p = provider(async () => restored());
    const run = vi.fn(async () => ({ physicalId: 'lb-1', wasReplaced: false }));
    const other = { ...ids(), context: { replayingState: true, unsettledProperties: new Set(['Listeners']) } };
    await confirmedUpdate(p.value, other, run);
    expect(p.value.buildClassicElbClient).not.toHaveBeenCalled();
    expect(p.value.noteClassicElbAttachmentsHeld).toHaveBeenLastCalledWith('lb-1', undefined);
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
  const args = (provider: CloudControlProvider) => ({
    provider,
    logicalId: 'Lb',
    physicalId: 'lb-1',
    resourceType: TYPE,
    recordedProperties: {},
    names: new Set(['Policies']),
    desired,
  });

  it('settles Policies the settle confirmed with ELB', async () => {
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'readCurrentState').mockResolvedValue(structuredClone(readModel));
    provider.noteClassicElbAttachmentsHeld('lb-1', desired);
    await expect(unsettledAfterUpdateWithItems(args(provider))).resolves.toMatchObject({ kept: [] });
  });

  it('keeps Policies unsettled without that confirmation, or when the read model differs', async () => {
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'readCurrentState').mockResolvedValue(structuredClone(readModel));
    await expect(unsettledAfterUpdateWithItems(args(provider))).resolves.toMatchObject({
      kept: ['Policies'],
    });
    provider.noteClassicElbAttachmentsHeld('lb-1', desired);
    vi.spyOn(provider, 'readCurrentState').mockResolvedValue({ ...readModel, Policies: [] });
    await expect(unsettledAfterUpdateWithItems(args(provider))).resolves.toMatchObject({
      kept: ['Policies'],
    });
  });
});

describe('a revert whose previous side is the HTTPS read-back keeps the default SSL policy', () => {
  const previous = { Policies: httpsReadModel.Policies };
  const live: ClassicElbAttachments = {
    backend: new Map(),
    listener: new Map([
      ['443', ['ssl', DEFAULT_SSL]],
      ['80', ['stl']],
    ]),
  };

  it('plans no detach of it', () => {
    const plan = planClassicElbDetaches(previous, httpsDesired, live, { previousPoliciesReadBack: [] });
    expect(plan.flatMap((step) => step.drop)).not.toContain(DEFAULT_SSL);
  });

  it('keeps it in the patch, so the handler does not delete it', () => {
    const patch = [{ op: 'replace', path: '/Policies', value: httpsDesired.Policies }];
    const kept = keepUndeclaredLivePolicies(patch, previous, httpsDesired, httpsReadModel, {
      previousPoliciesReadBack: [],
    });
    expect(kept?.kept).toContain(DEFAULT_SSL);
  });
});

describe('a deploy whose previous side is the record still removes a policy it declared', () => {
  const own = {
    PolicyName: TLS12,
    PolicyType: 'SSLNegotiationPolicyType',
    Attributes: [{ Name: 'Reference-Security-Policy', Value: TLS12 }],
    LoadBalancerPorts: ['443'],
  };
  const previous = { Policies: [own] };
  const desired = { Policies: [] };
  const live: ClassicElbAttachments = { backend: new Map(), listener: new Map([['443', [TLS12]]]) };

  it('detaches it', () => {
    expect(planClassicElbDetaches(previous, desired, live).flatMap((step) => step.drop)).toContain(TLS12);
  });

  it('leaves it out of the patch, so the handler deletes it', () => {
    const patch = [{ op: 'replace', path: '/Policies', value: [] }];
    const liveModel = { Policies: [{ ...own, LoadBalancerPorts: [] }] };
    expect(keepUndeclaredLivePolicies(patch, previous, desired, liveModel)?.kept ?? []).not.toContain(TLS12);
  });
});

describe('a replay whose record declares an SSL policy named like its reference removes it', () => {
  const own = {
    PolicyName: TLS12,
    PolicyType: 'SSLNegotiationPolicyType',
    Attributes: [{ Name: 'Reference-Security-Policy', Value: TLS12 }],
    LoadBalancerPorts: ['443'],
  };
  const readBack = { Policies: [{ ...own, LoadBalancerPorts: [] }] };
  const recorded = [{ Policies: [own] }];
  const desired = { Policies: [] };
  const live: ClassicElbAttachments = { backend: new Map(), listener: new Map([['443', [TLS12]]]) };

  it('detaches it', () => {
    const plan = planClassicElbDetaches(readBack, desired, live, { previousPoliciesReadBack: recorded });
    expect(plan.flatMap((step) => step.drop)).toContain(TLS12);
  });

  it("leaves it out of a re-send's patch when AWS lists it only after the first send", () => {
    const patch = [{ op: 'replace', path: '/Policies', value: [] }];
    const kept = keepUndeclaredLivePolicies(patch, { Policies: [] }, desired, readBack, {
      previousPoliciesReadBack: recorded,
    });
    expect(kept?.kept ?? []).not.toContain(TLS12);
  });

  it('leaves it out of the patch', () => {
    const patch = [{ op: 'replace', path: '/Policies', value: [] }];
    const kept = keepUndeclaredLivePolicies(patch, readBack, desired, readBack, {
      previousPoliciesReadBack: recorded,
    });
    expect(kept?.kept ?? []).not.toContain(TLS12);
  });

  it('is not shown removed while AWS still lists it', () => {
    expect(classicElbPoliciesShown(desired, readBack, () => false, new Set([TLS12]))).toBe(false);
    expect(classicElbPoliciesShown(desired, readBack)).toBe(true);
  });
});

describe('a replay settle removing an SSL policy its record names like its reference', () => {
  it('is not confirmed while AWS still lists the policy', async () => {
    const own = {
      PolicyName: TLS12,
      PolicyType: 'SSLNegotiationPolicyType',
      Attributes: [{ Name: 'Reference-Security-Policy', Value: TLS12 }],
    };
    const run = input({
      previous: { ...desired, Policies: [...readModel.Policies, own] },
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Policies']),
        unsettledRecordedValues: { Policies: [...desired.Policies, own] },
      },
      read: async () => ({ ...structuredClone(readModel), Policies: [...readModel.Policies, own] }),
      attachmentsHeld: async () => true,
    });
    await expect(confirmLateApplyRevert(run)).rejects.toThrow(/Failed to restore Lb.*Policies/);
  });
});

describe('a replay settle with Listeners unsettled too', () => {
  it('confirms although the read-back previous Listeners name the default SSL policy (no recorded values)', async () => {
    const run = input({
      desired: httpsDesired,
      previous: {
        ...httpsDesired,
        Policies: httpsReadModel.Policies,
        Listeners: [
          { LoadBalancerPort: '443', InstancePort: '80', Protocol: 'HTTPS', PolicyNames: [DEFAULT_SSL] },
        ],
      },
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Policies', 'Listeners']),
      },
      read: async () => structuredClone(httpsReadModel),
      attachmentsHeld: async () => true,
    });
    await confirmLateApplyRevert(run);
    expect(run.resend).not.toHaveBeenCalled();
  });
});
