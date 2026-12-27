/**
 * go-to-k/cdkd#9519: a deploy that failed partway records dependencies of two templates; a destroy
 * must still find an order, and an ordinary destroy's order must not move.
 */
import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { acyclicDeleteEdges } from '../../../src/analyzer/recorded-dependency-cycles.js';
import { buildDeleteGraph } from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import type { StackState } from '../../../src/types/state.js';

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
beforeEach(() => logger.warn.mockClear());

type Deps = Record<string, string[]>;
const stateOf = (deps: Deps, properties: Record<string, Record<string, unknown>> = {}): StackState =>
  ({
    resources: Object.fromEntries(
      Object.entries(deps).map(([id, dependencies]) => [
        id,
        {
          physicalId: `physical-${id}`,
          resourceType: 'AWS::SSM::Parameter',
          properties: properties[id] ?? {},
          attributes: {},
          dependencies,
        },
      ])
    ),
  }) as unknown as StackState;

const deleteOrder = (state: StackState): string[] =>
  [...buildDeleteGraph(state, logger as never).executionLevels].reverse().flat();

describe('a destroy over recorded dependencies that form a cycle', () => {
  it('deletes both resources of a reversed dependency and names the one left out', () => {
    expect(deleteOrder(stateOf({ A: ['B'], B: ['A'] })).sort()).toEqual(['A', 'B']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toMatch(/form a cycle.*(A on B|B on A)/);
  });

  it.each([
    ['A', 'B'],
    ['B', 'A'],
  ])('%s, whose properties hold the id of %s, is deleted first', (user, used) => {
    const state = stateOf({ A: ['B'], B: ['A'] }, { [user]: { Arns: [`x/physical-${used}`] } });
    expect(deleteOrder(state)).toEqual([user, used]);
  });

  it.each(['Param first', 'Policy first'])(
    'a custom resource is deleted before the policy its Delete handler needs (%s)',
    (first) => {
      const deps: Deps = {
        Role: [],
        Handler: ['Role'],
        ...(first === 'Param first' && { Param: ['Cr'] }),
        // Neither changed in the failed deploy, so both keep the old dependency on Param.
        Policy: ['Param', 'Role'],
        Cr: ['Param', 'Policy', 'Handler'],
        ...(first === 'Policy first' && { Param: ['Cr'] }),
      };
      const state = stateOf(deps);
      const type = (id: string, resourceType: string): void => {
        state.resources[id]!.resourceType = resourceType;
      };
      type('Role', 'AWS::IAM::Role');
      type('Handler', 'AWS::Lambda::Function');
      type('Policy', 'AWS::IAM::Policy');
      type('Cr', 'Custom::AWS');
      const order = deleteOrder(state);
      expect([...order].sort()).toEqual(Object.keys(deps).sort());
      expect(order.indexOf('Cr')).toBeLessThan(order.indexOf('Policy'));
      expect(order.indexOf('Cr')).toBeLessThan(order.indexOf('Handler'));
    }
  );

  it('a custom resource is deleted before its handler, whatever ids the other properties hold', () => {
    const state = stateOf(
      { Handler: ['Marker', 'Role'], Marker: ['Cr'], Cr: ['Handler'], Role: ['Marker'] },
      {
        Handler: { Environment: { Variables: { MARKER: 'physical-Marker' } } },
        Marker: { Value: 'physical-Cr' },
        Cr: { ServiceToken: 'arn:aws:lambda:us-east-1:111111111111:function:physical-Handler' },
      }
    );
    state.resources['Handler']!.resourceType = 'AWS::Lambda::Function';
    state.resources['Role']!.resourceType = 'AWS::IAM::Role';
    state.resources['Cr']!.resourceType = 'Custom::Seed';
    const order = deleteOrder(state);
    expect([...order].sort()).toEqual(['Cr', 'Handler', 'Marker', 'Role']);
    expect(order.indexOf('Cr')).toBeLessThan(order.indexOf('Handler'));
    expect(order.indexOf('Handler')).toBeLessThan(order.indexOf('Role'));
  });

  it('a custom resource is deleted before its handler, although another one depends on it', () => {
    const state = stateOf({ H: ['Cr1'], H1: [], Cr1: ['H1', 'Cr2'], Cr2: ['H'] });
    for (const id of ['H', 'H1']) state.resources[id]!.resourceType = 'AWS::Lambda::Function';
    for (const id of ['Cr1', 'Cr2']) state.resources[id]!.resourceType = 'Custom::Seed';
    const order = deleteOrder(state);
    expect([...order].sort()).toEqual(['Cr1', 'Cr2', 'H', 'H1']);
    expect(order.indexOf('Cr2')).toBeLessThan(order.indexOf('H'));
    expect(order.indexOf('Cr1')).toBeLessThan(order.indexOf('H1'));
  });

  it.each([
    ['AWS::Lambda::Function', false],
    ['AWS::Lambda::Function', true],
    ['AWS::SNS::Topic', false],
    ['AWS::SNS::Topic', true],
  ])('a custom resource is deleted before the %s its service token names (reversed: %s)', (type, reversed) => {
    const entries: Array<[string, string[]]> = [
      ['Seed', ['Target']],
      ['Target', ['App']],
      ['App', ['Seed']],
    ];
    const state = stateOf(Object.fromEntries(reversed ? entries.reverse() : entries), {
      Seed: { ServiceToken: 'arn:aws:x:us-east-1:111111111111:physical-Target' },
      Target: { Description: 'physical-App' },
      App: { Environment: { Variables: { SEED: 'physical-Seed' } } },
    });
    state.resources['Target']!.resourceType = type;
    state.resources['App']!.resourceType = 'AWS::Lambda::Function';
    state.resources['Seed']!.resourceType = 'Custom::Seed';
    const order = deleteOrder(state);
    expect(order.indexOf('Seed')).toBeLessThan(order.indexOf('Target'));
  });

  it.each([
    ['physical-Filler', false],
    ['physical-Filler', true],
    ['physical-Filler-handler', false],
    ['physical-Filler-handler', true],
  ])(
    'a function outside the stack named %s does not hold back the custom resource of that id (reversed: %s)',
    (handler, reversed) => {
      const deps: Deps = reversed
        ? { Bucket: ['Filler'], Filler: ['Bucket'] }
        : { Filler: ['Bucket'], Bucket: ['Filler'] };
      const state = stateOf(deps, {
        Bucket: { ServiceToken: `arn:aws:lambda:us-east-1:111111111111:function:${handler}` },
        Filler: { BucketName: 'physical-Bucket' },
      });
      for (const id of ['Filler', 'Bucket']) state.resources[id]!.resourceType = 'Custom::Seed';
      expect(deleteOrder(state)).toEqual(['Filler', 'Bucket']);
    }
  );

  it('a handler is deleted before its role, although the role names what waited for the handler', () => {
    const state = stateOf(
      { Role: ['Marker'], Marker: ['Handler'], Handler: ['Role'], Cr: ['Handler'] },
      { Role: { Description: 'physical-Marker' }, Marker: { Value: 'physical-Handler' } }
    );
    state.resources['Role']!.resourceType = 'AWS::IAM::Role';
    state.resources['Handler']!.resourceType = 'AWS::Lambda::Function';
    state.resources['Cr']!.resourceType = 'Custom::Seed';
    const order = deleteOrder(state);
    expect(order.indexOf('Cr')).toBeLessThan(order.indexOf('Handler'));
    expect(order.indexOf('Handler')).toBeLessThan(order.indexOf('Role'));
  });

  it.each([
    ['Outer', 'Inner'],
    ['Inner', 'Outer'],
  ])('of two handlers, %s, which names %s, is deleted first', (user, used) => {
    const state = stateOf(
      { Cr: ['Outer', 'Inner'], Outer: ['Inner'], Inner: ['Outer'] },
      { [user]: { Environment: { Variables: { NEXT: `physical-${used}` } } } }
    );
    for (const id of ['Outer', 'Inner']) state.resources[id]!.resourceType = 'AWS::Lambda::Function';
    state.resources['Cr']!.resourceType = 'Custom::Seed';
    expect(deleteOrder(state)).toEqual(['Cr', user, used]);
  });

  it('keeps the order of resources outside the cycle', () => {
    const order = deleteOrder(stateOf({ Base: [], A: ['B', 'Base'], B: ['A'], Top: ['A', 'B'] }));
    expect(order[0]).toBe('Top');
    expect(order.indexOf('Base')).toBeGreaterThan(order.indexOf('A'));
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

it('for any mix of two acyclic templates: every resource is ordered, by every edge kept', () => {
  const ids = ['R0', 'R1', 'R2', 'R3', 'R4', 'R5'];
  const template = fc
    .tuple(
      fc.shuffledSubarray(ids, { minLength: ids.length }),
      fc.array(fc.boolean(), { minLength: 15, maxLength: 15 })
    )
    .map(([order, bits]): Deps => {
      let bit = 0;
      return Object.fromEntries(
        order.map((id, i) => [id, order.slice(0, i).filter(() => bits[bit++])])
      );
    });
  const seen = { cyclic: 0, plain: 0 };
  fc.assert(
    fc.property(template, template, fc.subarray(ids), (old, next, updated) => {
      const deps = Object.fromEntries(
        ids.map((id) => [id, updated.includes(id) ? next[id]! : old[id]!])
      );
      const state = stateOf(deps);
      const dropped = acyclicDeleteEdges(state.resources).leftOut;
      seen[dropped.length > 0 ? 'cyclic' : 'plain']++;
      const order = deleteOrder(state);
      expect([...order].sort()).toEqual(ids);
      for (const id of ids) {
        for (const on of deps[id]!) {
          if (dropped.some((edge) => edge.id === id && edge.on === on)) continue;
          expect(order.indexOf(id)).toBeLessThan(order.indexOf(on));
        }
      }
      for (const { id, on } of dropped) {
        const rest = Object.fromEntries(
          ids.map((r) => [
            r,
            deps[r]!.filter((d) => (r === id && d === on) || !dropped.some((e) => e.id === r && e.on === d)),
          ])
        );
        expect(acyclicDeleteEdges(stateOf(rest).resources).leftOut).not.toEqual([]);
      }
    }),
    { numRuns: 500 }
  );
  expect(seen.cyclic).toBeGreaterThan(50);
  expect(seen.plain).toBeGreaterThan(50);
});
