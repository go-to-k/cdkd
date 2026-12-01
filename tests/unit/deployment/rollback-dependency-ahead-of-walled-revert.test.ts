/**
 * go-to-k/cdkd#7535: a recurrence of #7377. A function's revert is walled off
 * from its role policy's revert by the reversal of a layer it names (the
 * function must leave the new layer version before the reversal deletes it),
 * so #7377's forward move never ran and the policy reverted last. The
 * function's event invoke config was then restored to its SQS destination
 * against the NEW policy, which only allowed SNS, and AWS refused it. The
 * policy's revert now goes ahead instead, as CloudFormation's
 * `UPDATE_ROLLBACK` reverts it first.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  orderInPlaceRevertsAfterDependencies,
  planRollback,
} from '../../../src/deployment/rollback-executor/plan.js';
import { opReach } from '../../../src/deployment/rollback-executor/plan/op-reach.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const QUEUE = 'AWS::SQS::Queue';

function rec(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = []
): ResourceState {
  return { physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' };
}

function op(
  logicalId: string,
  resourceType: string,
  deps: string[],
  replaced = false
): CompletedOperation {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType,
    provisionedBy: 'sdk',
    physicalId: replaced ? `${logicalId}-new` : logicalId,
    previousState: rec(logicalId, resourceType, { v: 'old' }, deps),
    properties: { v: 'new' },
    oldResourceRetained: false,
  };
}

// The measured deploy (hunt r020110442): the policy and the layer's
// replacement completed first, then the function, then its URL, event invoke
// config and alias.
const lambdaStack = () => {
  const policy = op('Policy', 'AWS::IAM::Policy', ['Role', 'Queue']);
  const layer = op('Layer', 'AWS::Lambda::LayerVersion', [], true);
  const fn = op('Fn', 'AWS::Lambda::Function', ['Role', 'Policy', 'Layer']);
  const url = op('Url', 'AWS::Lambda::Url', ['Fn']);
  const eic = op('Eic', 'AWS::Lambda::EventInvokeConfig', ['Fn', 'Queue']);
  const alias = op('Alias', 'AWS::Lambda::Alias', ['Fn']);
  const state: Record<string, ResourceState> = {
    Role: rec('role', 'AWS::IAM::Role', {}),
    Queue: rec('queue', QUEUE, {}),
    Topic: rec('topic', 'AWS::SNS::Topic', {}),
    Policy: rec('Policy', 'AWS::IAM::Policy', { v: 'new' }, ['Role', 'Topic']),
    Layer: rec('Layer-new', 'AWS::Lambda::LayerVersion', { v: 'new' }),
    Fn: rec('Fn', 'AWS::Lambda::Function', { v: 'new' }, ['Role', 'Policy', 'Layer']),
    Url: rec('Url', 'AWS::Lambda::Url', { v: 'new' }, ['Fn']),
    Eic: rec('Eic', 'AWS::Lambda::EventInvokeConfig', { v: 'new' }, ['Fn', 'Topic']),
    Alias: rec('Alias', 'AWS::Lambda::Alias', { v: 'new' }, ['Fn']),
  };
  return { completed: [policy, layer, fn, url, eic, alias], state };
};

describe('a dependency walled off from its dependent reverts ahead of it (#7535)', () => {
  let calls: string[];
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    calls = [];
    let policyReverted = false;
    const provider = {
      create: vi.fn(async (logicalId: string) => {
        calls.push(`create ${logicalId}`);
        return { physicalId: logicalId, attributes: {} };
      }),
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`update ${logicalId}`);
        if (logicalId === 'Policy') policyReverted = true;
        // AWS refuses an SQS destination the function role cannot send to.
        if (logicalId === 'Eic' && !policyReverted) {
          throw new Error(
            'InvalidParameterValueException: The function execution role does not have permissions to call SendMessage on SQS'
          );
        }
        return { physicalId, wasReplaced: false, attributes: {} };
      }),
      delete: vi.fn(async (logicalId: string) => {
        calls.push(`delete ${logicalId}`);
      }),
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getProvider: () => provider,
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  it('the replay restores the event invoke config after the role policy', async () => {
    const { completed, state } = lambdaStack();
    const result = await replayRollback(completed, state, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls.indexOf('update Policy')).toBeLessThan(calls.indexOf('update Eic'));
    expect(calls.indexOf('update Fn')).toBeLessThan(calls.indexOf('delete Layer'));
  });

  it('reverts the role policy before the function and its event invoke config', () => {
    const { completed, state } = lambdaStack();
    const order = planRollback(completed, state).map((i) => i.op.logicalId);
    const at = (id: string) => order.indexOf(id);
    expect(at('Policy')).toBeLessThan(at('Fn'));
    expect(at('Policy')).toBeLessThan(at('Eic'));
    expect(at('Fn')).toBeLessThan(at('Eic'));
    // The function still leaves the new layer before the reversal deletes it.
    expect(at('Fn')).toBeLessThan(at('Layer'));
  });

  it('reverts the shared role policy first when a sibling function using it is replaced too', () => {
    // Review of #7535: Fn2 shares the role's default policy and was replaced, so
    // its reversal is a wall on both sides: Fn cannot go after the layer, and
    // the policy cannot pass Fn2 on its own. A valid order still exists.
    const { completed, state } = lambdaStack();
    const fn2 = op('Fn2', 'AWS::Lambda::Function', ['Role', 'Policy'], true);
    state['Fn2'] = rec('Fn2-new', 'AWS::Lambda::Function', { v: 'new' }, ['Role', 'Policy']);
    for (const forward of [
      [completed[0]!, fn2, completed[1]!, ...completed.slice(2)],
      [completed[0]!, completed[1]!, fn2, ...completed.slice(2)],
    ]) {
      const order = planRollback(forward, state).map((i) => i.op.logicalId);
      const at = (id: string) => order.indexOf(id);
      expect(at('Policy'), order.join(',')).toBeLessThan(at('Fn'));
      expect(at('Fn2'), order.join(',')).toBeLessThan(at('Policy'));
      expect(at('Fn'), order.join(',')).toBeLessThan(at('Eic'));
      expect(at('Fn'), order.join(',')).toBeLessThan(at('Layer'));
    }
  });

  it('never moves a dependency ahead of a replacement that reads it', () => {
    // R is replaced and reads D: their order stays as it came.
    const d = op('D', QUEUE, []);
    const r = op('R', QUEUE, ['D'], true);
    const x = op('X', QUEUE, ['R', 'D']);
    const state: Record<string, ResourceState> = {
      D: rec('D', QUEUE, { v: 'new' }),
      R: rec('R-new', QUEUE, { v: 'new' }, ['D']),
      X: rec('X', QUEUE, { v: 'new' }, ['R', 'D']),
    };
    const input = [x, r, d];
    expect(orderInPlaceRevertsAfterDependencies(input, state).map((o) => o.logicalId)).toEqual([
      'X',
      'R',
      'D',
    ]);
  });

  it('never moves a standalone inline policy ahead', () => {
    const { completed, state } = lambdaStack();
    completed[0] = op('Policy', 'AWS::IAM::RolePolicy', ['Role', 'Queue']);
    state['Policy'] = rec('Policy', 'AWS::IAM::RolePolicy', { v: 'new' }, ['Role', 'Topic']);
    const order = planRollback(completed, state).map((i) => i.op.logicalId);
    expect(order[order.length - 1]).toBe('Policy');
  });
});

// The class: over random graphs of unchanged, in-place and replaced records,
// in any input order, the order holds every HARD pair (one op reaches the other
// and they are not two in-place reverts: kept from the input) and every SOFT
// pair (an in-place revert after the in-place reverts it reaches) that can
// hold beside them: a soft pair left broken must be impossible, i.e. the hard
// pairs plus the soft pairs the order keeps already put its op first.
describe('generated: every satisfiable dependency pair holds (#7535)', () => {
  function prng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  // Seed 414 of the first version's generator is the review's counterexample.
  const seeds = [414, ...Array.from({ length: 2000 }, (_, i) => i + 1)];
  for (const seed of seeds) {
    it(`seed ${seed}`, () => {
      const rand = prng(seed + 7535);
      const n = 3 + Math.floor(rand() * 9);
      const ids = Array.from({ length: n }, (_, i) => `R${i}`);
      const deps = new Map<string, string[]>(
        ids.map((id, i) => [id, ids.slice(0, i).filter(() => rand() < 0.35)])
      );
      const kind = new Map<string, 'none' | 'inplace' | 'replace'>(
        ids.map((id) => {
          const r = rand();
          return [id, r < 0.3 ? 'none' : r < 0.75 ? 'inplace' : 'replace'];
        })
      );
      const resources: Record<string, ResourceState> = {};
      for (const id of ids) {
        const live = kind.get(id) === 'replace' ? `${id}-new` : id;
        resources[id] = rec(live, QUEUE, { v: 'new' }, deps.get(id)!);
      }
      // Forward completion follows the DAG; the replay starts from its reverse,
      // or from any order an earlier reorder left.
      const ops = ids
        .filter((id) => kind.get(id) !== 'none')
        .map((id) => op(id, QUEUE, deps.get(id)!, kind.get(id) === 'replace'));
      const input = [...ops].reverse();
      if (seed % 3 === 0 && seed !== 414) {
        for (let i = input.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [input[i], input[j]] = [input[j]!, input[i]!];
        }
      }
      const out = orderInPlaceRevertsAfterDependencies(input, resources).map((o) => o.logicalId);
      expect([...out].sort()).toEqual(ops.map((o) => o.logicalId).sort());

      const reach = opReach(input, resources);
      const inIds = input.map((o) => o.logicalId);
      const pos = (list: string[], id: string) => list.indexOf(id);
      // first -> second edges the order must respect.
      const edges: Array<[string, string]> = [];
      const soft: Array<[string, string]> = [];
      for (const a of inIds) {
        for (const b of reach(a)) {
          if (kind.get(a) === 'inplace' && kind.get(b) === 'inplace') {
            soft.push([b, a]);
          } else {
            const pair: [string, string] = pos(inIds, a) < pos(inIds, b) ? [a, b] : [b, a];
            expect(pos(out, pair[0]), `hard ${pair.join('<')} in ${out.join(',')}`).toBeLessThan(
              pos(out, pair[1])
            );
            edges.push(pair);
          }
        }
      }
      const kept = soft.filter(([d, x]) => pos(out, d) < pos(out, x));
      const graph = [...edges, ...kept];
      const path = (from: string, to: string): boolean => {
        const seen = new Set([from]);
        const stack = [from];
        while (stack.length > 0) {
          const next = stack.pop()!;
          if (next === to) return true;
          for (const [f, t] of graph) {
            if (f === next && !seen.has(t)) {
              seen.add(t);
              stack.push(t);
            }
          }
        }
        return false;
      };
      for (const [d, x] of soft) {
        if (pos(out, d) < pos(out, x)) continue;
        expect(path(x, d), `soft ${d}<${x} broken but satisfiable in ${out.join(',')}`).toBe(true);
      }
    });
  }
});
