import { describe, it, expect, vi } from 'vite-plus/test';
import { ElasticLoadBalancingClient } from '@aws-sdk/client-elastic-load-balancing';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  buildClassicElbPolicyClient,
  CLASSIC_ELB_RESOURCE_TYPE,
  prepareClassicElbUpdate,
  planClassicElbDetaches,
  portKey,
  recreatedPolicies,
  stickinessPoliciesToDelete,
  touchesPolicies,
  type ClassicElbAttachments,
  type ClassicElbDetach,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';

/** The pre-update detaches alone: {@link prepareClassicElbUpdate}, then destroy. */
async function detachDroppedClassicElbPolicies(
  ...args: Parameters<typeof prepareClassicElbUpdate>
): Promise<ClassicElbDetach[]> {
  const finish = await prepareClassicElbUpdate(...args);
  finish?.destroy();
  return finish?.plan ?? [];
}

/**
 * go-to-k/cdkd#8080. Shapes measured on a live Classic ELB (us-east-1,
 * 2026-12-12): the template's `Policies` entries, the read model (which
 * reads every `InstancePorts` / `LoadBalancerPorts` back as `[]` and a
 * stickiness policy under `LBCookieStickinessPolicy`), and
 * `DescribeLoadBalancers`' attachments.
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
/** An out-of-band policy as the read model lists it (ports read back empty). */
const OTHER_RM = {
  PolicyName: 'oob',
  PolicyType: 'BackendServerAuthenticationPolicyType',
  Attributes: [],
  InstancePorts: [],
  LoadBalancerPorts: [],
};

function live(
  backend: Record<string, string[]>,
  listener: Record<string, string[]>,
  stickiness: string[] = []
): ClassicElbAttachments {
  return {
    backend: new Map(Object.entries(backend)),
    listener: new Map(Object.entries(listener)),
    stickiness: new Set(stickiness),
  };
}

/** The live attachments of V1 as `DescribeLoadBalancers` reports them. */
const LIVE_V1 = live({ '80': ['pp'] }, { '80': ['st'] }, ['st']);

describe('planClassicElbDetaches (go-to-k/cdkd#8080), one case per path that drops a policy', () => {
  it('policy removed: detaches the backend policy and the listener policy, deletes the stickiness one', () => {
    const desired = { Listeners: [LISTENER_80] };
    expect(planClassicElbDetaches(V1, desired, LIVE_V1)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['pp'] },
      { kind: 'listener', port: '80', keep: [], drop: ['st'] },
    ]);
    expect(stickinessPoliciesToDelete(V1, desired, LIVE_V1)).toEqual(['st']);
  });

  it('policy renamed: detaches the old names, which the handler (pp) or this step (st) deletes', () => {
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
    expect(stickinessPoliciesToDelete(V1, desired, LIVE_V1)).toEqual(['st']);
  });

  it('an InstancePorts entry removed: every ported entry is re-created, so every backend port is detached', () => {
    const other = { ...PP, PolicyName: 'other', InstancePorts: ['82'] };
    const previous = { Policies: [{ ...PP, InstancePorts: ['80', '81'] }, other] };
    const desired = { Policies: [{ ...PP, InstancePorts: ['81'] }, other] };
    expect([...recreatedPolicies(previous, desired)]).toEqual(['pp', 'other']);
    const attached = live({ '80': ['pp'], '81': ['pp'], '82': ['other'] }, {});
    expect(planClassicElbDetaches(previous, desired, attached)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['pp'] },
      { kind: 'backend', port: '81', keep: [], drop: ['pp'] },
      { kind: 'backend', port: '82', keep: [], drop: ['other'] },
    ]);
  });

  it('an unrelated policy added: the attached entries are re-created, so they are detached (measured 409 before)', () => {
    const desired = {
      ...V1,
      Policies: [PP, ST, { ...PP, PolicyName: 'extra', InstancePorts: [] }],
    };
    expect(planClassicElbDetaches(V1, desired, LIVE_V1)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['pp'] },
    ]);
    expect(stickinessPoliciesToDelete(V1, desired, LIVE_V1)).toEqual([]);
  });

  it('a LoadBalancerPorts entry removed: detaches that listener only', () => {
    const previous = {
      Listeners: [LISTENER_80, LISTENER_81],
      Policies: [{ ...ST, LoadBalancerPorts: ['80', '81'] }],
    };
    const desired = {
      Listeners: [LISTENER_80, LISTENER_81],
      Policies: [{ ...ST, LoadBalancerPorts: ['81'] }],
    };
    expect(
      planClassicElbDetaches(previous, desired, live({}, { '80': ['st'], '81': ['st'] }, ['st']))
    ).toEqual([{ kind: 'listener', port: '80', keep: [], drop: ['st'] }]);
  });

  // go-to-k/cdkd#8138: on a Listeners change the handler deletes and
  // re-creates every listener from the desired lists (measured), so nothing
  // is detached from a listener there; detaching emptied an HTTPS listener,
  // whose default SSL policy the handler then deleted while attached (409).
  it('a listener removed: nothing detached, the handler deletes the listener', () => {
    const previous = {
      Listeners: [LISTENER_80, LISTENER_81],
      Policies: [{ ...ST, LoadBalancerPorts: ['81'] }],
    };
    const desired = { Listeners: [LISTENER_80], Policies: [{ ...ST, LoadBalancerPorts: [] }] };
    expect(
      planClassicElbDetaches(previous, desired, live({}, { '80': [], '81': ['st'] }, ['st']))
    ).toEqual([]);
  });

  it('a listener PolicyNames entry removed: nothing detached (listeners re-created), nothing deleted it did not declare in Policies', () => {
    const previous = {
      Listeners: [{ ...LISTENER_80, PolicyNames: ['ck'] }],
      LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '60' }],
    };
    const desired = {
      Listeners: [LISTENER_80],
      LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '60' }],
    };
    const attached = live({}, { '80': ['ck'] }, ['ck']);
    expect(planClassicElbDetaches(previous, desired, attached)).toEqual([]);
    expect(stickinessPoliciesToDelete(previous, desired, attached)).toEqual([]);
  });

  it('a backend policy whose Attributes change: detached, the handler re-creates and re-attaches it', () => {
    const desired = {
      Listeners: [LISTENER_80],
      Policies: [{ ...PP, Attributes: [{ Name: 'ProxyProtocol', Value: 'false' }] }, ST],
    };
    expect(planClassicElbDetaches(V1, desired, LIVE_V1)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['pp'] },
    ]);
    expect(stickinessPoliciesToDelete(V1, desired, LIVE_V1)).toEqual([]);
  });

  it('a stickiness policy whose Attributes change: detached and deleted (the handler only creates it)', () => {
    const desired = {
      Listeners: [LISTENER_80],
      Policies: [PP, { ...ST, Attributes: [{ Name: 'CookieExpirationPeriod', Value: '90' }] }],
    };
    expect(planClassicElbDetaches(V1, desired, LIVE_V1)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['pp'] },
      { kind: 'listener', port: '80', keep: [], drop: ['st'] },
    ]);
    expect(stickinessPoliciesToDelete(V1, desired, LIVE_V1)).toEqual(['st']);
  });

  it('a stickiness policy already gone live is not deleted again', () => {
    expect(stickinessPoliciesToDelete(V1, { Listeners: [LISTENER_80] }, live({}, {}, []))).toEqual(
      []
    );
  });

  it('a Listeners-only change re-creates nothing: attached policies the desired side keeps stay', () => {
    const desired = { Listeners: [LISTENER_80, LISTENER_81], Policies: [PP, ST] };
    expect(recreatedPolicies(V1, desired).size).toBe(0);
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
    const attached = live({ '80': ['pp2'] }, { '80': ['st2'] }, ['st2']);
    expect(planClassicElbDetaches(failed, V1, attached)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['pp2'] },
      { kind: 'listener', port: '80', keep: [], drop: ['st2'] },
    ]);
    expect(stickinessPoliciesToDelete(failed, V1, attached)).toEqual(['st2']);
  });

  it('rollback replay of a removal: nothing is attached, so nothing is detached', () => {
    expect(planClassicElbDetaches({ Listeners: [LISTENER_80] }, V1, live({}, { '80': [] }))).toEqual(
      []
    );
  });

  describe('drift --revert (the desired side is the read model)', () => {
    /** The read model of V1 (measured), its ports read back empty. */
    const READ_MODEL = {
      Listeners: [{ ...LISTENER_80, PolicyNames: ['st'] }],
      Policies: [{ ...PP, InstancePorts: [], LoadBalancerPorts: [] }],
      LBCookieStickinessPolicy: [{ PolicyName: 'st', CookieExpirationPeriod: '60' }],
    };
    const OOB = {
      PolicyName: 'oob',
      PolicyType: 'BackendServerAuthenticationPolicyType',
      Attributes: [],
      InstancePorts: [],
      LoadBalancerPorts: [],
    };

    it('detaches only a backend policy the desired side no longer declares', () => {
      const previous = { ...READ_MODEL, Policies: [...READ_MODEL.Policies, OOB] };
      const attached = live({ '80': ['pp', 'oob'] }, { '80': ['st'] }, ['st']);
      const flag = { desiredFromAwsReadback: true };
      expect(planClassicElbDetaches(previous, READ_MODEL, attached, flag)).toEqual([
        { kind: 'backend', port: '80', keep: ['pp'], drop: ['oob'] },
      ]);
      expect(stickinessPoliciesToDelete(previous, READ_MODEL, attached, flag)).toEqual([]);
    });

    it('without the flag the same read-model bags would detach pp: the flag is load-bearing', () => {
      const attached = live({ '80': ['pp'] }, { '80': ['st'] }, ['st']);
      expect(planClassicElbDetaches(READ_MODEL, READ_MODEL, attached)).toEqual([
        { kind: 'backend', port: '80', keep: [], drop: ['pp'] },
      ]);
      expect(
        planClassicElbDetaches(READ_MODEL, READ_MODEL, attached, { desiredFromAwsReadback: true })
      ).toEqual([]);
    });

    it('detaches nothing from a listener the revert re-lists: the handler re-creates the listeners', () => {
      const previous = {
        ...READ_MODEL,
        Listeners: [{ ...LISTENER_80, PolicyNames: ['st', 'oob'] }],
        LBCookieStickinessPolicy: [
          { PolicyName: 'st', CookieExpirationPeriod: '60' },
          { PolicyName: 'oob', CookieExpirationPeriod: '5' },
        ],
      };
      expect(
        planClassicElbDetaches(
          previous,
          READ_MODEL,
          live({ '80': ['pp'] }, { '80': ['st', 'oob'] }, ['st', 'oob']),
          { desiredFromAwsReadback: true }
        )
      ).toEqual([]);
    });
  });

  it('leaves a policy attached out of band that neither side declares', () => {
    expect(
      planClassicElbDetaches(
        V1,
        { Listeners: [LISTENER_80] },
        live({ '80': ['pp', 'byhand'] }, { '80': ['byhand'] })
      )
    ).toEqual([{ kind: 'backend', port: '80', keep: ['byhand'], drop: ['pp'] }]);
  });

  it('reads a port spelled as a number or a string alike', () => {
    expect(portKey(80)).toBe('80');
    expect(portKey('80')).toBe('80');
    expect(portKey(' 080 ')).toBe('80');
    expect(portKey('x')).toBeUndefined();
    // Policies unchanged (a Listeners-only change): the numeric 80 is wanted at live '80'.
    const policies = [{ ...PP, InstancePorts: [80] }];
    expect(
      planClassicElbDetaches(
        { Listeners: [LISTENER_80], Policies: policies },
        { Listeners: [LISTENER_80, LISTENER_81], Policies: policies },
        live({ '80': ['pp'] }, {})
      )
    ).toEqual([]);
  });

  it('ignores attribute and key order when deciding Policies changed', () => {
    const previous = {
      Policies: [
        {
          ...PP,
          Attributes: [
            { Name: 'B', Value: '2' },
            { Name: 'A', Value: '1' },
          ],
        },
      ],
    };
    const desired = {
      Policies: [
        {
          ...PP,
          Attributes: [
            { Value: '1', Name: 'A' },
            { Value: '2', Name: 'B' },
          ],
        },
      ],
    };
    expect(touchesPolicies(previous, desired)).toBe(false);
    expect(planClassicElbDetaches(previous, desired, live({ '80': ['pp'] }, {}))).toEqual([]);
  });
});

describe('a policy attached only through Listeners[].PolicyNames (go-to-k/cdkd#8080)', () => {
  const SSL = {
    PolicyName: 'ssl',
    PolicyType: 'SSLNegotiationPolicyType',
    Attributes: [{ Name: 'Reference-Security-Policy', Value: 'ELBSecurityPolicy-TLS-1-2-2017-01' }],
  };
  const HTTPS = { LoadBalancerPort: '443', InstancePort: '80', Protocol: 'HTTPS', PolicyNames: ['ssl'] };

  it('is never detached when its definition changes: the handler detaches and re-attaches it', () => {
    const previous = { Listeners: [HTTPS], Policies: [SSL] };
    const desired = {
      Listeners: [HTTPS],
      Policies: [{ ...SSL, Attributes: [{ Name: 'Reference-Security-Policy', Value: 'ELBSecurityPolicy-TLS13-1-2-2021-06' }] }],
    };
    // The handler does re-create it (a changed definition) ...
    expect([...recreatedPolicies(previous, desired)]).toEqual(['ssl']);
    // ... and empties the listener itself first, re-attaching from the live list (go-to-k/cdkd#8138).
    expect(planClassicElbDetaches(previous, desired, live({}, { '443': ['ssl'] }))).toEqual([]);
  });

  it('is not detached when the listener stops listing it: the handler re-creates the listener (go-to-k/cdkd#8138)', () => {
    const previous = { Listeners: [HTTPS], Policies: [SSL] };
    const desired = { Listeners: [{ ...HTTPS, PolicyNames: [] }], Policies: [SSL] };
    expect(planClassicElbDetaches(previous, desired, live({}, { '443': ['ssl'] }))).toEqual([]);
  });

  it('a stickiness policy it lists is detached and deleted once changed (go-to-k/cdkd#8138 re-attaches it)', () => {
    const ck = { ...ST, PolicyName: 'ck', LoadBalancerPorts: [] };
    const listener = { ...LISTENER_80, PolicyNames: ['ck'] };
    const previous = { Listeners: [listener], Policies: [ck] };
    const desired = {
      Listeners: [listener],
      Policies: [{ ...ck, Attributes: [{ Name: 'CookieExpirationPeriod', Value: '90' }] }],
    };
    const attached = live({}, { '80': ['ck'] }, ['ck']);
    expect(stickinessPoliciesToDelete(previous, desired, attached)).toEqual(['ck']);
    expect(planClassicElbDetaches(previous, desired, attached)).toEqual([
      { kind: 'listener', port: '80', keep: [], drop: ['ck'] },
    ]);
    // Unchanged, it stays attached and is not deleted.
    expect(stickinessPoliciesToDelete(previous, previous, attached)).toEqual([]);
    expect(planClassicElbDetaches(previous, previous, attached)).toEqual([]);
  });
});

describe('recreatedPolicies (go-to-k/cdkd#8080)', () => {
  it('names an unported policy whose definition changed, except for a revert (portedOnly)', () => {
    const unported = { ...PP, PolicyName: 'u', InstancePorts: [] };
    const previous = { Policies: [unported] };
    const desired = { Policies: [{ ...unported, Attributes: [{ Name: 'ProxyProtocol', Value: 'false' }] }] };
    expect([...recreatedPolicies(previous, desired)]).toEqual(['u']);
    expect([...recreatedPolicies(previous, desired, { portedOnly: true })]).toEqual([]);
  });
});

describe('drift --revert of a record whose baseline is the template (go-to-k/cdkd#8080)', () => {
  it('never detaches a declared, unported backend policy whose definition changed (portedOnly)', () => {
    const previous = { Listeners: [LISTENER_80], Policies: [OTHER_RM] };
    const desired = {
      Listeners: [LISTENER_80],
      Policies: [{ ...OTHER_RM, Attributes: [{ Name: 'PublicKeyPolicyName', Value: 'k2' }] }],
    };
    const attached = live({ '80': ['oob'] }, {});
    expect(planClassicElbDetaches(previous, desired, attached, { desiredFromAwsReadback: true })).toEqual([]);
    // A forward deploy of the same change detaches it: the handler re-creates it.
    expect(planClassicElbDetaches(previous, desired, attached)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['oob'] },
    ]);
  });

  it('detaches a ported backend policy the handler re-creates, since it re-attaches it from those ports', () => {
    const readModel = { Listeners: [LISTENER_80], Policies: [{ ...PP, InstancePorts: [] }, OTHER_RM] };
    const desired = { Listeners: [LISTENER_80], Policies: [PP] };
    expect(
      planClassicElbDetaches(readModel, desired, live({ '80': ['pp'] }, {}), { desiredFromAwsReadback: true })
    ).toEqual([{ kind: 'backend', port: '80', keep: [], drop: ['pp'] }]);
  });

  it('never deletes a stickiness policy, even one the previous side declares in Policies', () => {
    const previous = { Listeners: [LISTENER_80], Policies: [ST] };
    expect(
      stickinessPoliciesToDelete(previous, { Listeners: [LISTENER_80] }, live({}, {}, ['st']), {
        desiredFromAwsReadback: true,
      })
    ).toEqual([]);
    expect(stickinessPoliciesToDelete(previous, { Listeners: [LISTENER_80] }, live({}, {}, ['st']))).toEqual([
      'st',
    ]);
  });
});

/**
 * The class over its input space: every combination of one policy's previous
 * and desired declaration (absent / declared; backend port; listener port;
 * attribute value), for a non-stickiness and a stickiness type, with the live
 * side as the previous side attached it. The oracle models the handler as
 * measured: when `Policies` changed it re-creates every desired
 * non-stickiness entry with a port or a changed definition (so it must be
 * detached first, and it re-attaches it), deletes what the desired side
 * drops (so it must be detached), and never deletes or re-creates a
 * stickiness entry (so this step deletes a dropped or changed one). After the
 * plan, exactly the attachments the handler will not touch remain.
 */
describe('planClassicElbDetaches invariant over every declaration pair (go-to-k/cdkd#8080)', () => {
  // `listed` (go-to-k/cdkd#8138): the listener names it in `PolicyNames`.
  type Shape = { declared: boolean; backend: boolean; listener: boolean; listed: boolean; value: string };
  const shapes: Shape[] = [{ declared: false, backend: false, listener: false, listed: false, value: '1' }];
  for (const backend of [false, true]) {
    for (const listener of [false, true]) {
      for (const listed of [false, true]) {
        for (const value of ['1', '2']) shapes.push({ declared: true, backend, listener, listed, value });
      }
    }
  }
  const TYPES = ['ProxyProtocolPolicyType', 'LBCookieStickinessPolicyType'] as const;
  function bag(shape: Shape, type: string): Record<string, unknown> {
    if (!shape.declared) return { Listeners: [LISTENER_80] };
    return {
      Listeners: [shape.listed ? { ...LISTENER_80, PolicyNames: ['p'] } : LISTENER_80],
      Policies: [
        {
          PolicyName: 'p',
          PolicyType: type,
          Attributes: [{ Name: 'A', Value: shape.value }],
          InstancePorts: shape.backend ? ['80'] : [],
          LoadBalancerPorts: shape.listener ? ['80'] : [],
        },
      ],
    };
  }
  const cases = TYPES.flatMap((type) =>
    shapes.flatMap((previous) => shapes.map((desired) => [type, previous, desired] as const))
  );

  it('covers every pair (floor)', () => {
    expect(shapes.length).toBe(17);
    expect(cases.length).toBe(578);
  });

  it.each(cases.map(([t, p, d]) => [t, JSON.stringify(p), JSON.stringify(d), p, d] as const))(
    '%s: previous %s -> desired %s',
    (type, _p, _d, previous, desired) => {
      const stickiness = type === 'LBCookieStickinessPolicyType';
      const before = live(
        { '80': previous.backend ? ['p'] : [] },
        { '80': previous.listener || previous.listed ? ['p'] : [] },
        stickiness && previous.declared ? ['p'] : []
      );
      const prevBag = bag(previous, type);
      const desiredBag = bag(desired, type);
      const plan = planClassicElbDetaches(prevBag, desiredBag, before);
      const after = {
        backend: [...before.backend.get('80')!],
        listener: [...before.listener.get('80')!],
      };
      for (const step of plan) after[step.kind] = step.keep;

      // The oracle, independent of the planner's helpers.
      const policiesChanged = JSON.stringify(prevBag['Policies']) !== JSON.stringify(desiredBag['Policies']);
      const changedDefinition =
        previous.declared && desired.declared && previous.value !== desired.value;
      const handlerRecreates =
        !stickiness &&
        policiesChanged &&
        desired.declared &&
        (desired.backend || desired.listener || changedDefinition);
      const stepDeletes =
        stickiness && previous.declared && (!desired.declared || changedDefinition);
      expect(after.backend.includes('p'), 'backend').toBe(
        previous.backend && desired.backend && !handlerRecreates && !stepDeletes
      );
      // A listed name stays unless this step deletes it: the handler detaches
      // and re-attaches what it re-creates, and #8138's re-attach puts back
      // what this step deleted.
      // On a Listeners change nothing is detached from a listener: the
      // handler re-creates every listener (go-to-k/cdkd#8138).
      const attachedBefore = previous.listener || previous.listed;
      const listenersChanged =
        (previous.declared && previous.listed) !== (desired.declared && desired.listed);
      expect(after.listener.includes('p'), 'listener').toBe(
        attachedBefore &&
          !stepDeletes &&
          (listenersChanged || desired.listed || (desired.listener && !handlerRecreates))
      );
      expect(stickinessPoliciesToDelete(prevBag, desiredBag, before)).toEqual(
        stepDeletes ? ['p'] : []
      );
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
      deletePolicy: vi.fn(async (name: string, policy: string) => {
        calls.push(`delete ${name} ${policy}`);
      }),
      referencePolicyAttributes: vi.fn(async () => undefined),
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
  function input(previousProperties: Record<string, unknown>, properties: Record<string, unknown>) {
    return {
      logicalId: 'Lb',
      physicalId: 'my-lb',
      resourceType: CLASSIC_ELB_RESOURCE_TYPE,
      properties,
      previousProperties,
    };
  }

  it('detaches, then deletes the stickiness policy, naming each step', async () => {
    const { client, calls } = fakeClient(LIVE_V1);
    const sink = log();
    const plan = await detachDroppedClassicElbPolicies(
      provider,
      { ...input(V1, { Listeners: [LISTENER_80] }), log: sink },
      async () => client
    );
    expect(plan).toHaveLength(2);
    expect(calls).toEqual([
      'describe my-lb',
      'backend my-lb 80 []',
      'listener my-lb 80 []',
      'delete my-lb st',
      'destroy',
    ]);
    expect(sink.info.mock.calls.map((c) => c[0])).toEqual([
      'Lb: detaching Classic ELB policy pp from backend port 80 before the update (go-to-k/cdkd#8080)',
      'Lb: detaching Classic ELB policy st from listener port 80 before the update (go-to-k/cdkd#8080)',
      'Lb: deleting Classic ELB stickiness policy st, which the update drops or changes, before the update (go-to-k/cdkd#8080)',
    ]);
  });

  it('passes desiredFromAwsReadback through to the plan', async () => {
    const { client, calls } = fakeClient(live({ '80': ['pp'] }, {}));
    const readModel = { Policies: [{ ...PP, InstancePorts: [] }], Listeners: [LISTENER_80] };
    await detachDroppedClassicElbPolicies(
      provider,
      {
        ...input({ ...readModel, Listeners: [LISTENER_80, LISTENER_81] }, readModel),
        desiredFromAwsReadback: true,
        log: log(),
      },
      async () => client
    );
    expect(calls).toEqual(['describe my-lb', 'destroy']);
  });

  it('makes no call for another type, nor when no policy-bearing key changed', async () => {
    const build = vi.fn();
    expect(
      await detachDroppedClassicElbPolicies(
        provider,
        {
          ...input(V1, {}),
          resourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
          log: log(),
        },
        build
      )
    ).toEqual([]);
    expect(
      await detachDroppedClassicElbPolicies(
        provider,
        { ...input({ ...V1, CrossZone: false }, { ...V1, CrossZone: true }), log: log() },
        build
      )
    ).toEqual([]);
    expect(build).not.toHaveBeenCalled();
  });

  it('leaves a load balancer already gone to the update', async () => {
    const { client, calls } = fakeClient(undefined);
    expect(
      await detachDroppedClassicElbPolicies(
        provider,
        { ...input(V1, {}), log: log() },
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
        { ...input(V1, {}), log: log() },
        async () => client
      )
    ).rejects.toBe(throttled);
    expect(calls).toEqual(['describe my-lb', 'destroy']);
  });
});

describe('buildClassicElbPolicyClient (go-to-k/cdkd#8080)', () => {
  it('maps DescribeLoadBalancers to the attachments and sends each call with numeric ports', async () => {
    const sent: Array<{ name: string; input: unknown }> = [];
    const spy = vi
      .spyOn(ElasticLoadBalancingClient.prototype, 'send')
      .mockImplementation(async (command: { constructor: { name: string }; input: unknown }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (command.constructor.name === 'DescribeLoadBalancersCommand') {
          return {
            LoadBalancerDescriptions: [
              {
                BackendServerDescriptions: [{ InstancePort: 80, PolicyNames: ['pp'] }],
                ListenerDescriptions: [
                  { Listener: { LoadBalancerPort: 80, InstancePort: 80, Protocol: 'HTTP' }, PolicyNames: ['st'] },
                ],
                Policies: {
                  LBCookieStickinessPolicies: [{ PolicyName: 'st', CookieExpirationPeriod: 60 }],
                  AppCookieStickinessPolicies: [{ PolicyName: 'app', CookieName: 'c' }],
                  OtherPolicies: ['pp'],
                },
              },
            ],
          };
        }
        return {};
      });
    try {
      const client = await buildClassicElbPolicyClient(async () => 'us-east-1');
      expect(await client.describe('my-lb')).toEqual({
        ...live({ '80': ['pp'] }, { '80': ['st'] }, ['st', 'app']),
        // Spelled as a template entry, so a failed update's own definition is recognised (go-to-k/cdkd#8906).
        stickinessDefinitions: new Map([
          ['st', 'LBCookieStickinessPolicyType|[["CookieExpirationPeriod","60"]]'],
          ['app', 'AppCookieStickinessPolicyType|[["CookieName","c"]]'],
        ]),
        policies: new Set(['st', 'app', 'pp']),
      });
      await client.setBackend('my-lb', '80', []);
      await client.setListener('my-lb', '80', ['x']);
      await client.deletePolicy('my-lb', 'st');
      client.destroy();
      expect(sent.slice(1)).toEqual([
        {
          name: 'SetLoadBalancerPoliciesForBackendServerCommand',
          input: { LoadBalancerName: 'my-lb', InstancePort: 80, PolicyNames: [] },
        },
        {
          name: 'SetLoadBalancerPoliciesOfListenerCommand',
          input: { LoadBalancerName: 'my-lb', LoadBalancerPort: 80, PolicyNames: ['x'] },
        },
        {
          name: 'DeleteLoadBalancerPolicyCommand',
          input: { LoadBalancerName: 'my-lb', PolicyName: 'st' },
        },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('reads a load balancer already gone as undefined, and rethrows anything else', async () => {
    const gone = Object.assign(new Error('There is no ACTIVE Load Balancer'), {
      name: 'AccessPointNotFoundException',
    });
    const throttled = Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
    const spy = vi.spyOn(ElasticLoadBalancingClient.prototype, 'send');
    try {
      const client = await buildClassicElbPolicyClient(async () => 'us-east-1');
      spy.mockRejectedValueOnce(gone);
      expect(await client.describe('my-lb')).toBeUndefined();
      spy.mockRejectedValueOnce(throttled);
      await expect(client.describe('my-lb')).rejects.toBe(throttled);
      client.destroy();
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses, non-retryably, when the region cannot be resolved', async () => {
    await expect(buildClassicElbPolicyClient(async () => undefined)).rejects.toSatisfy(
      (error: unknown) => isMarkedNonRetryable(error) && /--region/.test(String(error))
    );
  });
});
