/**
 * go-to-k/cdkd#9267: a property the rules always update in place was reported as create-only, "a
 * change there is not applied", once its value held a secret.
 */
import { describe, it, expect } from 'vite-plus/test';
import { resolvedCreateOnlyMove } from '../../../src/analyzer/diff-calculator/resolved-create-only-move.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';

const rules = new ReplacementRulesRegistry();
const HIDDEN: Array<[string, unknown, unknown]> = [
  ['a mask', { a: '***', b: 1 }, { a: 'x', b: 1 }],
  ['a moved reference', '{{resolve:ssm:/a}}', '{{resolve:ssm:/b}}'],
  [
    'a value added beside a reference',
    { Variables: { T: '{{resolve:secretsmanager:s}}' } },
    { Variables: { T: '{{resolve:secretsmanager:s}}', Q: 'q' } },
  ],
];
const verdict = (resourceType: string, key: string, current: unknown, desired: unknown) =>
  resolvedCreateOnlyMove({
    rules,
    resourceType,
    key,
    current,
    desired,
    siblings: { oldProperties: { [key]: current }, newProperties: { [key]: desired } },
    createOnlyPaths: [],
    updatePolicy: undefined,
  });

const classified = [...rules.rules].flatMap(([type, rule]) =>
  [
    ...new Set([
      ...rule.replacementProperties,
      ...(rule.updateableProperties ?? []),
      ...(rule.conditionalReplacements?.keys() ?? []),
    ]),
  ].map((key) => ({ type, key }))
);
const inPlace = classified.filter(({ type, key }) => !rules.canReplace(type, key));
const replaceable = classified.filter(({ type, key }) => rules.canReplace(type, key));

describe('a hidden move is uncomparable only where the property can replace (#9267)', () => {
  it('the population holds both kinds', () => {
    expect(inPlace.length).toBeGreaterThan(100);
    expect(replaceable.length).toBeGreaterThan(100);
    expect(inPlace).toContainEqual({ type: 'AWS::Lambda::Function', key: 'Environment' });
  });

  for (const [name, current, desired] of HIDDEN) {
    it(`${name}: every always-updatable property keeps, every other one is uncomparable`, () => {
      const wrongInPlace = inPlace.filter(
        ({ type, key }) => verdict(type, key, current, desired).verdict !== 'keep'
      );
      const wrongReplaceable = replaceable.filter(
        ({ type, key }) => verdict(type, key, current, desired).verdict !== 'uncomparable'
      );
      expect({ wrongInPlace, wrongReplaceable }).toEqual({ wrongInPlace: [], wrongReplaceable: [] });
    });
  }

  it('canReplace never contradicts requiresReplacement', () => {
    const lying = inPlace.filter(({ type, key }) =>
      [
        [undefined, 'x'],
        ['a', 'b'],
        [{ a: 1 }, { a: 2 }],
      ].some(([a, b]) => rules.requiresReplacement(type, key, a, b, { oldProperties: {}, newProperties: {} }))
    );
    expect(lying).toEqual([]);
  });
});
