/**
 * AWS fills an empty list into list elements that leave the member out. Compared with a template,
 * that is no difference, on any type; every other undeclared member stays one.
 */
import { describe, expect, it } from 'vite-plus/test';

import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../../../src/deployment/unsettled-convergence.js';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Wraps an element in every container shape up to two levels below the property. */
const CONTAINERS: Record<string, (element: Json) => Json> = {
  list: (e) => [e],
  'second element': (e) => [{ Id: 'a' }, e],
  'list in a list element': (e) => [{ Id: 'a', Inner: [e] }],
  'object in a list element': (e) => [{ Id: 'a', Inner: e }],
  'list in an object': (e) => ({ Inner: [e] }),
};

const drifts = (declared: Json, live: Json, snapshot = false): number =>
  calculateResourceDrift(
    { Prop: declared },
    { Prop: live },
    {
      resourceType: 'AWS::Test::Type',
      declaredProperties: { Prop: declared },
      unionWalkObjects: snapshot,
    }
  ).length;

describe.each(Object.entries(CONTAINERS))('an undeclared member of an element: %s', (_name, wrap) => {
  const declared = wrap({ Name: 'n' });
  const live = (member: Json): Json => wrap({ Name: 'n', Extra: member });

  it('an empty list AWS filled in is no difference, either way round', () => {
    expect(drifts(declared, live([]))).toBe(0);
    expect(drifts(live([]), declared)).toBe(0);
  });

  it.each([[['x']], [[{}]], [{}], [{ On: true }], ['x'], [''], [0], [false]] as Json[][])(
    '%j stays a difference',
    (member) => {
      expect(drifts(declared, live(member!))).toBe(1);
    }
  );

  it('a declared list AWS holds empty stays a difference', () => {
    expect(drifts(live(['x']), live([]))).toBe(1);
  });

  it('a snapshot is compared exactly', () => {
    expect(drifts(declared, live([]), true)).toBe(1);
  });
});

describe('an unordered list, sorted before it is compared', () => {
  const unordered = (declared: Json, live: Json, snapshot = false): number =>
    calculateResourceDrift(
      { Prop: declared },
      { Prop: live },
      { unorderedPaths: ['Prop'], unionWalkObjects: snapshot }
    ).length;
  const declared: Json = [{ N: 'b' }, { N: 'a', X: ['x'] }];

  it('pairs an element AWS filled with the declared one', () => {
    expect(unordered(declared, [{ N: 'a', X: ['x'] }, { A: [], N: 'b' }])).toBe(0);
    expect(unordered(declared, [{ N: 'a', X: ['y'] }, { A: [], N: 'b' }])).toBe(1);
  });

  it('keeps a snapshot exact, in any order', () => {
    const filled: Json = [{ N: 'b' }, { A: [], N: 'b' }];
    expect(unordered(filled, [...(filled as Json[])].reverse(), true)).toBe(0);
    expect(unordered(filled, [{ N: 'b' }, { N: 'b' }], true)).toBe(1);
  });
});

it('a number AWS spells as text still matches beside a filled list', () => {
  const compare = (live: Json): number =>
    calculateResourceDrift(
      { Prop: [{ Count: 2 }] },
      { Prop: live },
      { sentScalarTypes: { Prop: { '[]': { Count: 'i' } } } }
    ).length;
  expect(compare([{ Count: '2' }])).toBe(0);
  expect(compare([{ Count: '2', Extra: [] }])).toBe(0);
  expect(compare([{ Count: '3', Extra: [] }])).toBe(1);
});

it('an empty list element is not dropped', () => {
  expect(drifts([['x']], [['x'], []])).toBe(1);
});

describe('the name an update leaves unsettled', () => {
  const unheld = async (live: Json): Promise<boolean> => {
    const type = 'AWS::EMRServerless::Application';
    const desired = {
      RuntimeConfiguration: [
        { Classification: 'spark-defaults', Properties: { 'spark.executor.cores': '2' } },
      ],
    };
    const cmp = await sentValueComparator(new CloudControlProvider(), type, 'id');
    return sentValueUnheld(cmp, 'RuntimeConfiguration', desired, sentDesiredOf(cmp, desired), {
      RuntimeConfiguration: live,
    });
  };
  const held = (cores: string, extra: { [key: string]: Json } = {}): Json => [
    { Classification: 'spark-defaults', Properties: { 'spark.executor.cores': cores }, ...extra },
  ];

  it('settles once AWS holds the sent list with an empty Configurations', async () => {
    expect(await unheld(held('2', { Configurations: [] }))).toBe(false);
  });

  it('stays unsettled while AWS holds another value or a leftover member', async () => {
    expect(await unheld(held('4', { Configurations: [] }))).toBe(true);
    expect(await unheld(held('2', { Configurations: [{ Classification: 'x' }] }))).toBe(true);
  });
});
