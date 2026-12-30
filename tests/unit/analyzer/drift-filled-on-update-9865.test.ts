import { describe, expect, it } from 'vite-plus/test';
import { ANY_VALUE, FILLED_ON_READ } from '../../../src/analyzer/drift-aws-spellings.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

type Bag = Record<string, unknown>;

/** Rows on an object, not on a list element, so no element has to be paired. */
const objectRows = Object.entries(FILLED_ON_READ).flatMap(([type, rows]) =>
  rows
    .filter(({ path }) => !path.includes('*'))
    .flatMap(({ path, members }) =>
      Object.entries(members).map(([member, value]) => ({ type, path, member, value }))
    )
);

const at = (path: readonly string[], leaf: Bag): Bag =>
  path.reduceRight<Bag>((inner, key) => ({ [key]: inner }), leaf);

const paths = (type: string, baseline: Bag, aws: Bag): string[] =>
  calculateResourceDrift(baseline, aws, {
    resourceType: type,
    unionWalkObjects: true,
    declaredProperties: baseline,
  }).map(({ path }) => path);

it('covers the capacity provider of ECS Managed Instances', () => {
  expect(objectRows.map(({ type, path, member }) => `${type} ${[...path, member].join('.')}`)).toContain(
    'AWS::ECS::CapacityProvider ManagedInstancesProvider.PropagateTags'
  );
  // A row that takes any value would hide every outside change of the member.
  expect(objectRows.filter(({ value }) => value === ANY_VALUE)).toEqual([]);
});

describe.each(objectRows)('$type $member', ({ type, path, member, value }) => {
  const name = [...path, member].join('.');
  const other = [...path, 'Other'].join('.');

  it('is no drift when AWS filled it in after the baseline', () => {
    expect(paths(type, at(path, { Other: 1 }), at(path, { Other: 1, [member]: value }))).toEqual([]);
  });

  it('is not listed beside a change made outside cdkd', () => {
    expect(paths(type, at(path, { Other: 1 }), at(path, { Other: 2, [member]: value }))).toEqual([other]);
  });

  it('settles once `--accept` records the outside change without it', () => {
    const accepted = at(path, { Other: 2 });
    expect(paths(type, accepted, at(path, { Other: 2, [member]: value }))).toEqual([]);
    expect(paths(type, accepted, at(path, { Other: 2, [member]: 'set outside' }))).toEqual([name]);
  });

  it('is drift at another value', () => {
    expect(
      paths(type, at(path, { Other: 1 }), at(path, { Other: 1, [member]: 'set outside' }))
    ).toEqual([name]);
  });

  it('is drift when the baseline holds another value, or AWS dropped it', () => {
    const baseline = at(path, { Other: 1, [member]: 'recorded' });
    expect(paths(type, baseline, at(path, { Other: 1, [member]: value }))).toEqual([name]);
    expect(
      paths(type, at(path, { Other: 1, [member]: value }), at(path, { Other: 1 }))
    ).toEqual([name]);
  });
});
