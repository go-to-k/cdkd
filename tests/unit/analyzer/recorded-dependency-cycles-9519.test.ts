/**
 * go-to-k/cdkd#9519: a deploy that failed partway records dependencies of two templates; a destroy
 * must still find an order, and an ordinary destroy's order must not move.
 */
import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { cycleClosingDependencies } from '../../../src/analyzer/recorded-dependency-cycles.js';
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
    expect(logger.warn.mock.calls[0]![0]).toContain('as depending on each other');
  });

  it.each([
    ['A', 'B'],
    ['B', 'A'],
  ])('%s, whose properties hold the id of %s, is deleted first', (user, used) => {
    const state = stateOf({ A: ['B'], B: ['A'] }, { [user]: { Arns: [`x/physical-${used}`] } });
    expect(deleteOrder(state)).toEqual([user, used]);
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
      const dropped = cycleClosingDependencies(state.resources);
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
        expect(cycleClosingDependencies(stateOf(rest).resources)).not.toEqual([]);
      }
    }),
    { numRuns: 500 }
  );
  expect(seen.cyclic).toBeGreaterThan(50);
  expect(seen.plain).toBeGreaterThan(50);
});
