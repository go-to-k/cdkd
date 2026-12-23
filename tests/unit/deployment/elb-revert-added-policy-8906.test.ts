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
  holdsDesiredAttachments,
  planClassicElbDetaches,
  prepareClassicElbUpdate,
  stickinessPoliciesToDelete,
  type ClassicElbAttachments,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import {
  attachedOnlyPorts,
  ownedForwardSide,
} from '../../../src/provisioning/cloud-control/elb-classic-ownership.js';
import {
  notePreWriteAttachments,
  takePreWriteAttachments,
} from '../../../src/provisioning/cloud-control/elb-classic-pre-write.js';
import type { ResourceState } from '../../../src/types/state.js';
import { unsettledItemsOf } from '../../../src/state/unsettled-properties.js';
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

/** As DescribeLoadBalancers reports it: st at 60 s, st9 at 120 s unless `st9Period` says otherwise. */
function live(stickiness: string[], st9Period = '120'): ClassicElbAttachments {
  const period = (name: string) => (name === 'st9' ? st9Period : '60');
  return {
    backend: new Map([['80', ['pp']]]),
    listener: new Map([['80', ['st']]]),
    stickiness: new Set(stickiness),
    stickinessDefinitions: new Map(
      stickiness.map((name) => [
        name,
        `LBCookieStickinessPolicyType|[["CookieExpirationPeriod","${period(name)}"]]`,
      ])
    ),
  };
}

/** The pre-deploy read model: no st9. */
const OBSERVED = {
  Listeners: [{ ...LISTENER, InstanceProtocol: 'HTTP', PolicyNames: ['st'] }],
  Policies: [{ ...PP, InstancePorts: [], LoadBalancerPorts: [] }],
  LBCookieStickinessPolicy: [{ PolicyName: 'st', CookieExpirationPeriod: '60' }],
};

describe('stickinessPoliciesToDelete over the failed update sides (go-to-k/cdkd#8906)', () => {
  const sides = { previousPoliciesReadBack: [ATTEMPTED] };

  it('deletes a stickiness policy only the failed update declared', () => {
    expect(stickinessPoliciesToDelete(V1, V1, live(['st', 'st9']), sides)).toEqual(['st9']);
  });

  it('keeps a same-name policy AWS holds with another definition (an out-of-band twin)', () => {
    expect(stickinessPoliciesToDelete(V1, V1, live(['st', 'st9'], '60'), sides)).toEqual([]);
    // Without the definitions, nothing proves it is the update's.
    const bare = { ...live(['st', 'st9']), stickinessDefinitions: undefined };
    expect(stickinessPoliciesToDelete(V1, V1, bare, sides)).toEqual([]);
  });

  it('without the failed update side, the added policy is not seen', () => {
    expect(stickinessPoliciesToDelete(V1, V1, live(['st', 'st9']))).toEqual([]);
  });

  it('deletes nothing the live load balancer does not hold, nor a policy desired keeps', () => {
    expect(stickinessPoliciesToDelete(V1, V1, live(['st']), sides)).toEqual([]);
    expect(stickinessPoliciesToDelete(V1, ATTEMPTED, live(['st', 'st9']), sides)).toEqual([]);
  });

  it('re-creates a kept stickiness policy the failed update redefined', () => {
    const redefined = { Policies: [PP, { ...ST, Attributes: [{ Name: 'CookieExpirationPeriod', Value: '120' }] }] };
    expect(
      stickinessPoliciesToDelete(V1, V1, live(['st']), { previousPoliciesReadBack: [redefined] })
    ).toEqual(['st']);
    // The same definition is left alone.
    expect(
      stickinessPoliciesToDelete(V1, V1, live(['st']), { previousPoliciesReadBack: [V1] })
    ).toEqual([]);
  });

  it('a drift revert still deletes nothing', () => {
    expect(
      stickinessPoliciesToDelete(V1, V1, live(['st', 'st9']), {
        ...sides,
        desiredFromAwsReadback: true,
      })
    ).toEqual([]);
  });

  it('a stickiness policy the failed update added and attached is detached before its delete', () => {
    const attached: ClassicElbAttachments = {
      ...live(['st', 'st9']),
      listener: new Map([['80', ['st9']]]),
    };
    expect(planClassicElbDetaches(V1, V1, attached, sides)).toContainEqual(
      expect.objectContaining({ kind: 'listener', port: '80', drop: ['st9'] })
    );
  });

  it('detaches a side-only name the record declares under a stickiness key', () => {
    const previous = { ...V1, LBCookieStickinessPolicy: [{ PolicyName: 'st9', CookieExpirationPeriod: '60' }] };
    const attached: ClassicElbAttachments = {
      ...live(['st', 'st9'], '60'),
      listener: new Map([['80', ['st', 'st9']]]),
    };
    expect(planClassicElbDetaches(previous, V1, attached, sides)).toContainEqual(
      expect.objectContaining({ kind: 'listener', port: '80', drop: ['st9'] })
    );
  });

  it('leaves attached a same-name policy AWS holds with another definition', () => {
    const attached: ClassicElbAttachments = {
      ...live(['st', 'st9'], '60'),
      listener: new Map([['80', ['st', 'st9']]]),
    };
    expect(planClassicElbDetaches(V1, V1, attached, sides)).toEqual([]);
  });

  it('the forward update records what ELB attached before it wrote; a revert does not', async () => {
    const before = live(['st']);
    const client = {
      describe: vi.fn(async () => before),
      setBackend: vi.fn(),
      setListener: vi.fn(),
      deletePolicy: vi.fn(),
      referencePolicyAttributes: vi.fn(async () => undefined),
      destroy: vi.fn(),
    } as unknown as ClassicElbPolicyClient;
    const prepare = async (replaying: boolean) =>
      (
        await prepareClassicElbUpdate(
          { cloudControlClient: { config: { region: async () => 'us-east-1' } } } as never,
          {
            logicalId: 'Lb',
            physicalId: PID,
            resourceType: TYPE,
            properties: V1,
            previousProperties: ATTEMPTED,
            replaying,
            log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          },
          async () => client
        )
      )?.destroy();
    await prepare(true);
    expect(takePreWriteAttachments('us-east-1', PID)).toBeUndefined();
    // A forward update that ends before its read drops an earlier update's.
    notePreWriteAttachments('us-east-1', PID, before);
    client.describe = vi.fn(async () => {
      throw new Error('Throttling');
    });
    await prepare(false).catch(() => undefined);
    expect(takePreWriteAttachments('us-east-1', PID)).toBeUndefined();
    client.describe = vi.fn(async () => before);
    await prepare(false);
    expect(takePreWriteAttachments('us-east-1', PID)).toBe(before);
    expect(takePreWriteAttachments('us-east-1', PID)).toBeUndefined();
  });

  it('runs the step when only the failed update side differs from the revert', async () => {
    const calls: string[] = [];
    const client: ClassicElbPolicyClient = {
      describe: vi.fn(async () => live(['st', 'st9'])),
      setBackend: vi.fn(async () => undefined),
      setListener: vi.fn(async (_name: string, port: string, names: string[]) => {
        calls.push(`listener ${port} ${names.join(',')}`);
      }),
      deletePolicy: vi.fn(async (_name: string, policy: string) => {
        calls.push(`delete ${policy}`);
      }),
      referencePolicyAttributes: vi.fn(async () => undefined),
      destroy: vi.fn(),
    };
    const run = async (
      previousPoliciesReadBack: Record<string, unknown>[],
      classicElbAttachedPorts?: Map<string, Set<string>>
    ) => {
      calls.length = 0;
      const finish = await prepareClassicElbUpdate(
        { cloudControlClient: { config: { region: async () => 'us-east-1' } } } as never,
        {
          logicalId: 'Lb',
          physicalId: PID,
          resourceType: TYPE,
          properties: V1,
          previousProperties: V1,
          previousPoliciesReadBack,
          classicElbAttachedPorts,
          log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        },
        async () => client
      );
      finish?.destroy();
      return [...calls];
    };
    expect(await run([ATTEMPTED])).toEqual(['delete st9']);
    expect(await run([])).toEqual([]);
    // Only an attachment to undo: the step still runs.
    const before = client.describe;
    client.describe = vi.fn(async () => ({ ...live(['st', 'st9']), listener: new Map([['80', ['st', 'st9']]]) }));
    expect(await run([], new Map([['st9', new Set(['80'])]]))).toContain('listener 80 st');
    client.describe = before;
  });
});

/** The pre-deploy read model, also listing an out-of-band st9. */
const OBSERVED_ST9 = {
  ...OBSERVED,
  LBCookieStickinessPolicy: [
    ...OBSERVED.LBCookieStickinessPolicy,
    { PolicyName: 'st9', CookieExpirationPeriod: '120' },
  ],
};

/** ELB's read just before the failed update wrote. */
function preWrite(policies: string[], listener: [string, string[]][] = [['80', ['st']]]): ClassicElbAttachments {
  return { ...live(policies.filter((p) => p !== 'pp')), listener: new Map(listener), policies: new Set(policies) };
}
const PRE = preWrite(['pp', 'st']);
const PRE_ST9 = preWrite(['pp', 'st', 'st9']);

describe('ownedForwardSide', () => {
  it('keeps a policy the failed update was first to declare where the pre-deploy read lacked it', () => {
    // A listener attachment is owned per port (attachedOnlyPorts), not through this side.
    expect(ownedForwardSide(ATTEMPTED, V1, PRE)).toEqual({
      ...ATTEMPTED,
      Listeners: [{ ...LISTENER, PolicyNames: [] }],
    });
  });

  it('drops a policy the pre-deploy read listed (out of band), and every listener name the record lacks', () => {
    const forward = { ...ATTEMPTED, Listeners: [{ ...LISTENER, PolicyNames: ['st9', 'st'] }] };
    expect(ownedForwardSide(forward, V1, PRE_ST9)).toEqual({
      Policies: [PP, ST],
      Listeners: [{ ...LISTENER, PolicyNames: ['st'] }],
    });
    // No read just before the write proves no policy the update was first to declare.
    expect(ownedForwardSide(ATTEMPTED, V1, undefined)['Policies']).toEqual([PP, ST]);
    expect(ownedForwardSide(forward, V1, undefined)['Listeners']).toEqual([
      { ...LISTENER, PolicyNames: ['st'] },
    ]);
  });
});

/** A failed update attaching an existing, unattached out-of-band st9 through `LoadBalancerPorts`. */
const ATTACHES_ST9 = { Listeners: [LISTENER], Policies: [PP, ST, { ...ST9, LoadBalancerPorts: ['80'] }] };

describe('attachment ownership from what ELB attached just before the update wrote', () => {
  const attached: ClassicElbAttachments = {
    ...live(['st', 'st9']),
    listener: new Map([['80', ['st', 'st9']]]),
  };
  const preWrite = (listener: [string, string[]][]): ClassicElbAttachments => ({
    ...live(['st', 'st9']),
    listener: new Map(listener),
  });
  const at = (name: string, ...ports: string[]) => new Map([[name, new Set(ports)]]);

  it('names each port the failed update attached a name the record does not own to', () => {
    expect(attachedOnlyPorts(ATTACHES_ST9, V1, preWrite([['80', ['st']]]))).toEqual(at('st9', '80'));
    const viaListener = { Listeners: [{ ...LISTENER, PolicyNames: ['st', 'st9'] }] };
    expect(attachedOnlyPorts(viaListener, V1, preWrite([['80', ['st']]]))).toEqual(at('st9', '80'));
  });

  it('names none it cannot prove: attached before the write, owned by the record, or no pre-write read', () => {
    expect(attachedOnlyPorts(ATTACHES_ST9, V1, preWrite([['80', ['st', 'st9']]]))).toEqual(new Map());
    const recordOwned = { Policies: [PP, { ...ST, LoadBalancerPorts: ['80'] }] };
    expect(attachedOnlyPorts(recordOwned, V1, preWrite([['80', []]]))).toEqual(new Map());
    expect(attachedOnlyPorts(ATTACHES_ST9, V1, undefined)).toEqual(new Map());
    // No read shows a backend attachment, so InstancePorts alone proves nothing.
    const backend = { ...ATTACHES_ST9, Policies: [PP, ST, { ...ST9, InstancePorts: ['80'] }] };
    expect(attachedOnlyPorts(backend, V1, preWrite([['80', ['st']]]))).toEqual(new Map());
  });

  it('an attachment made out of band after the saved observation is not the update\'s', () => {
    const forward = { ...ATTACHES_ST9, Policies: [PP, ST, { ...ST9, LoadBalancerPorts: ['80', '81'] }] };
    const now = preWrite([
      ['80', ['st', 'st9']],
      ['81', ['st9']],
    ]);
    expect(attachedOnlyPorts(forward, V1, now)).toEqual(new Map());
  });

  it('a policy attached out of band on one port and by the update on another owns only the new port', () => {
    const forward = { ...ATTACHES_ST9, Policies: [PP, ST, { ...ST9, LoadBalancerPorts: ['80', '81'] }] };
    const ports = attachedOnlyPorts(forward, V1, preWrite([['80', ['st', 'st9']], ['81', []]]));
    expect(ports).toEqual(at('st9', '81'));
    const desired = { ...V1, Listeners: [LISTENER, { ...LISTENER, LoadBalancerPort: '81' }] };
    const left: ClassicElbAttachments = {
      ...attached,
      listener: new Map([['80', ['st', 'st9']], ['81', ['st9']]]),
    };
    const plan = planClassicElbDetaches(desired, desired, left, { attachedPorts: ports });
    expect(plan).toEqual([expect.objectContaining({ kind: 'listener', port: '81', drop: ['st9'] })]);
    expect(holdsDesiredAttachments(desired, left, desired, false, ports)).toBe(false);
    const fixed: ClassicElbAttachments = { ...left, listener: new Map([['80', ['st', 'st9']], ['81', []]]) };
    expect(holdsDesiredAttachments(desired, fixed, desired, false, ports)).toBe(true);
  });

  it('detaches it and fails the leftover attachment, but never deletes the policy', () => {
    const ports = at('st9', '80');
    const sides = [ownedForwardSide(ATTACHES_ST9, V1, PRE_ST9)];
    expect(
      planClassicElbDetaches(V1, V1, attached, { previousPoliciesReadBack: sides, attachedPorts: ports })
    ).toContainEqual(expect.objectContaining({ kind: 'listener', port: '80', drop: ['st9'] }));
    expect(stickinessPoliciesToDelete(V1, V1, attached, { previousPoliciesReadBack: sides })).toEqual([]);
    expect(holdsDesiredAttachments(V1, attached, [V1, ...sides], false, ports)).toBe(false);
    expect(holdsDesiredAttachments(V1, attached, [V1, ...sides])).toBe(true);
  });
});

describe('the automatic rollback hands the failed update values to the revert (go-to-k/cdkd#8906)', () => {
  let resources: Record<string, ResourceState> = {};
  async function replay(
    attemptedProperties: Record<string, unknown> | undefined,
    c: {
      type?: string;
      lateSuccess?: boolean;
      earlier?: string[];
      observed?: Record<string, unknown> | null;
      manual?: boolean;
      preWrite?: ClassicElbAttachments | null;
      heldBefore?: string[];
    } = {}
  ) {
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
      resourceType: c.type ?? TYPE,
      provisionedBy: 'cc-api',
      properties: { ...V1 },
      attributes: {},
      dependencies: [],
      ...(c.earlier !== undefined && { unsettledProperties: c.earlier }),
      ...(c.heldBefore !== undefined && { unsettledItems: { 'Policies.heldBefore': c.heldBefore } }),
      ...(c.observed !== null && { observedProperties: c.observed ?? OBSERVED }),
    };
    const current: ResourceState = {
      ...previousState,
      unsettledProperties: ['Listeners', 'Policies'],
    };
    const op: FailedOperation = {
      logicalId: 'Lb',
      changeType: 'UPDATE',
      resourceType: c.type ?? TYPE,
      provisionedBy: 'cc-api',
      physicalId: PID,
      previousState,
      ...(attemptedProperties !== undefined && { attemptedProperties }),
    };
    const own = new Map<string, OwnUnsettled>([
      [
        'Lb',
        {
          names: new Set(['Listeners', 'Policies']),
          items: new Map(),
          lateSuccess: c.lateSuccess ?? false,
        },
      ],
    ]);
    takePreWriteAttachments('us-east-1', PID);
    if (c.preWrite !== null) notePreWriteAttachments('us-east-1', PID, c.preWrite ?? PRE);
    resources = { Lb: current };
    await replayFailedOperations(
      [op],
      resources,
      'S',
      ctx,
      c.manual === true ? {} : { previousFromRecord: own }
    );
    takePreWriteAttachments('us-east-1', PID);
    expect(update).toHaveBeenCalledTimes(1);
    return update.mock.calls[0]![5] as UpdateContext;
  }

  it('restores an earlier record\'s held-before marks less what the rolled-back update created (go-to-k/cdkd#8970)', async () => {
    const held = () => unsettledItemsOf(resources['Lb']).get('Policies.heldBefore');
    const c = { lateSuccess: true, earlier: ['Policies'], heldBefore: ['st9', 'zz'] };
    await replay(ATTEMPTED, c);
    expect(held()).toEqual(new Set(['zz']));
    // Held before the update wrote: it only re-sent the definition, so the policy stays out of band.
    await replay(ATTEMPTED, { ...c, preWrite: PRE_ST9 });
    expect(held()).toEqual(new Set(['st9', 'zz']));
    await replay(ATTEMPTED, { ...c, preWrite: null });
    expect(held()).toEqual(new Set(['st9', 'zz']));
  });

  it('passes what the failed update sent for its unsettled names', async () => {
    const context = await replay({ ...ATTEMPTED, Scheme: 'internet-facing' });
    expect(context.unsettledForwardValues).toEqual({
      ...ATTEMPTED,
      Listeners: [{ ...LISTENER, PolicyNames: [] }],
    });
  });

  it('another type gets the whole attempted bag; only Classic ELB filters it to what it owned', async () => {
    const context = await replay(ATTEMPTED, { type: 'AWS::OpenSearchService::Domain' });
    expect(context.unsettledForwardValues).toEqual(ATTEMPTED);
    const elb = await replay(ATTEMPTED, { preWrite: PRE_ST9 });
    expect(elb.unsettledForwardValues?.['Policies']).toEqual([PP, ST]);
  });

  it('leaves out a key an earlier failed deploy left unsettled, on a late success', async () => {
    const context = await replay(ATTEMPTED, { lateSuccess: true, earlier: ['Listeners'] });
    expect(context.unsettledForwardValues).toEqual({ Policies: ATTEMPTED.Policies });
  });

  it('leaves out a policy ELB held just before the write, and every new one with no such read', async () => {
    const context = await replay(ATTEMPTED, { preWrite: PRE_ST9 });
    expect(context.unsettledForwardValues?.['Policies']).toEqual([PP, ST]);
    // A stale saved observation that lacks st9 proves nothing.
    const stale = await replay(ATTEMPTED, { preWrite: PRE_ST9, observed: OBSERVED });
    expect(stale.unsettledForwardValues?.['Policies']).toEqual([PP, ST]);
    const none = await replay(ATTEMPTED, { preWrite: null });
    expect(none.unsettledForwardValues?.['Policies']).toEqual([PP, ST]);
  });

  it('passes none when the op carries no attempted bag', async () => {
    const context = await replay(undefined);
    expect(context).not.toHaveProperty('unsettledForwardValues');
  });

  it('passes the attachments the failed update made, from ELB\'s read just before it wrote', async () => {
    const before = preWrite(['pp', 'st', 'st9']);
    const auto = await replay(ATTACHES_ST9, { preWrite: before });
    expect(auto.classicElbAttachedPorts).toEqual(new Map([['st9', new Set(['80'])]]));
    expect(await replay(ATTACHES_ST9, { preWrite: null })).not.toHaveProperty('classicElbAttachedPorts');
    const manual = await replay(ATTACHES_ST9, { manual: true, preWrite: before });
    expect(manual).not.toHaveProperty('classicElbAttachedPorts');
    const other = await replay(ATTACHES_ST9, { preWrite: before, type: 'AWS::OpenSearchService::Domain' });
    expect(other).not.toHaveProperty('classicElbAttachedPorts');
  });

  it('--revert-failed, with no read just before the write, keeps only what the record owns', async () => {
    const held = await replay(ATTEMPTED, { manual: true, observed: OBSERVED_ST9 });
    expect(held.unsettledRecordedValues?.['Policies']).toEqual([PP, ST]);
    const added = await replay(ATTEMPTED, { manual: true });
    expect(added.unsettledRecordedValues?.['Policies']).toEqual([PP, ST]);
    const other = await replay(ATTEMPTED, { manual: true, type: 'AWS::OpenSearchService::Domain' });
    expect(other.unsettledRecordedValues?.['Policies']).toEqual([PP, ST, ST9]);
  });
});
