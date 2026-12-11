import { describe, it, expect, vi } from 'vite-plus/test';
import {
  CLASSIC_ELB_RESOURCE_TYPE,
  detachDroppedClassicElbPolicies,
  planClassicElbDetaches,
  portKey,
  touchesPolicies,
  type ClassicElbAttachments,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';

/**
 * go-to-k/cdkd#8080. Shapes measured on a live Classic ELB (us-east-1,
 * 2026-12-12): the template's `Policies` entries, the read model (which
 * reads every `InstancePorts` back as `[]` and a stickiness policy under
 * `LBCookieStickinessPolicy`), and `DescribeLoadBalancers`' attachments.
 */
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
const LISTENER_80 = { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP' };
const LISTENER_81 = { LoadBalancerPort: '81', InstancePort: '81', Protocol: 'HTTP' };

const V1 = { Listeners: [LISTENER_80], Policies: [PP, ST] };

function live(
  backend: Record<string, string[]>,
  listener: Record<string, string[]>
): ClassicElbAttachments {
  return {
    backend: new Map(Object.entries(backend)),
    listener: new Map(Object.entries(listener)),
  };
}

/** The live attachments of V1 as `DescribeLoadBalancers` reports them. */
const LIVE_V1 = live({ '80': ['pp'] }, { '80': ['st'] });

describe('planClassicElbDetaches (go-to-k/cdkd#8080), one case per path that drops a policy', () => {
  it('policy removed: detaches the backend policy and the listener policy', () => {
    expect(planClassicElbDetaches(V1, { Listeners: [LISTENER_80] }, LIVE_V1)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['pp'] },
      { kind: 'listener', port: '80', keep: [], drop: ['st'] },
    ]);
  });

  it('policy renamed: detaches the old names, which the handler deletes', () => {
    const desired = {
      Listeners: [LISTENER_80],
      Policies: [
        { ...PP, PolicyName: 'pp2' },
        { ...ST, PolicyName: 'st2' },
      ],
    };
    expect(planClassicElbDetaches(V1, desired, LIVE_V1)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['pp'] },
      { kind: 'listener', port: '80', keep: [], drop: ['st'] },
    ]);
  });

  it('an InstancePorts entry removed: detaches that port only, keeping its other policies', () => {
    const other = { ...PP, PolicyName: 'other' };
    const previous = { Policies: [{ ...PP, InstancePorts: ['80', '81'] }, other] };
    const desired = { Policies: [{ ...PP, InstancePorts: ['81'] }, other] };
    const attached = live({ '80': ['pp', 'other'], '81': ['pp'] }, {});
    expect(planClassicElbDetaches(previous, desired, attached)).toEqual([
      { kind: 'backend', port: '80', keep: ['other'], drop: ['pp'] },
    ]);
  });

  it('a LoadBalancerPorts entry removed: detaches that listener only', () => {
    const previous = { Listeners: [LISTENER_80, LISTENER_81], Policies: [{ ...ST, LoadBalancerPorts: ['80', '81'] }] };
    const desired = { Listeners: [LISTENER_80, LISTENER_81], Policies: [{ ...ST, LoadBalancerPorts: ['81'] }] };
    expect(
      planClassicElbDetaches(previous, desired, live({}, { '80': ['st'], '81': ['st'] }))
    ).toEqual([{ kind: 'listener', port: '80', keep: [], drop: ['st'] }]);
  });

  it('a listener removed: detaches the policies its port held', () => {
    const previous = { Listeners: [LISTENER_80, LISTENER_81], Policies: [{ ...ST, LoadBalancerPorts: ['81'] }] };
    const desired = { Listeners: [LISTENER_80], Policies: [{ ...ST, LoadBalancerPorts: [] }] };
    expect(planClassicElbDetaches(previous, desired, live({}, { '80': [], '81': ['st'] }))).toEqual([
      { kind: 'listener', port: '81', keep: [], drop: ['st'] },
    ]);
  });

  it('a listener PolicyNames entry removed: detaches it', () => {
    const previous = {
      Listeners: [{ ...LISTENER_80, PolicyNames: ['ck'] }],
      LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '60' }],
    };
    const desired = {
      Listeners: [LISTENER_80],
      LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '60' }],
    };
    expect(planClassicElbDetaches(previous, desired, live({}, { '80': ['ck'] }))).toEqual([
      { kind: 'listener', port: '80', keep: [], drop: ['ck'] },
    ]);
  });

  it('a backend policy whose Attributes change: detached, the handler re-creates and re-attaches it', () => {
    const desired = {
      Listeners: [LISTENER_80],
      Policies: [{ ...PP, Attributes: [{ Name: 'ProxyProtocol', Value: 'false' }] }, ST],
    };
    expect(planClassicElbDetaches(V1, desired, LIVE_V1)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['pp'] },
    ]);
  });

  it('a listener policy whose Attributes change stays attached (the read model owns listener names)', () => {
    const desired = {
      Listeners: [LISTENER_80],
      Policies: [PP, { ...ST, Attributes: [{ Name: 'CookieExpirationPeriod', Value: '90' }] }],
    };
    expect(planClassicElbDetaches(V1, desired, LIVE_V1)).toEqual([]);
  });

  it('rollback replay (sides swapped): detaches what the failed update attached', () => {
    const failed = {
      Listeners: [LISTENER_80],
      Policies: [
        { ...PP, PolicyName: 'pp2' },
        { ...ST, PolicyName: 'st2' },
      ],
    };
    expect(planClassicElbDetaches(failed, V1, live({ '80': ['pp2'] }, { '80': ['st2'] }))).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['pp2'] },
      { kind: 'listener', port: '80', keep: [], drop: ['st2'] },
    ]);
  });

  it('rollback replay of a removal: nothing is attached, so nothing is detached', () => {
    expect(planClassicElbDetaches({ Listeners: [LISTENER_80] }, V1, live({}, { '80': [] }))).toEqual(
      []
    );
  });

  describe('drift --revert (the desired side is the read model)', () => {
    /** The read model of V1 (measured), its InstancePorts read back empty. */
    const READ_MODEL = {
      Listeners: [{ ...LISTENER_80, PolicyNames: ['st'] }],
      Policies: [{ ...PP, InstancePorts: [], LoadBalancerPorts: [] }],
      LBCookieStickinessPolicy: [{ PolicyName: 'st', CookieExpirationPeriod: '60' }],
    };

    it('never detaches a backend policy the desired side still declares', () => {
      const previous = {
        ...READ_MODEL,
        Policies: [...READ_MODEL.Policies, { PolicyName: 'oob', PolicyType: 'ProxyProtocolPolicyType', Attributes: [], InstancePorts: [] }],
      };
      expect(
        planClassicElbDetaches(previous, READ_MODEL, live({ '80': ['pp', 'oob'] }, { '80': ['st'] }), {
          desiredFromAwsReadback: true,
        })
      ).toEqual([{ kind: 'backend', port: '80', keep: ['pp'], drop: ['oob'] }]);
    });

    it('without the flag the same read-model bag would detach pp: the flag is load-bearing', () => {
      expect(
        planClassicElbDetaches(READ_MODEL, READ_MODEL, live({ '80': ['pp'] }, { '80': ['st'] }))
      ).toEqual([{ kind: 'backend', port: '80', keep: [], drop: ['pp'] }]);
      expect(
        planClassicElbDetaches(READ_MODEL, READ_MODEL, live({ '80': ['pp'] }, { '80': ['st'] }), {
          desiredFromAwsReadback: true,
        })
      ).toEqual([]);
    });

    it('detaches a listener policy the revert drops from the listener', () => {
      const previous = {
        ...READ_MODEL,
        Listeners: [{ ...LISTENER_80, PolicyNames: ['st', 'oob'] }],
        LBCookieStickinessPolicy: [
          { PolicyName: 'st', CookieExpirationPeriod: '60' },
          { PolicyName: 'oob', CookieExpirationPeriod: '5' },
        ],
      };
      expect(
        planClassicElbDetaches(previous, READ_MODEL, live({ '80': ['pp'] }, { '80': ['st', 'oob'] }), {
          desiredFromAwsReadback: true,
        })
      ).toEqual([{ kind: 'listener', port: '80', keep: ['st'], drop: ['oob'] }]);
    });
  });

  it('leaves a policy attached out of band that neither side declares', () => {
    expect(
      planClassicElbDetaches(V1, { Listeners: [LISTENER_80] }, live({ '80': ['pp', 'byhand'] }, { '80': ['byhand'] }))
    ).toEqual([{ kind: 'backend', port: '80', keep: ['byhand'], drop: ['pp'] }]);
  });

  it('reads a port spelled as a number or a string alike', () => {
    expect(portKey(80)).toBe('80');
    expect(portKey('80')).toBe('80');
    expect(portKey(' 080 ')).toBe('80');
    expect(portKey('x')).toBeUndefined();
    const desired = { Policies: [{ ...PP, InstancePorts: [80] }] };
    expect(planClassicElbDetaches({ Policies: [PP] }, desired, live({ '80': ['pp'] }, {}))).toEqual([]);
  });

  it('ignores attribute and key order when deciding a definition changed', () => {
    const previous = {
      Policies: [{ ...PP, Attributes: [{ Name: 'B', Value: '2' }, { Name: 'A', Value: '1' }] }],
    };
    const desired = {
      Policies: [{ ...PP, Attributes: [{ Value: '1', Name: 'A' }, { Value: '2', Name: 'B' }] }],
    };
    expect(touchesPolicies(previous, desired)).toBe(false);
    expect(planClassicElbDetaches(previous, desired, live({ '80': ['pp'] }, {}))).toEqual([]);
  });
});

/**
 * The class over its input space: every combination of a policy's previous
 * and desired attachment (absent / backend / listener / both, plus a changed
 * definition), with the live side as the previous side attached it. After the
 * plan runs, no declared policy stays attached where the desired side does
 * not want it (the 409 and the silent leftover), and every attachment the
 * desired side keeps unchanged stays (no collateral detach).
 */
describe('planClassicElbDetaches invariant over every attachment combination (go-to-k/cdkd#8080)', () => {
  type Shape = { backend: boolean; listener: boolean; declared: boolean; value: string };
  const shapes: Shape[] = [];
  for (const declared of [false, true]) {
    for (const backend of [false, true]) {
      for (const listener of [false, true]) {
        for (const value of ['true', 'false']) {
          if (!declared && (backend || listener || value === 'false')) continue;
          shapes.push({ backend, listener, declared, value });
        }
      }
    }
  }
  function bag(shape: Shape): Record<string, unknown> {
    if (!shape.declared) return { Listeners: [LISTENER_80] };
    return {
      Listeners: [LISTENER_80],
      Policies: [
        {
          PolicyName: 'p',
          PolicyType: 'ProxyProtocolPolicyType',
          Attributes: [{ Name: 'ProxyProtocol', Value: shape.value }],
          InstancePorts: shape.backend ? ['80'] : [],
          LoadBalancerPorts: shape.listener ? ['80'] : [],
        },
      ],
    };
  }

  const cases = shapes.flatMap((previous) => shapes.map((desired) => [previous, desired] as const));

  it('covers every pair (floor)', () => {
    expect(shapes.length).toBe(9);
    expect(cases.length).toBe(81);
  });

  it.each(cases.map(([p, d]) => [JSON.stringify(p), JSON.stringify(d), p, d]))(
    'previous %s -> desired %s',
    (_p, _d, previous, desired) => {
      const before = live(
        { '80': previous.backend ? ['p'] : [] },
        { '80': previous.listener ? ['p'] : [] }
      );
      const plan = planClassicElbDetaches(bag(previous), bag(desired), before);
      const after = { backend: [...before.backend.get('80')!], listener: [...before.listener.get('80')!] };
      for (const step of plan) after[step.kind] = step.keep;
      const changed = previous.declared && desired.declared && previous.value !== desired.value;
      // Nothing the desired side drops stays attached.
      if (!desired.backend) expect(after.backend).not.toContain('p');
      if (!desired.listener) expect(after.listener).not.toContain('p');
      // A changed backend policy is detached for the handler to re-create.
      if (changed && previous.backend) expect(after.backend).not.toContain('p');
      // No collateral: what stays wanted and unchanged stays attached.
      if (previous.backend && desired.backend && !changed) expect(after.backend).toContain('p');
      if (previous.listener && desired.listener) expect(after.listener).toContain('p');
    }
  );
});

describe('detachDroppedClassicElbPolicies (go-to-k/cdkd#8080)', () => {
  function fakeClient(attachments: ClassicElbAttachments | undefined) {
    const calls: string[] = [];
    const client: ClassicElbPolicyClient = {
      describe: vi.fn(async (name: string) => {
        calls.push(`describe ${name}`);
        return attachments;
      }),
      setBackend: vi.fn(async (name: string, port: string, names: string[]) => {
        calls.push(`backend ${name} ${port} [${names.join(',')}]`);
      }),
      setListener: vi.fn(async (name: string, port: string, names: string[]) => {
        calls.push(`listener ${name} ${port} [${names.join(',')}]`);
      }),
      destroy: vi.fn(() => {
        calls.push('destroy');
      }),
    };
    return { client, calls };
  }
  const provider = { cloudControlClient: { config: { region: async () => 'us-east-1' } } };
  function log() {
    return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }

  it('detaches before the update, in plan order, naming each detach', async () => {
    const { client, calls } = fakeClient(LIVE_V1);
    const sink = log();
    const plan = await detachDroppedClassicElbPolicies(
      provider,
      {
        logicalId: 'Lb',
        physicalId: 'my-lb',
        resourceType: CLASSIC_ELB_RESOURCE_TYPE,
        properties: { Listeners: [LISTENER_80] },
        previousProperties: V1,
        log: sink,
      },
      async () => client
    );
    expect(plan).toHaveLength(2);
    expect(calls).toEqual(['describe my-lb', 'backend my-lb 80 []', 'listener my-lb 80 []', 'destroy']);
    expect(sink.info.mock.calls.map((c) => c[0])).toEqual([
      'Lb: detaching Classic ELB policy pp from backend port 80 before the update (go-to-k/cdkd#8080)',
      'Lb: detaching Classic ELB policy st from listener port 80 before the update (go-to-k/cdkd#8080)',
    ]);
  });

  it('passes desiredFromAwsReadback through to the plan', async () => {
    const { client, calls } = fakeClient(live({ '80': ['pp'] }, {}));
    const readModel = { Policies: [{ ...PP, InstancePorts: [] }], Listeners: [LISTENER_80] };
    await detachDroppedClassicElbPolicies(
      provider,
      {
        logicalId: 'Lb',
        physicalId: 'my-lb',
        resourceType: CLASSIC_ELB_RESOURCE_TYPE,
        properties: readModel,
        previousProperties: { ...readModel, Listeners: [LISTENER_80, LISTENER_81] },
        desiredFromAwsReadback: true,
        log: log(),
      },
      async () => client
    );
    expect(calls).toEqual(['describe my-lb', 'destroy']);
  });

  it('makes no call for another type, nor when no policy-bearing key changed', async () => {
    const build = vi.fn();
    for (const [resourceType, previous, desired] of [
      ['AWS::ElasticLoadBalancingV2::LoadBalancer', V1, {}],
      [CLASSIC_ELB_RESOURCE_TYPE, { ...V1, CrossZone: false }, { ...V1, CrossZone: true }],
    ] as const) {
      expect(
        await detachDroppedClassicElbPolicies(
          provider,
          {
            logicalId: 'Lb',
            physicalId: 'my-lb',
            resourceType,
            properties: desired,
            previousProperties: previous,
            log: log(),
          },
          build
        )
      ).toEqual([]);
    }
    expect(build).not.toHaveBeenCalled();
  });

  it('leaves a load balancer already gone to the update', async () => {
    const { client, calls } = fakeClient(undefined);
    expect(
      await detachDroppedClassicElbPolicies(
        provider,
        {
          logicalId: 'Lb',
          physicalId: 'my-lb',
          resourceType: CLASSIC_ELB_RESOURCE_TYPE,
          properties: {},
          previousProperties: V1,
          log: log(),
        },
        async () => client
      )
    ).toEqual([]);
    expect(calls).toEqual(['describe my-lb', 'destroy']);
  });

  it('propagates a failed detach (a throttle stays retryable) and still destroys the client', async () => {
    const { client, calls } = fakeClient(LIVE_V1);
    const throttled = Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
    client.setBackend = vi.fn(async () => {
      throw throttled;
    });
    await expect(
      detachDroppedClassicElbPolicies(
        provider,
        {
          logicalId: 'Lb',
          physicalId: 'my-lb',
          resourceType: CLASSIC_ELB_RESOURCE_TYPE,
          properties: {},
          previousProperties: V1,
          log: log(),
        },
        async () => client
      )
    ).rejects.toBe(throttled);
    expect(calls).toEqual(['describe my-lb', 'destroy']);
  });
});
