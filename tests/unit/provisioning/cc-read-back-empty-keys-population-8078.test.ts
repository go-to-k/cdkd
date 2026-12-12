import { createRequire } from 'node:module';
import { describe, it, expect } from 'vite-plus/test';
import {
  sendWithEmptyKeyRetry,
  withUndeclaredEmptyMembersRemoved,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';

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
 * template's shape) and a protection flip (`{}`). A path at, above or below
 * one of the type's create-only paths (the committed every-type snapshot) is
 * never removed: Cloud Control refuses that patch (a Keyspaces table's
 * `ClusteringKeyColumns: []`, measured).
 */

/** Whether `path` (`[]` = an array element) meets a create-only path (`*` = any index). */
function createOnlyOverlap(resourceType: string, path: readonly string[]): boolean {
  const at = path.map((s) => (s === '[]' ? '*' : s));
  return (CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).some((p) => {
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
interface SpecDb {
  all(kind: 'resource'): Array<{
    cloudFormationType: string;
    properties: Record<string, { type: SpecType }>;
  }>;
  get(kind: 'typeDefinition', id: string): { properties: Record<string, { type: SpecType }> };
}

/** One path: segments (`[]` marks an array element) and the leaf's empty value. */
interface Case {
  resourceType: string;
  path: readonly string[];
  empty: [] | '';
}

const MAX_DEPTH = 8;

function enumerate(db: SpecDb): Case[] {
  const cases: Case[] = [];
  const walk = (
    resourceType: string,
    type: SpecType,
    path: string[],
    refs: ReadonlySet<string>
  ): void => {
    if (path.length > MAX_DEPTH) return;
    // Only an object member is a candidate (the last segment is a key).
    if (path[path.length - 1] !== '[]') {
      if (type.type === 'string') cases.push({ resourceType, path, empty: '' });
      if (type.type === 'array') cases.push({ resourceType, path, empty: [] });
    }
    if (type.type === 'array' && type.element) {
      walk(resourceType, type.element, [...path, '[]'], refs);
    } else if (type.type === 'ref' && type.reference) {
      const id = type.reference.$ref;
      if (refs.has(id)) return; // a recursive struct
      const def = db.get('typeDefinition', id);
      for (const [name, prop] of Object.entries(def.properties)) {
        walk(resourceType, prop.type, [...path, name], new Set([...refs, id]));
      }
    }
  };
  for (const resource of db.all('resource')) {
    for (const [name, prop] of Object.entries(resource.properties)) {
      walk(resource.cloudFormationType, prop.type, [name], new Set());
    }
  }
  return cases;
}

/** A model holding `leaf` at `path` (one element per array), or the ancestors alone. */
function build(path: readonly string[], leaf: unknown, withLeaf: boolean): Record<string, unknown> {
  // The value at segment `i` onward: a one-element array per `[]`, an object
  // per key; the last segment is always a key.
  const below = (i: number): unknown => (path[i] === '[]' ? [below(i + 1)] : at(i));
  const at = (i: number): Record<string, unknown> => {
    const segment = path[i]!;
    if (i === path.length - 1) return withLeaf ? { [segment]: leaf } : {};
    return { [segment]: below(i + 1) };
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
  const cases = enumerate(loadAwsServiceSpecSync());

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
  });

  it('an undeclared empty member never reaches the request, through each entry point', async () => {
    const leaks: string[] = [];
    let guarded = 0;
    for (const c of cases) {
      const live = { CdkdUnrelatedKey: 1, ...build(c.path, c.empty, true) };
      const remove: JsonPatchOp = { op: 'remove', path: pointer(c.path) };
      const expected = createOnlyOverlap(c.resourceType, c.path) ? [OTHER] : [OTHER, remove];
      if (expected.length === 1) guarded++;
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
          protectedPaths: () =>
            Promise.resolve(CREATE_ONLY_PATHS_SNAPSHOT.get(c.resourceType) ?? []),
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
    // The create-only guard is exercised (ClusteringKeyColumns among them).
    expect(guarded).toBeGreaterThan(500);
    expect(createOnlyOverlap('AWS::Cassandra::Table', ['ClusteringKeyColumns'])).toBe(true);
  });

  it('a declared non-empty member, or one an op writes, is sent as written', () => {
    const wrong: string[] = [];
    for (const c of cases) {
      const live = { CdkdUnrelatedKey: 1, ...build(c.path, c.empty, true) };
      const declared = {
        CdkdUnrelatedKey: 2,
        ...build(c.path, c.empty === '' ? 'x' : ['x'], true),
      };
      if (withUndeclaredEmptyMembersRemoved([OTHER], declared, live).length !== 1) {
        wrong.push(`declared ${c.resourceType} ${c.path.join('.')}`);
      }
      // The op on the top-level key carries the template's (empty) value.
      const top = c.path[0]!;
      const op: JsonPatchOp = { op: 'replace', path: `/${top}`, value: live[top as keyof typeof live] };
      if (withUndeclaredEmptyMembersRemoved([op], {}, live).length !== 1) {
        wrong.push(`op ${c.resourceType} ${c.path.join('.')}`);
      }
    }
    expect(wrong.slice(0, 20)).toEqual([]);
    expect(wrong).toHaveLength(0);
  });
});
