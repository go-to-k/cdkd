import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { ElasticLoadBalancingClient } from '@aws-sdk/client-elastic-load-balancing';

// go-to-k/cdkd#8906: the post-update checks read a Classic ELB's Listeners and Policies in the
// Cloud Control read model's spelling, so a revert AWS applied is not reported as unapplied.

const mockCcSend = vi.fn();
const mockCfnSend = vi.fn();
const warns: string[] = [];

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: mockCfnSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const sink = {
    debug: () => undefined,
    info: () => undefined,
    warn: (m: string) => warns.push(m),
    error: () => undefined,
    child: () => sink,
  };
  return { getLogger: () => sink };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { classicElbListenersShown } from '../../../src/provisioning/cloud-control/elb-classic-ownership.js';
import { takePreWriteAttachments } from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import {
  classicElbPoliciesHeld,
  confirmLateApplyRevert,
} from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import { unsettledAfterUpdateWithItems } from '../../../src/deployment/unsettled-convergence.js';

const T = 'AWS::ElasticLoadBalancing::LoadBalancer';
const LB = 'my-lb';
const PP = {
  PolicyName: 'pp',
  PolicyType: 'ProxyProtocolPolicyType',
  Attributes: [{ Name: 'ProxyProtocol', Value: 'true' }],
  InstancePorts: ['80'],
};
const ST = {
  PolicyName: 'st',
  PolicyType: 'LBCookieStickinessPolicyType',
  Attributes: [{ Name: 'CookieExpirationPeriod', Value: '60' }],
  LoadBalancerPorts: ['80'],
};
const LISTENER = { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP' };
/** The elb-classic-policy-detach fixture's template. */
const V1 = { Listeners: [LISTENER], Policies: [PP, ST] };
/** Its Cloud Control read model, measured after the automatic rollback. */
const READ_MODEL = {
  Listeners: [{ ...LISTENER, InstanceProtocol: 'HTTP', PolicyNames: ['st'] }],
  Policies: [{ ...PP, InstancePorts: [], LoadBalancerPorts: [] }],
  LBCookieStickinessPolicy: [{ PolicyName: 'st', CookieExpirationPeriod: '60' }],
  AppCookieStickinessPolicy: [],
};

describe('classicElbListenersShown', () => {
  it('holds the template in the read model spelling', () => {
    expect(classicElbListenersShown(V1, READ_MODEL.Listeners)).toBe(true);
  });

  it('a policy a port should hold is missing', () => {
    expect(classicElbListenersShown(V1, [{ ...READ_MODEL.Listeners[0], PolicyNames: [] }])).toBe(
      false
    );
  });

  it('a managed policy attached to a port the template does not name', () => {
    const live = [{ ...READ_MODEL.Listeners[0], PolicyNames: ['st', 'pp'] }];
    expect(classicElbListenersShown(V1, live)).toBe(false);
  });

  it('a name only a previous side managed is wrong; ELB default SSL and out-of-band names stay', () => {
    const live = [{ ...READ_MODEL.Listeners[0], PolicyNames: ['st', 'ELBSecurityPolicy-2016-08', 'oob'] }];
    expect(classicElbListenersShown(V1, live)).toBe(true);
    // A policy the failed update attached and the revert dropped.
    const left = [{ ...READ_MODEL.Listeners[0], PolicyNames: ['st', 'st9'] }];
    expect(classicElbListenersShown(V1, left, new Set(['st9']))).toBe(false);
    expect(classicElbListenersShown(V1, left)).toBe(true);
  });

  it('a declared member differs, a listener is missing or extra', () => {
    expect(
      classicElbListenersShown(V1, [{ ...READ_MODEL.Listeners[0], InstancePort: '81' }])
    ).toBe(false);
    expect(classicElbListenersShown(V1, [])).toBe(false);
    expect(
      classicElbListenersShown(V1, [
        ...READ_MODEL.Listeners,
        { LoadBalancerPort: '81', InstancePort: '81', Protocol: 'HTTP', PolicyNames: [] },
      ])
    ).toBe(false);
    expect(classicElbListenersShown(V1, undefined)).toBe(false);
  });

  it('an undeclared InstanceProtocol differs only when the template declares it', () => {
    const declared = { ...V1, Listeners: [{ ...LISTENER, InstanceProtocol: 'TCP' }] };
    expect(classicElbListenersShown(declared, READ_MODEL.Listeners)).toBe(false);
  });

  it('settles Listeners after a revert through the provider verdict', async () => {
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'readCurrentState').mockResolvedValue(structuredClone(READ_MODEL));
    const args = (names: string[]) => ({
      provider,
      logicalId: 'Lb',
      physicalId: LB,
      resourceType: T,
      recordedProperties: {},
      names: new Set(names),
      desired: V1,
    });
    await expect(unsettledAfterUpdateWithItems(args(['Listeners']))).resolves.toMatchObject({
      kept: [],
    });
    vi.spyOn(provider, 'readCurrentState').mockResolvedValue({
      ...READ_MODEL,
      Listeners: [{ ...READ_MODEL.Listeners[0], PolicyNames: [] }],
    });
    await expect(unsettledAfterUpdateWithItems(args(['Listeners']))).resolves.toMatchObject({
      kept: ['Listeners'],
    });
  });
});

describe('classicElbPoliciesHeld', () => {
  it('holds the template against the read model', () => {
    expect(classicElbPoliciesHeld(V1, READ_MODEL, V1, undefined)).toBe(true);
  });

  it('a policy a previous side managed and the template drops is still live', () => {
    const live = {
      ...READ_MODEL,
      LBCookieStickinessPolicy: [
        ...READ_MODEL.LBCookieStickinessPolicy,
        { PolicyName: 'st9', CookieExpirationPeriod: '120' },
      ],
    };
    const st9 = {
      PolicyName: 'st9',
      PolicyType: 'LBCookieStickinessPolicyType',
      Attributes: [{ Name: 'CookieExpirationPeriod', Value: '120' }],
    };
    expect(
      classicElbPoliciesHeld(V1, live, V1, {
        unsettledProperties: new Set(['Policies']),
        unsettledForwardValues: { Policies: [PP, ST, st9] },
      })
    ).toBe(false);
    // An unmanaged one is not this update's.
    expect(classicElbPoliciesHeld(V1, live, V1, undefined)).toBe(true);
  });

  it('a template policy the read model lacks', () => {
    expect(classicElbPoliciesHeld(V1, { ...READ_MODEL, LBCookieStickinessPolicy: [] }, V1, undefined)).toBe(false);
  });
});

describe('CloudControlProvider.update reverting an unsettled Policies over its read-back', () => {
  let readModel: Record<string, unknown>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    warns.length = 0;
    readModel = READ_MODEL;
    mockCcSend.mockReset();
    mockCfnSend.mockReset();
    clearCreateOnlyPropertiesCache();
    mockCcSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      switch (command.constructor.name) {
        case 'GetResourceCommand':
          return {
            ResourceDescription: {
              Properties: JSON.stringify({ ...readModel, LoadBalancerName: LB }),
            },
          };
        case 'UpdateResourceCommand':
          return { ProgressEvent: { RequestToken: 'upd', OperationStatus: 'IN_PROGRESS' } };
        case 'GetResourceRequestStatusCommand':
          return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
        default:
          return {};
      }
    });
    mockCfnSend.mockResolvedValue({
      Schema: JSON.stringify({
        primaryIdentifier: ['/properties/LoadBalancerName'],
        createOnlyProperties: ['/properties/LoadBalancerName', '/properties/Scheme'],
        writeOnlyProperties: [],
        readOnlyProperties: ['/properties/DNSName'],
      }),
    });
    vi.spyOn(ElasticLoadBalancingClient.prototype, 'send').mockImplementation(
      async (command: { constructor: { name: string } }) =>
        command.constructor.name === 'DescribeLoadBalancersCommand'
          ? {
              LoadBalancerDescriptions: [
                {
                  BackendServerDescriptions: [{ InstancePort: 80, PolicyNames: ['pp'] }],
                  ListenerDescriptions: [{ Listener: { LoadBalancerPort: 80 }, PolicyNames: ['st'] }],
                  Policies: { LBCookieStickinessPolicies: [{ PolicyName: 'st' }], OtherPolicies: ['pp'] },
                },
              ],
            }
          : {}
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const provider = (): CloudControlProvider => {
    const p = new CloudControlProvider();
    (p as unknown as { INITIAL_POLL_INTERVAL_MS: number }).INITIAL_POLL_INTERVAL_MS = 1;
    (p as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async (ms) => {
      vi.setSystemTime(Date.now() + ms);
    };
    return p;
  };
  const context = { replayingState: true, unsettledProperties: new Set(['Policies']) };
  const silentNoop = () => warns.filter((m) => m.includes('[cc-silent-noop]'));
  // A previous side spelled like the read model: Policies lists only pp, as AWS reads it back.
  const previous = { Listeners: [LISTENER], Policies: [{ ...PP, InstancePorts: [] }] };

  it('does not report Policies unapplied when the read model shows the template', async () => {
    const result = await provider().update('Lb', LB, T, V1, previous, context);
    expect(silentNoop()).toEqual([]);
    expect(result.leftUnsettled ?? []).not.toContain('Policies');
  });

  it('an ordinary update, whose ports the settle does not confirm, keeps the generic verdict', async () => {
    await provider().update('Lb', LB, T, V1, previous);
    expect(silentNoop()).toHaveLength(1);
  });

  it('detaches an attachment the failed update made to an existing policy before the revert', async () => {
    const detached = async (attached?: Map<string, Set<string>>) => {
      const sent: unknown[] = [];
      vi.spyOn(ElasticLoadBalancingClient.prototype, 'send').mockImplementation(
        async (command: { constructor: { name: string }; input?: unknown }) => {
          if (command.constructor.name !== 'DescribeLoadBalancersCommand') {
            if (command.constructor.name === 'SetLoadBalancerPoliciesOfListenerCommand')
              sent.push(command.input);
            return {};
          }
          return {
            LoadBalancerDescriptions: [
              {
                BackendServerDescriptions: [{ InstancePort: 80, PolicyNames: ['pp'] }],
                ListenerDescriptions: [{ Listener: { LoadBalancerPort: 80 }, PolicyNames: ['st', 'x'] }],
                Policies: { LBCookieStickinessPolicies: [{ PolicyName: 'st' }], OtherPolicies: ['pp', 'x'] },
              },
            ],
          };
        }
      );
      await provider()
        .update('Lb', LB, T, V1, previous, {
          ...context,
          ...(attached !== undefined && { classicElbAttachedPorts: attached }),
        })
        .catch(() => undefined);
      return sent;
    };
    expect(await detached(new Map([['x', new Set(['80'])]]))).toContainEqual(
      expect.objectContaining({ LoadBalancerPort: 80, PolicyNames: ['st'] })
    );
    expect(await detached()).toEqual([]);
  });

  it('only the forward update records the pre-write attachments for its rollback', async () => {
    const taken = async (ctx: Record<string, unknown> | undefined) => {
      const p = provider();
      const region = await (
        p as unknown as { cloudControlClient: { config: { region: () => Promise<string> } } }
      ).cloudControlClient.config.region();
      takePreWriteAttachments(region, LB);
      await p.update('Lb', LB, T, V1, { ...previous, Policies: [PP] }, ctx as never).catch(() => undefined);
      return takePreWriteAttachments(region, LB);
    };
    expect(await taken(context)).toBeUndefined();
    expect(await taken(undefined)).toBeDefined();
  });

  it('still reports it when the read model lacks a template policy', async () => {
    readModel = { ...READ_MODEL, LBCookieStickinessPolicy: [] };
    await expect(provider().update('Lb', LB, T, V1, previous, context)).rejects.toThrow();
    expect(silentNoop().length).toBeGreaterThan(0);
  });
});

describe('the late-apply settle confirms Listeners in the read model spelling', () => {
  const DEFAULT_SSL = 'ELBSecurityPolicy-2016-08';
  const https = {
    LoadBalancerPort: '443',
    InstancePort: '80',
    Protocol: 'HTTPS',
    SSLCertificateId: 'cert',
    PolicyNames: [],
  };
  const desired = { Listeners: [https], Policies: [] };
  const model = (names: string[]) => ({
    Listeners: [{ ...https, InstanceProtocol: 'HTTP', PolicyNames: names }],
    Policies: [
      {
        PolicyName: DEFAULT_SSL,
        PolicyType: 'SSLNegotiationPolicyType',
        Attributes: [{ Name: 'Reference-Security-Policy', Value: DEFAULT_SSL }],
        InstancePorts: [],
        LoadBalancerPorts: [],
      },
    ],
  });
  function run(
    names: string[],
    forward?: Record<string, unknown>,
    attached?: Map<string, Set<string>>
  ) {
    let clock = 0;
    return {
      logicalId: 'Lb',
      resourceType: T,
      physicalId: LB,
      desired,
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Listeners']),
        ...(forward !== undefined && { unsettledForwardValues: forward }),
        ...(attached !== undefined && { classicElbAttachedPorts: attached }),
      },
      first: { physicalId: LB, wasReplaced: false },
      read: async () => structuredClone(model(names)),
      resend: vi.fn(async () => ({ physicalId: LB, wasReplaced: false })),
      sleep: async () => undefined,
      pause: async (ms: number) => {
        clock += ms;
        return true;
      },
      now: () => clock,
      debug: vi.fn(),
      warn: vi.fn(),
    } as Parameters<typeof confirmLateApplyRevert>[0];
  }

  it('an HTTPS listener showing only ELB default SSL policy is restored, with no re-send', async () => {
    const r = run([DEFAULT_SSL]);
    await expect(confirmLateApplyRevert(r)).resolves.toMatchObject({ physicalId: LB });
    expect(r.resend).not.toHaveBeenCalled();
  });

  it('a listener still holding a policy the failed update attached fails the revert', async () => {
    const r = run([DEFAULT_SSL, 'st9'], { Listeners: [{ ...https, PolicyNames: ['st9'] }] });
    await expect(confirmLateApplyRevert(r)).rejects.toThrow(/Failed to restore Lb/);
  });

  it('a listener still holding an attachment the failed update made to an existing policy fails', async () => {
    const r = run([DEFAULT_SSL, 'oob'], undefined, new Map([['oob', new Set(['443'])]]));
    await expect(confirmLateApplyRevert(r)).rejects.toThrow(/Failed to restore Lb/);
    // Owned on another port only: this port's attachment is out of band.
    const other = run([DEFAULT_SSL, 'oob'], undefined, new Map([['oob', new Set(['80'])]]));
    await expect(confirmLateApplyRevert(other)).resolves.toMatchObject({ physicalId: LB });
  });

  it('an out-of-band policy on the listener is left alone', async () => {
    const r = run([DEFAULT_SSL, 'oob']);
    await expect(confirmLateApplyRevert(r)).resolves.toMatchObject({ physicalId: LB });
  });

  it('the provider verdict reads the names the settle noted', () => {
    const provider = new CloudControlProvider();
    const left = { ...model([DEFAULT_SSL, 'st9']) };
    expect(provider.unsettledValueSettled(T, 'Listeners', desired, left.Listeners, left, LB)).toBe(true);
    provider.noteClassicElbManagedNames(LB, new Set(['st9']));
    expect(provider.unsettledValueSettled(T, 'Listeners', desired, left.Listeners, left, LB)).toBe(false);
    provider.noteClassicElbManagedNames(LB, new Set(), new Map([['st9', new Set(['443'])]]));
    expect(provider.unsettledValueSettled(T, 'Listeners', desired, left.Listeners, left, LB)).toBe(false);
    provider.noteClassicElbManagedNames(LB, new Set(), new Map([['st9', new Set(['80'])]]));
    expect(provider.unsettledValueSettled(T, 'Listeners', desired, left.Listeners, left, LB)).toBe(true);
  });
});
