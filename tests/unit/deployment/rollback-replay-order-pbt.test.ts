/**
 * go-to-k/cdkd#7556: the fourth recurrence of #6423 / #7377 / #7535. The
 * rollback replay ran an op before an op it needs in five shapes the TLA+
 * model `specs/tla/rollback-order` found (F1-F5). The replay now runs one
 * order derived from one dependency relation over every op kind
 * (`orderReplaySteps`): a write of an old configuration after whatever its
 * old record reaches is restored, a delete of a copy after whatever names it
 * has moved off it.
 *
 * Each shape runs through the real `replayRollback` against a provider double
 * that refuses as AWS does; the generated block at the end ports the model's
 * scenario space and its AWS trait, and checks every plan of it.
 *
 * The generated blocks are fast-check properties over a tape of random
 * numbers (`tapeArb`): the scenario code draws from it as it drew from a
 * seeded PRNG, so a failure shrinks each draw toward 0, i.e. toward the
 * fewest resources and the first choice at every step. A failure reports
 * ONE shrunk counterexample (not every failing run) and prints
 * `{ seed, path, endOnFailure: true }`; paste it into that `fc.assert`'s
 * parameters to replay it. CDKD_PBT_SEED explores another seed and
 * CDKD_PBT_RUNS_FACTOR multiplies the run counts.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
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

function intEnv(name: string, fallback: number, min = Number.MIN_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer of at least ${min}, got ${JSON.stringify(raw)}`);
  }
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 7556);
/** A multiplier on each block's run count (not CDKD_PBT_RUNS, an absolute count elsewhere). */
const RUNS_FACTOR = intEnv('CDKD_PBT_RUNS_FACTOR', 1, 1);
/** Room for fast-check to shrink a counterexample, scaled with the runs. */
const SHRINK_BUDGET_MS = 120_000 * RUNS_FACTOR;

/**
 * Draws in [0, 1), uniform as the PRNG's were. 256 covers every draw either
 * scenario makes (at most about 170); running past the end throws.
 */
const TAPE_LENGTH = 256;
// `noBias`: fast-check otherwise favours the range's ends (measured: 15% of
// draws under 0.001), which would skew every threshold and `pick`.
const tapeArb = fc.array(fc.noBias(fc.integer({ min: 0, max: 2 ** 32 - 1 })), {
  minLength: TAPE_LENGTH,
  maxLength: TAPE_LENGTH,
});
function tape(values: readonly number[]): () => number {
  let i = 0;
  return () => {
    if (i >= values.length) throw new Error(`tape exhausted after ${i} draws: raise TAPE_LENGTH`);
    return values[i++]! / 2 ** 32;
  };
}

const QUEUE = 'AWS::SQS::Queue';
const TOPIC = 'AWS::SNS::Topic';

function rec(
  physicalId: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  resourceType = QUEUE
): ResourceState {
  return { physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' };
}

const inPlace = (id: string, oldDeps: string[]): CompletedOperation => ({
  logicalId: id,
  changeType: 'UPDATE',
  resourceType: QUEUE,
  provisionedBy: 'sdk',
  physicalId: id,
  previousState: rec(id, { v: 'old' }, oldDeps),
  properties: { v: 'new' },
  oldResourceRetained: false,
});
/** A create-first replacement whose old copy the deploy kept (re-adopted). */
const keptOld = (id: string, oldDeps: string[]): CompletedOperation => ({
  logicalId: id,
  changeType: 'UPDATE',
  resourceType: QUEUE,
  provisionedBy: 'sdk',
  physicalId: `${id}-new`,
  previousState: rec(id, { v: 'old' }, oldDeps),
  properties: { v: 'new' },
  oldResourceRetained: true,
});
/** A create-first replacement whose old copy the deploy deleted inline. */
const goneOld = (id: string, oldDeps: string[]): CompletedOperation => ({
  logicalId: id,
  changeType: 'UPDATE',
  resourceType: TOPIC,
  provisionedBy: 'sdk',
  physicalId: `${id}-new`,
  previousState: rec(id, { TopicName: id }, oldDeps, TOPIC),
  properties: { TopicName: `${id}-new` },
  oldResourceRetained: false,
});
/** A delete-first replacement, same physical id. */
const deleteFirst = (id: string, oldDeps: string[]): CompletedOperation => ({
  logicalId: id,
  changeType: 'UPDATE',
  resourceType: QUEUE,
  provisionedBy: 'sdk',
  physicalId: id,
  previousState: rec(id, { v: 'old' }, oldDeps),
  properties: { v: 'new' },
  oldResourceRetained: false,
  oldDeletedBeforeCreate: true,
});
const created = (id: string): CompletedOperation => ({
  logicalId: id,
  changeType: 'CREATE',
  resourceType: QUEUE,
  provisionedBy: 'sdk',
  physicalId: id,
});

/**
 * A provider double that records every call and refuses as `refuse` says
 * (a thrown error, as AWS's refusal reaches the replay).
 */
function harness(refuse: (call: string) => string | undefined) {
  const calls: string[] = [];
  const run = (call: string): void => {
    const reason = refuse(call);
    calls.push(call);
    if (reason !== undefined) throw new Error(reason);
  };
  const provider = {
    create: vi.fn(async (logicalId: string, _t: string, props: Record<string, unknown>) => {
      run(`create ${logicalId}`);
      return { physicalId: String(props['TopicName'] ?? logicalId), attributes: {} };
    }),
    update: vi.fn(async (logicalId: string, physicalId: string) => {
      run(`update ${logicalId}`);
      return { physicalId, wasReplaced: false, attributes: {} };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      run(`delete ${logicalId} ${physicalId}`);
    }),
  };
  const warns: string[] = [];
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: string) => warns.push(m)),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const did = (call: string): boolean => calls.includes(call);
  return { ctx, calls, warns, did };
}

describe('the five shapes the rollback-order model found (#7556)', () => {
  it('F1: a delete-first reversal whose new copy names a kept create-first one runs before the re-adopt', async () => {
    // B replaced create-first (old copy kept); C replaced delete-first, its
    // old and new copies naming B (#6423's move took C past B). Completed B, C.
    const ops = [keptOld('B', []), deleteFirst('C', ['B'])];
    const state: Record<string, ResourceState> = {
      B: rec('B-new', { v: 'new' }),
      C: rec('C', { v: 'new' }, ['B']),
    };
    const h = harness((call) =>
      // B's new copy is in use while C's new resource still names it.
      call === 'delete B B-new' && !h.did('delete C C') ? 'ResourceInUse: B-new' : undefined
    );
    const result = await replayRollback(ops, state, 'S', h.ctx);
    expect(result.failures).toBe(0);
    expect(h.calls).toEqual(['delete C C', 'create C', 'delete B B-new']);
  });

  it('F1 / F2: a create-first replacement whose old delete was deferred deletes its new copy last', () => {
    // The deploy deferred the old copy's delete (`oldResourceMaySurvive`): the
    // replay reads the old copy at its first step (re-created there only when
    // gone, #8632) and deletes the new one after what names it.
    const deferred = (id: string): CompletedOperation => ({
      ...keptOld(id, []),
      oldResourceRetained: false,
      oldResourceMaySurvive: 'deferred',
    });
    const state: Record<string, ResourceState> = {
      B: rec('B-new', { v: 'new' }),
      C: rec('C', { v: 'new' }, ['B']),
      Z: rec('Z', { v: 'new' }, ['B']),
    };
    const steps = (ops: CompletedOperation[]) =>
      replaySteps(ops, state).map((st) => `${st.op.logicalId}:${st.part}`);
    expect(steps([deferred('B'), deleteFirst('C', ['B'])])).toEqual([
      'B:recreate',
      'C:all',
      'B:delete-new',
    ]);
    expect(steps([deferred('B'), created('Z')])).toEqual(['B:recreate', 'Z:all', 'B:delete-new']);
  });

  it("F2: a CREATE naming a create-first replacement's new copy is deleted before that copy", async () => {
    const ops = [keptOld('B', []), created('Z')];
    const state: Record<string, ResourceState> = {
      B: rec('B-new', { v: 'new' }),
      Z: rec('Z', { v: 'new' }, ['B']),
    };
    const h = harness((call) =>
      call === 'delete B B-new' && !h.did('delete Z Z') ? 'ResourceInUse: B-new' : undefined
    );
    const result = await replayRollback(ops, state, 'S', h.ctx);
    expect(result.failures).toBe(0);
    expect(h.calls).toEqual(['delete Z Z', 'delete B B-new']);
  });

  it("F2: a CREATE naming a renamed reversal's new copy is deleted before that copy, after its re-create", async () => {
    const ops = [goneOld('B', []), created('Z')];
    const state: Record<string, ResourceState> = {
      B: rec('B-new', { TopicName: 'B-new' }, [], TOPIC),
      Z: rec('Z', { v: 'new' }, ['B']),
    };
    const h = harness((call) =>
      call === 'delete B B-new' && !h.did('delete Z Z') ? 'ResourceInUse: B-new' : undefined
    );
    const result = await replayRollback(ops, state, 'S', h.ctx);
    expect(result.failures).toBe(0);
    expect(h.calls).toEqual(['create B', 'delete Z Z', 'delete B B-new']);
  });

  it("F2: a CREATE whose delete fails keeps the renamed reversal's new copy it names (recorded superseded)", async () => {
    const ops = [goneOld('B', []), created('Z')];
    const state: Record<string, ResourceState> = {
      B: rec('B-new', { TopicName: 'B-new' }, [], TOPIC),
      Z: rec('Z', { v: 'new' }, ['B']),
    };
    const h = harness((call) => (call === 'delete Z Z' ? 'DeletionProtection: Z' : undefined));
    const superseded: string[] = [];
    const result = await replayRollback(ops, state, 'S', h.ctx, {
      onSuperseded: (entry) => superseded.push(entry.state.physicalId),
    });
    expect(result.failures).toBe(1);
    expect(h.calls).not.toContain('delete B B-new');
    expect(superseded).toEqual(['B-new']);
  });

  it("F3: three in-place reverts settle dependencies-first even when a current record names the last", async () => {
    // C's old record -> B -> A (C's old configuration needs A's grant); C's
    // current record names A. Completed A, C, B.
    const ops = [inPlace('A', []), inPlace('C', ['B']), inPlace('B', ['A'])];
    const state: Record<string, ResourceState> = {
      A: rec('A', { v: 'new' }),
      B: rec('B', { v: 'new' }, ['A']),
      C: rec('C', { v: 'new' }, ['A']),
    };
    const h = harness((call) =>
      call === 'update C' && !h.did('update A') ? 'AccessDenied: A grant missing' : undefined
    );
    const result = await replayRollback(ops, state, 'S', h.ctx);
    expect(result.failures).toBe(0);
    expect(h.calls).toEqual(['update A', 'update B', 'update C']);
  });

  it("F3 / #7535: the layer naming the policy no longer puts the function's revert ahead of the policy", () => {
    // Fn -> Layer (replaced) -> Policy, and Fn -> Policy: completed Policy,
    // Layer, Fn.
    const policy = inPlace('Policy', []);
    const layer = goneOld('Layer', ['Policy']);
    const fn = inPlace('Fn', ['Policy', 'Layer']);
    const state: Record<string, ResourceState> = {
      Policy: rec('Policy', { v: 'new' }),
      Layer: rec('Layer-new', { TopicName: 'Layer-new' }, ['Policy'], TOPIC),
      Fn: rec('Fn', { v: 'new' }, ['Policy', 'Layer']),
    };
    const steps = replaySteps([policy, layer, fn], state).map((s) => `${s.op.logicalId}:${s.part}`);
    expect(steps).toEqual(['Policy:all', 'Layer:recreate', 'Fn:all', 'Layer:delete-new']);
  });

  it('F4: a delete-first reversal reaching an in-place revert through an unchanged record runs after it', async () => {
    // A in place; U unchanged, depending on A; D delete-first, depending on U.
    const ops = [inPlace('A', []), deleteFirst('D', ['U'])];
    const state: Record<string, ResourceState> = {
      A: rec('A', { v: 'new' }),
      U: rec('U', { v: 'same' }, ['A']),
      D: rec('D', { v: 'new' }, ['U']),
    };
    const h = harness((call) =>
      call === 'create D' && !h.did('update A') ? 'AccessDenied: A grant missing' : undefined
    );
    const result = await replayRollback(ops, state, 'S', h.ctx);
    expect(result.failures).toBe(0);
    expect(h.calls).toEqual(['update A', 'delete D D', 'create D']);
  });

  it('F4: an in-place revert needing a grant a delete-first reversal holds runs after it', () => {
    // X in place needs D's old configuration (through its old record); D
    // delete-first. Completed D, X... X's forward waited on nothing, so the
    // replay starts with X.
    const ops = [deleteFirst('D', []), inPlace('X', ['D'])];
    const state: Record<string, ResourceState> = {
      D: rec('D', { v: 'new' }),
      X: rec('X', { v: 'new' }, []),
    };
    expect(replaySteps(ops, state).map((s) => s.op.logicalId)).toEqual(['D', 'X']);
  });

  it('F5: a renamed reversal is re-created after the in-place revert its old copy needs', async () => {
    // R's old copy reads A; R completed after A, so reverse completion order
    // re-created R first.
    const ops = [inPlace('A', []), goneOld('R', ['A'])];
    const state: Record<string, ResourceState> = {
      A: rec('A', { v: 'new' }),
      R: rec('R-new', { TopicName: 'R-new' }, ['A'], TOPIC),
    };
    const h = harness((call) =>
      call === 'create R' && !h.did('update A') ? 'AccessDenied: A grant missing' : undefined
    );
    const result = await replayRollback(ops, state, 'S', h.ctx);
    expect(result.failures).toBe(0);
    expect(h.calls).toEqual(['update A', 'create R', 'delete R R-new']);
  });

  it('keeps every op in the base order and warns when records form a cycle', async () => {
    const ops = [inPlace('A', ['B']), inPlace('B', ['A'])];
    const state: Record<string, ResourceState> = {
      A: rec('A', { v: 'new' }, ['B']),
      B: rec('B', { v: 'new' }, ['A']),
    };
    const h = harness(() => undefined);
    const result = await replayRollback(ops, state, 'S', h.ctx);
    expect(result.failures).toBe(0);
    // Reverse completion order, as before #7556.
    expect(h.calls).toEqual(['update B', 'update A']);
    expect(h.warns.some((w) => w.includes('form a cycle'))).toBe(true);
  });
});

// The model's scenario space (specs/tla/rollback-order/CdkdRollbackOrder.tla):
// resources 1..N, each unchanged / in place / create-first with the old copy
// kept / create-first with the old copy deleted inline / create-first with
// the old copy's delete deferred and the copy gone by the rollback (#8632) /
// delete-first / created; Ref and DependsOn edges in either template; grants anywhere its old
// records reach; any downward-closed completed set in any order the forward
// DAG allows. Every plan must run without a refusal of the model's AWS trait
// and end at the pre-deploy state.
describe('generated: the model trait holds for every plan (#7556)', () => {
  type Kind = 'none' | 'inplace' | 'cfKeep' | 'cfGone' | 'cfKeepGone' | 'df' | 'create';
  type Edge = 'none' | 'ref' | 'refOld' | 'refNew' | 'dep' | 'depOld' | 'depNew';
  const KINDS: Kind[] = ['none', 'inplace', 'cfKeep', 'cfGone', 'cfKeepGone', 'df', 'create'];
  const EDGES: Edge[] = ['none', 'none', 'none', 'ref', 'refOld', 'refNew', 'dep', 'depOld', 'depNew'];


  // `implicit` (O3-9947): a policy of a role the reader reaches, which no record orders against it.
  it.each([false, true])('every plan of the scenario space holds the trait (3000 runs, implicit grants %s)', (implicit) => {
    fc.assert(
      fc.property(tapeArb, (draws) => {
      const rand = tape(draws);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
      // 2-8 resources: past the model's 3-4, which TLC cannot reach.
      const n = 2 + Math.floor(rand() * 7);
      const ids = Array.from({ length: n }, (_, i) => `R${i}`);
      const kind = ids.map(() => pick(KINDS));
      const CF = (k: Kind) => k === 'cfKeep' || k === 'cfGone' || k === 'cfKeepGone';
      // edge[r][d], d < r, under the model's ValidEdges.
      const edge: Edge[][] = ids.map(() => ids.map(() => 'none' as Edge));
      for (let r = 0; r < n; r++) {
        for (let d = 0; d < r; d++) {
          let e = pick(EDGES);
          if ((kind[d] === 'create' || kind[r] === 'create') && !['none', 'refNew', 'depNew'].includes(e)) e = 'none';
          if (kind[r] === 'none' && (e === 'refOld' || e === 'refNew')) e = 'none';
          if (kind[r] === 'none' && e === 'ref' && CF(kind[d]!)) e = 'dep';
          edge[r]![d] = e;
        }
      }
      const has = (r: number, set: Edge[]) => ids.map((_, d) => d).filter((d) => d < r && set.includes(edge[r]![d]!));
      const oldDeps = (r: number) => (kind[r] === 'create' ? [] : has(r, ['ref', 'refOld', 'dep', 'depOld']));
      const newDeps = (r: number) => has(r, ['ref', 'refNew', 'dep', 'depNew']);
      const refOld = (r: number) => (kind[r] === 'create' ? [] : has(r, ['ref', 'refOld']));
      const refNew = (r: number) => has(r, ['ref', 'refNew']);
      const closure = (r: number): Set<number> => {
        const out = new Set<number>();
        const stack = [...oldDeps(r)];
        while (stack.length > 0) {
          const d = stack.pop()!;
          if (out.has(d)) continue;
          out.add(d);
          stack.push(...oldDeps(d));
        }
        return out;
      };
      // Grants: a writer's old configuration needs some of what its old
      // records reach (not a created resource, not one it already Refs).
      const needs = ids.map((_, r) => {
        if (!['inplace', 'cfGone', 'cfKeepGone', 'df'].includes(kind[r]!)) return [] as number[];
        return [...closure(r)].filter(
          (d) => kind[d] !== 'create' && !refOld(r).includes(d) && rand() < 0.4
        );
      });
      const isPolicy = ids.map(() => implicit && rand() < 0.4);
      const rolesRead = ids.map(() => [] as string[]);
      if (implicit) {
        for (let r = 0; r < n; r++) {
          if (isPolicy[r] || !['inplace', 'cfGone', 'cfKeepGone', 'df'].includes(kind[r]!)) continue;
          for (let d = 0; d < r; d++) {
            if (!isPolicy[d] || kind[d] === 'create' || rand() < 0.5) continue;
            rolesRead[r]!.push(`Hub${d}`);
            if (!needs[r]!.includes(d) && !refOld(r).includes(d)) needs[r]!.push(d);
          }
        }
      }
      const changed = new Set(ids.map((_, r) => r).filter((r) => kind[r] !== 'none'));
      // Forward: a changed resource waits for the nearest changed ones behind
      // its new dependencies, through unchanged ones.
      const fwd = (r: number): Set<number> => {
        const out = new Set<number>();
        const walk = (d: number): void => {
          if (changed.has(d)) out.add(d);
          else for (const e of newDeps(d)) walk(e);
        };
        for (const d of newDeps(r)) walk(d);
        for (const d of needs[r]!) if (implicit && changed.has(d) && !closure(r).has(d)) out.add(d);
        return out;
      };
      const done: number[] = [];
      const stopAfter = Math.floor(rand() * (changed.size + 1));
      while (done.length < stopAfter) {
        const ready = [...changed].filter(
          (r) => !done.includes(r) && [...fwd(r)].every((d) => done.includes(d))
        );
        if (ready.length === 0) break;
        done.push(pick(ready));
      }
      const isDone = (r: number) => done.includes(r);

      // A conflict (the model's G9947): the policy's restore itself waits for the reader, since a
      // delete-first copy, and an inline policy's (state never lists one), outlasts whatever names
      // it. Its edge is dropped, so AWS may refuse.
      const via = (from: number, deps: (r: number) => number[]): Set<number> => {
        const out = new Set<number>([from]);
        for (const r of out) for (const d of deps(r)) out.add(d);
        return out;
      };
      const named = ids.map((_, r) => via(r, (x) => (isDone(x) ? newDeps(x) : oldDeps(x))));
      const waits = (r: number): number[] => [
        ...oldDeps(r),
        ...needs[r]!,
        ...((CF(kind[r]!) && isPolicy[r]) || kind[r] === 'df' ? ids.map((_, y) => y).filter((y) => named[y]!.has(r)) : []),
      ];
      const conflicts = (r: number, d: number): boolean => via(d, waits).has(r);
      if (implicit) {
        const refused = needs.map((ds, r) => ds.filter((d) => !closure(r).has(d) && conflicts(r, d)));
        refused.forEach((ds, r) => (needs[r] = needs[r]!.filter((d) => !ds.includes(d))));
      }

      // The records the rollback reads.
      const name = (r: number) => ids[r]!;
      const asPolicy = (r: number, record: ResourceState): void => {
        record.resourceType = 'AWS::IAM::Policy';
        record.properties = { ...record.properties, Roles: [`role-${r}`] };
        record.dependencies = [...(record.dependencies ?? []), `Role${r}`];
      };
      const resources: Record<string, ResourceState> = {};
      for (let r = 0; r < n; r++) {
        if (kind[r] === 'create' && !isDone(r)) continue;
        const deps = (isDone(r) ? newDeps(r) : oldDeps(r)).map(name);
        const replaced = isDone(r) && CF(kind[r]!);
        resources[name(r)] = rec(replaced ? `${name(r)}-new` : name(r), { v: isDone(r) ? 'new' : 'old' }, deps);
        if (!isPolicy[r]) resources[name(r)]!.dependencies!.push(...rolesRead[r]!);
        else {
          asPolicy(r, resources[name(r)]!);
          resources[`Role${r}`] = rec(`role-${r}`, {}, [], 'AWS::IAM::Role');
          resources[`Hub${r}`] = rec(`hub-${r}`, {}, [`Role${r}`]);
        }
      }
      const ops: CompletedOperation[] = done.map((r) => {
        const id = name(r);
        const prev = rec(id, { v: 'old' }, [...oldDeps(r).map(name), ...rolesRead[r]!]);
        if (isPolicy[r]) asPolicy(r, prev);
        const op = ((): CompletedOperation => { switch (kind[r]) {
          case 'create':
            return created(id);
          case 'inplace':
            return { ...inPlace(id, []), previousState: prev };
          case 'cfKeep':
            // Retained, or a deferred old delete (`oldResourceMaySurvive`):
            // both re-adopt the old copy.
            return rand() < 0.5
              ? { ...keptOld(id, []), previousState: prev }
              : {
                  ...keptOld(id, []),
                  previousState: prev,
                  oldResourceRetained: false,
                  oldResourceMaySurvive: 'deferred' as const,
                };
          case 'cfGone':
            return { ...keptOld(id, []), previousState: prev, oldResourceRetained: false };
          case 'cfKeepGone':
            // #8632: deferred like a cfKeep, but the old copy is gone by the
            // rollback (deleted out of band), so the replay re-creates it.
            return {
              ...keptOld(id, []),
              previousState: prev,
              oldResourceRetained: false,
              oldResourceMaySurvive: 'deferred' as const,
            };
          default:
            return { ...deleteFirst(id, []), previousState: prev };
        } })();
        return isPolicy[r] ? { ...op, resourceType: 'AWS::IAM::Policy' } : op;
      });

      // The model's AWS trait over the plan.
      const steps = replaySteps(ops, resources);
      expect(steps.filter((s) => s.part !== 'delete-new').map((s) => s.op.logicalId).sort()).toEqual(
        ops.map((o) => o.logicalId).sort()
      );
      const live = ids.map((_, r) => {
        const set = new Set<'old' | 'new'>();
        if (!isDone(r)) {
          if (kind[r] !== 'create') set.add('old');
        } else {
          if (kind[r] === 'cfKeep') set.add('old');
          set.add('new');
        }
        return set;
      });
      const writeOk = (r: number): boolean =>
        refOld(r).every((d) => (CF(kind[d]!) ? live[d]!.has('old') : live[d]!.size > 0)) &&
        needs[r]!.every((d) => live[d]!.has('old'));
      const inUse = (r: number): boolean =>
        ids.some((_, x) => x !== r && live[x]!.has('new') && refNew(x).includes(r));
      const trace: string[] = [];
      for (const { op, part } of steps) {
        const r = ids.indexOf(op.logicalId);
        const act = (what: string, ok: boolean, apply: () => void): void => {
          trace.push(`${what} ${op.logicalId}`);
          expect(ok, `${trace.join(', ')} refused (kinds ${kind.join(',')}; done ${done.map(name).join(',')}; edges ${edge.map((row, r) => row.slice(0, r).join('/')).join(' ')}; needs ${needs.map((ds) => ds.map(name).join('+')).join(' ')})`).toBe(true);
          apply();
        };
        switch (kind[r]) {
          case 'inplace':
            act('revert', writeOk(r), () => (live[r] = new Set(['old'])));
            break;
          case 'cfKeep':
            // A survivor's first step postpones the whole re-adopt to the
            // delete step (#8632).
            if (part !== 'recreate') act('readopt', !inUse(r), () => (live[r] = new Set(['old'])));
            break;
          case 'cfGone':
          case 'cfKeepGone':
            if (part !== 'delete-new') act('recreateOld', writeOk(r), () => live[r]!.add('old'));
            if (part !== 'recreate') act('delNew', !inUse(r), () => live[r]!.delete('new'));
            break;
          case 'df':
            live[r] = new Set();
            act('dfReverse', writeOk(r), () => (live[r] = new Set(['old'])));
            break;
          case 'create':
            act('delete', !inUse(r), () => (live[r] = new Set()));
            break;
        }
      }
      for (let r = 0; r < n; r++) {
        expect([...live[r]!], `${name(r)} after ${trace.join(', ')}`).toEqual(
          kind[r] === 'create' ? [] : ['old']
        );
      }
      }),
      { seed: SEED, numRuns: 3000 * RUNS_FACTOR }
    );
  }, SHRINK_BUDGET_MS);
});

// #4821's wall, which the model leaves out (its assumption A2): over random
// graphs of in-place and replaced records, some of them standalone inline
// policies, every standalone inline policy keeps its base-order place against
// every other UPDATE step (a renamed reversal's early re-create excepted, as
// #5064's hoist was), and every op runs exactly once.
describe('generated: a standalone inline policy stays a wall (#4821, #7556)', () => {
  const POLICY = 'AWS::IAM::RolePolicy';
  it('every standalone inline policy keeps its base-order place (500 runs)', () => {
    fc.assert(
      fc.property(tapeArb, (draws) => {
      const rand = tape(draws);
      const n = 3 + Math.floor(rand() * 10);
      const ids = Array.from({ length: n }, (_, i) => `R${i}`);
      const deps = new Map(ids.map((id, i) => [id, ids.slice(0, i).filter(() => rand() < 0.35)]));
      const prevDeps = new Map(
        ids.map((id, i) => [id, rand() < 0.2 ? ids.slice(0, i).filter(() => rand() < 0.35) : deps.get(id)!])
      );
      const kind = new Map(
        ids.map((id) => {
          const r = rand();
          return [id, r < 0.3 ? 'none' : r < 0.75 ? 'inplace' : 'replace'] as const;
        })
      );
      const type = new Map(ids.map((id) => [id, rand() < 0.15 ? POLICY : QUEUE]));
      const resources: Record<string, ResourceState> = {};
      for (const id of ids) {
        const live = kind.get(id) === 'replace' ? `${id}-new` : id;
        resources[id] = rec(live, { v: 'new' }, deps.get(id)!, type.get(id)!);
      }
      const completed: CompletedOperation[] = ids
        .filter((id) => kind.get(id) !== 'none')
        .map((id) => ({
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: type.get(id)!,
          provisionedBy: 'sdk',
          physicalId: kind.get(id) === 'replace' ? `${id}-new` : id,
          previousState: rec(id, { v: 'old' }, prevDeps.get(id)!, type.get(id)!),
          properties: { v: 'new' },
          oldResourceRetained: false,
        }));
      const steps = replaySteps(completed, resources);
      const once = steps.filter((s) => s.part !== 'delete-new').map((s) => s.op.logicalId);
      expect([...once].sort()).toEqual(completed.map((o) => o.logicalId).sort());
      const base = [...completed].reverse().map((o) => o.logicalId);
      const at = (id: string) =>
        steps.findIndex((s) => s.op.logicalId === id && s.part !== 'recreate');
      for (const p of base.filter((id) => type.get(id) === POLICY)) {
        for (const x of base) {
          if (x === p) continue;
          const want = base.indexOf(p) < base.indexOf(x);
          expect(at(p) < at(x), `${p} vs ${x} in ${steps.map((s) => s.op.logicalId).join(',')}`).toBe(
            want
          );
        }
      }
      }),
      { seed: SEED, numRuns: 500 * RUNS_FACTOR }
    );
  }, SHRINK_BUDGET_MS);
});
