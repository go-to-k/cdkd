import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { sameScalarTextAt, schemaTypeOf, scalarChildNode, scalarItemNode, withReferenceText } from '../../../src/analyzer/drift-scalar-text.js';
import { canonicalizeUnorderedArraysAtPaths } from '../../../src/analyzer/drift-normalize.js';

describe('a text a secret reference resolved to', () => {
  const tree = withReferenceText(
    withReferenceText({ Items: { '[]': { Value: 'string' } } }, ['Items', '[]', 'Value'], '8443'),
    ['Items', '[]', 'Value'],
    '80'
  );
  const drifts = (own: unknown[], live: unknown[]): number =>
    calculateResourceDrift(
      { Items: own.map((Value) => ({ Value })) },
      { Items: live.map((Value) => ({ Value })) },
      { sentScalarTypes: tree }
    ).length;

  it('equals the number it spells in each item, beside literals of the schema type', () => {
    expect(drifts(['8443', '80', 3000], [8443, 80, '3000'])).toBe(0);
    expect(drifts(['8443', '007'], [8443, 7])).toBe(1);
    expect(drifts(['8443', '80'], [8443, 81])).toBe(1);
  });

  it('keeps the schema type of the place, and adds none', () => {
    const node = scalarChildNode(scalarItemNode(scalarChildNode(tree, 'Items')), 'Value');
    expect(schemaTypeOf(node)).toBe('string');
    const untyped = withReferenceText(undefined, ['A'], '1');
    expect(schemaTypeOf(scalarChildNode(untyped, 'A'))).toBeUndefined();
    expect(sameScalarTextAt(2, '2', scalarChildNode(untyped, 'A'))).toBe(false);
  });

  it('leaves a list of typed scalars sortable', () => {
    const ports = withReferenceText({ Ports: { '[]': 'integer' } }, ['Ports', '[]'], '80');
    const sorted = (Ports: unknown[], types: typeof ports): unknown =>
      canonicalizeUnorderedArraysAtPaths({ Ports }, ['Ports'], types);
    expect(sorted([9, '80', 10], ports)).toEqual(sorted([9, '80', 10], { Ports: { '[]': 'integer' } }));
    expect(calculateResourceDrift({ Ports: ['80', 9] }, { Ports: [9, 80] }, { sentScalarTypes: ports, unorderedPaths: ['Ports'] })).toEqual([]);
  });
});
