import { createRequire } from 'node:module';
import { describe, it, expect } from 'vite-plus/test';
import {
  removableMembersOf,
  sendWithEmptyKeyRetry,
  withUndeclaredEmptyMembersRemoved,
  type RemovableMember,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { withCarriedCreateOnlyMembers } from '../../../src/provisioning/cc-nested-create-only-patch.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import {
  CC_UPDATE_REFUSED_PATHS,
  immutablePathsBeyondSchema,
} from '../../../src/provisioning/cc-update-immutable-paths.js';
import { SPEC_REPLACEMENT_PATHS } from '../../../src/analyzer/replacement-rules/spec-replacement-properties.generated.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';

/**
 * go-to-k/cdkd#8078: the generated invariant over the class's input space.
 *
 * Four types joined a hand list one at a time (#6569, #6676, #7798, #8033)
 * before a V2 CodePipeline failed every update on `[]` lists nested in its
 * read model. The mechanism is now type-agnostic, so this walks EVERY
 * CloudFormation resource type in the CDK service spec and EVERY list- or
 * string-typed property path at any depth (through nested structs and array
 * elements): a read model holding that member empty, with nothing declaring
 * it, must leave the request without it; declared non-empty, or written by an
 * op, it must stay. Each case is driven through the send wrapper with both
 * entry points' desired bags: a deploy / revert / rollback replay (the
 * template's shape) and a protection flip (`{}`).
 *
 * The schema guard is the production one (`removableMembersOf`) over a
 * registry-shaped schema built from the spec (`properties`, `$ref`
 * definitions, `items`, maps as `patternProperties`, `required`) plus the
 * committed every-type create-only snapshot. The expectation is computed
 * apart from it: a required member (a tag's `Value: ""`), a map entry
 * (`DefaultArguments: { k: "" }`) and a path at, above or below a create-only
 * path (a Keyspaces table's `ClusteringKeyColumns: []`, measured) stay.
 */

const RULES = new ReplacementRulesRegistry();

/**
 * Whether `path` (`[]` = an array element) meets a create-only path (`*` =
 * any index), or one AWS fixes beyond the schema (go-to-k/cdkd#8145: a
 * spec-replacement path, a hand rule's replacement property, a measured
 * refused path such as a user pool's `AliasAttributes`).
 */
function createOnlyOverlap(resourceType: string, path: readonly string[]): boolean {
  const at = path.map((s) => (s === '[]' ? '*' : s));
  return [
    ...(CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []),
    ...(SPEC_REPLACEMENT_PATHS.get(resourceType) ?? []),
    ...[...(RULES.rules.get(resourceType)?.replacementProperties ?? [])].map((k) => [k]),
    ...(CC_UPDATE_REFUSED_PATHS.get(resourceType) ?? []),
  ].some((p) => {
    const n = Math.min(p.length, at.length);
    for (let i = 0; i < n; i++) if (p[i] !== at[i]) return false;
    return true;
  });
}

interface SpecType {
  type: string;
  element?: SpecType;
  reference?: { $ref: string };
}
interface SpecProperty {
  type: SpecType;
  required?: boolean;
}
interface SpecDb {
  all(kind: 'resource'): Array<{
    cloudFormationType: string;
    properties: Record<string, SpecProperty>;
  }>;
  get(kind: 'typeDefinition', id: string): { properties: Record<string, SpecProperty> };
}

/** One path: segments (`[]` marks an array element) and the leaf's empty value. */
interface Case {
  resourceType: string;
  path: readonly string[];
  empty: [] | '';
  /** The leaf is listed `required`, or is a map entry: never removed. */
  kept: 'required' | 'map' | undefined;
}

/** A registry-shaped JSON schema for one type, from the spec. */
function registrySchema(
  db: SpecDb,
  resource: { cloudFormationType: string; properties: Record<string, SpecProperty> }
): Record<string, unknown> {
  const definitions: Record<string, unknown> = {};
  const convert = (type: SpecType): Record<string, unknown> => {
    switch (type.type) {
      case 'string':
        return { type: 'string' };
      case 'array':
        return { type: 'array', ...(type.element ? { items: convert(type.element) } : {}) };
      case 'map':
        return { type: 'object', patternProperties: { '.*': type.element ? convert(type.element) : {} } };
      case 'ref': {
        const id = type.reference!.$ref;
        if (!(id in definitions)) {
          definitions[id] = {}; // a placeholder first: recursive structs
          definitions[id] = objectOf(db.get('typeDefinition', id).properties);
        }
        return { $ref: `#/definitions/${id}` };
      }
      default:
        return { type: type.type === 'boolean' ? 'boolean' : 'integer' };
    }
  };
  const objectOf = (properties: Record<string, SpecProperty>): Record<string, unknown> => ({
    type: 'object',
    properties: Object.fromEntries(Object.entries(properties).map(([k, p]) => [k, convert(p.type)])),
    required: Object.entries(properties)
      .filter(([, p]) => p.required === true)
      .map(([k]) => k),
  });
  const root = objectOf(resource.properties);
  return {
    properties: root['properties'],
    required: root['required'],
    definitions,
    createOnlyProperties: (CREATE_ONLY_PATHS_SNAPSHOT.get(resource.cloudFormationType) ?? []).map(
      (path) => `/properties/${path.join('/')}`
    ),
  };
}

const MAX_DEPTH = 8;

function enumerate(db: SpecDb): { cases: Case[]; schemas: Map<string, RemovableMember> } {
  const cases: Case[] = [];
  const schemas = new Map<string, RemovableMember>();
  const walk = (
    resourceType: string,
    type: SpecType,
    path: string[],
    required: boolean,
    refs: ReadonlySet<string>
  ): void => {
    if (path.length > MAX_DEPTH) return;
    // Only an object member is a candidate (the last segment is a key).
    if (path[path.length - 1] !== '[]') {
      const kept = required ? 'required' : undefined;
      if (type.type === 'string') cases.push({ resourceType, path, empty: '', kept });
      if (type.type === 'array') cases.push({ resourceType, path, empty: [], kept });
    }
    if (type.type === 'array' && type.element) {
      walk(resourceType, type.element, [...path, '[]'], false, refs);
    } else if (type.type === 'map' && type.element) {
      // A user's entry of a map of strings / lists.
      if (type.element.type === 'string') {
        cases.push({ resourceType, path: [...path, 'entry'], empty: '', kept: 'map' });
      }
      if (type.element.type === 'array') {
        cases.push({ resourceType, path: [...path, 'entry'], empty: [], kept: 'map' });
      }
    } else if (type.type === 'ref' && type.reference) {
      const id = type.reference.$ref;
      if (refs.has(id)) return; // a recursive struct
      const def = db.get('typeDefinition', id);
      for (const [name, prop] of Object.entries(def.properties)) {
        walk(resourceType, prop.type, [...path, name], prop.required === true, new Set([...refs, id]));
      }
    }
  };
  for (const resource of db.all('resource')) {
    schemas.set(
      resource.cloudFormationType,
      removableMembersOf(
        registrySchema(db, resource),
        immutablePathsBeyondSchema(resource.cloudFormationType)
      )
    );
    for (const [name, prop] of Object.entries(resource.properties)) {
      walk(resource.cloudFormationType, prop.type, [name], prop.required === true, new Set());
    }
  }
  return { cases, schemas };
}

/** A model holding `leaf` at `path` (one element per array), or the ancestors alone. */
const HELD = 'CdkdHeldSibling';

function build(
  path: readonly string[],
  leaf: unknown,
  withLeaf: boolean,
  withHeld = true
): Record<string, unknown> {
  // The value at segment `i` onward: a one-element array per `[]`, an object
  // per key; the last segment is always a key. Every object below the root
  // also holds a non-empty sibling: a removal that would leave its object
  // empty is kept back (go-to-k/cdkd#8579), and the class net for that is
  // `cc-emptied-parent-removals-8579.test.ts`; `withHeld: false` drops it.
  const held = (i: number): Record<string, unknown> => (i > 0 && withHeld ? { [HELD]: 1 } : {});
  const below = (i: number): unknown => (path[i] === '[]' ? [below(i + 1)] : at(i));
  const at = (i: number): Record<string, unknown> => {
    const segment = path[i]!;
    if (i === path.length - 1) return withLeaf ? { ...held(i), [segment]: leaf } : held(i);
    return { ...held(i), [segment]: below(i + 1) };
  };
  return at(0);
}

function pointer(path: readonly string[]): string {
  return path
    .map((segment) => `/${segment === '[]' ? '0' : segment.replace(/~/g, '~0').replace(/\//g, '~1')}`)
    .join('');
}

const OTHER: JsonPatchOp = { op: 'replace', path: '/CdkdUnrelatedKey', value: 2 };

describe('every Cloud Control type, every list / string path (go-to-k/cdkd#8078)', () => {
  const require = createRequire(import.meta.url);
  const { loadAwsServiceSpecSync } = require('@aws-cdk/aws-service-spec') as {
    loadAwsServiceSpecSync: () => SpecDb;
  };
  const { cases, schemas } = enumerate(loadAwsServiceSpecSync());

  it('reaches the population, nested paths and the measured instances included', () => {
    // Floors, not counts: the walk must reach the population for the
    // invariants below to mean anything.
    expect(new Set(cases.map((c) => c.resourceType)).size).toBeGreaterThan(1_000);
    expect(cases.length).toBeGreaterThan(20_000);
    expect(cases.filter((c) => c.path.includes('[]')).length).toBeGreaterThan(3_000);
    const has = (type: string, path: string): boolean =>
      cases.some((c) => c.resourceType === type && c.path.join('.') === path);
    expect(has('AWS::CodePipeline::Pipeline', 'Triggers.[].GitConfiguration.PullRequest')).toBe(true);
    expect(
      has('AWS::CodePipeline::Pipeline', 'Triggers.[].GitConfiguration.Push.[].Branches.Excludes')
    ).toBe(true);
    expect(has('AWS::KinesisVideo::Stream', 'Tags')).toBe(true);
    expect(has('AWS::WAFv2::IPSet', 'Description')).toBe(true);
    expect(has('AWS::VpcLattice::Rule', 'Match.HttpMatch.HeaderMatches')).toBe(true);
    // Each kept class is reached too.
    expect(cases.filter((c) => c.kept === 'required').length).toBeGreaterThan(1_000);
    expect(cases.filter((c) => c.kept === 'map').length).toBeGreaterThan(100);
    expect(cases.some((c) => c.kept === 'required' && c.path.at(-1) === 'Value')).toBe(true);
  });

  it('an undeclared empty member never reaches the request, through each entry point', async () => {
    const leaks: string[] = [];
    let guarded = 0;
    for (const c of cases) {
      const live = { CdkdUnrelatedKey: 1, ...build(c.path, c.empty, true) };
      const remove: JsonPatchOp = { op: 'remove', path: pointer(c.path) };
      const kept = c.kept !== undefined || createOnlyOverlap(c.resourceType, c.path);
      const expected = kept ? [OTHER] : [OTHER, remove];
      if (kept) guarded++;
      const bags: Array<[string, Record<string, unknown>]> = [
        // A deploy: the template declares the ancestors, not the member.
        ['deploy', { CdkdUnrelatedKey: 2, ...build(c.path, c.empty, false) }],
        // A drift --revert: the read-back itself.
        ['revert', live],
        // A protection flip: the patch declares nothing else.
        ['protection', {}],
      ];
      for (const [entry, desired] of bags) {
        let sent: readonly JsonPatchOp[] | undefined;
        await sendWithEmptyKeyRetry({
          patch: [OTHER],
          desired,
          resourceType: c.resourceType,
          removable: () => Promise.resolve(schemas.get(c.resourceType)),
          desiredIsReadBack: entry === 'revert',
          send: (ops) => {
            sent = ops;
            return Promise.resolve('ok');
          },
          readLiveModel: () => Promise.resolve(live),
          onRetry: () => undefined,
        });
        if (JSON.stringify(sent) !== JSON.stringify(expected)) {
          leaks.push(`${entry} ${c.resourceType} ${c.path.join('.')}`);
        }
      }
    }
    expect(leaks.slice(0, 20)).toEqual([]);
    expect(leaks).toHaveLength(0);
    // The guards are exercised (ClusteringKeyColumns among them).
    expect(guarded).toBeGreaterThan(2_000);
    expect(createOnlyOverlap('AWS::Cassandra::Table', ['ClusteringKeyColumns'])).toBe(true);
    expect(createOnlyOverlap('AWS::Cognito::UserPool', ['AliasAttributes'])).toBe(true);
    expect(cases.some((c) => c.resourceType === 'AWS::Cognito::UserPool' && c.path.join('.') === 'AliasAttributes')).toBe(true);
  }, 120_000);

  it('a nested member that is its object\'s only member is kept back, through the send wrapper with the real schemas (#8579)', async () => {
    const leaks: string[] = [];
    let keptBack = 0;
    for (const c of cases) {
      if (c.path.length < 2) continue;
      const live = { CdkdUnrelatedKey: 1, ...build(c.path, c.empty, true, false) };
      for (const [entry, desired] of [
        ['deploy', { CdkdUnrelatedKey: 2, ...build(c.path, c.empty, false, false) }],
        ['revert', live],
      ] as const) {
        let sent: readonly JsonPatchOp[] | undefined;
        await sendWithEmptyKeyRetry({
          patch: [OTHER],
          desired,
          resourceType: c.resourceType,
          removable: () => Promise.resolve(schemas.get(c.resourceType)),
          desiredIsReadBack: entry === 'revert',
          send: (ops) => {
            sent = ops;
            return Promise.resolve('ok');
          },
          readLiveModel: () => Promise.resolve(live),
          onRetry: () => undefined,
        });
        if (JSON.stringify(sent) !== JSON.stringify([OTHER])) {
          leaks.push(`${entry} ${c.resourceType} ${c.path.join('.')}`);
        }
      }
      // Removed with a sibling (the arm above), kept back without one.
      if (c.kept === undefined && !createOnlyOverlap(c.resourceType, c.path)) keptBack++;
    }
    expect(leaks.slice(0, 20)).toEqual([]);
    expect(leaks).toHaveLength(0);
    expect(keptBack).toBeGreaterThan(5_000);
  }, 120_000);

  it('a drift --revert op value never carries the undeclared empty member below it (#8190)', async () => {
    // A revert's bag is the read model, so any op it writes, whole-object or
    // nested, holds the read model's empty members: every op on an ANCESTOR
    // of the member is driven through the send wrapper. An op AT the member
    // writes it as written; a template bag's op value is sent as written.
    const leaks: string[] = [];
    let ops = 0;
    let nested = 0;
    let moved = 0;
    for (const c of cases) {
      const live = { CdkdUnrelatedKey: 1, ...build(c.path, c.empty, true) };
      const kept = c.kept !== undefined || createOnlyOverlap(c.resourceType, c.path);
      const remove: JsonPatchOp = { op: 'remove', path: pointer(c.path) };
      for (let depth = 1; depth <= c.path.length; depth++) {
        const prefix = c.path.slice(0, depth);
        const value = prefix.reduce<unknown>(
          (node, s) => (node as Record<string, unknown>)[s === '[]' ? 0 : s],
          live
        );
        // `add` at an array index would insert a second element: replace it.
        const verb = prefix.at(-1) === '[]' ? 'replace' : 'add';
        const op: JsonPatchOp = { op: verb, path: pointer(prefix), value };
        const atMember = depth === c.path.length;
        ops++;
        if (depth > 1 && !atMember) nested++;
        for (const readBack of [true, false]) {
          let sent: readonly JsonPatchOp[] | undefined;
          if (depth === 1) {
            // The issue's shape (a whole-object op) goes through the send
            // wrapper, as `CloudControlProvider.update` calls it.
            await sendWithEmptyKeyRetry({
              patch: [op],
              desired: live,
              resourceType: c.resourceType,
              removable: () => Promise.resolve(schemas.get(c.resourceType)),
              desiredIsReadBack: readBack,
              send: (patch) => {
                sent = patch;
                return Promise.resolve('ok');
              },
              readLiveModel: () => Promise.resolve(live),
              onRetry: () => undefined,
            });
          } else {
            // Deeper ops: the wrapper's decision, without its async round trip.
            sent = withUndeclaredEmptyMembersRemoved([op], live, live, schemas.get(c.resourceType)!, readBack);
          }
          const expected = readBack && !atMember && !kept ? [op, remove] : [op];
          if (JSON.stringify(sent) !== JSON.stringify(expected)) {
            leaks.push(`${readBack ? 'revert' : 'deploy'} ${c.resourceType} ${pointer(prefix)} -> ${c.path.join('.')}`);
          }
        }
        // The drift a revert undoes: AWS holds the member non-empty, so the
        // read-back op's empty value is sent.
        const drifted = { CdkdUnrelatedKey: 1, ...build(c.path, c.empty === '' ? 'x' : ['x'], true) };
        const undone = withUndeclaredEmptyMembersRemoved([op], live, drifted, () => true, true);
        if (JSON.stringify(undone) !== JSON.stringify([op])) {
          leaks.push(`undo ${c.resourceType} ${pointer(prefix)} -> ${c.path.join('.')}`);
        }
        // An array element below the op that AWS holds differently (a
        // reordered list): index matching is unreliable, the op goes as is.
        const index = c.path.indexOf('[]', depth);
        if (index !== -1) {
          moved++;
          const reordered = structuredClone(live) as Record<string, unknown>;
          const element = c.path
            .slice(0, index + 1)
            .reduce<unknown>((node, s) => (node as Record<string, unknown>)[s === '[]' ? 0 : s], reordered);
          if (Array.isArray(element)) element.push('CdkdMoved');
          else (element as Record<string, unknown>)['CdkdMoved'] = 1;
          const kept = withUndeclaredEmptyMembersRemoved([op], live, reordered, () => true, true);
          if (JSON.stringify(kept) !== JSON.stringify([op])) {
            leaks.push(`moved ${c.resourceType} ${pointer(prefix)} -> ${c.path.join('.')}`);
          }
        }
      }
    }
    expect(leaks.slice(0, 20)).toEqual([]);
    expect(leaks).toHaveLength(0);
    // Whole-object, nested and at-member ops are all reached.
    expect(ops).toBeGreaterThan(cases.length * 2);
    expect(nested).toBeGreaterThan(10_000);
    expect(moved).toBeGreaterThan(3_000);
  }, 120_000);

  it('a subtree carried from the live model is re-stated byte for byte, on a deploy and a revert (#8199)', () => {
    // The #6561 carry copies an object the op omits whole from the live
    // model: EVERY object above the member (outside lists) is carried in
    // turn, the member read back empty below it. The patch only re-states it,
    // so no entry point prunes inside it (the #8138 keep path's list entries
    // are covered in cc-revert-restated-live-values-8199.test.ts).
    const changed: string[] = [];
    let carried = 0;
    let deep = 0;
    for (const c of cases) {
      const arrayAt = c.path.indexOf('[]');
      const depth = arrayAt === -1 ? c.path.length - 1 : arrayAt - 1;
      if (depth < 2) continue;
      const live = { CdkdUnrelatedKey: 1, ...build(c.path, c.empty, true) };
      const top = c.path[0]!;
      const declared = (live as Record<string, unknown>)[top] as Record<string, unknown>;
      const schema = schemas.get(c.resourceType)!;
      for (let length = 2; length <= depth; length++) {
        const object = c.path.slice(0, length);
        const value = structuredClone(declared);
        const parent = object.slice(1, -1).reduce<Record<string, unknown>>(
          (node, s) => node[s] as Record<string, unknown>,
          value
        );
        delete parent[object.at(-1)!];
        const op: JsonPatchOp = { op: 'replace', path: `/${top}`, value };
        const patch = withCarriedCreateOnlyMembers([op], [object], live);
        carried++;
        if (length < depth) deep++;
        for (const readBack of [false, true]) {
          const desired = readBack ? live : { CdkdUnrelatedKey: 1, [top]: value };
          const sent = withUndeclaredEmptyMembersRemoved(patch, desired, live, schema, readBack);
          if (JSON.stringify(sent) !== JSON.stringify(patch)) {
            changed.push(`${readBack ? 'revert' : 'deploy'} ${c.resourceType} ${object.join('.')} -> ${c.path.join('.')}`);
          }
        }
      }
    }
    expect(changed.slice(0, 20)).toEqual([]);
    expect(changed).toHaveLength(0);
    expect(carried).toBeGreaterThan(5_000);
    expect(deep).toBeGreaterThan(1_000);
  }, 120_000);

  it('a declared non-empty member, or one an op writes, is sent as written', () => {
    const wrong: string[] = [];
    for (const c of cases) {
      const live = { CdkdUnrelatedKey: 1, ...build(c.path, c.empty, true) };
      const declared = {
        CdkdUnrelatedKey: 2,
        ...build(c.path, c.empty === '' ? 'x' : ['x'], true),
      };
      if (withUndeclaredEmptyMembersRemoved([OTHER], declared, live, () => true).length !== 1) {
        wrong.push(`declared ${c.resourceType} ${c.path.join('.')}`);
      }
      // The op on the top-level key carries the template's (empty) value.
      const top = c.path[0]!;
      const op: JsonPatchOp = { op: 'replace', path: `/${top}`, value: live[top as keyof typeof live] };
      if (withUndeclaredEmptyMembersRemoved([op], {}, live, () => true).length !== 1) {
        wrong.push(`op ${c.resourceType} ${c.path.join('.')}`);
      }
    }
    expect(wrong.slice(0, 20)).toEqual([]);
    expect(wrong).toHaveLength(0);
  });
});
