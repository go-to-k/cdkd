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
import { planRollback, replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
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

/**
 * go-to-k/cdkd#7556: the replay order of a step-1 list (reverse completion
 * order, what `orderInPlaceRevertsAfterDependencies` received before the one
 * replay order replaced it).
 */
const stepOrder = (
  stepOne: CompletedOperation[],
  s: Record<string, ResourceState>,
  orphans = new Set<string>()
): string[] => planRollback([...stepOne].reverse(), s, orphans).map((item) => item.op.logicalId);
const stepParts = (stepOne: CompletedOperation[], s: Record<string, ResourceState>): string[] =>
  replaySteps([...stepOne].reverse(), s).map((step) => `${step.op.logicalId}:${step.part}`);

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

  it('orders through a replaced op: its old copy after what it reads, its new copy deleted last (#7556)', () => {
    // The function was REPLACED: its old copy is re-created after the policy
    // it reads and before the mapping naming it; the mapping moves off the
    // new copy before that copy is deleted. Before #7556 the walk stopped at
    // the function and the mapping reverted before the policy.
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
    expect(stepParts(reversed, s)).toEqual(['Policy:all', 'Fn:recreate', 'Esm:all', 'Fn:delete-new']);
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
    expect(stepOrder(reversed, s)).toEqual(['Policy', 'Esm', 'Other']);
  });

  it('re-creates a replaced op reading the moved one after it', () => {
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
    expect(stepOrder(reversed, s)).toEqual(['Policy', 'Esm', 'Other']);
  });

  it('re-creates a delete-first reversal after what it reaches through an unchanged record', () => {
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
    // D is re-created on X's OLD configuration, X after Y.
    expect(stepOrder(reversed, s)).toEqual(['Y', 'X', 'D']);
  });

  it('a delete-first reversal goes after its dependency and before an op reading it through an unchanged record (#7556 F4)', () => {
    // D (delete-first) waits for Z; W reads D through the unchanged V. Before
    // #7556 D kept its slot, re-created on Z's NEW configuration.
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
    expect(stepOrder(reversed, s)).toEqual(['Z', 'D', 'W']);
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
    expect(stepOrder(reversed, s)).toEqual(['Esm', 'Inline', 'Policy']);
  });

  it('leaves an op an --orphan flag skips where it is', () => {
    const reversed = [esmOp(), policyOp()];
    expect(stepOrder(reversed, state(), new Set(['Esm']))).toEqual(['Esm', 'Policy']);
  });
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

      const out = planRollback(ops, resources).map((item) => item.op.logicalId);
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
