/**
 * go-to-k/cdkd#8609, generated over the committed create-only snapshot: every
 * create-only path (whole and nested) × every reference shape (plain, member,
 * `Fn::Join`, `Fn::Sub`, a deeper member) × write-only or not.
 *
 * - The deploy engine's resolved check (`raiseResolvedCreateOnlyReplacements`)
 *   plans a replacement exactly when the resolved value moved AT the path and
 *   is comparable; never for an unchanged value, a moved mutable sibling, or a
 *   difference only a `NoEcho` mask explains (warned instead).
 * - The diff's synthetic ceiling (`syntheticCeiling`) previews it: raised for a
 *   whole path, for a walkable nested path holding the replaced resource
 *   (marked `nestedCreateOnlyCeiling`), and for a write-only one only through
 *   public references.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { withSpecReplacementPaths } from '../../../src/provisioning/create-only-properties.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { raiseResolvedCreateOnlyReplacements } from '../../../src/deployment/deploy-engine/update/create-only-moves.js';
import { withoutInPlaceTags } from '../../../src/provisioning/in-place-tag-types.js';
import type { ResourceChange } from '../../../src/types/state.js';

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>();
  const { CREATE_ONLY_PATHS_SNAPSHOT: snapshot } = await import(
    '../../../src/provisioning/create-only-snapshot.generated.js'
  );
  return {
    ...actual,
    getCreateOnlyPropertyPaths: vi.fn(async (type: string) =>
      actual.withSpecReplacementPaths(type, snapshot.get(type) ?? [])
    ),
  };
});

const calc = new DiffCalculator();
const rules = calc.replacementRules;
const UP_A = 'arn:aws:x:us-east-1:123456789012:thing/up-a';
const UP_B = 'arn:aws:x:us-east-1:123456789012:thing/up-b';

/** Reference shapes: the template value, and what it resolves to for an upstream ARN. */
const SHAPES: ReadonlyArray<[string, unknown, (arn: string) => unknown]> = [
  ['plain', { 'Fn::GetAtt': ['Up', 'Arn'] }, (arn) => arn],
  ['member', { Arn: { 'Fn::GetAtt': ['Up', 'Arn'] }, Mode: 'm' }, (arn) => ({ Arn: arn, Mode: 'm' })],
  [
    'Fn::Join',
    { 'Fn::Join': ['', ['prefix/', { 'Fn::GetAtt': ['Up', 'Arn'] }]] },
    (arn) => `prefix/${arn}`,
  ],
  ['Fn::Sub', { 'Fn::Sub': 'p/${AWS::Region}/${Up.Arn}' }, (arn) => `p/us-east-1/${arn}`],
  [
    'deeper member',
    { Inner: { Ref: 'Up' }, Other: { Ref: 'AWS::Partition' } },
    (arn) => ({ Inner: arn, Other: 'aws' }),
  ],
];

/** `value` with `leaf` placed at `segments` (`*` makes a one-item list). */
function place(segments: readonly string[], leaf: unknown, sibling: unknown): unknown {
  if (segments.length === 0) return leaf;
  const [head, ...rest] = segments;
  if (head === '*') return [place(rest, leaf, sibling)];
  // A mutable sibling beside the path, at its first level only.
  return { [head!]: place(rest, leaf, undefined), ...(sibling === undefined ? {} : { CdkdSibling: sibling }) };
}

const typeOf = (id: string): string | undefined => (id === 'Up' ? 'AWS::X::Up' : undefined);

interface Row {
  type: string;
  path: readonly string[];
  writeOnly: boolean;
  /** The whole top-level key is create-only too (a sibling move then replaces). */
  wholeKey: boolean;
}
const population: Row[] = [];
for (const [type, paths] of CREATE_ONLY_PATHS_SNAPSHOT) {
  const writeOnly = new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((p) => p[0]!));
  const withSpec = withSpecReplacementPaths(type, paths);
  for (const path of withoutInPlaceTags(type, paths)) {
    if (rules.isClassified(type, path[0]!)) continue;
    const wholeKey = withSpec.some((p) => p.length === 1 && p[0] === path[0]);
    population.push({ type, path, writeOnly: writeOnly.has(path[0]!), wholeKey });
  }
}

function engine() {
  const warn = vi.fn();
  return {
    warn,
    engine: {
      diffCalculator: calc,
      logger: { warn, info: vi.fn(), debug: vi.fn() },
      replacementRun: {
        replacedFromInPlaceRow: new Set<string>(),
        numberSpellings: { respellings: new Map(), readers: new Set() },
      },
      // No SDK provider canonicalizes these types here: the bags compare as resolved.
      providerRegistry: { hasProvider: () => false },
    } as never,
  };
}

async function decide(
  row: Row,
  template: unknown,
  current: unknown,
  desired: unknown
): Promise<{ replaced: boolean; warned: boolean }> {
  const key = row.path[0]!;
  const { engine: e, warn } = engine();
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: row.type,
    propertyChanges: [],
  };
  await raiseResolvedCreateOnlyReplacements({
    stackName: 'S',
    engine: e,
    logicalId: 'R',
    resourceType: row.type,
    template: undefined,
    current: { [key]: current },
    desired: { [key]: desired },
    change,
    templateProperties: { [key]: template },
    judged: () => false,
    approve: async () => true,
    declinedError: () => new Error('declined'),
  });
  return {
    replaced: change.propertyChanges?.some((pc) => pc.requiresReplacement) === true,
    // The uncomparable warning only; a replacement warns why too.
    warned: warn.mock.calls.some((call) => String(call[0]).includes('cannot tell')),
  };
}

describe('the resolved create-only check over the snapshot (go-to-k/cdkd#8609)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('the population is the snapshot, whole and nested, write-only included', () => {
    const nested = population.filter((r) => r.path.length > 1);
    expect(population.length).toBeGreaterThan(4000);
    expect(nested.length).toBeGreaterThan(200);
    expect(nested.some((r) => r.path.includes('*'))).toBe(true);
    expect(population.filter((r) => r.writeOnly).length).toBeGreaterThan(100);
  });

  it('replaces exactly when the value AT the path moved, for every path and shape', async () => {
    let checked = 0;
    for (const row of population) {
      const tail = row.path.slice(1);
      for (const [shape, template, resolve] of SHAPES) {
        const tpl = place(tail, template, 'sib');
        const at = (arn: string, sibling: string) => place(tail, resolve(arn), sibling);
        const cases: Array<[string, unknown, unknown, boolean]> = [
          ['moved', at(UP_A, 'sib'), at(UP_B, 'sib'), true],
          ['unchanged', at(UP_A, 'sib'), at(UP_A, 'sib'), false],
        ];
        // A mutable sibling exists only beside a nested path.
        if (tail.length > 0) {
          cases.push(['sibling moved', at(UP_A, 'sib'), at(UP_A, 'sib-2'), row.wholeKey]);
          cases.push(['both moved', at(UP_A, 'sib'), at(UP_B, 'sib-2'), true]);
        }
        for (const [name, current, desired, expected] of cases) {
          const { replaced, warned } = await decide(row, tpl, current, desired);
          expect([row.type, row.path.join('.'), shape, name, replaced, warned]).toEqual([
            row.type,
            row.path.join('.'),
            shape,
            name,
            expected,
            false,
          ]);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(40000);
    // A CPU-bound walk of ~40,000 decisions: generous under a loaded shard.
  }, 120_000);

  it('never replaces on a value only a NoEcho mask could hide, and warns', async () => {
    let checked = 0;
    for (const row of population) {
      const tail = row.path.slice(1);
      const tpl = place(tail, { 'Fn::GetAtt': ['Up', 'Arn'] }, 'sib');
      // Masked on both sides, a sibling moved: nothing to compare, no warning
      // (a whole create-only key moved all the same, which replaces).
      const same = await decide(row, tpl, place(tail, '***', 'sib'), place(tail, '***', 'sib-2'));
      expect([row.type, row.path.join('.'), same]).toEqual([
        row.type,
        row.path.join('.'),
        { replaced: tail.length > 0 && row.wholeKey, warned: false },
      ]);
      // Recorded masked, resolved plaintext: uncomparable, warned, kept.
      const hidden = await decide(row, tpl, place(tail, '***', 'sib'), place(tail, UP_B, 'sib'));
      expect([row.type, row.path.join('.'), hidden]).toEqual([
        row.type,
        row.path.join('.'),
        { replaced: false, warned: true },
      ]);
      checked++;
    }
    expect(checked).toBe(population.length);
  }, 120_000);

  it('a literal value (no intrinsic in the template) is never judged: the diff owns template edits', async () => {
    for (const row of population.slice(0, 500)) {
      const tail = row.path.slice(1);
      const { replaced } = await decide(row, place(tail, UP_B, 'sib'), place(tail, UP_A, 'sib'), place(tail, UP_B, 'sib'));
      expect([row.type, row.path.join('.'), replaced]).toEqual([row.type, row.path.join('.'), false]);
    }
  });
});

describe('the diff previews it (syntheticCeiling, go-to-k/cdkd#8609)', () => {
  const shapeOf = (row: Row) => {
    const key = row.path[0]!;
    const nestedPaths = row.path.length > 1 ? [row.path] : [];
    return new Map([
      [
        row.type,
        {
          whole: new Set(row.path.length === 1 ? [key] : []),
          nested: new Map(nestedPaths.length > 0 ? [[key, nestedPaths]] : []),
          unconfirmable: new Set(row.writeOnly ? [key] : []),
        },
      ],
    ]);
  };
  const ceiling = (row: Row, value: unknown) =>
    calc.syntheticCeiling(row.type, row.path[0]!, shapeOf(row), {
      value,
      upstreams: ['Up'],
      typeOf,
      isPublicParameter: () => false,
    });

  it('every public-reference shape raises the ceiling, nested ones marked; a credential read only when not write-only', () => {
    let checked = 0;
    for (const row of population) {
      const tail = row.path.slice(1);
      const walkable = !row.path.includes('*');
      for (const [shape, template] of SHAPES) {
        const got = ceiling(row, place(tail, template, { Ref: 'Up' }));
        const expected =
          row.path.length === 1
            ? { requiresReplacement: true }
            : walkable
              ? { requiresReplacement: true, nestedCreateOnlyCeiling: true }
              : { requiresReplacement: false };
        expect([row.type, row.path.join('.'), shape, got]).toEqual([
          row.type,
          row.path.join('.'),
          shape,
          expected,
        ]);
        checked++;
      }
      const credential = ceiling(
        row,
        place(tail, { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Up', 'SecretAccessKey'] }]] }, undefined)
      );
      expect([row.type, row.path.join('.'), credential.requiresReplacement]).toEqual([
        row.type,
        row.path.join('.'),
        !row.writeOnly && (row.path.length === 1 || walkable),
      ]);
    }
    expect(checked).toBeGreaterThan(20000);
  });

  it('a nested path whose value does not hold the replaced resource raises none', () => {
    for (const row of population.filter((r) => r.path.length > 1)) {
      const got = ceiling(row, place(row.path.slice(1), 'literal', { Ref: 'Up' }));
      expect([row.type, row.path.join('.'), got]).toEqual([
        row.type,
        row.path.join('.'),
        { requiresReplacement: false },
      ]);
    }
  });
});
