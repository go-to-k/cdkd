import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { MEASURED_REMOVAL_REPLACEMENTS } from '../../../src/analyzer/replacement-rules/removal-arm.js';
import { SPEC_REPLACEMENT_PATHS } from '../../../src/analyzer/replacement-rules/spec-replacement-properties.generated.js';

// go-to-k/cdkd#8635: a removal measured to replace on one type was missing on
// its sibling type that shares the same property (DynamoDB GlobalTable vs
// Table `LocalSecondaryIndexes`): the sibling listed the property as
// updateable, so the diff planned an update the service refuses. Generated
// over every rule: a property both types decide with ONE shared predicate
// must carry ONE removal verdict, so a measured row added to one type alone
// fails here until the sibling is measured or split onto its own predicate.

const registry = new ReplacementRulesRegistry();

/** `predicate` -> every `<Type>#<Property>` that decides through it. */
const byPredicate = new Map<unknown, string[]>();
for (const [type, rule] of registry.rules) {
  for (const [key, predicate] of rule.conditionalReplacements ?? []) {
    byPredicate.set(predicate, [...(byPredicate.get(predicate) ?? []), `${type}#${key}`]);
  }
}

/** Groups of the SAME property on DIFFERENT types sharing one predicate. */
const crossTypeGroups = [...byPredicate.values()].flatMap((keys) => {
  const byProp = new Map<string, string[]>();
  for (const key of keys) {
    const prop = key.split('#')[1]!;
    byProp.set(prop, [...(byProp.get(prop) ?? []), key]);
  }
  return [...byProp.values()].filter((group) => new Set(group.map((k) => k.split('#')[0])).size > 1);
});

describe('a shared replacement predicate has one removal verdict (go-to-k/cdkd#8635)', () => {
  it('finds the cross-type groups (floor, so an empty population cannot pass)', () => {
    expect(crossTypeGroups.length).toBeGreaterThanOrEqual(3);
    expect(crossTypeGroups).toContainEqual([
      'AWS::DynamoDB::GlobalTable#LocalSecondaryIndexes',
      'AWS::DynamoDB::Table#LocalSecondaryIndexes',
    ]);
  });

  it('every type in a group carries the same MEASURED_REMOVAL_REPLACEMENTS verdict', () => {
    for (const group of crossTypeGroups) {
      const verdicts = group.map((key) => `${key}=${MEASURED_REMOVAL_REPLACEMENTS.has(key)}`);
      expect(new Set(group.map((key) => MEASURED_REMOVAL_REPLACEMENTS.has(key))).size, verdicts.join(' ')).toBe(1);
    }
  });

  it('a property measured replacing on removal has a removal row on every same-service type that classifies it', () => {
    const measuredProps = new Map<string, string[]>();
    for (const key of MEASURED_REMOVAL_REPLACEMENTS.keys()) {
      const [type, path] = key.split('#') as [string, string];
      if (path.includes('.')) continue;
      const service = type.split('::').slice(0, 2).join('::');
      measuredProps.set(`${service}#${path}`, [...(measuredProps.get(`${service}#${path}`) ?? []), type]);
    }
    // Every property a rule classifies, whatever the classification: hand
    // replacement, updateable, conditional (own or shared predicate), or a
    // spec-replacement path. Missing the row on any of them is the #8635 shape.
    const classified: string[] = [];
    for (const [type, rule] of registry.rules) {
      for (const prop of [
        ...rule.replacementProperties,
        ...(rule.updateableProperties ?? []),
        ...(rule.conditionalReplacements?.keys() ?? []),
      ]) {
        classified.push(`${type}#${prop}`);
      }
    }
    for (const [type, paths] of SPEC_REPLACEMENT_PATHS) {
      for (const path of paths) classified.push(`${type}#${path[0]}`);
    }
    const offenders = new Set<string>();
    let compared = 0;
    for (const key of classified) {
      const [type, prop] = key.split('#') as [string, string];
      const service = type.split('::').slice(0, 2).join('::');
      const measuredOn = measuredProps.get(`${service}#${prop}`)?.filter((t) => t !== type);
      if (measuredOn === undefined || measuredOn.length === 0) continue;
      compared++;
      if (!MEASURED_REMOVAL_REPLACEMENTS.has(key)) {
        offenders.add(`${key} (measured to replace on ${measuredOn.join(', ')})`);
      }
    }
    // Floor: the DynamoDB pair is compared in both directions.
    expect(compared).toBeGreaterThanOrEqual(2);
    expect([...offenders]).toEqual([]);
  });
});
