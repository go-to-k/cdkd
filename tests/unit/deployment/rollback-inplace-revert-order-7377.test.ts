/**
 * go-to-k/cdkd#7377: an in-place revert runs after the in-place reverts of what
 * its OLD record depends on, walking through records the segment did not
 * change, as CloudFormation's `UPDATE_ROLLBACK` applies the old template.
 * Reverse completion order alone restored a DynamoDB stream mapping's
 * OnFailure destination before the function role's policy got
 * `sqs:SendMessage` back, and AWS refused it.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  orderDeleteFirstAfterDependencies,
  orderInPlaceRevertsAfterDependencies,
  planRollback,
} from '../../../src/deployment/rollback-executor/plan.js';
import { blocksMove } from '../../../src/deployment/rollback-executor/revision-readers.js';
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

const POLICY = 'AWS::IAM::Policy';
const FUNCTION = 'AWS::Lambda::Function';
const ESM = 'AWS::Lambda::EventSourceMapping';
const QUEUE = 'AWS::SQS::Queue';

function rec(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = []
): ResourceState {
  return { physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' };
}

// The forward deploy: the policy dropped the DLQ statement first, then the
// mapping dropped its OnFailure destination. The function did not change.
const policyOp = (): CompletedOperation => ({
  logicalId: 'Policy',
  changeType: 'UPDATE',
  resourceType: POLICY,
  provisionedBy: 'sdk',
  physicalId: 'policy',
  previousState: rec('policy', POLICY, { Send: 'dlq' }, ['Dlq']),
  properties: {},
  oldResourceRetained: false,
});
const esmOp = (): CompletedOperation => ({
  logicalId: 'Esm',
  changeType: 'UPDATE',
  resourceType: ESM,
  provisionedBy: 'sdk',
  physicalId: 'uuid',
  previousState: rec('uuid', ESM, { OnFailure: 'dlq', FunctionName: 'fn' }, ['Dlq', 'Fn']),
  properties: { FunctionName: 'fn' },
  oldResourceRetained: false,
});
const state = (): Record<string, ResourceState> => ({
  Dlq: rec('dlq', QUEUE, {}),
  Policy: rec('policy', POLICY, {}, ['Dlq']),
  // The function's record is unchanged, and depends on the policy (CDK's
  // DependsOn on the role's default policy).
  Fn: rec('fn', FUNCTION, {}, ['Policy']),
  Esm: rec('uuid', ESM, { FunctionName: 'fn' }, ['Dlq', 'Fn']),
});

describe('an in-place revert runs after the in-place reverts it depends on (#7377)', () => {
  let calls: string[];
  let canSend: boolean;
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    calls = [];
    canSend = false;
    const provider = {
      create: vi.fn(async () => ({ physicalId: 'x', attributes: {} })),
      update: vi.fn(
        async (logicalId: string, physicalId: string, _t: string, props: Record<string, unknown>) => {
          calls.push(`update ${logicalId}`);
          if (logicalId === 'Policy') canSend = props['Send'] === 'dlq';
          // AWS refuses a destination the function role cannot send to.
          if (logicalId === 'Esm' && props['OnFailure'] !== undefined && !canSend) {
            throw new Error('InvalidParameterValueException: The provided execution role does not have permissions to call SendMessage on SQS');
          }
          return { physicalId, wasReplaced: false, attributes: {} };
        }
      ),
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

  it('reverts the policy before the mapping, so the mapping is restored', async () => {
    const s = state();
    const result = await replayRollback([policyOp(), esmOp()], s, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(calls).toEqual(['update Policy', 'update Esm']);
    expect(s['Esm']!.properties).toEqual({ OnFailure: 'dlq', FunctionName: 'fn' });
  });

  it('the plan lists the same order', () => {
    const order = planRollback([policyOp(), esmOp()], state()).map((i) => i.op.logicalId);
    expect(order).toEqual(['Policy', 'Esm']);
  });

  it('does not walk through an op that is not an in-place revert', () => {
    // The function was REPLACED: its reversal deletes the new copy the mapping
    // names, so the mapping must move off it first; the walk stops there.
    const fnReplaced: CompletedOperation = {
      logicalId: 'Fn',
      changeType: 'UPDATE',
      resourceType: FUNCTION,
      provisionedBy: 'sdk',
      physicalId: 'fn2',
      previousState: rec('fn', FUNCTION, {}, ['Policy']),
      properties: {},
      oldResourceRetained: false,
    };
    const s = { ...state(), Fn: rec('fn2', FUNCTION, {}, ['Policy']) };
    const reversed = [esmOp(), fnReplaced, policyOp()];
    expect(orderInPlaceRevertsAfterDependencies(reversed, s).map((o) => o.logicalId)).toEqual([
      'Esm',
      'Fn',
      'Policy',
    ]);
  });

  it('takes along an in-place revert in between that depends on the moved one', () => {
    // Other reads the mapping and sits between it and the policy.
    const other: CompletedOperation = {
      ...policyOp(),
      logicalId: 'Other',
      physicalId: 'other',
      resourceType: QUEUE,
      previousState: rec('other', QUEUE, { v: 'old' }, ['Esm']),
      properties: { v: 'new' },
    };
    const s = { ...state(), Other: rec('other', QUEUE, { v: 'new' }, ['Esm']) };
    const reversed = [esmOp(), other, policyOp()];
    expect(orderInPlaceRevertsAfterDependencies(reversed, s).map((o) => o.logicalId)).toEqual([
      'Policy',
      'Esm',
      'Other',
    ]);
  });

  it('never moves past another kind of op that depends on the moved one', () => {
    // Other was REPLACED and reads the mapping: it is a wall, not carried.
    const other: CompletedOperation = {
      ...policyOp(),
      logicalId: 'Other',
      physicalId: 'other2',
      resourceType: QUEUE,
      previousState: rec('other', QUEUE, { v: 'old' }, ['Esm']),
      properties: { v: 'new' },
    };
    const s = { ...state(), Other: rec('other2', QUEUE, {}, ['Esm']) };
    const reversed = [esmOp(), other, policyOp()];
    // The mapping keeps its slot ahead of Other; the policy, which reads
    // neither, goes ahead of the mapping instead (#7535).
    expect(orderInPlaceRevertsAfterDependencies(reversed, s).map((o) => o.logicalId)).toEqual([
      'Policy',
      'Esm',
      'Other',
    ]);
  });

  it('never moves past a delete-first reversal that depends on it through an unchanged record', () => {
    // Review of #7377: X (in-place policy) depends on Y (in-place queue); an
    // unchanged function U reads X; schedule D is re-created delete-first and
    // reads U. Reverse completion [X, D, Y]: moving X after Y would re-create D
    // on the policy's NEW configuration.
    const x: CompletedOperation = {
      ...policyOp(),
      logicalId: 'X',
      physicalId: 'x',
      previousState: rec('x', POLICY, { Send: 'old' }, ['Y']),
    };
    const y: CompletedOperation = {
      ...policyOp(),
      logicalId: 'Y',
      physicalId: 'y',
      resourceType: QUEUE,
      previousState: rec('y', QUEUE, { v: 'old' }),
      properties: { v: 'new' },
    };
    const d: CompletedOperation = {
      logicalId: 'D',
      changeType: 'UPDATE',
      resourceType: 'AWS::Scheduler::Schedule',
      provisionedBy: 'sdk',
      physicalId: 'd',
      previousState: rec('d', 'AWS::Scheduler::Schedule', { G: 'g1' }, ['U']),
      properties: { G: 'g2' },
      oldResourceRetained: false,
      oldDeletedBeforeCreate: true,
    };
    const s: Record<string, ResourceState> = {
      X: rec('x', POLICY, {}, ['Y']),
      Y: rec('y', QUEUE, { v: 'new' }),
      U: rec('u', FUNCTION, {}, ['X']),
      D: rec('d', 'AWS::Scheduler::Schedule', { G: 'g2' }, ['U']),
    };
    const reversed = [x, d, y];
    // X keeps its slot ahead of D; Y, which reads neither, goes ahead of X
    // instead (#7535), so D is re-created on X's OLD configuration.
    expect(orderInPlaceRevertsAfterDependencies(reversed, s).map((o) => o.logicalId)).toEqual([
      'Y',
      'X',
      'D',
    ]);
    // The same wall holds in #6423's reorder and the shared #7292 limit.
    expect(orderDeleteFirstAfterDependencies(reversed, s)).toEqual(reversed);
    expect(blocksMove([d, y], x, new Set(['Y']), opReach(reversed, s))).toBe(true);
  });

  it("#6423's reorder never moves a delete-first reversal past an op reading it through an unchanged record", () => {
    // D (delete-first) waits for Z; W reads D through the unchanged V. Moved
    // past W, W would be reverted to name the old D before it is re-created.
    const inPlaceOp = (id: string, deps: string[]): CompletedOperation => ({
      ...policyOp(),
      logicalId: id,
      physicalId: id,
      resourceType: QUEUE,
      previousState: rec(id, QUEUE, { v: 'old' }, deps),
      properties: { v: 'new' },
    });
    const d: CompletedOperation = {
      logicalId: 'D',
      changeType: 'UPDATE',
      resourceType: 'AWS::Scheduler::Schedule',
      provisionedBy: 'sdk',
      physicalId: 'd',
      previousState: rec('d', 'AWS::Scheduler::Schedule', { G: 'g1' }, ['Z']),
      properties: { G: 'g2' },
      oldResourceRetained: false,
      oldDeletedBeforeCreate: true,
    };
    const s: Record<string, ResourceState> = {
      Z: rec('Z', QUEUE, { v: 'new' }),
      D: rec('d', 'AWS::Scheduler::Schedule', { G: 'g2' }, ['Z']),
      V: rec('v', FUNCTION, {}, ['D']),
      W: rec('W', QUEUE, { v: 'new' }, ['V']),
    };
    const reversed = [d, inPlaceOp('W', ['V']), inPlaceOp('Z', [])];
    expect(orderDeleteFirstAfterDependencies(reversed, s)).toEqual(reversed);
  });

  it('never moves past a standalone inline policy (#4821)', () => {
    const inline: CompletedOperation = {
      ...policyOp(),
      logicalId: 'Inline',
      physicalId: 'inline',
      resourceType: 'AWS::IAM::RolePolicy',
      previousState: rec('inline', 'AWS::IAM::RolePolicy', { v: 'old' }),
      properties: { v: 'new' },
    };
    const s = { ...state(), Inline: rec('inline', 'AWS::IAM::RolePolicy', {}) };
    const reversed = [esmOp(), inline, policyOp()];
    expect(orderInPlaceRevertsAfterDependencies(reversed, s)).toEqual(reversed);
  });

  it('leaves an op an --orphan flag skips where it is', () => {
    const reversed = [esmOp(), policyOp()];
    expect(
      orderInPlaceRevertsAfterDependencies(reversed, state(), new Set(['Esm'])).map((o) => o.logicalId)
    ).toEqual(['Esm', 'Policy']);
  });
});

// The walls: with replacement ops mixed in, a pair one of which reaches the
// other through unchanged records keeps its order whenever either is not an
// in-place revert, and in-place pairs still settle dependencies-first where no
// wall stands between them.
describe('generated: walls hold with replacement ops mixed in (#7377)', () => {
  function prng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  for (let seed = 1; seed <= 200; seed++) {
    it(`seed ${seed}`, () => {
      const rand = prng(seed + 1000);
      const n = 3 + Math.floor(rand() * 9);
      const ids = Array.from({ length: n }, (_, i) => `R${i}`);
      const deps = new Map<string, string[]>(
        ids.map((id, i) => [id, ids.slice(0, i).filter(() => rand() < 0.35)])
      );
      const kind = new Map<string, 'none' | 'inplace' | 'replace'>(
        ids.map((id) => {
          const r = rand();
          return [id, r < 0.35 ? 'none' : r < 0.75 ? 'inplace' : 'replace'];
        })
      );
      const resources: Record<string, ResourceState> = {};
      for (const id of ids) {
        const live = kind.get(id) === 'replace' ? `${id}-new` : id;
        resources[id] = rec(live, QUEUE, { v: 'new' }, deps.get(id)!);
      }
      const ops: CompletedOperation[] = ids
        .filter((id) => kind.get(id) !== 'none')
        .map((id) => ({
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: QUEUE,
          provisionedBy: 'sdk',
          physicalId: kind.get(id) === 'replace' ? `${id}-new` : id,
          previousState: rec(id, QUEUE, { v: 'old' }, deps.get(id)!),
          properties: { v: 'new' },
          oldResourceRetained: false,
        }));
      // Any input order: an earlier pass may have reordered the list.
      const input = [...ops].reverse();
      if (seed % 2 === 0) {
        for (let i = input.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [input[i], input[j]] = [input[j]!, input[i]!];
        }
      }
      const out = orderInPlaceRevertsAfterDependencies(input, resources).map((o) => o.logicalId);
      expect([...out].sort()).toEqual(ops.map((o) => o.logicalId).sort());

      const reach = opReach(input, resources);
      const before = (list: string[], a: string, b: string) => list.indexOf(a) < list.indexOf(b);
      const inIds = input.map((o) => o.logicalId);
      for (const a of inIds) {
        for (const b of reach(a)) {
          if (kind.get(a) === 'inplace' && kind.get(b) === 'inplace') continue;
          expect(before(out, a, b), `${a} vs ${b} in ${out.join(',')}`).toBe(before(inIds, a, b));
        }
      }
    });
  }
});

// The class: for any dependency graph of in-place reverts and unchanged records,
// every revert runs after the reverts it reaches through unchanged records.
describe('generated: dependencies first over random graphs (#7377)', () => {
  // Deterministic PRNG, so a failure reproduces.
  function prng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  for (let seed = 1; seed <= 200; seed++) {
    it(`seed ${seed}`, () => {
      const rand = prng(seed);
      const n = 3 + Math.floor(rand() * 8);
      const ids = Array.from({ length: n }, (_, i) => `R${i}`);
      // Edges only to lower indexes: a DAG whose forward order is R0..Rn.
      const deps = new Map<string, string[]>(
        ids.map((id, i) => [id, ids.slice(0, i).filter(() => rand() < 0.35)])
      );
      const changed = new Set(ids.filter(() => rand() < 0.6));
      const resources: Record<string, ResourceState> = {};
      for (const id of ids) resources[id] = rec(id, QUEUE, { v: 'new' }, deps.get(id)!);
      // Forward completion follows the DAG; the replay starts from its reverse.
      const ops: CompletedOperation[] = ids
        .filter((id) => changed.has(id))
        .map((id) => ({
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: QUEUE,
          provisionedBy: 'sdk',
          physicalId: id,
          previousState: rec(id, QUEUE, { v: 'old' }, deps.get(id)!),
          properties: { v: 'new' },
          oldResourceRetained: false,
        }));

      const out = orderInPlaceRevertsAfterDependencies([...ops].reverse(), resources).map(
        (o) => o.logicalId
      );
      expect([...out].sort()).toEqual(ops.map((o) => o.logicalId).sort());

      // What each changed id reaches through unchanged ids.
      const reach = (id: string, seen = new Set<string>()): Set<string> => {
        const found = new Set<string>();
        for (const d of deps.get(id)!) {
          if (seen.has(d)) continue;
          seen.add(d);
          if (changed.has(d)) found.add(d);
          else for (const r of reach(d, seen)) found.add(r);
        }
        return found;
      };
      for (const id of out) {
        for (const dep of reach(id)) {
          expect(out.indexOf(dep), `${id} after ${dep} in ${out.join(',')}`).toBeLessThan(
            out.indexOf(id)
          );
        }
      }
    });
  }
});
