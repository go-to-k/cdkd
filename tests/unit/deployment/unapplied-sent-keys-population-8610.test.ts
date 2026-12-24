/**
 * go-to-k/cdkd#8610: the unapplied-write decision over its whole input space —
 * every SDK provider that reads back (`readCurrentState`), every top-level
 * property its registry schema declares (`property-scalar-types`): a scalar
 * in its own JSON type, an object through its first scalar member.
 *
 * For each (type, key), through the deploy's real decision
 * (`unappliedSentKeys`) and drift's real arm (`withUnsettledRecordChanges`):
 *
 * - DROPPED (record v1, previous record and baseline v0, read v0): named, and
 *   drift reports it against the record, exactly unless the provider declares
 *   the path unreadable (`getDriftUnknownPaths`: a write-only or restore-time
 *   input drift never compares) or its own convergence verdict
 *   (`unsettledValueSettled`) calls the read settled. No other exemption.
 * - APPLIED (read v1): never named, and drift adds nothing — the phantom
 *   drift guard.
 * - UNCALIBRATED (the previous baseline never held the previous record's v0,
 *   a spelling AWS normalizes): never named.
 * - MOVED (read is a third value): never named.
 */
import { describe, it, expect } from 'vite-plus/test';
import { unappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { withUnsettledRecordChanges } from '../../../src/cli/commands/drift/unsettled-changes.js';
import { scalarTypeTreeFor } from '../../../src/provisioning/schema-scalar-coerce.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();

/** Two distinct values and a third, per schema scalar kind. */
const VALUES: Record<string, readonly [unknown, unknown, unknown]> = {
  s: ['cdkd-8610-v0', 'cdkd-8610-v1', 'cdkd-8610-v2'],
  i: [1, 2, 3],
  n: [1.5, 2.5, 3.5],
  b: [false, true, 'other'],
};

interface Case {
  type: string;
  key: string;
  /** The path compared: the key, or `Key.Member` for an object property. */
  path: string;
  provider: ResourceProvider;
  values: readonly [unknown, unknown, unknown];
  /** The schema kind: `s` / `i` / `n` / `b`, or `object` for an object property's member. */
  kind: string;
  /** The ADDED arm's sent value: v0 spelled as text CloudFormation would send (a number or boolean as its string). */
  respelled: unknown;
}

/** `v` as the template text CloudFormation converts to the schema type. */
const respell = (v: unknown): unknown =>
  typeof v === 'number' || typeof v === 'boolean' ? String(v) : v;

const cases: Case[] = [];
for (const type of realAws.getRegisteredTypes().sort()) {
  if (realAws.getProviderType(type) !== 'sdk') continue;
  const provider = realAws.getProvider(type);
  if (provider.readCurrentState === undefined) continue;
  const tree = await scalarTypeTreeFor(type);
  if (tree === undefined) continue;
  for (const [key, node] of Object.entries(tree).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof node === 'string') {
      if (VALUES[node] !== undefined) cases.push({
          type,
          key,
          path: key,
          provider,
          values: VALUES[node]!,
          kind: node,
          respelled: respell(VALUES[node]![0]),
        });
      continue;
    }
    // An object property: one member, its first scalar one in the schema.
    const member = Object.entries(node).find(
      ([sub, code]) => sub !== '[]' && typeof code === 'string' && VALUES[code] !== undefined
    );
    if (member === undefined) continue;
    const [sub, code] = member as [string, string];
    const [a, b, c] = VALUES[code]!;
    cases.push({
      type,
      key,
      path: `${key}.${sub}`,
      provider,
      values: [{ [sub]: a }, { [sub]: b }, { [sub]: c }],
      kind: 'object',
      respelled: { [sub]: respell(a) },
    });
  }
}

const record = (type: string, properties: Record<string, unknown>, more: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'p-1',
  resourceType: type,
  provisionedBy: 'sdk',
  properties,
  attributes: {},
  dependencies: [],
  ...more,
});

const decide = (c: Case, prior: [unknown, unknown], next: unknown, read: unknown) =>
  unappliedSentKeys({
    provider: c.provider,
    prior: record(c.type, { [c.key]: prior[0] }, { observedProperties: { [c.key]: prior[1] } }),
    record: record(c.type, { [c.key]: next }),
    readback: { [c.key]: read },
  });

/** An ADDED key: the previous record omits it; the previous baseline holds AWS's value `before`. */
const decideAdded = (c: Case, before: unknown, next: unknown, read: unknown) =>
  unappliedSentKeys({
    provider: c.provider,
    prior: record(c.type, {}, { observedProperties: { [c.key]: before } }),
    record: record(c.type, { [c.key]: next }),
    readback: { [c.key]: read },
  });

const unreadableOrSettled = (c: Case): boolean => {
  const [v0, v1] = c.values;
  const unknown = c.provider.getDriftUnknownPaths?.(c.type, { [c.key]: v1 }) ?? [];
  const verdict = c.provider.unsettledValueSettled?.(c.type, c.key, { [c.key]: v1 }, v0, { [c.key]: v0 });
  return unknown.some((u) => c.path === u || c.path.startsWith(`${u}.`)) || verdict === true;
};

describe('every SDK read-back key: an ADDED key AWS never took is named (#8610, TLA DR-add)', () => {
  it('ADDED DROPPED: a number or boolean is named exactly unless drift cannot read it; a string or object never', async () => {
    const unnamed: string[] = [];
    const expectedUnnamed: string[] = [];
    const respellable: string[] = [];
    for (const c of cases) {
      const [v0, v1] = c.values;
      const id = `${c.type}.${c.key}`;
      const named = (await decideAdded(c, v0, v1, v0)).length > 0;
      if (c.kind === 's' || c.kind === 'object') {
        if (named) respellable.push(id);
        continue;
      }
      if (unreadableOrSettled(c)) expectedUnnamed.push(id);
      if (!named) unnamed.push(id);
      // The same number or boolean sent as CloudFormation's text form.
      if ((await decideAdded(c, v0, respell(v1), v0)).length === 0 && !unreadableOrSettled(c))
        unnamed.push(`TEXT ${id}`);
    }
    expect(respellable).toEqual([]);
    expect(unnamed.sort()).toEqual(expectedUnnamed.sort());
    // The number/boolean class is not vacuous.
    // 248 number/boolean pairs when written.
    expect(cases.filter((c) => c.kind !== 's' && c.kind !== 'object').length).toBeGreaterThanOrEqual(240);
  });

  it('ADDED: an RDS EngineVersion-style prefix respelling (a string) is never named', async () => {
    for (const c of cases.filter((x) => x.kind === 's')) {
      // The template newly declares '8.0'; AWS held and still reads '8.0.35'.
      expect(await decideAdded(c, '8.0.35', '8.0', '8.0.35'), `${c.type}.${c.key}`).toEqual([]);
    }
  });

  it('ADDED APPLIED and a re-spelled default are never named, of any type', async () => {
    const phantom: string[] = [];
    for (const c of cases) {
      const [v0, v1] = c.values;
      const id = `${c.type}.${c.key}`;
      if ((await decideAdded(c, v0, v1, v1)).length > 0) phantom.push(`APPLIED ${id}`);
      if ((await decideAdded(c, v0, c.respelled, v0)).length > 0) phantom.push(`DEFAULT ${id}`);
    }
    expect(phantom).toEqual([]);
  });
});

describe('every SDK read-back scalar key: an unapplied write is named, an applied one never (#8610)', () => {
  it('the population is the whole SDK read-back surface (floor)', () => {
    // 142 types and 1536 pairs (102 unreadable) when written (go-to-k/cdkd#8610).
    expect(new Set(cases.map((c) => c.type)).size).toBeGreaterThanOrEqual(140);
    expect(cases.length).toBeGreaterThanOrEqual(1500);
  });

  it('DROPPED is named (drift reports it), exactly unless drift cannot read the key', async () => {
    const unnamed: string[] = [];
    const unreadable: string[] = [];
    const unreported: string[] = [];
    for (const c of cases) {
      const [v0, v1] = c.values;
      const named = await decide(c, [v0, v0], v1, v0);
      const id = `${c.type}.${c.key}`;
      const unknown = c.provider.getDriftUnknownPaths?.(c.type, { [c.key]: v1 }) ?? [];
      const verdict = c.provider.unsettledValueSettled?.(c.type, c.key, { [c.key]: v1 }, v0, {
        [c.key]: v0,
      });
      if (unknown.some((u) => c.path === u || c.path.startsWith(`${u}.`)) || verdict === true)
        unreadable.push(id);
      if (named.length === 0) {
        unnamed.push(id);
        continue;
      }
      expect(named, id).toEqual([c.key]);
      const changes = await withUnsettledRecordChanges({
        resource: record(c.type, { [c.key]: v1 }, { observedProperties: { [c.key]: v0 }, unsettledProperties: [c.key] }),
        provider: c.provider,
        aws: { [c.key]: v0 },
        changes: [],
      });
      if (changes.length !== 1 || changes[0]!.path !== c.key) unreported.push(id);
    }
    expect(unreported).toEqual([]);
    expect(unnamed.sort()).toEqual(unreadable.sort());
    // Most of the population is named: the guard is not vacuous.
    expect(cases.length - unnamed.length).toBeGreaterThanOrEqual(1400);
  });

  it('APPLIED, UNCALIBRATED and MOVED are never named; drift adds nothing for APPLIED', async () => {
    const named: string[] = [];
    for (const c of cases) {
      const [v0, v1, v2] = c.values;
      const id = `${c.type}.${c.key}`;
      if ((await decide(c, [v0, v0], v1, v1)).length > 0) named.push(`APPLIED ${id}`);
      if ((await decide(c, [v0, v2], v1, v2)).length > 0) named.push(`UNCALIBRATED ${id}`);
      if ((await decide(c, [v0, v0], v1, v2)).length > 0) named.push(`MOVED ${id}`);
      const changes = await withUnsettledRecordChanges({
        resource: record(c.type, { [c.key]: v1 }, { observedProperties: { [c.key]: v1 }, unsettledProperties: [c.key] }),
        provider: c.provider,
        aws: { [c.key]: v1 },
        changes: [],
      });
      if (changes.length > 0) named.push(`DRIFT-APPLIED ${id}`);
    }
    expect(named).toEqual([]);
  });
});
