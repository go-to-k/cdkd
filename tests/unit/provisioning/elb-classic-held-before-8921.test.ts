/**
 * go-to-k/cdkd#8921: a Classic ELB update that failed left `Policies` unsettled, and the next
 * deploy took the previous `Policies` from AWS's read. A policy the load balancer held out of band
 * then read as cdkd's own, so the converge dropped it from the patch and detached it. The forward
 * update now records those names, and the converge leaves them out of the previous side.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  CLASSIC_ELB_HELD_BEFORE_PATH,
  CLASSIC_ELB_HELD_BEFORE_PATHS,
  heldBeforeNames,
  withoutHeldBefore,
  withoutHeldBeforeItems,
  withoutKeptHeldBefore,
} from '../../../src/provisioning/cloud-control/elb-classic-held-before.js';
import {
  keepUndeclaredLivePolicies,
  planClassicElbDetaches,
  prepareClassicElbUpdate,
  type ClassicElbAttachments,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import {
  settleUnsettledPrevious,
  unsettledAfterUpdate,
} from '../../../src/deployment/unsettled-convergence.js';
import { classicElbPoliciesHeld } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import {
  withUnsettledItems,
  unsettledContextOf,
  unsettledItemsOf,
} from '../../../src/state/unsettled-properties.js';
import { recordUnsettledMarks } from '../../../src/deployment/deploy-engine/execute/helpers.js';
import { unsettledMarkSinks } from '../../../src/deployment/deploy-engine/update-in-place/unsettled-marks.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::ElasticLoadBalancing::LoadBalancer';
const PID = 'lb-1';
const LISTENER = { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP' };
/** Created outside the template; ELB attaches it to backend port 80. */
const OOB = {
  PolicyName: 'oob-pp',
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
const RECORD = { Listeners: [LISTENER], Policies: [ST] };
const DESIRED = { Listeners: [{ ...LISTENER, PolicyNames: ['nopolicy'] }], Policies: [ST] };
/** As Cloud Control reads the load balancer: no ports, stickiness only in its own list. */
const OOB_READ = { ...OOB, InstancePorts: [], LoadBalancerPorts: [] };
const READ_MODEL = {
  Listeners: [{ ...LISTENER, PolicyNames: ['st'] }],
  Policies: [OOB_READ],
  LBCookieStickinessPolicy: [{ PolicyName: 'st', CookieExpirationPeriod: '60' }],
};
const LIVE: ClassicElbAttachments = {
  backend: new Map([['80', ['oob-pp']]]),
  listener: new Map([['80', ['st']]]),
};
const log = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('heldBeforeNames (go-to-k/cdkd#8921)', () => {
  it('names every policy the read lists that no record owns', () => {
    const model = {
      ...READ_MODEL,
      AppCookieStickinessPolicy: [{ PolicyName: 'oob-app', CookieName: 'c' }],
    };
    expect(heldBeforeNames(model, [{ LBCookieStickinessPolicy: [ST] }])).toEqual([
      'oob-app',
      'oob-pp',
    ]);
    expect(heldBeforeNames(model, [{ Policies: [OOB] }, model])).toEqual([]);
    expect(heldBeforeNames(undefined, [])).toEqual([]);
  });

  it('a policy a record or the template defines is not held before (go-to-k/cdkd#8970)', () => {
    const model = { Policies: [{ PolicyName: 'oob-ssl' }, { PolicyName: 'defined' }] };
    const previous = { Policies: [{ PolicyName: 'defined' }] };
    expect(heldBeforeNames(model, [previous])).toEqual(['oob-ssl']);
    expect(heldBeforeNames(model, [previous, { Policies: [{ PolicyName: 'oob-ssl' }] }])).toEqual([]);
  });

  it('a listener attaching an out-of-band policy owns only the attachment (go-to-k/cdkd#8970)', () => {
    const attaching = { Listeners: [{ ...LISTENER, PolicyNames: ['oob-ssl'] }] };
    const model = { ...attaching, Policies: [{ PolicyName: 'oob-ssl' }] };
    expect(heldBeforeNames(model, [attaching])).toEqual(['oob-ssl']);
  });

  it('the converge keeps an out-of-band policy a bag only attaches out of the previous side (go-to-k/cdkd#8970)', () => {
    const live = { Policies: [{ PolicyName: 'oob-ssl' }, { PolicyName: 'ssl' }] };
    const items = new Map([[CLASSIC_ELB_HELD_BEFORE_PATH, new Set(['oob-ssl'])]]);
    const attaching = { Listeners: [{ ...LISTENER, PolicyNames: ['oob-ssl'] }] };
    const out = withoutKeptHeldBefore('AWS::ElasticLoadBalancing::LoadBalancer', live, items, [attaching]);
    expect(out['Policies']).toEqual([{ PolicyName: 'ssl' }]);
  });

  it('never records a name that spells a secret reference or a mask', () => {
    const model = { Policies: [{ PolicyName: '{{resolve:ssm:p}}' }, { PolicyName: '***' }] };
    expect(heldBeforeNames(model, [])).toEqual([]);
  });
});

describe('prepareClassicElbUpdate records what the load balancer held (go-to-k/cdkd#8921)', () => {
  const run = async (
    replaying: boolean,
    desired: Record<string, unknown> = DESIRED,
    read: () => Promise<unknown> = async () => READ_MODEL
  ) => {
    const markAttempted = vi.fn();
    const client: ClassicElbPolicyClient = {
      describe: vi.fn(async () => LIVE),
      setBackend: vi.fn(),
      setListener: vi.fn(),
      deletePolicy: vi.fn(),
      referencePolicyAttributes: vi.fn(),
      destroy: vi.fn(),
    } as unknown as ClassicElbPolicyClient;
    const finish = await prepareClassicElbUpdate(
      { cloudControlClient: { config: { region: async () => 'us-east-1' } } } as never,
      {
        logicalId: 'Lb',
        physicalId: PID,
        resourceType: TYPE,
        properties: desired,
        previousProperties: RECORD,
        replaying,
        markAttempted,
        log: log(),
        patch: [{ op: 'replace', path: '/Listeners', value: DESIRED.Listeners }],
        live: { readRequired: read, invalidate: () => undefined } as never,
      },
      async () => client
    );
    finish?.destroy();
    return markAttempted;
  };

  it('a forward update marks, under each policy key, the policies its record does not own', async () => {
    const marked = await run(false);
    for (const path of CLASSIC_ELB_HELD_BEFORE_PATHS) {
      expect(marked).toHaveBeenCalledWith(path, ['oob-pp']);
    }
  });

  it('a policy the forward template declares belongs to the template, not held before', async () => {
    // Also what a retry of the same update reads back after its first attempt created the policy.
    const marked = await run(false, { ...DESIRED, Policies: [ST, OOB] });
    expect(marked).toHaveBeenCalledWith(CLASSIC_ELB_HELD_BEFORE_PATH, []);
  });

  it('an unread load balancer clears the marks: it cannot vouch for the earlier ones', async () => {
    const marked = await run(false, DESIRED, async () => undefined);
    for (const path of CLASSIC_ELB_HELD_BEFORE_PATHS) expect(marked).toHaveBeenCalledWith(path, []);
  });

  it('a revert marks nothing', async () => {
    expect(await run(true)).not.toHaveBeenCalled();
  });
});

describe('the record keeps the mark only under an unsettled Policies', () => {
  const base = { physicalId: PID, resourceType: TYPE, properties: RECORD } as ResourceState;
  const items = new Map([[CLASSIC_ELB_HELD_BEFORE_PATH, ['oob-pp']]]);

  it('round-trips through the state record', () => {
    const record = withUnsettledItems({ ...base, unsettledProperties: ['Policies'] }, items);
    expect(unsettledItemsOf(record).get(CLASSIC_ELB_HELD_BEFORE_PATH)).toEqual(new Set(['oob-pp']));
  });

  it('a later failed update replaces the earlier read, even with none held', () => {
    const earlier = withUnsettledItems({ ...base, unsettledProperties: ['Policies'] }, items);
    const engine = {
      noEchoRun: { noEchoMacSent: new Map() },
      unsettledMarks: new Map([['Lb', new Set(['Policies'])]]),
      unsettledItemMarks: new Map([['Lb', new Map([[CLASSIC_ELB_HELD_BEFORE_PATH, new Set<string>()]])]]),
    };
    const resources: Record<string, ResourceState> = { Lb: earlier };
    recordUnsettledMarks(engine as never, resources);
    expect(unsettledItemsOf(resources['Lb']).has(CLASSIC_ELB_HELD_BEFORE_PATH)).toBe(false);
    expect(resources['Lb']!.unsettledProperties).toEqual(['Policies']);
  });

  it('a failure after an earlier one only narrows its marks', () => {
    // The sink narrows, so the record and this deploy's rollback read the same marks.
    const mark = (record: ResourceState, names: string[]) => {
      const engine = { unsettledItemMarks: new Map(), unsettledMarks: new Map() };
      unsettledMarkSinks(engine as never, 'Lb', {}, record).markAttempted(
        CLASSIC_ELB_HELD_BEFORE_PATH,
        names
      );
      const marked = engine.unsettledItemMarks.get('Lb')?.get(CLASSIC_ELB_HELD_BEFORE_PATH);
      return marked?.size === 0 ? undefined : marked;
    };
    // From a settled record, the read is the evidence.
    expect(mark(base, ['oob-pp', 'st9'])).toEqual(new Set(['oob-pp', 'st9']));
    // After an earlier failure, a name the earlier read lacked may be that failure's own policy.
    const earlier = withUnsettledItems({ ...base, unsettledProperties: ['Policies'] }, items);
    expect(mark(earlier, ['oob-pp', 'st9'])).toEqual(new Set(['oob-pp']));
    // A retried attempt's read replaces the first attempt's.
    const engine = { unsettledItemMarks: new Map(), unsettledMarks: new Map() };
    const sink = unsettledMarkSinks(engine as never, 'Lb', {}, base);
    sink.markAttempted(CLASSIC_ELB_HELD_BEFORE_PATH, ['oob-pp']);
    sink.markAttempted(CLASSIC_ELB_HELD_BEFORE_PATH, []);
    expect(engine.unsettledItemMarks.get('Lb')?.get(CLASSIC_ELB_HELD_BEFORE_PATH)).toEqual(new Set());
    const noEvidence = { ...base, unsettledProperties: ['Policies'] } as ResourceState;
    expect(mark(noEvidence, ['st9'])).toBeUndefined();
  });

  it('narrows a key the earlier record kept no evidence for by the evidence it kept (go-to-k/cdkd#8970)', () => {
    const PATH = 'LBCookieStickinessPolicy.heldBefore';
    const earlier = withUnsettledItems(
      { ...base, unsettledProperties: ['Policies'] },
      new Map([[CLASSIC_ELB_HELD_BEFORE_PATH, new Set(['p'])]])
    );
    const engine = { unsettledItemMarks: new Map(), unsettledMarks: new Map() };
    unsettledMarkSinks(engine as never, 'Lb', {}, earlier).markAttempted(PATH, ['p', 'q']);
    expect(engine.unsettledItemMarks.get('Lb')?.get(PATH)).toEqual(new Set(['p']));
    // A key the record holds unsettled keeps only its own evidence: a rollback can rejoin an older read's.
    const both = withUnsettledItems(
      { ...base, unsettledProperties: ['Policies', 'LBCookieStickinessPolicy'] },
      new Map([[CLASSIC_ELB_HELD_BEFORE_PATH, new Set(['p'])]])
    );
    const again = { unsettledItemMarks: new Map(), unsettledMarks: new Map() };
    unsettledMarkSinks(again as never, 'Lb', {}, both).markAttempted(PATH, ['p']);
    expect(again.unsettledItemMarks.get('Lb')?.get(PATH)).toEqual(new Set());
  });

  it('a rollback takes the held-before names from the newest record alone', () => {
    const current = { ...base, unsettledProperties: ['Policies', 'Tags'], unsettledItems: { Tags: ['t'] } };
    const prev = {
      ...base,
      unsettledProperties: ['Policies', 'Tags'],
      unsettledItems: { [CLASSIC_ELB_HELD_BEFORE_PATH]: ['p'], Tags: ['u'] },
    };
    const context = unsettledContextOf(current, prev);
    expect(context.unsettledItems?.has(CLASSIC_ELB_HELD_BEFORE_PATH)).toBe(false);
    expect(context.unsettledItems?.get('Tags')).toEqual(new Set(['t', 'u']));
    // A newer record whose Policies settled read nothing again: the older evidence stands.
    const settled = { ...base, unsettledProperties: ['Tags'], unsettledItems: { Tags: ['t'] } };
    expect(unsettledContextOf(settled, prev).unsettledItems?.get(CLASSIC_ELB_HELD_BEFORE_PATH)).toEqual(
      new Set(['p'])
    );
    expect(unsettledContextOf(prev, current).unsettledItems?.get(CLASSIC_ELB_HELD_BEFORE_PATH)).toEqual(
      new Set(['p'])
    );
  });

  it('is dropped when Policies was not left unsettled', () => {
    const record = withUnsettledItems({ ...base, unsettledProperties: ['Listeners'] }, items);
    expect(unsettledItemsOf(record).size).toBe(0);
  });
});

describe('the converge leaves an out-of-band policy alone (go-to-k/cdkd#8921)', () => {
  const provider = {
    readCurrentState: vi.fn(async () => READ_MODEL),
  } as unknown as ResourceProvider;
  const settle = (attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>) =>
    settleUnsettledPrevious({
      provider,
      logicalId: 'Lb',
      physicalId: PID,
      resourceType: TYPE,
      recordedProperties: RECORD,
      names: new Set(['Policies']),
      previous: RECORD,
      desired: DESIRED,
      ...(attemptedItems !== undefined && { attemptedItems }),
    });
  const held = new Map([[CLASSIC_ELB_HELD_BEFORE_PATH, new Set(['oob-pp'])]]);
  const sides = [{ Policies: [ST] }];

  it('a converged stickiness key is settled although a held-before policy is still live', async () => {
    const ck = { PolicyName: 'ck', CookieExpirationPeriod: '30' };
    const desired = { Listeners: [LISTENER], LBCookieStickinessPolicy: [ck] };
    const live = { ...desired, LBCookieStickinessPolicy: [ck, { PolicyName: 'oob', CookieExpirationPeriod: '5' }] };
    const after = (attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>) =>
      unsettledAfterUpdate({
        provider: { readCurrentState: vi.fn(async () => live) } as unknown as ResourceProvider,
        logicalId: 'Lb',
        physicalId: PID,
        resourceType: TYPE,
        recordedProperties: desired,
        names: new Set(['LBCookieStickinessPolicy']),
        desired,
        ...(attemptedItems !== undefined && { attemptedItems }),
      });
    expect(await after(new Map([['LBCookieStickinessPolicy.heldBefore', new Set(['oob'])]]))).toEqual([]);
    expect(await after()).toEqual(['LBCookieStickinessPolicy']);
  });

  it('keeps in the previous side a policy the record names, whatever an older read held', async () => {
    const p = { PolicyName: 'p', CookieExpirationPeriod: '9' };
    const ck = { PolicyName: 'ck', CookieExpirationPeriod: '30' };
    const record = { Listeners: [LISTENER], LBCookieStickinessPolicy: [ck, p] };
    const previous = await settleUnsettledPrevious({
      provider: {
        readCurrentState: vi.fn(async () => ({ ...record })),
      } as unknown as ResourceProvider,
      logicalId: 'Lb',
      physicalId: PID,
      resourceType: TYPE,
      recordedProperties: record,
      names: new Set(['LBCookieStickinessPolicy']),
      previous: record,
      desired: { Listeners: [LISTENER], LBCookieStickinessPolicy: [ck] },
      attemptedItems: new Map([['LBCookieStickinessPolicy.heldBefore', new Set(['p'])]]),
    });
    expect(previous['LBCookieStickinessPolicy']).toEqual([ck, p]);
  });

  it('takes the policy out of the read-back previous side', async () => {
    expect((await settle(held))['Policies']).toEqual([]);
    // Without the forward update's evidence, the read-back is kept as AWS returned it.
    expect((await settle())['Policies']).toEqual([OOB_READ]);
  });

  it('then neither detaches it nor leaves it out of the patch', async () => {
    const previous = await settle(held);
    const options = { previousPoliciesReadBack: sides };
    expect(planClassicElbDetaches(previous, DESIRED, LIVE, options)).toEqual([]);
    const patch = [{ op: 'replace', path: '/Policies', value: [ST] }];
    const kept = keepUndeclaredLivePolicies(patch, previous, DESIRED, READ_MODEL, options);
    expect(kept?.kept).toEqual(['oob-pp']);
    expect(kept?.patch.find((op) => op.path === '/Policies')?.value).toEqual([ST, OOB_READ]);
  });

  it('without the evidence the converge detaches and drops it, as before', async () => {
    const previous = await settle();
    const options = { previousPoliciesReadBack: sides };
    expect(planClassicElbDetaches(previous, DESIRED, LIVE, options)).toEqual([
      { kind: 'backend', port: '80', keep: [], drop: ['oob-pp'] },
    ]);
    const patch = [{ op: 'replace', path: '/Policies', value: [ST] }];
    expect(keepUndeclaredLivePolicies(patch, previous, DESIRED, READ_MODEL, options)).toBeUndefined();
  });

  it('drift --revert does not take the evidence: the revert restores the baseline', () => {
    const items = new Map([...held, ['Tags', new Set(['k'])]]);
    expect([...withoutHeldBeforeItems(items).keys()]).toEqual(['Tags']);
    const other = new Map([['Tags', new Set(['k'])]]);
    expect(withoutHeldBeforeItems(other)).toBe(other);
  });

  it('leaves another type and an unsubstituted key alone', () => {
    const bag = { Policies: [OOB, ST] };
    expect(withoutHeldBefore('AWS::S3::Bucket', bag, new Set(['Policies']), held)).toBe(bag);
    expect(withoutHeldBefore(TYPE, bag, new Set(['Listeners']), held)).toBe(bag);
  });
});

describe('each key keeps its own evidence; the confirmation agrees with the patch (go-to-k/cdkd#8921)', () => {
  const TYPE = 'AWS::ElasticLoadBalancing::LoadBalancer';
  it('strips a name only from the key whose path names it', () => {
    const previous = { LBCookieStickinessPolicy: [{ PolicyName: 'p', CookieExpirationPeriod: '9' }] };
    const keys = new Set(['LBCookieStickinessPolicy']);
    expect(
      withoutHeldBefore(TYPE, previous, keys, new Map([['Policies.heldBefore', new Set(['p'])]]))
    ).toEqual(previous);
    expect(
      withoutHeldBefore(
        TYPE,
        previous,
        keys,
        new Map([['LBCookieStickinessPolicy.heldBefore', new Set(['p'])]])
      )
    ).toEqual({ LBCookieStickinessPolicy: [] });
  });

  it('the confirmation never reads past a policy the template names', () => {
    const p = { PolicyName: 'p', CookieExpirationPeriod: '60' };
    const live = { ...READ_MODEL, LBCookieStickinessPolicy: [...READ_MODEL.LBCookieStickinessPolicy, p] };
    const named = { Listeners: [LISTENER], Policies: [ST, { ...ST, PolicyName: 'p' }] };
    const held = new Map([['LBCookieStickinessPolicy.heldBefore', new Set(['p'])]]);
    const context = { unsettledProperties: new Set(['Policies']), unsettledItems: held };
    expect(classicElbPoliciesHeld(named, live, named, context)).toBe(true);
  });

  it('confirming Policies reads past an out-of-band cookie policy the record only attached (go-to-k/cdkd#8970)', () => {
    const oob = { PolicyName: 'oobck', CookieExpirationPeriod: '30' };
    const live = { ...READ_MODEL, LBCookieStickinessPolicy: [...READ_MODEL.LBCookieStickinessPolicy, oob] };
    const desired = { Listeners: [{ ...LISTENER, PolicyNames: ['st'] }], Policies: [ST] };
    const previous = { Listeners: [{ ...LISTENER, PolicyNames: ['st', 'oobck'] }], Policies: [ST] };
    const held = new Map([['Policies.heldBefore', new Set(['oobck'])]]);
    const context = { unsettledProperties: new Set(['Policies']), unsettledItems: held };
    expect(classicElbPoliciesHeld(desired, live, previous, context)).toBe(true);
    const defined = { ...previous, LBCookieStickinessPolicy: [oob] };
    expect(classicElbPoliciesHeld(desired, live, defined, context)).toBe(false);
    // An unsettled cookie key without its own evidence has none: it never borrows Policies'.
    const unsettledKey = { ...context, unsettledProperties: new Set(['Policies', 'LBCookieStickinessPolicy']) };
    expect(classicElbPoliciesHeld(desired, live, previous, unsettledKey)).toBe(false);
  });
});
