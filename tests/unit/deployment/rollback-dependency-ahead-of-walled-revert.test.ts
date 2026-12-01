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

  it('keeps the walled order when the dependency reaches an op it would pass', () => {
    // The policy reads the layer: it cannot go ahead of the layer's reversal.
    const { completed, state } = lambdaStack();
    completed[0] = op('Policy', 'AWS::IAM::Policy', ['Role', 'Queue', 'Layer']);
    state['Policy'] = rec('Policy', 'AWS::IAM::Policy', { v: 'new' }, ['Role', 'Topic', 'Layer']);
    const order = planRollback(completed, state).map((i) => i.op.logicalId);
    expect(order.indexOf('Layer')).toBeLessThan(order.indexOf('Policy'));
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

// The class: with replacement ops mixed in, an in-place revert runs after every
// in-place revert it reaches, unless a non-in-place op stands between them in
// the reach graph (the op reaches it, and it reaches the dependency), which no
// order can satisfy without breaking a wall. Non-in-place pairs keep their
// input order (the #7377 walls).
describe('generated: dependencies first unless a replacement stands between (#7535)', () => {
  function prng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  for (let seed = 1; seed <= 300; seed++) {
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
      // Forward completion follows the DAG; the replay starts from its reverse.
      const ops = ids
        .filter((id) => kind.get(id) !== 'none')
        .map((id) => op(id, QUEUE, deps.get(id)!, kind.get(id) === 'replace'));
      const input = [...ops].reverse();
      // The whole step-1 pipeline, as both rollback entry points run it.
      const out = planRollback(ops, resources).map((i) => i.op.logicalId);
      expect([...out].sort()).toEqual(ops.map((o) => o.logicalId).sort());

      const reach = opReach(input, resources);
      const closure = (id: string): Set<string> => {
        const seen = new Set<string>();
        const stack = [...reach(id)];
        while (stack.length > 0) {
          const next = stack.pop()!;
          if (seen.has(next)) continue;
          seen.add(next);
          stack.push(...reach(next));
        }
        return seen;
      };
      const inIds = input.map((o) => o.logicalId);
      const before = (list: string[], a: string, b: string) => list.indexOf(a) < list.indexOf(b);
      for (const a of inIds) {
        for (const b of reach(a)) {
          if (kind.get(a) === 'inplace' && kind.get(b) === 'inplace') {
            const walled = [...closure(a)].some(
              (r) => kind.get(r) === 'replace' && closure(r).has(b)
            );
            if (!walled) {
              expect(before(out, b, a), `${b} before ${a} in ${out.join(',')}`).toBe(true);
            }
          } else {
            expect(before(out, a, b), `${a} vs ${b} in ${out.join(',')}`).toBe(before(inIds, a, b));
          }
        }
      }
    });
  }
});
