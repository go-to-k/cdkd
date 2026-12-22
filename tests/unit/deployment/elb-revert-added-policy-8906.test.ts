/**
 * go-to-k/cdkd#8906: a Classic ELB update the handler failed after it created a new stickiness
 * policy (a listener naming a missing policy) left that policy live through the automatic
 * rollback. The revert must see what the failed update sent, so it deletes the added policy.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  type FailedOperation,
  type OwnUnsettled,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  planClassicElbDetaches,
  stickinessPoliciesToDelete,
  type ClassicElbAttachments,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { UpdateContext } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::ElasticLoadBalancing::LoadBalancer';
const PID = 'lb-1';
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
const ST9 = {
  PolicyName: 'st9',
  PolicyType: 'LBCookieStickinessPolicyType',
  Attributes: [{ Name: 'CookieExpirationPeriod', Value: '120' }],
  LoadBalancerPorts: [],
};
const LISTENER = { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP' };
const V1 = { Listeners: [LISTENER], Policies: [PP, ST] };
const ATTEMPTED = {
  Listeners: [{ ...LISTENER, PolicyNames: ['nopolicy'] }],
  Policies: [PP, ST, ST9],
};

function live(stickiness: string[]): ClassicElbAttachments {
  return {
    backend: new Map([['80', ['pp']]]),
    listener: new Map([['80', ['st']]]),
    stickiness: new Set(stickiness),
  };
}

describe('stickinessPoliciesToDelete over the failed update sides (go-to-k/cdkd#8906)', () => {
  it('deletes a stickiness policy only the failed update declared, which the revert drops', () => {
    // The revert's previous side is the record, which kept the pre-deploy Policies.
    expect(
      stickinessPoliciesToDelete(V1, V1, live(['st', 'st9']), {
        previousPoliciesReadBack: [ATTEMPTED],
      })
    ).toEqual(['st9']);
  });

  it('without the failed update side, the added policy is not seen', () => {
    expect(stickinessPoliciesToDelete(V1, V1, live(['st', 'st9']))).toEqual([]);
  });

  it('deletes nothing the live load balancer does not hold, nor a policy desired keeps', () => {
    expect(
      stickinessPoliciesToDelete(V1, V1, live(['st']), { previousPoliciesReadBack: [ATTEMPTED] })
    ).toEqual([]);
    expect(
      stickinessPoliciesToDelete(V1, ATTEMPTED, live(['st', 'st9']), {
        previousPoliciesReadBack: [ATTEMPTED],
      })
    ).toEqual([]);
  });

  it('a drift revert still deletes nothing', () => {
    expect(
      stickinessPoliciesToDelete(V1, V1, live(['st', 'st9']), {
        desiredFromAwsReadback: true,
        previousPoliciesReadBack: [ATTEMPTED],
      })
    ).toEqual([]);
  });

  it('a stickiness policy the failed update added and attached is detached before its delete', () => {
    const attached: ClassicElbAttachments = {
      ...live(['st', 'st9']),
      listener: new Map([['80', ['st9']]]),
    };
    expect(
      planClassicElbDetaches(V1, V1, attached, { previousPoliciesReadBack: [ATTEMPTED] })
    ).toContainEqual(expect.objectContaining({ kind: 'listener', port: '80', drop: ['st9'] }));
  });
});

describe('the automatic rollback hands the failed update values to the revert (go-to-k/cdkd#8906)', () => {
  async function replay(attemptedProperties: Record<string, unknown> | undefined) {
    const update = vi.fn().mockResolvedValue({ physicalId: PID, attributes: {} });
    const provider = { update, readCurrentState: vi.fn().mockResolvedValue({ ...V1 }) };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: vi.fn(),
    };
    const previousState: ResourceState = {
      physicalId: PID,
      resourceType: TYPE,
      provisionedBy: 'cc-api',
      properties: { ...V1 },
      attributes: {},
      dependencies: [],
    };
    const current: ResourceState = {
      ...previousState,
      unsettledProperties: ['Listeners', 'Policies'],
    };
    const op: FailedOperation = {
      logicalId: 'Lb',
      changeType: 'UPDATE',
      resourceType: TYPE,
      provisionedBy: 'cc-api',
      physicalId: PID,
      previousState,
      ...(attemptedProperties !== undefined && { attemptedProperties }),
    };
    const own = new Map<string, OwnUnsettled>([
      [
        'Lb',
        { names: new Set(['Listeners', 'Policies']), items: new Map(), lateSuccess: false },
      ],
    ]);
    await replayFailedOperations([op], { Lb: current }, 'S', ctx, { previousFromRecord: own });
    expect(update).toHaveBeenCalledTimes(1);
    return update.mock.calls[0]![5] as UpdateContext;
  }

  it('passes what the failed update sent for its unsettled names', async () => {
    const context = await replay({ ...ATTEMPTED, Scheme: 'internet-facing' });
    expect(context.unsettledForwardValues).toEqual(ATTEMPTED);
  });

  it('passes none when the op carries no attempted bag', async () => {
    const context = await replay(undefined);
    expect(context).not.toHaveProperty('unsettledForwardValues');
  });
});
