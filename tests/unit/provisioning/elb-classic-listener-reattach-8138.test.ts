import { describe, it, expect, vi } from 'vite-plus/test';
import {
  keepUndeclaredLivePolicies,
  planClassicElbDetaches,
  planListenerReattaches,
  prepareClassicElbUpdate,
  runUpdateSteps,
  stickinessPoliciesToDelete,
  type ClassicElbAttachments,
  type ClassicElbDetachInput,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import type { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { UpdateLiveModel } from '../../../src/provisioning/cloud-control/update-live-read.js';

/**
 * go-to-k/cdkd#8138. Shapes measured on a live Classic ELB with an HTTPS
 * listener (us-east-1, 2026-12-12): Elastic Load Balancing creates the default
 * SSL policy `ELBSecurityPolicy-2016-08` with the listener and re-attaches it
 * whenever the listener's list is set empty; Cloud Control's read model lists
 * it in `Policies`; the handler empties each listener of the policies it
 * deletes, deletes them, re-creates the desired ones, and finally sets each
 * listener from its desired model's `Listeners[].PolicyNames` (CloudTrail).
 */
const DEFAULT_SSL = 'ELBSecurityPolicy-2016-08';
const ssl = (name: string, ref: string) => ({
  PolicyName: name,
  PolicyType: 'SSLNegotiationPolicyType',
  Attributes: [{ Name: 'Reference-Security-Policy', Value: ref }],
});
const sticky = (name: string, period: string) => ({
  PolicyName: name,
  PolicyType: 'LBCookieStickinessPolicyType',
  Attributes: [{ Name: 'CookieExpirationPeriod', Value: period }],
});
const A = 'ELBSecurityPolicy-TLS-1-2-2017-01';
const B = 'ELBSecurityPolicy-TLS-1-1-2017-01';
/** The default policy as the read model spells it (attributes abridged). */
const DEFAULT_RM = {
  PolicyName: DEFAULT_SSL,
  PolicyType: 'SSLNegotiationPolicyType',
  Attributes: [
    { Value: DEFAULT_SSL, Name: 'Reference-Security-Policy' },
    { Value: 'true', Name: 'Protocol-TLSv1' },
  ],
  LoadBalancerPorts: [],
  InstancePorts: [],
};
const http = (names: string[]) => ({
  LoadBalancerPort: '80',
  InstancePort: '80',
  Protocol: 'HTTP',
  PolicyNames: names,
});
const https = (names: string[]) => ({
  LoadBalancerPort: '443',
  InstancePort: '80',
  Protocol: 'HTTPS',
  InstanceProtocol: 'HTTP',
  SSLCertificateId: 'arn:aws:iam::123456789012:server-certificate/c',
  PolicyNames: names,
});
const bag = (policies: unknown[] | undefined, l80: string[], l443: string[] | null) => {
  const out: Record<string, unknown> = {
    Listeners: l443 === null ? [http(l80)] : [http(l80), https(l443)],
  };
  if (policies !== undefined) out['Policies'] = policies;
  return out;
};
/** The fixture's phases (tests/integration/elb-classic-policy-detach, #8138 arm). */
const V1 = bag([ssl('ssl', A), sticky('stl', '60')], ['stl'], ['ssl']);
const SSL_ATTR = bag([ssl('ssl', B), sticky('stl', '60')], ['stl'], ['ssl']);
const ST_ATTR = bag([ssl('ssl', B), sticky('stl', '90')], ['stl'], ['ssl']);
const RENAME = bag([ssl('ssl2', B), sticky('stl2', '90')], ['stl2'], ['ssl2']);
const UNLIST = bag([ssl('ssl2', B), sticky('stl2', '90')], [], []);
const NO_LISTENER = bag([ssl('ssl2', A), sticky('stl2', '90')], ['stl2'], null);
const NONE = bag(undefined, [], []);

function live(
  listener: Record<string, string[]>,
  stickiness: string[] = [],
  backend: Record<string, string[]> = {}
): ClassicElbAttachments {
  return {
    backend: new Map(Object.entries(backend)),
    listener: new Map(Object.entries(listener)),
    stickiness: new Set(stickiness),
  };
}

const addPolicies = (desired: Record<string, unknown>) => [
  { op: 'add', path: '/Policies', value: desired['Policies'] },
];

describe('keepUndeclaredLivePolicies (go-to-k/cdkd#8138)', () => {
  const model = { Policies: [{ ...ssl('ssl', A), LoadBalancerPorts: [], InstancePorts: [] }, DEFAULT_RM] };

  it('keeps the default SSL policy, verbatim, in an add of Policies', () => {
    const patch = addPolicies(SSL_ATTR);
    const out = keepUndeclaredLivePolicies(patch, V1, SSL_ATTR, model)!;
    expect(out.kept).toEqual([DEFAULT_SSL]);
    expect(out.patch).toEqual([
      { op: 'add', path: '/Policies', value: [...(SSL_ATTR['Policies'] as unknown[]), DEFAULT_RM] },
    ]);
    // The desired bag (the record's properties) is never mutated.
    expect(SSL_ATTR['Policies']).toHaveLength(2);
    expect(patch[0]!.value).toBe(SSL_ATTR['Policies']);
  });

  it('turns a removal of Policies into an add holding only the kept entries', () => {
    const out = keepUndeclaredLivePolicies([{ op: 'remove', path: '/Policies' }], V1, NONE, model)!;
    expect(out.patch).toEqual([{ op: 'add', path: '/Policies', value: [DEFAULT_RM] }]);
  });

  it('never keeps a policy either side declares: a dropped or renamed one is still deleted', () => {
    // `ssl` is declared by the previous side only (renamed to ssl2): the handler deletes it.
    const out = keepUndeclaredLivePolicies(addPolicies(RENAME), ST_ATTR, RENAME, model)!;
    expect(out.kept).toEqual([DEFAULT_SSL]);
  });

  it('keeps a policy attached out of band too, as CloudFormation never deletes it', () => {
    const oob = { ...DEFAULT_RM, PolicyName: 'oob' };
    expect(keepUndeclaredLivePolicies(addPolicies(SSL_ATTR), V1, SSL_ATTR, { Policies: [oob] })!.kept).toEqual([
      'oob',
    ]);
  });

  it('adds the live Policies, whole and verbatim, to a Listeners-only patch (measured 409 without), a revert too', () => {
    const listeners = { op: 'add', path: '/Listeners', value: UNLIST['Listeners'] };
    for (const readback of [false, true]) {
      const out = keepUndeclaredLivePolicies([listeners], RENAME, UNLIST, model, { readback })!;
      expect(out.patch).toEqual([listeners, { op: 'add', path: '/Policies', value: model.Policies }]);
      expect(out.kept).toEqual(['ssl', DEFAULT_SSL]);
    }
    expect(keepUndeclaredLivePolicies([listeners], RENAME, UNLIST, { Policies: [] })).toBeUndefined();
  });

  it('never rewrites a revert patch that carries Policies: a revert deletes an out-of-band policy (#8080)', () => {
    expect(keepUndeclaredLivePolicies(addPolicies(SSL_ATTR), V1, SSL_ATTR, model, { readback: true })).toBeUndefined();
  });

  it('leaves the patch alone without a Policies or Listeners op, or without an undeclared entry', () => {
    expect(keepUndeclaredLivePolicies([{ op: 'add', path: '/CrossZone', value: true }], V1, V1, model)).toBeUndefined();
    expect(
      keepUndeclaredLivePolicies(addPolicies(SSL_ATTR), V1, SSL_ATTR, { Policies: [model.Policies[0]] })
    ).toBeUndefined();
    expect(keepUndeclaredLivePolicies(addPolicies(SSL_ATTR), V1, SSL_ATTR, {})).toBeUndefined();
  });
});

describe('planListenerReattaches (go-to-k/cdkd#8138)', () => {
  it('re-attaches a listed policy the listener lacks, as the desired list', () => {
    expect(planListenerReattaches(ST_ATTR, live({ '80': [], '443': ['ssl'] }))).toEqual([
      { port: '80', policyNames: ['stl'] },
    ]);
  });

  it('replaces the default SSL policy the listener fell back to with the declared one', () => {
    expect(planListenerReattaches(SSL_ATTR, live({ '80': ['stl'], '443': [DEFAULT_SSL] }))).toEqual([
      { port: '443', policyNames: ['ssl'] },
    ]);
  });

  it('never touches a listener the template attaches nothing to: its default SSL policy stays', () => {
    expect(planListenerReattaches(UNLIST, live({ '80': [], '443': [DEFAULT_SSL] }))).toEqual([]);
    expect(planListenerReattaches(NONE, live({ '80': [], '443': [DEFAULT_SSL] }))).toEqual([]);
  });

  it('makes no call when every desired name is attached (extra live names stay)', () => {
    expect(planListenerReattaches(V1, live({ '80': ['stl', 'oob'], '443': ['ssl'] }))).toEqual([]);
  });

  it('skips a desired listener that is not live', () => {
    expect(planListenerReattaches(V1, live({ '80': ['stl'] }))).toEqual([]);
  });

  it('counts a policy attached through its own LoadBalancerPorts', () => {
    const desired = { Listeners: [http([])], Policies: [{ ...sticky('st', '60'), LoadBalancerPorts: ['80'] }] };
    expect(planListenerReattaches(desired, live({ '80': [] }))).toEqual([{ port: '80', policyNames: ['st'] }]);
  });
});

/** A fake client recording every call; `afterUpdate` is what describe returns once `send` ran. */
function fakeClient(before: ClassicElbAttachments | undefined, afterUpdate?: ClassicElbAttachments) {
  const calls: string[] = [];
  let updated = false;
  const client: ClassicElbPolicyClient = {
    describe: vi.fn(async () => {
      calls.push('describe');
      return updated && afterUpdate !== undefined ? afterUpdate : before;
    }),
    setBackend: vi.fn(async (_n: string, port: string, names: string[]) => {
      calls.push(`setBackend ${port} [${names.join(',')}]`);
    }),
    setListener: vi.fn(async (_n: string, port: string, names: string[]) => {
      calls.push(`setListener ${port} [${names.join(',')}]`);
    }),
    deletePolicy: vi.fn(async (_n: string, name: string) => {
      calls.push(`delete ${name}`);
    }),
    destroy: vi.fn(() => {
      calls.push('destroy');
    }),
  };
  return { client, calls, markUpdated: () => (updated = true) };
}

function fakeLive(model: Record<string, unknown> | undefined, calls: string[]): UpdateLiveModel {
  return {
    read: vi.fn(async () => model),
    readRequired: vi.fn(async () => {
      calls.push('read model');
      return model;
    }),
    invalidate: vi.fn(() => {
      calls.push('invalidate');
    }),
  };
}

const PROVIDER = { cloudControlClient: { config: { region: async () => 'us-east-1' } } };
const LOG = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as ClassicElbDetachInput['log'];
const RM_V1 = { Policies: [{ ...ssl('ssl', A), LoadBalancerPorts: [], InstancePorts: [] }, DEFAULT_RM] };

function input(previous: Record<string, unknown>, desired: Record<string, unknown>, extra: Partial<ClassicElbDetachInput> = {}) {
  return {
    logicalId: 'Lb',
    physicalId: 'lb',
    resourceType: 'AWS::ElasticLoadBalancing::LoadBalancer',
    properties: desired,
    previousProperties: previous,
    log: LOG,
    ...extra,
  } satisfies ClassicElbDetachInput;
}

/**
 * One case per path that changes a listener-attached policy. `after` is the
 * listeners as the handler leaves them (measured), the re-attach's input.
 */
describe('prepareClassicElbUpdate, one case per path (go-to-k/cdkd#8138)', () => {
  it('attributes changed (SSL): no detach, the default kept in the patch, nothing to re-attach', async () => {
    const { client, calls, markUpdated } = fakeClient(
      live({ '80': ['stl'], '443': ['ssl'] }, ['stl']),
      live({ '80': ['stl'], '443': ['ssl'] }, ['stl'])
    );
    const patch = addPolicies(SSL_ATTR);
    const finish = (await prepareClassicElbUpdate(PROVIDER, input(V1, SSL_ATTR, { patch, live: fakeLive(RM_V1, calls) }), async () => client))!;
    expect(finish.plan).toEqual([]);
    expect(patch[0]!.value).toContainEqual(DEFAULT_RM);
    markUpdated();
    await finish.reattach();
    finish.destroy();
    // Nothing was written before the read, so the shared read is not invalidated.
    expect(calls).toEqual(['describe', 'read model', 'describe', 'destroy']);
  });

  it('attributes changed (listed stickiness): detach + delete, invalidate, read, re-attach after', async () => {
    const { client, calls, markUpdated } = fakeClient(
      live({ '80': ['stl'], '443': ['ssl'] }, ['stl']),
      live({ '80': [], '443': ['ssl'] }, ['stl'])
    );
    const rm = { Policies: [{ ...ssl('ssl', B), LoadBalancerPorts: [], InstancePorts: [] }, DEFAULT_RM] };
    const patch = addPolicies(ST_ATTR);
    const finish = (await prepareClassicElbUpdate(PROVIDER, input(SSL_ATTR, ST_ATTR, { patch, live: fakeLive(rm, calls) }), async () => client))!;
    markUpdated();
    await finish.reattach();
    expect(calls).toEqual([
      'describe',
      'setListener 80 []',
      'delete stl',
      'invalidate',
      'read model',
      'describe',
      'setListener 80 [stl]',
    ]);
  });

  it('renamed: the dropped stickiness is deleted, the renamed names re-attached after', async () => {
    const { client, calls, markUpdated } = fakeClient(
      live({ '80': ['stl'], '443': ['ssl'] }, ['stl']),
      live({ '80': [], '443': [DEFAULT_SSL] }, ['stl2'])
    );
    const finish = (await prepareClassicElbUpdate(PROVIDER, input(ST_ATTR, RENAME), async () => client))!;
    markUpdated();
    await finish.reattach();
    // Listeners changes: only the deleted stickiness policy is detached (the
    // handler re-creates the listeners from the desired lists).
    expect(calls).toEqual([
      'describe',
      'setListener 80 []',
      'delete stl',
      'describe',
      'setListener 80 [stl2]',
      'setListener 443 [ssl2]',
    ]);
  });

  it('removed from the listener: nothing detached (the handler re-creates the listeners) nor re-attached; the HTTPS default stays', async () => {
    const { client, calls, markUpdated } = fakeClient(
      live({ '80': ['stl2'], '443': ['ssl2'] }, ['stl2']),
      live({ '80': [], '443': [DEFAULT_SSL] }, ['stl2'])
    );
    const finish = (await prepareClassicElbUpdate(PROVIDER, input(RENAME, UNLIST), async () => client))!;
    markUpdated();
    await finish.reattach();
    expect(calls).toEqual(['describe', 'describe']);
  });

  it('Policies removed: the removal becomes an add of the default alone', async () => {
    const { client, calls } = fakeClient(live({ '80': ['stl'], '443': ['ssl'] }, ['stl']));
    const patch: { op: string; path: string; value?: unknown }[] = [{ op: 'remove', path: '/Policies' }];
    await prepareClassicElbUpdate(PROVIDER, input(V1, NONE, { patch, live: fakeLive(RM_V1, calls) }), async () => client);
    expect(patch).toEqual([{ op: 'add', path: '/Policies', value: [DEFAULT_RM] }]);
  });

  it('listener removed: its port is gone live, so nothing is re-attached to it', async () => {
    const { client, calls, markUpdated } = fakeClient(
      live({ '80': ['stl2'], '443': ['ssl2'] }, ['stl2']),
      live({ '80': ['stl2'] }, ['stl2'])
    );
    const finish = (await prepareClassicElbUpdate(PROVIDER, input(UNLIST, NO_LISTENER), async () => client))!;
    markUpdated();
    await finish.reattach();
    expect(calls.filter((c) => c.startsWith('setListener'))).toEqual([]);
  });

  it('drift --revert: no patch rewrite (a revert deletes an out-of-band policy), re-attach from the baseline', async () => {
    // The read model is both sides; the out-of-band revert drops `oob`.
    const rm = bag([{ ...ssl('ssl', A), LoadBalancerPorts: [], InstancePorts: [] }, DEFAULT_RM], ['stl'], ['ssl']);
    const drifted = { ...rm, Policies: [...(rm['Policies'] as unknown[]), { ...DEFAULT_RM, PolicyName: 'oob' }] };
    const { client, calls, markUpdated } = fakeClient(
      live({ '80': ['stl'], '443': ['ssl'] }, ['stl']),
      live({ '80': ['stl'], '443': [DEFAULT_SSL] }, ['stl'])
    );
    const patch = addPolicies(rm);
    const finish = (await prepareClassicElbUpdate(
      PROVIDER,
      input(drifted, rm, { patch, live: fakeLive(drifted, calls), desiredFromAwsReadback: true }),
      async () => client
    ))!;
    expect(patch).toEqual(addPolicies(rm));
    markUpdated();
    await finish.reattach();
    expect(calls).toEqual(['describe', 'read model', 'describe', 'setListener 443 [ssl]']);
  });

  it('drift --revert of listener drift (a Listeners-only patch): the live Policies sent whole, the listeners re-attached', async () => {
    // Measured: listeners set out of band to the default / nothing; before the
    // fix the revert's handler deleted ssl, then failed on the default (409).
    const rmPolicies = [{ ...ssl('ssl', A), LoadBalancerPorts: [], InstancePorts: [] }, DEFAULT_RM];
    const baseline = bag(rmPolicies, ['stl'], ['ssl']);
    const drifted = bag(rmPolicies, [], [DEFAULT_SSL]);
    const { client, calls, markUpdated } = fakeClient(
      live({ '80': [], '443': [DEFAULT_SSL] }, ['stl']),
      live({ '80': [], '443': [DEFAULT_SSL] }, ['stl'])
    );
    const listenersOp = { op: 'add', path: '/Listeners', value: baseline['Listeners'] };
    const patch: { op: string; path: string; value?: unknown }[] = [listenersOp];
    const finish = (await prepareClassicElbUpdate(
      PROVIDER,
      input(drifted, baseline, { patch, live: fakeLive(drifted, calls), desiredFromAwsReadback: true }),
      async () => client
    ))!;
    expect(patch).toEqual([listenersOp, { op: 'add', path: '/Policies', value: rmPolicies }]);
    markUpdated();
    await finish.reattach();
    expect(calls).toEqual(['describe', 'read model', 'describe', 'setListener 80 [stl]', 'setListener 443 [ssl]']);
  });

  it('rollback replay (sides swapped) of a failed SSL change: the default kept, the old policy re-attached', async () => {
    // The failed forward update left the listener on the default and `ssl` deleted (measured on main).
    const rm = { Policies: [DEFAULT_RM] };
    const { client, calls, markUpdated } = fakeClient(
      live({ '80': ['stl'], '443': [DEFAULT_SSL] }, ['stl']),
      live({ '80': ['stl'], '443': [DEFAULT_SSL] }, ['stl'])
    );
    const patch = addPolicies(V1);
    const finish = (await prepareClassicElbUpdate(PROVIDER, input(SSL_ATTR, V1, { patch, live: fakeLive(rm, calls) }), async () => client))!;
    expect(patch[0]!.value).toContainEqual(DEFAULT_RM);
    markUpdated();
    await finish.reattach();
    expect(calls).toEqual(['describe', 'read model', 'describe', 'setListener 443 [ssl]']);
  });

  it('propagates a still-throttled model read (nothing sent) and destroys the client', async () => {
    const { client, calls } = fakeClient(live({ '80': ['stl'], '443': ['ssl'] }, ['stl']));
    const refused = new Error('throttled');
    const liveModel = { ...fakeLive(RM_V1, calls), readRequired: vi.fn(async () => Promise.reject(refused)) };
    await expect(
      prepareClassicElbUpdate(PROVIDER, input(V1, SSL_ATTR, { patch: addPolicies(SSL_ATTR), live: liveModel }), async () => client)
    ).rejects.toBe(refused);
    expect(calls).toContain('destroy');
  });

  it('a model it cannot read (not throttled) leaves the patch as generated', async () => {
    const { client, calls } = fakeClient(live({ '80': ['stl'], '443': ['ssl'] }, ['stl']));
    const patch = addPolicies(SSL_ATTR);
    await prepareClassicElbUpdate(PROVIDER, input(V1, SSL_ATTR, { patch, live: fakeLive(undefined, calls) }), async () => client);
    expect(patch).toEqual(addPolicies(SSL_ATTR));
  });
});

describe('runUpdateSteps (go-to-k/cdkd#8138)', () => {
  const provider = {
    cloudControlClient: { config: { region: async () => 'us-east-1' }, send: vi.fn() },
  } as unknown as CloudControlProvider;

  it('re-attaches only after the send succeeded, then destroys the client', async () => {
    const { client, calls, markUpdated } = fakeClient(
      live({ '80': ['stl'], '443': ['ssl'] }, ['stl']),
      live({ '80': [], '443': ['ssl'] }, ['stl'])
    );
    const event = await runUpdateSteps(
      provider,
      input(SSL_ATTR, ST_ATTR),
      async () => {
        calls.push('send');
        markUpdated();
        return { OperationStatus: 'SUCCESS' };
      },
      async () => client
    );
    expect(event).toEqual({ OperationStatus: 'SUCCESS' });
    expect(calls).toEqual([
      'describe',
      'setListener 80 []',
      'delete stl',
      'send',
      'describe',
      'setListener 80 [stl]',
      'destroy',
    ]);
  });

  it('a failed send re-attaches nothing (the handler partial writes stay) and still destroys the client', async () => {
    const { client, calls } = fakeClient(live({ '80': ['stl'], '443': ['ssl'] }, ['stl']));
    const failed = new Error('UPDATE failed');
    await expect(
      runUpdateSteps(provider, input(SSL_ATTR, ST_ATTR), async () => Promise.reject(failed), async () => client)
    ).rejects.toBe(failed);
    expect(calls).toEqual(['describe', 'setListener 80 []', 'delete stl', 'destroy']);
  });

  it('another type only sends', async () => {
    const build = vi.fn();
    const send = vi.fn(async () => ({ OperationStatus: 'SUCCESS' as const }));
    await runUpdateSteps(provider, { ...input(V1, SSL_ATTR), resourceType: 'AWS::SQS::Queue' }, send, build);
    expect(build).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });
});

/**
 * The class over its input space, end to end (go-to-k/cdkd#8138): one policy
 * `p` of an SSL negotiation or a stickiness type, on an HTTPS listener 443
 * that holds the default SSL policy in the read model, with every pair of
 * previous / desired declarations (absent; declared with an attribute value;
 * attached through its `LoadBalancerPorts`, listed in `PolicyNames`, both or
 * neither). The handler is modelled as measured, independently of the
 * module's helpers:
 * - it reads the model AFTER this step's writes; `Policies` holds every
 *   non-stickiness policy (ports `[]`) and the default; `Listeners` the live
 *   lists;
 * - when the patch carries `Policies`, it deletes every model entry the
 *   patched `Policies` lacks or spells differently, emptying each listener of
 *   them first (an emptied HTTPS listener gets the default back), and refuses
 *   to delete an attached one (409); it creates each desired stickiness
 *   policy whose live definition differs, refusing one that exists ("already
 *   exists");
 * - a `Listeners` change re-creates the listeners from the desired lists;
 *   otherwise it sets each listener from the model's lists (minus deleted
 *   names), then attaches each desired policy to its `LoadBalancerPorts`.
 * After the update and the re-attach, the update succeeded, listener 443 holds
 * exactly what the template attaches there (or the default when it attaches
 * nothing), and the default policy is never deleted.
 */
describe('end-to-end invariant over every declaration pair on an HTTPS listener (go-to-k/cdkd#8138)', () => {
  type Shape = { declared: boolean; ports: boolean; listed: boolean; value: string };
  const shapes: Shape[] = [{ declared: false, ports: false, listed: false, value: '1' }];
  for (const ports of [false, true]) {
    for (const listed of [false, true]) {
      for (const value of ['1', '2']) shapes.push({ declared: true, ports, listed, value });
    }
  }
  const TYPES = ['SSLNegotiationPolicyType', 'LBCookieStickinessPolicyType'] as const;
  const cases = TYPES.flatMap((type) =>
    shapes.flatMap((previous) => shapes.map((desired) => [type, previous, desired] as const))
  );

  function template(shape: Shape, type: string): Record<string, unknown> {
    const listener = https(shape.listed ? ['p'] : []);
    if (!shape.declared) return { Listeners: [listener] };
    return {
      Listeners: [listener],
      Policies: [
        {
          PolicyName: 'p',
          PolicyType: type,
          Attributes: [{ Name: 'A', Value: shape.value }],
          LoadBalancerPorts: shape.ports ? ['443'] : [],
        },
      ],
    };
  }

  it('covers every pair (floor)', () => {
    expect(shapes.length).toBe(9);
    expect(cases.length).toBe(162);
  });

  it.each(cases.map(([t, p, d]) => [t, JSON.stringify(p), JSON.stringify(d), p, d] as const))(
    '%s: previous %s -> desired %s',
    async (type, _p, _d, previous, desired) => {
      const stickiness = type === 'LBCookieStickinessPolicyType';
      const prevBag = template(previous, type);
      const desiredBag = template(desired, type);
      // AWS after the previous deploy.
      const definitions = new Map<string, string>([[DEFAULT_SSL, 'default']]);
      if (previous.declared) definitions.set('p', previous.value);
      let listener443: string[] = previous.declared && (previous.ports || previous.listed) ? ['p'] : [];
      const setListener = (names: string[]) => {
        // An HTTPS listener holds one SSL policy: the default when the list names none.
        const hasSsl = names.some((n) => n === 'p' && !stickiness && definitions.has('p'));
        const rest = names.filter((n) => n !== DEFAULT_SSL);
        if (hasSsl) listener443 = rest;
        else {
          definitions.set(DEFAULT_SSL, 'default');
          listener443 = [...rest, DEFAULT_SSL];
        }
      };
      setListener(listener443);
      const deleteds: string[] = [];
      const snapshot = (): ClassicElbAttachments => ({
        backend: new Map(),
        listener: new Map([['443', [...listener443]]]),
        stickiness: new Set(stickiness && definitions.has('p') ? ['p'] : []),
      });
      const client: ClassicElbPolicyClient = {
        describe: async () => snapshot(),
        setBackend: async () => {},
        setListener: async (_n, _port, names) => setListener(names),
        deletePolicy: async (_n, name) => {
          if (listener443.includes(name)) throw new Error(`409 ${name} enabled`);
          definitions.delete(name);
          deleteds.push(name);
        },
        destroy: () => {},
      };
      // The patch as cdkd generates it (top-level add / remove).
      const patch: { op: string; path: string; value?: unknown }[] = [];
      for (const key of ['Policies', 'Listeners']) {
        const a = JSON.stringify(prevBag[key]);
        const b = JSON.stringify(desiredBag[key]);
        if (a === b) continue;
        patch.push(desiredBag[key] === undefined ? { op: 'remove', path: `/${key}` } : { op: 'add', path: `/${key}`, value: desiredBag[key] });
      }
      const readModel = (): Record<string, unknown> => ({
        Policies: [...definitions]
          .filter(([name]) => !(stickiness && name === 'p'))
          .map(([name, value]) =>
            name === DEFAULT_SSL
              ? DEFAULT_RM
              : { PolicyName: name, PolicyType: type, Attributes: [{ Name: 'A', Value: value }], LoadBalancerPorts: [], InstancePorts: [] }
          ),
        Listeners: [https([...listener443])],
      });
      let cached: Record<string, unknown> | undefined;
      const liveModel: UpdateLiveModel = {
        read: async () => (cached ??= readModel()),
        readRequired: async () => (cached ??= readModel()),
        invalidate: () => {
          cached = undefined;
        },
      };
      const handler = async () => {
        const model = readModel();
        const patched: Record<string, unknown> = { ...model };
        for (const op of patch) {
          const key = op.path.slice(1);
          if (op.op === 'remove') delete patched[key];
          else patched[key] = op.value;
        }
        const policiesOp = patch.some((op) => op.path === '/Policies');
        const listenersOp = patch.some((op) => op.path === '/Listeners');
        const desiredPolicies = (patched['Policies'] as Record<string, unknown>[] | undefined) ?? [];
        const spelled = (entry: unknown) => JSON.stringify((entry as { Attributes?: unknown }).Attributes ?? []);
        const doomed = policiesOp
          ? (model['Policies'] as Record<string, unknown>[])
              .filter((entry) => {
                const want = desiredPolicies.find((d) => d['PolicyName'] === entry['PolicyName']);
                return (
                  want === undefined ||
                  spelled(want) !== spelled(entry) ||
                  ((want['LoadBalancerPorts'] as unknown[] | undefined) ?? []).length > 0
                );
              })
              .map((entry) => String(entry['PolicyName']))
          : // Measured: a Listeners-only patch had the handler delete the
            // model's policies (an attached backend one, the default: 409).
            listenersOp
            ? (model['Policies'] as Record<string, unknown>[]).map((entry) => String(entry['PolicyName']))
            : [];
        // A Listeners change re-creates the listener (empty: the default).
        setListener(listenersOp ? [] : listener443.filter((n) => !doomed.includes(n)));
        for (const name of doomed) await client.deletePolicy('lb', name);
        if (policiesOp) {
          for (const want of desiredPolicies) {
            const name = String(want['PolicyName']);
            const value = (want['Attributes'] as { Value: string }[])[0]?.Value ?? 'default';
            if (name === DEFAULT_SSL) continue;
            if (definitions.get(name) === value && !doomed.includes(name)) continue;
            if (definitions.has(name)) throw new Error(`Policy Name [${name}] already exists`);
            definitions.set(name, value);
          }
        }
        // The last step: each listener from the desired model's list (the
        // model read's when Listeners is not patched), then the ported ones.
        const listener = (patched['Listeners'] as { PolicyNames?: string[] }[])[0];
        const ported = desiredPolicies
          .filter((d) => ((d['LoadBalancerPorts'] as unknown[] | undefined) ?? []).includes('443'))
          .map((d) => String(d['PolicyName']));
        setListener([...new Set([...(listener?.PolicyNames ?? []), ...ported])].filter((n) => definitions.has(n)));
        return { OperationStatus: 'SUCCESS' as const };
      };
      const provider = { cloudControlClient: { config: { region: async () => 'us-east-1' } } } as unknown as CloudControlProvider;
      await runUpdateSteps(
        provider,
        {
          logicalId: 'Lb',
          physicalId: 'lb',
          resourceType: 'AWS::ElasticLoadBalancing::LoadBalancer',
          properties: desiredBag,
          previousProperties: prevBag,
          log: LOG,
          patch,
          live: liveModel,
        },
        handler,
        async () => client
      );

      // The oracle, independent of the module's helpers.
      const attached = desired.declared && (desired.ports || desired.listed);
      expect(deleteds).not.toContain(DEFAULT_SSL);
      expect(definitions.has(DEFAULT_SSL)).toBe(true);
      // The listener holds exactly what the template attaches there, beside
      // the default whenever no SSL policy of the template's is attached.
      const want = attached ? ['p'] : [];
      if (stickiness || !attached) want.push(DEFAULT_SSL);
      expect([...listener443].sort()).toEqual(want.sort());
      if (attached) expect(definitions.get('p')).toBe(desired.value);
      // Never a stickiness policy left behind by a removal.
      if (!desired.declared) expect(definitions.has('p')).toBe(false);
    }
  );
});

// Exercise the planners imported for the invariant's documentation.
void planClassicElbDetaches;
void stickinessPoliciesToDelete;
