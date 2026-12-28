/**
 * go-to-k/cdkd#9549: every `scalar-text` row names a free-form place the schema leaves untyped, and
 * holds there through each list and map the path crosses, for the template comparison, the
 * snapshot and the check right after a write alike.
 */
import { describe, expect, it } from 'vite-plus/test';

import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { TEXT_SPELLING_PATHS } from '../../../src/analyzer/drift-aws-spellings.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  scalarTypeTreeFor,
  type ScalarTypeTree,
} from '../../../src/provisioning/schema-scalar-coerce.js';
import {
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../../../src/deployment/unsettled-convergence.js';

type Node = ScalarTypeTree | string | undefined;
const child = (node: Node, key: string): Node =>
  typeof node === 'object' && Object.hasOwn(node, key) ? node[key] : undefined;

const rows = Object.entries(TEXT_SPELLING_PATHS).flatMap(([type, list]) =>
  list.filter((row) => row.as === 'scalar-text').map((row) => ({ type, path: row.path }))
);

/**
 * The property at `path`, a `*` turned into a list where the schema types one and a map member
 * otherwise; `second` puts the subject in the second element or member of each.
 */
function build(tree: Node, path: readonly string[], leaf: unknown, second: boolean): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) return leaf;
  if (segment !== '*') return { [segment]: build(child(tree, segment), rest, leaf, second) };
  const items = child(tree, '[]');
  if (items !== undefined) {
    const inner = build(items, rest, leaf, second);
    return second ? [build(items, rest, 'other', false), inner] : [inner];
  }
  const inner = build(undefined, rest, leaf, second);
  return second ? { Member1: build(undefined, rest, 'other', false), Member2: inner } : { Member1: inner };
}

describe.each(rows)('$type $path', ({ type, path }) => {
  const [top] = path as [string];
  const value = async (leaf: unknown, second: boolean): Promise<unknown> =>
    (build(await scalarTypeTreeFor(type), path, leaf, second) as Record<string, unknown>)[top];

  it('names a place the schema leaves untyped', async () => {
    let node: Node = await scalarTypeTreeFor(type);
    for (const segment of path) node = segment === '*' ? (child(node, '[]') ?? undefined) : child(node, segment);
    expect(node).toBeUndefined();
  });

  it.each([
    [1, '1'],
    [false, 'false'],
    [2.5, '2.5'],
  ])('%j read back as %j', async (sent, read) => {
    for (const second of [false, true]) {
      const [s, r] = [await value(sent, second), await value(read, second)];
      for (const snapshot of [false, true]) {
        const base = snapshot ? r : s;
        const drift = calculateResourceDrift({ [top]: base }, { [top]: r }, {
          resourceType: type,
          declaredProperties: { [top]: s },
          unionWalkObjects: snapshot,
        });
        expect(drift, `snapshot=${snapshot} second=${second}`).toHaveLength(0);
      }
      const desired = { [top]: s };
      const cmp = await sentValueComparator(new CloudControlProvider(), type, 'id', desired);
      expect(sentValueUnheld(cmp, top, desired, sentDesiredOf(cmp, desired), { [top]: r })).toBe(false);
    }
  });

  it.each([
    [1, '01'],
    [1, '2'],
    [false, 'False'],
    [false, 'true'],
  ])('%j read back as %j stays a difference', async (sent, read) => {
    for (const second of [false, true]) {
      const [s, r] = [await value(sent, second), await value(read, second)];
      const drift = calculateResourceDrift({ [top]: s }, { [top]: r }, {
        resourceType: type,
        declaredProperties: { [top]: s },
      });
      expect(drift, `second=${second}`).toHaveLength(1);
      const desired = { [top]: s };
      const cmp = await sentValueComparator(new CloudControlProvider(), type, 'id', desired);
      expect(sentValueUnheld(cmp, top, desired, sentDesiredOf(cmp, desired), { [top]: r })).toBe(true);
    }
  });
});

it('has the rows it walks', () => {
  expect(rows.length).toBeGreaterThanOrEqual(3);
  expect(rows.some(({ path }) => path.filter((s) => s === '*').length > 1)).toBe(true);
});
