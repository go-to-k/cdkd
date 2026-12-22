import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { ElasticLoadBalancingClient } from '@aws-sdk/client-elastic-load-balancing';

// go-to-k/cdkd#8138, through `CloudControlProvider.update()`: the patch keeps the
// default SSL policy no template declares, and a listed policy this step deleted
// is re-attached only AFTER a successful UpdateResource.

const mockCcSend = vi.fn();
const mockCfnSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: mockCfnSend },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

const T = 'AWS::ElasticLoadBalancing::LoadBalancer';
const LB = 'my-lb';
const DEFAULT_RM = {
  PolicyName: 'ELBSecurityPolicy-2016-08',
  PolicyType: 'SSLNegotiationPolicyType',
  Attributes: [{ Name: 'Reference-Security-Policy', Value: 'ELBSecurityPolicy-2016-08' }],
  LoadBalancerPorts: [],
  InstancePorts: [],
};
const ssl = (ref: string) => ({
  PolicyName: 'ssl',
  PolicyType: 'SSLNegotiationPolicyType',
  Attributes: [{ Name: 'Reference-Security-Policy', Value: ref }],
});
const stl = (period: string) => ({
  PolicyName: 'stl',
  PolicyType: 'LBCookieStickinessPolicyType',
  Attributes: [{ Name: 'CookieExpirationPeriod', Value: period }],
});
const LISTENERS = [
  { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP', PolicyNames: ['stl'] },
  { LoadBalancerPort: '443', InstancePort: '80', Protocol: 'HTTPS', SSLCertificateId: 'cert', PolicyNames: ['ssl'] },
];
const V1 = { AvailabilityZones: ['us-east-1a'], Listeners: LISTENERS, Policies: [ssl('A'), stl('60')] };
const ST_ATTR = { ...V1, Policies: [ssl('A'), stl('90')] };

/** Every call in order, Cloud Control's and Elastic Load Balancing's alike. */
let order: string[];
let patchSent: unknown;
let updated: boolean;
let listener443: string[];

function serve(): void {
  mockCcSend.mockImplementation(async (command: { constructor: { name: string }; input: { PatchDocument?: string } }) => {
    const name = command.constructor.name;
    if (name !== 'GetResourceRequestStatusCommand') order.push(`cc:${name}`);
    switch (name) {
      case 'GetResourceCommand':
        return {
          ResourceDescription: {
            Properties: JSON.stringify({
              ...V1,
              Policies: [{ ...ssl('A'), LoadBalancerPorts: [], InstancePorts: [] }, DEFAULT_RM],
              LoadBalancerName: LB,
            }),
          },
        };
      case 'UpdateResourceCommand':
        patchSent = JSON.parse(command.input.PatchDocument!);
        updated = true;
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
    async (command: { constructor: { name: string }; input: unknown }) => {
      order.push(`elb:${command.constructor.name} ${JSON.stringify(command.input)}`);
      if (command.constructor.name === 'DescribeLoadBalancersCommand') {
        // Measured: the handler left listener 80 empty once this step deleted stl.
        return {
          LoadBalancerDescriptions: [
            {
              BackendServerDescriptions: [],
              ListenerDescriptions: [
                { Listener: { LoadBalancerPort: 80 }, PolicyNames: updated ? [] : ['stl'] },
                { Listener: { LoadBalancerPort: 443 }, PolicyNames: listener443 },
              ],
              Policies: { LBCookieStickinessPolicies: [{ PolicyName: 'stl' }], OtherPolicies: ['ssl', DEFAULT_RM.PolicyName] },
            },
          ],
        };
      }
      return {};
    }
  );
}

const provider = (): CloudControlProvider => {
  const p = new CloudControlProvider();
  (p as unknown as { INITIAL_POLL_INTERVAL_MS: number }).INITIAL_POLL_INTERVAL_MS = 1;
  return p;
};

describe('CloudControlProvider.update on a Classic ELB listing its policies (go-to-k/cdkd#8138)', () => {
  beforeEach(() => {
    order = [];
    patchSent = undefined;
    updated = false;
    listener443 = ['ssl'];
    mockCcSend.mockReset();
    mockCfnSend.mockReset();
    clearCreateOnlyPropertiesCache();
    serve();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the default SSL policy in the sent Policies and re-attaches the listed stickiness after the update', async () => {
    await provider().update('Lb', LB, T, ST_ATTR, V1);
    expect(patchSent).toContainEqual({
      op: 'add',
      path: '/Policies',
      value: [...ST_ATTR.Policies, DEFAULT_RM],
    });
    const elb = (prefix: string) => order.findIndex((c) => c.startsWith(prefix));
    const send = order.indexOf('cc:UpdateResourceCommand');
    expect(elb('elb:DeleteLoadBalancerPolicyCommand')).toBeLessThan(send);
    const reattach = order.lastIndexOf(
      'elb:SetLoadBalancerPoliciesOfListenerCommand {"LoadBalancerName":"my-lb","LoadBalancerPort":80,"PolicyNames":["stl"]}'
    );
    expect(reattach).toBeGreaterThan(send);
    // The record's desired properties are never widened by the kept entry.
    expect(ST_ATTR.Policies).toHaveLength(2);
  });

  it('keeps the default SSL policy in the patch only when the previous Policies is the read-back', async () => {
    const readBack = {
      ...V1,
      Policies: [{ ...ssl('A'), LoadBalancerPorts: [], InstancePorts: [] }, DEFAULT_RM],
    };
    const sentPolicies = (): string[] =>
      (
        (patchSent as { path: string; value?: { PolicyName: string }[] }[]).find(
          (op) => op.path === '/Policies'
        )?.value ?? []
      ).map((entry) => entry.PolicyName);
    await provider().update('Lb', LB, T, ST_ATTR, readBack);
    expect(sentPolicies()).not.toContain(DEFAULT_RM.PolicyName);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const p = provider();
      vi.spyOn(p, 'sleep').mockImplementation(async (ms: number) => {
        vi.setSystemTime(Date.now() + ms);
      });
      await p
        .update('Lb', LB, T, ST_ATTR, readBack, {
          unsettledProperties: new Set(['Policies']),
        } as never)
        .catch(() => undefined);
      expect(sentPolicies()).toContain(DEFAULT_RM.PolicyName);
      await p
        .update('Lb', LB, T, ST_ATTR, readBack, {
          unsettledProperties: new Set(['Policies']),
          unsettledRecordedValues: { Policies: [ssl('A'), DEFAULT_RM] },
        } as never)
        .catch(() => undefined);
      expect(sentPolicies()).not.toContain(DEFAULT_RM.PolicyName);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed update re-attaches nothing', async () => {
    mockCcSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      const name = command.constructor.name;
      order.push(`cc:${name}`);
      if (name === 'GetResourceCommand') {
        return { ResourceDescription: { Properties: JSON.stringify({ ...V1, LoadBalancerName: LB }) } };
      }
      if (name === 'UpdateResourceCommand') {
        return { ProgressEvent: { RequestToken: 'upd', OperationStatus: 'IN_PROGRESS' } };
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return { ProgressEvent: { OperationStatus: 'FAILED', StatusMessage: 'boom', ErrorCode: 'InvalidRequest' } };
      }
      return {};
    });
    await expect(provider().update('Lb', LB, T, ST_ATTR, V1)).rejects.toThrow();
    const send = order.indexOf('cc:UpdateResourceCommand');
    expect(send).toBeGreaterThan(-1);
    expect(order.slice(send).filter((c) => c.startsWith('elb:Set'))).toEqual([]);
  });
});

describe('CloudControlProvider.update on a drift revert of a Classic ELB', () => {
  beforeEach(() => {
    order = [];
    patchSent = undefined;
    updated = false;
    listener443 = ['ssl', DEFAULT_RM.PolicyName];
    mockCcSend.mockReset();
    mockCfnSend.mockReset();
    clearCreateOnlyPropertiesCache();
    serve();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never detaches the default SSL policy its read-back previous side lists', async () => {
    const readBack = {
      ...V1,
      Policies: [{ ...ssl('A'), LoadBalancerPorts: [], InstancePorts: [] }, DEFAULT_RM],
    };
    await provider()
      .update('Lb', LB, T, ST_ATTR, readBack, { desiredFromAwsReadback: true } as never)
      .catch(() => undefined);
    const detached443 = order.filter(
      (c) =>
        c.startsWith('elb:SetLoadBalancerPoliciesOfListenerCommand') &&
        c.includes('"LoadBalancerPort":443') &&
        !c.includes(DEFAULT_RM.PolicyName)
    );
    expect(order.some((c) => c.startsWith('elb:DescribeLoadBalancersCommand'))).toBe(true);
    expect(detached443).toEqual([]);
  });
});
