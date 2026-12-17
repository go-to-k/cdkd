/**
 * go-to-k/cdkd#8077, population-wide: EVERY read-only pointer through a list
 * element (`*`) in the every-type registry snapshot compares clean when only
 * the AWS read carries it, and a real change beside it is still drift.
 *
 * The population is derived from `read-only-snapshot.generated.ts` (every
 * registry type), not from the subset the comparator reads, so a new type or
 * pointer the subset fails to carry fails here. Each pointer is driven through
 * the comparator with its type, on a template-shaped baseline (no member) and
 * on an observed one (the member captured with another value).
 */
import { describe, it, expect } from 'vite-plus/test';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { READ_ONLY_ELEMENT_PATHS } from '../../../src/provisioning/read-only-element-paths.generated.js';
import { readOnlyPathsFromSegments } from '../../../src/provisioning/read-only-paths.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { renderReadOnlyElementPaths } from '../../../scripts/gen-property-coverage.js';

const SIBLING = 'Cdkd8077Sibling';

/** Every spellable read-only `*` pointer, by type, from the every-type snapshot. */
const POPULATION: Array<[string, readonly string[]]> = [...READ_ONLY_PATHS_SNAPSHOT].flatMap(
  ([type, segments]) =>
    readOnlyPathsFromSegments(segments).elementPaths.map((p): [string, readonly string[]] => [
      type,
      p,
    ])
);

/**
 * A bag holding two elements at every `*` of `path`, each deepest object
 * carrying the sibling member and, when `member` is given, the pointer's leaf.
 */
function bagAt(path: readonly string[], sibling: (i: number) => string, member?: string): unknown {
  const build = (index: number, elementIndex: number): unknown => {
    const segment = path[index]!;
    if (index === path.length - 1) {
      return {
        [SIBLING]: sibling(elementIndex),
        ...(member !== undefined && { [segment]: member }),
      };
    }
    if (segment === '*') return [0, 1].map((i) => build(index + 1, i));
    return { [segment]: build(index + 1, elementIndex) };
  };
  return build(0, 0);
}

describe('read-only list-element pointers, population-wide (#8077)', () => {
  it('the population is the size measured when the fix landed (a literal floor)', () => {
    expect(new Set(POPULATION.map(([type]) => type)).size).toBeGreaterThanOrEqual(44);
    // Lowered from 167 when the registry stopped marking Glue::Catalog's
    // default-permission list members read-only (#8540).
    expect(POPULATION.length).toBeGreaterThanOrEqual(164);
    // Nested lists (two `*`) are in it.
    expect(POPULATION.filter(([, p]) => p.filter((s) => s === '*').length > 1).length).toBeGreaterThan(0);
  });

  it('the comparator subset equals the every-type snapshot, type for type', () => {
    const expected = new Map<string, Array<readonly string[]>>();
    for (const [type, path] of POPULATION) expected.set(type, [...(expected.get(type) ?? []), path]);
    expect(new Map([...READ_ONLY_ELEMENT_PATHS].map(([t, p]) => [t, [...p]]))).toEqual(expected);
  });

  it('the generator emits the subset and leaves a type without one out', () => {
    const out = renderReadOnlyElementPaths({
      'AWS::A::T': [['Arn'], ['Rules', '*', 'Status']],
      'AWS::B::T': [['Arn'], ['Endpoint', 'Address']],
    });
    expect(out).toContain('["AWS::A::T", [["Rules","*","Status"]]]');
    expect(out).not.toContain('AWS::B::T');
  });

  it.each(POPULATION.map(([type, path]) => [type, path.join('/'), path] as const))(
    '%s %s: an AWS-only read-only member compares clean',
    (type, _label, path) => {
      const top = path[0]!;
      const template = { [top]: (bagAt(path, (i) => `v${i}`) as Record<string, unknown>)[top] };
      const live = {
        [top]: (bagAt(path, (i) => `v${i}`, 'aws-filled') as Record<string, unknown>)[top],
      };
      // Every caller passes the template as `declaredProperties`: an ancestor
      // the template spells (a read-only `Vpc` holding the sibling) stays
      // compared while the AWS-only leaf under it leaves.
      expect(
        calculateResourceDrift(template, live, { resourceType: type, declaredProperties: template })
      ).toEqual([]);
      // An observed baseline captured the member with another value.
      const observed = {
        [top]: (bagAt(path, (i) => `v${i}`, 'captured') as Record<string, unknown>)[top],
      };
      expect(
        calculateResourceDrift(observed, live, {
          resourceType: type,
          unionWalkObjects: true,
          declaredProperties: template,
        })
      ).toEqual([]);
      // A declared member beside it that AWS changed is still drift.
      const changed = {
        [top]: (bagAt(path, (i) => (i === 1 ? 'changed' : `v${i}`), 'aws-filled') as Record<
          string,
          unknown
        >)[top],
      };
      expect(
        calculateResourceDrift(template, changed, {
          resourceType: type,
          declaredProperties: template,
        }).length
      ).toBeGreaterThan(0);
    }
  );

  it.each(POPULATION.map(([type, path]) => [type, path.join('/'), path] as const))(
    '%s %s: a member the template declares stays compared',
    (type, _label, path) => {
      const top = path[0]!;
      const declared = {
        [top]: (bagAt(path, (i) => `v${i}`, 'declared') as Record<string, unknown>)[top],
      };
      const live = {
        [top]: (bagAt(path, (i) => `v${i}`, 'live') as Record<string, unknown>)[top],
      };
      expect(
        calculateResourceDrift(declared, live, { resourceType: type, declaredProperties: declared })
          .length
      ).toBeGreaterThan(0);
    }
  );
});
