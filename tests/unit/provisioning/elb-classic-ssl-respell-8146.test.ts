/**
 * go-to-k/cdkd#8146: `cdkd drift --revert` of a Classic ELB whose SSL
 * negotiation policy was deleted out of band failed with 400 ("Reference-Security-Policy
 * attribute cannot be used together with attributes for ciphers and
 * protocols"): the revert's desired side is the read model, which spells the
 * policy as its reference beside every protocol / cipher attribute Elastic
 * Load Balancing expanded from it, and the handler re-created it from that.
 *
 * Measured (us-east-1, 2026-12-12): `CreateLoadBalancerPolicy` accepts the
 * reference alone, and the expanded attributes without the reference; it
 * refuses the reference beside any other attribute (`Server-Defined-Cipher-Order`
 * alone included). The read model spells a reference policy as the reference
 * plus exactly `DescribeLoadBalancerPolicies(<reference>)`'s attributes; every
 * other policy type (`ProxyProtocolPolicyType`, `PublicKeyPolicyType`,
 * `BackendServerAuthenticationPolicyType`, both cookie-stickiness types) has one
 * attribute and reads back as sent.
 *
 * Generated: every policy type × spelling (template / read model / a mixed
 * spelling no read model produces / the reference beside part of its own
 * expansion) × live state (absent / same / changed) ×
 * entry point (forward or rollback replay with a read-model-spelled record,
 * `drift --revert`), through `runUpdateSteps` against a model of the handler
 * as measured. A create never sends the refused combination when the entry is
 * a read-model spelling, the read-back equals the desired entry, and every
 * other mix is still sent as written (refused, as CloudFormation refuses it).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { ElasticLoadBalancingClient } from '@aws-sdk/client-elastic-load-balancing';
import {
  buildClassicElbPolicyClient,
  respellSslPolicies,
  sslPoliciesSpelledAsReadModel,
  type ClassicElbDetachInput,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import { runUpdateSteps } from '../../../src/provisioning/cloud-control/update-steps.js';
import type { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { UpdateLiveModel } from '../../../src/provisioning/cloud-control/update-live-read.js';

type Bag = Record<string, unknown>;
type Attribute = { Name: string; Value: string };

const REF = 'Reference-Security-Policy';
const TLS12 = 'ELBSecurityPolicy-TLS-1-2-2017-01';
const TLS11 = 'ELBSecurityPolicy-TLS-1-1-2017-01';
/** `DescribeLoadBalancerPolicies(<reference>)`, abridged: no reference attribute. */
const EXPANSIONS: Record<string, Attribute[]> = {
  [TLS12]: [
    { Name: 'Protocol-TLSv1', Value: 'false' },
    { Name: 'Protocol-TLSv1.2', Value: 'true' },
    { Name: 'Server-Defined-Cipher-Order', Value: 'true' },
    { Name: 'ECDHE-RSA-AES128-GCM-SHA256', Value: 'true' },
  ],
  [TLS11]: [
    { Name: 'Protocol-TLSv1', Value: 'false' },
    { Name: 'Protocol-TLSv1.2', Value: 'true' },
    { Name: 'Server-Defined-Cipher-Order', Value: 'true' },
    { Name: 'ECDHE-RSA-AES128-GCM-SHA256', Value: 'false' },
  ],
};
/** The read model's spelling of a reference policy (measured). */
const readModelSpelling = (ref: string): Attribute[] => [{ Name: REF, Value: ref }, ...EXPANSIONS[ref]!];

/** Every policy type `DescribeLoadBalancerPolicyTypes` lists (measured, 6). */
const TYPES = [
  'SSLNegotiationPolicyType',
  'ProxyProtocolPolicyType',
  'PublicKeyPolicyType',
  'BackendServerAuthenticationPolicyType',
  'LBCookieStickinessPolicyType',
  'AppCookieStickinessPolicyType',
] as const;
const STICKINESS = new Set(['LBCookieStickinessPolicyType', 'AppCookieStickinessPolicyType']);

/** The attributes of `p` per spelling. `undefined`: the type has no such spelling. */
function attributes(type: string, spelling: string, variant: 'a' | 'b'): Attribute[] | undefined {
  const ref = variant === 'a' ? TLS12 : TLS11;
  if (type === 'SSLNegotiationPolicyType') {
    if (spelling === 'template') return [{ Name: REF, Value: ref }];
    if (spelling === 'read model') return readModelSpelling(ref);
    // A reference beside a cipher it does not enable: no read model spells it.
    if (spelling === 'mixed') return [{ Name: REF, Value: ref }, { Name: 'AES256-SHA', Value: 'true' }];
    // A reference beside part of its own expansion (agreeing values): a
    // template's spelling CloudFormation refuses, never the read model's.
    return [{ Name: REF, Value: ref }, EXPANSIONS[ref]![1]!];
  }
  if (spelling !== 'template') return undefined; // one attribute: every spelling is the template's
  const value = variant === 'a' ? '1' : '2';
  const name = {
    ProxyProtocolPolicyType: 'ProxyProtocol',
    PublicKeyPolicyType: 'PublicKey',
    BackendServerAuthenticationPolicyType: 'PublicKeyPolicyName',
    LBCookieStickinessPolicyType: 'CookieExpirationPeriod',
    AppCookieStickinessPolicyType: 'CookieName',
  }[type]!;
  return [{ Name: name, Value: value }];
}

const sameAttributes = (a: Attribute[], b: Attribute[]) =>
  JSON.stringify([...a].sort((x, y) => x.Name.localeCompare(y.Name))) ===
  JSON.stringify([...b].sort((x, y) => x.Name.localeCompare(y.Name)));

/** What Elastic Load Balancing stores on create, or the 400 it answers (measured). */
function create(type: string, attrs: Attribute[]): Attribute[] {
  const ref = attrs.find((a) => a.Name === REF);
  if (type === 'SSLNegotiationPolicyType' && ref !== undefined) {
    if (attrs.length > 1) {
      throw new Error(
        'Reference-Security-Policy attribute cannot be used together with attributes for ciphers and protocols. (400)'
      );
    }
    return readModelSpelling(ref.Value);
  }
  return attrs;
}

const SPELLINGS = ['template', 'read model', 'mixed', 'agreeing subset'] as const;
const LIVE = ['absent', 'same', 'changed'] as const;
const PATHS = ['forward', 'revert'] as const;

const cases: [string, string, string, string][] = [];
for (const type of TYPES)
  for (const spelling of SPELLINGS)
    for (const live of LIVE)
      for (const path of PATHS)
        if (attributes(type, spelling, 'a') !== undefined) cases.push([type, spelling, live, path]);

const LOG = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as ClassicElbDetachInput['log'];
const http = { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP', PolicyNames: [] };

describe('a revert or replay re-creates an SSL policy as ELB accepts it (go-to-k/cdkd#8146)', () => {
  it('covers every policy type and path (floor)', () => {
    expect(cases.length).toBe(54);
  });

  it.each(cases)('%s, %s spelling, live %s, %s', async (type, spelling, liveState, path) => {
    const desiredAttrs = attributes(type, spelling, 'a')!;
    const stickiness = STICKINESS.has(type);
    /** AWS's policies: name -> [type, stored attributes]. */
    const policies = new Map<string, [string, Attribute[]]>();
    if (liveState !== 'absent') {
      const variant = liveState === 'same' ? 'a' : 'b';
      const stored = create(type, attributes(type, 'template', variant)!);
      policies.set('p', [type, stored]);
    }
    const readModel = (): Bag => ({
      Listeners: [http],
      Policies: [...policies]
        .filter(([, [t]]) => !STICKINESS.has(t))
        .map(([name, [t, attrs]]) => ({ PolicyName: name, PolicyType: t, Attributes: attrs, InstancePorts: [], LoadBalancerPorts: [] })),
    });
    const desired: Bag = {
      Listeners: [http],
      Policies: [{ PolicyName: 'p', PolicyType: type, Attributes: desiredAttrs, InstancePorts: [], LoadBalancerPorts: [] }],
    };
    // forward / rollback replay: the previous side is the template that
    // declared another value; revert: the read model itself.
    const previous: Bag =
      path === 'revert'
        ? readModel()
        : {
            Listeners: [http],
            Policies: [{ PolicyName: 'p', PolicyType: type, Attributes: attributes(type, 'template', 'b')!, InstancePorts: [], LoadBalancerPorts: [] }],
          };
    const patch: { op: string; path: string; value?: unknown }[] =
      JSON.stringify(previous['Policies']) === JSON.stringify(desired['Policies'])
        ? []
        : [{ op: 'add', path: '/Policies', value: desired['Policies'] }];
    let cached: Bag | undefined;
    const liveModel: UpdateLiveModel = {
      read: async () => (cached ??= readModel()),
      readRequired: async () => (cached ??= readModel()),
      invalidate: () => {
        cached = undefined;
      },
    };
    const described: string[] = [];
    const client: ClassicElbPolicyClient = {
      describe: async () => ({ backend: new Map(), listener: new Map([['80', []]]), stickiness: new Set(stickiness && policies.has('p') ? ['p'] : []) }),
      setBackend: async () => {},
      setListener: async () => {},
      deletePolicy: async (_n, name) => {
        policies.delete(name);
      },
      referencePolicyAttributes: async (ref) => {
        described.push(ref);
        const expansion = EXPANSIONS[ref];
        return expansion === undefined ? undefined : new Map(expansion.map((a) => [a.Name, a.Value]));
      },
      destroy: () => {},
    };
    // The handler as measured: each `Policies` entry differing from its model
    // (or absent there) is deleted and created from the patched spelling.
    const handler = async () => {
      const op = patch.find((o) => o.path === '/Policies');
      for (const want of (op?.value as { PolicyName: string; PolicyType: string; Attributes: Attribute[] }[] | undefined) ?? []) {
        const held = policies.get(want.PolicyName);
        if (held !== undefined && sameAttributes(held[1], want.Attributes)) continue;
        policies.delete(want.PolicyName);
        policies.set(want.PolicyName, [want.PolicyType, create(want.PolicyType, want.Attributes)]);
      }
      return { OperationStatus: 'SUCCESS' as const };
    };
    await liveModel.read();
    const run = runUpdateSteps(
      { cloudControlClient: { config: { region: async () => 'us-east-1' } } } as unknown as CloudControlProvider,
      {
        logicalId: 'Lb',
        physicalId: 'lb',
        resourceType: 'AWS::ElasticLoadBalancing::LoadBalancer',
        properties: desired,
        previousProperties: previous,
        desiredFromAwsReadback: path === 'revert',
        log: LOG,
        patch,
        live: liveModel,
      },
      handler,
      async () => client
    );
    // The oracle, independent of the module's helpers.
    const asWritten = spelling === 'mixed' || spelling === 'agreeing subset';
    const recreated = !(liveState === 'same' && !asWritten) && patch.length > 0;
    if (asWritten && recreated && type === 'SSLNegotiationPolicyType') {
      await expect(run).rejects.toThrow(/cannot be used together/);
      return;
    }
    await run;
    expect(policies.get('p')?.[0]).toBe(type);
    // The read-back holds the definition the desired entry describes.
    expect(sameAttributes(policies.get('p')![1], create(type, attributes(type, 'template', 'a')!))).toBe(true);
    // The reference is described only for an entry the handler creates.
    if (type !== 'SSLNegotiationPolicyType' || spelling === 'template') expect(described).toEqual([]);
  });
});

describe('sslPoliciesSpelledAsReadModel / respellSslPolicies (go-to-k/cdkd#8146)', () => {
  const ssl = (name: string, attrs: Attribute[]) => ({ PolicyName: name, PolicyType: 'SSLNegotiationPolicyType', Attributes: attrs });
  const expansion = new Map([[TLS12, new Map(EXPANSIONS[TLS12]!.map((a) => [a.Name, a.Value]))]]);

  it('names only read-model-spelled SSL entries the live model lacks or holds differently', () => {
    const patch = [
      {
        op: 'add',
        path: '/Policies',
        value: [
          ssl('absent', readModelSpelling(TLS12)),
          ssl('same', readModelSpelling(TLS12)),
          ssl('changed', readModelSpelling(TLS12)),
          ssl('alone', [{ Name: REF, Value: TLS12 }]),
          ssl('custom', EXPANSIONS[TLS12]!),
          { PolicyName: 'pp', PolicyType: 'ProxyProtocolPolicyType', Attributes: [{ Name: 'ProxyProtocol', Value: 'true' }] },
        ],
      },
    ];
    const live = { Policies: [ssl('same', [...readModelSpelling(TLS12)].reverse()), ssl('changed', readModelSpelling(TLS11))] };
    expect(sslPoliciesSpelledAsReadModel(patch, live)).toEqual([
      { name: 'absent', reference: TLS12 },
      { name: 'changed', reference: TLS12 },
    ]);
    expect(sslPoliciesSpelledAsReadModel([{ op: 'remove', path: '/Policies' }], live)).toEqual([]);
  });

  it('sends the reference alone only when every other attribute agrees with its expansion', () => {
    const mixed = [{ Name: REF, Value: TLS12 }, { Name: 'Protocol-TLSv1', Value: 'true' }];
    const patch = [
      { op: 'add', path: '/Listeners', value: [http] },
      { op: 'add', path: '/Policies', value: [ssl('a', readModelSpelling(TLS12)), ssl('b', mixed), ssl('c', readModelSpelling(TLS11))] },
    ];
    const candidates = [
      { name: 'a', reference: TLS12 },
      { name: 'b', reference: TLS12 },
      { name: 'c', reference: TLS11 },
    ];
    const out = respellSslPolicies(patch, candidates, new Map([...expansion, [TLS11, undefined]]));
    expect(out?.respelled).toEqual(['a']);
    expect(out?.patch[0]).toBe(patch[0]);
    expect(out?.patch[1]!.value).toEqual([ssl('a', [{ Name: REF, Value: TLS12 }]), ssl('b', mixed), ssl('c', readModelSpelling(TLS11))]);
    // The input patch is never mutated.
    expect((patch[1]!.value as Bag[])[0]).toEqual(ssl('a', readModelSpelling(TLS12)));
    expect(respellSslPolicies(patch, [{ name: 'b', reference: TLS12 }], expansion)).toBeUndefined();
    // Part of the expansion, every value agreeing, is a template's mix: as written.
    const subset = [{ Name: REF, Value: TLS12 }, EXPANSIONS[TLS12]![1]!];
    const partial = [{ op: 'add', path: '/Policies', value: [ssl('d', subset)] }];
    expect(respellSslPolicies(partial, [{ name: 'd', reference: TLS12 }], expansion)).toBeUndefined();
    // So is the expansion plus one more attribute.
    const extra = [...readModelSpelling(TLS12), { Name: 'AES256-SHA', Value: 'false' }];
    const plus = [{ op: 'add', path: '/Policies', value: [ssl('e', extra)] }];
    expect(respellSslPolicies(plus, [{ name: 'e', reference: TLS12 }], expansion)).toBeUndefined();
  });
});

describe('buildClassicElbPolicyClient.referencePolicyAttributes (go-to-k/cdkd#8146)', () => {
  it('describes the predefined policy (no load balancer name) and maps its attributes', async () => {
    const sent: { name: string; input: unknown }[] = [];
    const spy = vi
      .spyOn(ElasticLoadBalancingClient.prototype, 'send')
      .mockImplementation(async (command: { constructor: { name: string }; input: unknown }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        const names = (command.input as { PolicyNames: string[] }).PolicyNames;
        if (names[0] === 'gone') {
          throw Object.assign(new Error('There is no policy with name gone'), { name: 'PolicyNotFoundException' });
        }
        if (names[0] === 'boom') throw Object.assign(new Error('throttled'), { name: 'Throttling' });
        return {
          PolicyDescriptions: [
            {
              PolicyAttributeDescriptions: [
                { AttributeName: 'Protocol-TLSv1.2', AttributeValue: 'true' },
                { AttributeName: 'Protocol-TLSv1', AttributeValue: 'false' },
              ],
            },
          ],
        };
      });
    try {
      const client = await buildClassicElbPolicyClient(async () => 'us-east-1');
      expect(await client.referencePolicyAttributes(TLS12)).toEqual(
        new Map([
          ['Protocol-TLSv1.2', 'true'],
          ['Protocol-TLSv1', 'false'],
        ])
      );
      expect(await client.referencePolicyAttributes('gone')).toBeUndefined();
      await expect(client.referencePolicyAttributes('boom')).rejects.toThrow('throttled');
      client.destroy();
      expect(sent[0]).toEqual({ name: 'DescribeLoadBalancerPoliciesCommand', input: { PolicyNames: [TLS12] } });
    } finally {
      spy.mockRestore();
    }
  });
});
