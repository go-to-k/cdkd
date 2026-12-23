import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { ARRAY_ELEMENT_FILLED_DEFAULTS } from '../../../src/analyzer/drift-array-element-members.js';
import {
  scalarTypeTreeFor,
  type ScalarTypeTree,
} from '../../../src/provisioning/schema-scalar-coerce.js';

/**
 * go-to-k/cdkd#8077 / #8430: every row of the measured filled-default table,
 * not the instances one issue named. For each member, an element built from
 * its path: the template omitting the member compares clean against a read
 * holding the default (on any route: the table is applied by type), and in
 * every other combination a difference stays drift.
 */
type Row = { type: string; path: readonly string[]; value: unknown };

const valueRows: Row[] = Object.entries(ARRAY_ELEMENT_FILLED_DEFAULTS).flatMap(([type, rows]) =>
  rows.flatMap((row) => (row.values ?? []).map((value) => ({ type, path: row.path, value })))
);

/** A bag whose one list element holds `leaf` at `path` beside a `Keep` sibling (absent leaf: omitted). */
function bagAt(path: readonly string[], leaf: unknown): Record<string, unknown> {
  const build = (index: number): unknown => {
    if (index === path.length) return leaf;
    const segment = path[index]!;
    if (segment === '*') return [build(index + 1)];
    const child = build(index + 1);
    const node: Record<string, unknown> = { Keep: 'k' };
    if (child !== undefined) node[segment] = child;
    return node;
  };
  return build(0) as Record<string, unknown>;
}

/** The outermost list on `path`: its keys, and the list itself in a bag `bagAt` built. */
const listKeys = (path: readonly string[]) => path.slice(0, path.indexOf('*'));
const listIn = (path: readonly string[], bag: Record<string, unknown>) =>
  listKeys(path).reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], bag) as Array<
    Record<string, unknown>
  >;

/** A value of the member that is not the measured default, in the default's type. */
function otherThan(value: unknown): unknown {
  if (typeof value === 'string') return `${value}-changed`;
  if (typeof value === 'number') return value + 1;
  if (typeof value === 'boolean') return !value;
  return { Changed: 'yes' };
}

const drifted = (
  type: string,
  state: Record<string, unknown>,
  aws: Record<string, unknown>,
  sentScalarTypes?: ScalarTypeTree
) =>
  calculateResourceDrift(state, aws, { resourceType: type, declaredProperties: state, sentScalarTypes })
    .length > 0;

describe('the measured list-element filled defaults (go-to-k/cdkd#8430)', () => {
  it('reads the table (literal floor per type)', () => {
    expect(valueRows.filter((r) => r.type === 'AWS::ElasticLoadBalancingV2::Listener').length).toBe(18);
    expect(valueRows.filter((r) => r.type === 'AWS::ElasticLoadBalancingV2::ListenerRule').length).toBe(18);
    expect(valueRows.length).toBeGreaterThanOrEqual(37);
  });

  it.each(valueRows.map((r) => [`${r.type} ${r.path.join('.')}`, r] as const))('%s', async (_label, row) => {
    const omitted = bagAt(row.path, undefined);
    const atDefault = bagAt(row.path, row.value);
    const atOther = bagAt(row.path, otherThan(row.value));
    // Omitted by the template, filled by AWS: not drift.
    expect(drifted(row.type, omitted, atDefault)).toBe(false);
    // Declared at the default: not drift.
    expect(drifted(row.type, atDefault, atDefault)).toBe(false);
    // Declared at the default, the member is compared, never stripped: an
    // --accept records it and a revert's list pairing finds it.
    const movedSibling = bagAt(row.path, row.value);
    listIn(row.path, movedSibling)[0]!['Keep'] = 'moved';
    const kept = calculateResourceDrift(atDefault, movedSibling, {
      resourceType: row.type,
      declaredProperties: atDefault,
    });
    expect(kept.map((c) => c.path)).toEqual([listKeys(row.path).join('.')]);
    expect(JSON.stringify(kept[0]!.awsValue)).toContain(JSON.stringify(row.value));
    expect(JSON.stringify(kept[0]!.stateValue)).toContain(JSON.stringify(row.value));
    // Declared in one element, omitted in another (#8077's mixed list): AWS
    // filling the other is still no drift.
    const mixed = (...elements: Array<[value: unknown, keep: string]>) => {
      const bag = bagAt(row.path, undefined);
      listIn(row.path, bag).splice(
        0,
        1,
        ...elements.map(([value, keep]) => ({
          ...listIn(row.path, bagAt(row.path, value))[0]!,
          Keep: keep,
        }))
      );
      return bag;
    };
    expect(
      drifted(
        row.type,
        mixed([row.value, 'a'], [undefined, 'b']),
        mixed([row.value, 'a'], [row.value, 'b'])
      )
    ).toBe(false);
    // A scalar default the template spells as a string: not drift, against
    // the type's schema (a sent side).
    if (typeof row.value === 'number' || typeof row.value === 'boolean') {
      const tree = await scalarTypeTreeFor(row.type);
      expect(drifted(row.type, bagAt(row.path, String(row.value)), atDefault, tree)).toBe(false);
    }
    // Set out of band to another value while undeclared: drift.
    expect(drifted(row.type, omitted, atOther)).toBe(true);
    // Declared at another value, AWS back at the default: drift.
    expect(drifted(row.type, atOther, atDefault)).toBe(true);
    // A sibling changed beside the stripped default: still drift.
    const sibling = bagAt(row.path, row.value);
    const element = listIn(row.path, sibling)[0]!;
    element['Keep'] = 'changed';
    expect(drifted(row.type, omitted, sibling)).toBe(true);
  });

  it('every forward-action derived row strips only the exact one-target forward expansion', () => {
    const derivedRows = Object.entries(ARRAY_ELEMENT_FILLED_DEFAULTS).flatMap(([type, rows]) =>
      rows
        .filter((row) => row.derived !== undefined && row.path.at(-1) === 'ForwardConfig')
       .map((row) => ({ type, path: row.path }))
    );
    expect(derivedRows.map((r) => r.type).sort()).toEqual([
      'AWS::ElasticLoadBalancingV2::Listener',
      'AWS::ElasticLoadBalancingV2::ListenerRule',
    ]);
    const tg = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:targetgroup/tg/1';
    const expansion = {
      TargetGroups: [{ TargetGroupArn: tg, Weight: 1 }],
      TargetGroupStickinessConfig: { Enabled: false },
    };
    for (const { type, path } of derivedRows) {
      const list = path[0]!;
      const declared = { [list]: [{ Type: 'forward', TargetGroupArn: tg }] };
      const read = (config: unknown, extra: Record<string, unknown> = {}) => ({
        [list]: [{ Type: 'forward', TargetGroupArn: tg, ForwardConfig: config, ...extra }],
      });
      expect(drifted(type, declared, read(expansion))).toBe(false);
      // An SDK read leaves absent members `undefined`: still the expansion.
      expect(
        drifted(type, declared, read({ ...expansion, TargetGroupStickinessConfig: { Enabled: false, DurationSeconds: undefined } }))
      ).toBe(false);
      expect(
        drifted(
          type,
          declared,
          read({ ...expansion, TargetGroups: [{ TargetGroupArn: tg, Weight: 1, Extra: undefined }] })
        )
      ).toBe(false);
      expect(drifted(type, declared, read({ ...expansion, Extra: undefined }))).toBe(false);
      for (const changed of [
        { ...expansion, TargetGroups: [{ TargetGroupArn: tg, Weight: 2 }] },
        { ...expansion, TargetGroups: [{ TargetGroupArn: `${tg}0`, Weight: 1 }] },
        { ...expansion, TargetGroups: [...expansion.TargetGroups, { TargetGroupArn: `${tg}0`, Weight: 1 }] },
        { ...expansion, TargetGroupStickinessConfig: { Enabled: true } },
        { ...expansion, Extra: 1 },
      ]) {
        expect(drifted(type, declared, read(changed))).toBe(true);
      }
      // Not a forward action: the member stays compared.
      const redirect = { [list]: [{ Type: 'redirect', TargetGroupArn: tg }] };
      expect(drifted(type, redirect, { [list]: [{ ...redirect[list]![0]!, ForwardConfig: expansion }] })).toBe(
        true
      );
    }
  });
});
