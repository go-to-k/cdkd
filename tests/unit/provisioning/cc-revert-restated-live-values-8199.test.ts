import { describe, it, expect } from 'vite-plus/test';
import {
  removableMembersOf,
  withUndeclaredEmptyMembersRemoved,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  carriedLivePaths,
  markCarriedFromLive,
  withCarriedCreateOnlyMembers,
} from '../../../src/provisioning/cc-nested-create-only-patch.js';
import {
  keepUndeclaredLivePolicies,
  markPolicyListsRestated,
  respellSslPolicies,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

// go-to-k/cdkd#8199 (a regression of #8193): a `drift --revert` pruned the
// Classic ELB read model's empty `InstancePorts: []` / `LoadBalancerPorts: []`
// out of the `Policies` entries the patch only re-states (the #8138 keep path
// and the revert's own read-back entries). The handler then saw the entries
// changed, deleted the attached policy, and ELB refused it (409, measured).
// What the patch re-states from the live model is never pruned; the #8190
// StorageLens case (an object the revert changes) still is.

// Every member optional: the schema guard allows everything, so only the
// scoping decides.
const ALL = (): boolean => true;
const DEFAULT_SSL = 'ELBSecurityPolicy-2016-08';
/** A policy entry as the Classic ELB read model spells it (#8166). */
const rm = (name: string, type: string, attributes: Array<[string, string]>) => ({
  PolicyName: name,
  PolicyType: type,
  Attributes: attributes.map(([Name, Value]) => ({ Name, Value })),
  LoadBalancerPorts: [],
  InstancePorts: [],
});
const SSL = rm('ssl', 'SSLNegotiationPolicyType', [['Reference-Security-Policy', 'ELBSecurityPolicy-TLS-1-2-2017-01']]);
const STL = rm('stl', 'LBCookieStickinessPolicyType', [['CookieExpirationPeriod', '60']]);
const DEFAULT_RM = rm(DEFAULT_SSL, 'SSLNegotiationPolicyType', [
  ['Reference-Security-Policy', DEFAULT_SSL],
  ['Protocol-TLSv1', 'true'],
]);
const listeners = (l80: string[]) => [
  { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP', PolicyNames: l80 },
];

describe('drift --revert of a Classic ELB re-states the live policies byte for byte (go-to-k/cdkd#8199)', () => {
  // Phase 8c: listener 80 emptied out of band; the revert puts `stl` back.
  const observed = { Policies: [SSL, STL], Listeners: listeners(['stl']) };
  const live = { Policies: [SSL, DEFAULT_RM, STL], Listeners: listeners([]) };
  const patch: JsonPatchOp[] = [
    { op: 'add', path: '/Policies', value: observed.Policies },
    { op: 'replace', path: '/Listeners', value: observed.Listeners },
  ];

  it('leaves the revert op and the kept default policy as the read model spells them', () => {
    const kept = keepUndeclaredLivePolicies(patch, observed, observed, live, { readback: true })!;
    expect(kept.kept).toEqual([DEFAULT_SSL]);
    // The Classic ELB step marks its policy lists after the keep.
    markPolicyListsRestated(kept.patch);
    const sent = withUndeclaredEmptyMembersRemoved(kept.patch as JsonPatchOp[], observed, live, ALL, true);
    expect(sent).toEqual(kept.patch);
  });

  it('leaves the revert op alone where its entries line up with the live ones (nothing kept)', () => {
    const aligned = { ...live, Policies: [SSL, STL] };
    const ops = patch.map((op) => ({ ...op }));
    // Unmarked, the entries AWS holds unchanged would lose their empty ports:
    // the #8199 shape the step's mark prevents.
    expect(withUndeclaredEmptyMembersRemoved(ops, observed, aligned, ALL, true)).not.toEqual(ops);
    markPolicyListsRestated(ops);
    expect(carriedLivePaths(ops[0]!)).toEqual([['Policies']]);
    expect(carriedLivePaths(ops[1]!)).toEqual([]);
    expect(withUndeclaredEmptyMembersRemoved(ops, observed, aligned, ALL, true)).toEqual(ops);
  });

  it('still prunes an unchanged list element of a type no helper marks (the #8078 CodePipeline revert)', () => {
    const trigger = (name: string) => ({
      ProviderType: 'CodeStarSourceConnection',
      GitConfiguration: { SourceActionName: name, PullRequest: [] },
    });
    const desired = { Triggers: [trigger('Src')] };
    const now = { Triggers: [trigger('Src'), trigger('OtherSrc')] };
    const op: JsonPatchOp = { op: 'add', path: '/Triggers', value: desired.Triggers };
    expect(withUndeclaredEmptyMembersRemoved([op], desired, now, ALL, true)).toEqual([
      op,
      { op: 'remove', path: '/Triggers/0/GitConfiguration/PullRequest' },
    ]);
  });

  it('marks what the keep path copied from the live model', () => {
    const kept = keepUndeclaredLivePolicies(patch, observed, observed, live, { readback: true })!;
    const op = kept.patch.find((o) => o.path === '/Policies')!;
    expect(carriedLivePaths(op)).toEqual([['Policies', '2']]);
    // The #8146 SSL respell that runs after the keep rebuilds the op: the marks stay.
    const ref = 'ELBSecurityPolicy-TLS-1-2-2017-01';
    const expanded = { ...op, value: [{ ...SSL, Attributes: [...SSL.Attributes, { Name: 'Protocol-TLSv1.2', Value: 'true' }] }, DEFAULT_RM] };
    const respelled = respellSslPolicies(
      [markCarriedFromLive(expanded, carriedLivePaths(op))],
      [{ name: 'ssl', reference: ref }],
      new Map([[ref, new Map([['Protocol-TLSv1.2', 'true']])]])
    )!;
    expect(respelled.respelled).toEqual(['ssl']);
    expect(carriedLivePaths(respelled.patch[0]!)).toEqual([['Policies', '2']]);
    const none = keepUndeclaredLivePolicies([{ op: 'remove', path: '/Policies' }], observed, {}, live)!;
    // A removal becomes an add of the undeclared live entries alone.
    expect(carriedLivePaths(none.patch[0]!)).toEqual([['Policies', '0']]);
  });

  it('still prunes the empty member of an object the revert changes (the #8190 StorageLens shape)', () => {
    const config = (enabled: boolean) => ({
      Id: 'x',
      IsEnabled: enabled,
      Include: { Buckets: ['b'], Regions: [] },
    });
    const op: JsonPatchOp = { op: 'add', path: '/StorageLensConfiguration', value: config(true) };
    expect(
      withUndeclaredEmptyMembersRemoved(
        [op],
        { StorageLensConfiguration: config(true) },
        { StorageLensConfiguration: config(false) },
        ALL,
        true
      )
    ).toEqual([op, { op: 'remove', path: '/StorageLensConfiguration/Include/Regions' }]);
  });
});

describe('a subtree carried from the live model is re-stated byte for byte (go-to-k/cdkd#8199)', () => {
  const removable = removableMembersOf({
    properties: { Config: { $ref: '#/definitions/Config' } },
    definitions: {
      Config: { type: 'object', properties: { Name: { type: 'string' }, Crawler: { $ref: '#/definitions/Crawler' } } },
      Crawler: {
        type: 'object',
        properties: { Filters: { type: 'array', items: { type: 'string' } }, Agent: { type: 'string' } },
      },
    },
    readOnlyProperties: ['/properties/Config/Crawler/Agent'],
  });
  const live = { Config: { Name: 'a', Crawler: { Filters: [], Agent: 'x' } } };

  for (const readBack of [true, false]) {
    it(`leaves the carried object's empty members (${readBack ? 'drift --revert' : 'deploy'})`, () => {
      const op: JsonPatchOp = { op: 'replace', path: '/Config', value: { Name: 'b' } };
      const [carried] = withCarriedCreateOnlyMembers([op], [['Config', 'Crawler']], live);
      expect(carriedLivePaths(carried!)).toEqual([['Config', 'Crawler']]);
      const desired = { Config: { Name: 'b' } };
      expect(withUndeclaredEmptyMembersRemoved([carried!], desired, live, removable, readBack)).toEqual([
        carried,
      ]);
    });
  }
});
