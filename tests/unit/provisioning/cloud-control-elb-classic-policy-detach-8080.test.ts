import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { ElasticLoadBalancingClient } from '@aws-sdk/client-elastic-load-balancing';

// go-to-k/cdkd#8080, through `CloudControlProvider.update()`: the Classic ELB
// policies the Cloud Control handler would trip on are detached BEFORE the
// UpdateResource call, and `desiredFromAwsReadback` reaches the plan.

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
const PP = {
  PolicyName: 'pp',
  PolicyType: 'ProxyProtocolPolicyType',
  Attributes: [{ Name: 'ProxyProtocol', Value: 'true' }],
  InstancePorts: ['80'],
};
const LISTENERS = [{ LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP' }];
const V1 = { AvailabilityZones: ['us-east-1a'], Listeners: LISTENERS, Policies: [PP] };
const NONE = { AvailabilityZones: ['us-east-1a'], Listeners: LISTENERS };

/** Every call in order, Cloud Control's and Elastic Load Balancing's alike. */
let order: string[];
/** Extra properties Cloud Control's read of the load balancer reports. */
let readExtra: Record<string, unknown>;

function serve(): void {
  mockCcSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    const name = command.constructor.name;
    if (name !== 'GetResourceRequestStatusCommand') order.push(`cc:${name}`);
    switch (name) {
      case 'GetResourceCommand':
        return { ResourceDescription: { Properties: JSON.stringify({ ...NONE, ...readExtra, LoadBalancerName: LB }) } };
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
    async (command: { constructor: { name: string }; input: unknown }) => {
      order.push(`elb:${command.constructor.name} ${JSON.stringify(command.input)}`);
      if (command.constructor.name === 'DescribeLoadBalancersCommand') {
        return {
          LoadBalancerDescriptions: [
            {
              BackendServerDescriptions: [{ InstancePort: 80, PolicyNames: ['pp'] }],
              ListenerDescriptions: [
                {
                  Listener: { LoadBalancerPort: 80, InstancePort: 80, Protocol: 'HTTP' },
                  PolicyNames: [],
                },
              ],
              Policies: { OtherPolicies: ['pp'] },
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

describe('CloudControlProvider.update on a Classic ELB (go-to-k/cdkd#8080)', () => {
  beforeEach(() => {
    order = [];
    readExtra = {};
    mockCcSend.mockReset();
    mockCfnSend.mockReset();
    clearCreateOnlyPropertiesCache();
    serve();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('detaches the removed backend policy before the UpdateResource call', async () => {
    await provider().update('Lb', LB, T, NONE, V1);
    const detach = order.findIndex((c) =>
      c.startsWith('elb:SetLoadBalancerPoliciesForBackendServerCommand')
    );
    const send = order.indexOf('cc:UpdateResourceCommand');
    expect(order[detach]).toBe(
      'elb:SetLoadBalancerPoliciesForBackendServerCommand {"LoadBalancerName":"my-lb","InstancePort":80,"PolicyNames":[]}'
    );
    expect(send).toBeGreaterThan(detach);
  });

  it('passes desiredFromAwsReadback: a revert keeping pp declared detaches nothing', async () => {
    const readModel = { ...V1, Policies: [{ ...PP, InstancePorts: [] }] };
    await provider().update(
      'Lb',
      LB,
      T,
      readModel,
      { ...readModel, Listeners: [...LISTENERS, { LoadBalancerPort: '81', InstancePort: '81', Protocol: 'HTTP' }] },
      { desiredFromAwsReadback: true }
    );
    expect(order.some((c) => c.startsWith('elb:Set'))).toBe(false);
    expect(order.some((c) => c.startsWith('elb:DescribeLoadBalancersCommand'))).toBe(true);
    expect(order).toContain('cc:UpdateResourceCommand');
  });

  it('makes no ELB call on an update that changes no policy-bearing key', async () => {
    await provider().update('Lb', LB, T, { ...V1, CrossZone: true }, V1);
    expect(order.filter((c) => c.startsWith('elb:'))).toEqual([]);
    expect(order).toContain('cc:UpdateResourceCommand');
  });

  it('a forward update records the policies the load balancer held that its record does not own (go-to-k/cdkd#8921)', async () => {
    const oob = { PolicyName: 'oob', PolicyType: 'ProxyProtocolPolicyType', Attributes: [] };
    readExtra = { Policies: [PP, oob] };
    const markAttempted = vi.fn();
    await provider().update('Lb', LB, T, { ...V1, CrossZone: true }, V1, { markAttempted });
    expect(markAttempted).toHaveBeenCalledWith('Policies.heldBefore', ['oob']);
    markAttempted.mockClear();
    await provider().update('Lb', LB, T, { ...V1, CrossZone: true }, V1, {
      markAttempted,
      replayingState: true,
    });
    expect(markAttempted).not.toHaveBeenCalledWith('Policies.heldBefore', expect.anything());
  });

  it('a forward update records the stickiness policies it sends under Policies (go-to-k/cdkd#8972)', async () => {
    const st9 = {
      PolicyName: 'st9',
      PolicyType: 'LBCookieStickinessPolicyType',
      Attributes: [{ Name: 'CookieExpirationPeriod', Value: '120' }],
    };
    readExtra = { Policies: [PP] };
    const markAttempted = vi.fn();
    await provider().update('Lb', LB, T, { ...V1, Policies: [PP, st9] }, V1, { markAttempted });
    expect(markAttempted).toHaveBeenCalledWith('Policies.stickinessSent', ['st9|CookieExpirationPeriod=120']);
  });

  it('carries an earlier sent stickiness policy the read still shows (go-to-k/cdkd#8972)', async () => {
    readExtra = { Policies: [PP], LBCookieStickinessPolicy: [{ PolicyName: 'st9', CookieExpirationPeriod: '120' }] };
    const markAttempted = vi.fn();
    await provider().update('Lb', LB, T, { ...V1, CrossZone: true }, V1, {
      markAttempted,
      unsettledItems: new Map([['Policies.stickinessSent', new Set(['st9|CookieExpirationPeriod=120'])]]),
    });
    expect(markAttempted).toHaveBeenCalledWith('Policies.stickinessSent', ['st9|CookieExpirationPeriod=120']);
  });
});
