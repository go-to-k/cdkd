/**
 * The newer-reader pre-flight (#9400) against the real `cdkd rollback` replay over generated failed
 * deploys. Oracle, for every segment the pre-flight lets run: where a newer deploy's value still lives
 * on a record the segment leaves, nothing that record reads changes in AWS, directly or through other
 * records that carry one (#9400's hazard: a newer record reads by id what the older rollback moves).
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => l };
  return { getLogger: () => l };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
const holder = vi.hoisted(() => ({ provider: {} as Record<string, unknown> }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
  isCustomResource: () => false,
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});
/** Every replay call of the pre-flight, with main's verdict on the same arguments. */
const calls = vi.hoisted(() => ({
  on: null as null | ((args: never, hit: unknown, replay: boolean) => void),
}));
vi.mock('../../../src/deployment/rollback-executor/newer-readers-preflight.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/rollback-executor/newer-readers-preflight.js')>();
  return {
    ...actual,
    newerReaderHit: (args: Parameters<typeof actual.newerReaderHit>[0]) => {
      const replay = (new Error().stack ?? '').includes('rollback/replay.');
      const snapshot = structuredClone(args.stateResources);
      const hit = actual.newerReaderHit(args);
      calls.on?.({ ...args, stateResources: snapshot } as never, hit, replay);
      return hit;
    },
  };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { newerReaderHit } from '../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import { addSuperseded } from '../../../src/deployment/superseded-resources.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction/pairs.js';
import {
  addRollbackJournalEvidence,
  popRollbackJournalSegment,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const REGION = 'us-east-1';
const QUEUE = 'AWS::SQS::Queue';
const urlOf = (name: string) => `https://sqs.${REGION}.amazonaws.com/123456789012/${name}`;
const arnOf = (url: string) => `arn:aws:sqs:${REGION}:123456789012:${url.split('/').at(-1)}`;

type OpKind = 'none' | 'update' | 'replace' | 'create';
interface IdPlan {
  kind: OpKind;
  failed: boolean;
  /** For a failed update: AWS took the attempted value. */
  partial: boolean;
  unsettled: boolean;
  masked: boolean;
}
interface Spec {
  ids: number;
  /** reads[i]: the ids below i that id i reads. */
  reads: boolean[][];
  /** Ids absent before the first deploy (a create may add them). */
  absent: boolean[];
  deploys: IdPlan[][];
  orphan: boolean[];
  /** Ids whose first delete AWS refuses. */
  refuseDelete: boolean[];
  /** Ids whose first in-place update AWS refuses. */
  refuseUpdate: boolean[];
  revertFailed: boolean;
}

const idPlan = fc.record({
  kind: fc.constantFrom<OpKind>('none', 'none', 'update', 'replace', 'create'),
  failed: fc.integer({ min: 0, max: 6 }).map((n) => n === 0),
  partial: fc.boolean(),
  unsettled: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
  masked: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
});

const spec: fc.Arbitrary<Spec> = fc.integer({ min: 3, max: 6 }).chain((ids) =>
  fc.record({
    ids: fc.constant(ids),
    reads: fc.tuple(
      ...Array.from({ length: ids }, (_, i) =>
        fc.tuple(...Array.from({ length: i }, () => fc.integer({ min: 0, max: 2 }).map((n) => n === 0)))
      )
    ) as fc.Arbitrary<boolean[][]>,
    absent: fc.tuple(...Array.from({ length: ids }, () => fc.integer({ min: 0, max: 4 }).map((n) => n === 0))),
    deploys: fc.integer({ min: 2, max: 3 }).chain((n) =>
      fc.tuple(...Array.from({ length: n }, () => fc.tuple(...Array.from({ length: ids }, () => idPlan))))
    ),
    orphan: fc.tuple(...Array.from({ length: ids }, () => fc.integer({ min: 0, max: 4 }).map((n) => n === 0))),
    refuseDelete: fc.tuple(...Array.from({ length: ids }, () => fc.integer({ min: 0, max: 5 }).map((n) => n === 0))),
    refuseUpdate: fc.tuple(...Array.from({ length: ids }, () => fc.integer({ min: 0, max: 5 }).map((n) => n === 0))),
    revertFailed: fc.boolean(),
  })
);

const name = (i: number) => `R${i}`;

/** The deploys, run forward: state, the journal's segments and AWS as they leave them. */
function build(s: Spec) {
  const live = new Map<string, Record<string, unknown>>();
  const resources: Record<string, ResourceState> = {};
  const host: Pick<StackState, 'supersededResources'> = {};
  /** Ids some deploy left unsettled: AWS may hold any value of the property. */
  const unsettledIds = new Set<string>();
  const deps = (i: number) => s.reads[i]!.flatMap((r, j) => (r ? [name(j)] : [])).filter((d) => d in resources);
  const props = (i: number, v: number, qn: string, masked = false): Record<string, unknown> => ({
    QueueName: qn,
    Reads: deps(i).map((d) => arnOf(resources[d]!.physicalId)),
    Revision: v,
    Value: masked ? SECRET_MASK : `v${v}`,
  });
  const record = (i: number, p: Record<string, unknown>, unsettled: boolean): ResourceState => {
    if (unsettled) unsettledIds.add(name(i));
    return {
    physicalId: urlOf(String(p['QueueName'])),
    resourceType: QUEUE,
    properties: p,
    attributes: { Arn: arnOf(urlOf(String(p['QueueName']))) },
    dependencies: deps(i),
    provisionedBy: 'sdk',
    ...(unsettled && { unsettledProperties: ['Value'] }),
    };
  };
  /** AWS holds the real value a masked record hides. */
  const awsOf = (p: Record<string, unknown>, v: number) =>
    p['Value'] === SECRET_MASK ? { ...p, Value: `secret${v}` } : p;
  for (let i = 0; i < s.ids; i++) {
    if (s.absent[i] && i > 0) continue;
    const p = props(i, 0, `${name(i)}-0`);
    resources[name(i)] = record(i, p, false);
    live.set(urlOf(`${name(i)}-0`), p);
  }
  const segments = s.deploys.map((plans, k) => {
    const v = k + 1;
    const operations: CompletedOperation[] = [];
    const failedOperations: FailedOperation[] = [];
    const replaced = new Set<string>();
    for (let i = 0; i < s.ids; i++) {
      const id = name(i);
      const plan = { ...plans[i]! };
      const old = resources[id];
      const readsReplaced = deps(i).some((d) => replaced.has(d));
      if (old === undefined) {
        if (plan.kind !== 'create') continue;
        const p = props(i, v, `${id}-${v}`, plan.masked);
        const next = record(i, p, plan.unsettled);
        resources[id] = next;
        live.set(next.physicalId, awsOf(p, v));
        operations.push({
          logicalId: id,
          changeType: 'CREATE',
          resourceType: QUEUE,
          provisionedBy: 'sdk',
          physicalId: next.physicalId,
          properties: p,
          reads: deps(i),
        } as CompletedOperation);
        continue;
      }
      let kind = plan.kind === 'create' ? 'none' : plan.kind;
      if (kind === 'none' && readsReplaced) kind = 'update';
      if (kind === 'none') continue;
      if (kind === 'update') {
        const p = props(i, v, String(old.properties['QueueName']), plan.masked);
        if (plan.failed) {
          if (plan.partial) live.set(old.physicalId, awsOf(p, v));
          failedOperations.push({
            logicalId: id,
            changeType: 'UPDATE',
            resourceType: QUEUE,
            provisionedBy: 'sdk',
            physicalId: old.physicalId,
            previousState: old,
            attemptedProperties: p,
            reads: deps(i),
          } as FailedOperation);
          continue;
        }
        const next = { ...record(i, p, plan.unsettled), attributes: old.attributes };
        resources[id] = next;
        live.set(old.physicalId, awsOf(p, v));
        operations.push({
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: QUEUE,
          provisionedBy: 'sdk',
          physicalId: old.physicalId,
          properties: p,
          reads: deps(i),
          previousState: old,
        } as CompletedOperation);
        continue;
      }
      const p = props(i, v, `${id}-${v}`, plan.masked);
      const next = record(i, p, plan.unsettled);
      if (live.has(next.physicalId)) continue;
      live.set(next.physicalId, awsOf(p, v));
      resources[id] = next;
      replaced.add(id);
      addSuperseded(host, { logicalId: id, supersededAt: v, state: old });
      operations.push({
        logicalId: id,
        changeType: 'UPDATE',
        resourceType: QUEUE,
        provisionedBy: 'sdk',
        physicalId: next.physicalId,
        properties: p,
        reads: deps(i),
        previousState: old,
        previousResourceType: QUEUE,
        wasReplaced: true,
        oldResourceRetained: false,
        oldDeletedBeforeCreate: false,
        oldResourceMaySurvive: 'deferred',
      } as CompletedOperation);
    }
    return {
      runId: `run-${v}`,
      timestamp: v,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations,
      ...(failedOperations.length > 0 && { failedOperations }),
    } as RollbackJournalSegment;
  });
  const state = {
    version: 10,
    stackName: 'S',
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
    supersededResources: host.supersededResources ?? [],
  } as StackState;
  return { live, unsettledIds, refusedCalls: new Set<string>(), state, segments: segments.filter((seg) => seg.operations.length + (seg.failedOperations ?? []).length > 0) };
}

function install(w: ReturnType<typeof build>, refused: Set<string>, refusedUpdates: Set<string>) {
  const journal: RollbackJournal = { journalVersion: 1, stackName: 'S', region: REGION, segments: w.segments };
  const box = { saved: structuredClone(w.state) };
  holder.provider = {
    create: async (_id: string, _type: string, properties: Record<string, unknown>) => {
      const physicalId = urlOf(String(properties['QueueName']));
      if (w.live.has(physicalId)) throw new Error(`test: ${physicalId} is taken`);
      w.live.set(physicalId, properties);
      return { physicalId, attributes: { Arn: arnOf(physicalId) } };
    },
    update: async (_id: string, physicalId: string, _type: string, properties: Record<string, unknown>) => {
      if (!w.live.has(physicalId)) throw new Error('test: no such queue');
      if (refusedUpdates.delete(physicalId)) {
        w.refusedCalls.add(physicalId);
        throw new ProvisioningError(
          'test: ConflictException',
          _type,
          _id,
          undefined,
          Object.assign(new Error('refused for now'), { name: 'ConflictException', $metadata: { httpStatusCode: 400 } })
        );
      }
      w.live.set(physicalId, properties);
      return { physicalId, wasReplaced: false, attributes: { Arn: arnOf(physicalId) } };
    },
    delete: async (id: string, physicalId: string, type: string) => {
      if (refused.delete(physicalId)) {
        w.refusedCalls.add(physicalId);
        throw new ProvisioningError(
          'test: ConflictException',
          type,
          id,
          undefined,
          Object.assign(new Error('refused for now'), { name: 'ConflictException', $metadata: { httpStatusCode: 400 } })
        );
      }
      w.live.delete(physicalId);
    },
    readCurrentState: async (physicalId: string) => w.live.get(physicalId) ?? RESOURCE_NOT_FOUND,
  };
  const journalStore = {
    loadRollbackJournal: async () => journal,
    deleteRollbackJournal: async () => {
      journal.segments.length = 0;
    },
    putRawObject: async () => undefined,
    getRollbackJournalKey: () => 'k',
  };
  setupMock.mockImplementation(async () => ({
    stateBackend: {
      ...rollbackJournalFake({
        loadRollbackJournal: async () =>
          journal.segments.length === 0 ? null : (structuredClone(journal) as RollbackJournal),
        popRollbackJournalSegment: (...args) => popRollbackJournalSegment.call(journalStore as never, ...args),
        addRollbackJournalEvidence: async (stack, region, evidence, at) =>
          addRollbackJournalEvidence.call(journalStore as never, stack, region, evidence, at),
        rewriteRollbackJournalOperations: async (_stack, _region, rewrite) => {
          for (const segment of journal.segments) {
            segment.operations = segment.operations.map((op) => rewrite(op, segment));
          }
          return true as never;
        },
        setRollbackJournalFailedOperations: async () => undefined,
        deleteRollbackJournal: async () => {
          journal.segments.length = 0;
          return true;
        },
      }),
      listTopLevelPrefixes: async () => [],
      getRegistryMarker: async () => null,
      claimRegistryMarker: async () => 'claimed',
      listStacks: async () => [{ stackName: 'S', region: REGION }],
      listRawKeys: async () => [],
      getState: async (stack: string) => (stack === 'S' ? { state: structuredClone(box.saved), etag: 'e' } : null),
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
      saveState: async (_s: string, _r: string, body: StackState) => {
        box.saved = structuredClone(body);
        return 'e';
      },
      deleteState: async () => undefined,
      loadCreateTokenLedger: async () => null,
      readOwnStateWrite: async () => ({ kind: 'own', etag: 'e' }),
      stackRef: (stack: string, region: string) => `${stack} (${region})`,
    },
    lockManager: {
      acquireLockWithRetry: async () => undefined,
      releaseLock: async () => undefined,
      getLockInfo: async () => null,
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: () => undefined,
  }));
  return { journal, box };
}

type PreflightArgs = Parameters<typeof newerReaderHit>[0];
interface Passed {
  args: PreflightArgs;
  liveBefore: Map<string, Record<string, unknown>>;
  /** The deploy whose segment the pre-flight checks. */
  revision: number;
  unsettledIds: ReadonlySet<string>;
  /** The ids AWS refused a call on during the segment's run. */
  refusedCalls: Set<string>;
}


/** What a segment the pre-flight let run did to a newer deploy's value, if anything. */
function harm(exempt: Passed, liveAfter: Map<string, Record<string, unknown>>): string | undefined {
  const { stateResources: before } = exempt.args;
  // An unsettled value says nothing: AWS may hold another, and a revert does not send it.
  const settled = (id: string, value: Record<string, unknown> | undefined) => {
    if (value === undefined || !exempt.unsettledIds.has(id)) return value;
    const { Value: _unsettled, ...rest } = value;
    return rest;
  };
  const same = (id: string, a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined) =>
    JSON.stringify(settled(id, a)) === JSON.stringify(settled(id, b));
  const changed = (id: string): boolean => {
    const pid = before[id]?.physicalId;
    return typeof pid === 'string' && !same(id, exempt.liveBefore.get(pid), liveAfter.get(pid));
  };
  // A newer deploy's value still lives in AWS: every write carries the revision of the deploy whose
  // value it is, a rollback's included.
  const newerValue = (id: string): boolean => {
    const pid = before[id]?.physicalId;
    return typeof pid === 'string' && Number(exempt.liveBefore.get(pid)?.['Revision']) > exempt.revision;
  };
  for (const id of Object.keys(before).sort()) {
    if (!newerValue(id)) continue;
    // The record itself is this rollback's to undo; what it keeps reading is not. One whose own
    // call AWS refused here is a failure the run reports, which a re-run retries.
    const pid = before[id]?.physicalId;
    if (changed(id) || (typeof pid === 'string' && exempt.refusedCalls.has(pid))) continue;
    const seen = new Set([id]);
    const stack = [id];
    while (stack.length > 0) {
      for (const dep of before[stack.pop()!]?.dependencies ?? []) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        if (changed(dep)) return `${id} carries a newer deploy's value and reads ${dep}, which was changed`;
        if (newerValue(dep)) stack.push(dep);
      }
    }
  }
  return undefined;
}

/** The segment the pre-flight checks. */
function segmentOf(w: ReturnType<typeof build>, args: PreflightArgs): RollbackJournalSegment {
  const key = (kind: string) => (op: { logicalId: string; changeType: string; physicalId?: string | undefined }) =>
    `${kind} ${op.logicalId} ${op.changeType} ${op.physicalId}`;
  const ops = [...args.operations.map(key('done')), ...args.failedOperations.map(key('failed'))];
  const own = (seg: RollbackJournalSegment) =>
    new Set([...seg.operations.map(key('done')), ...(seg.failedOperations ?? []).map(key('failed'))]);
  const segment = [...w.segments].reverse().find((seg) => {
    const mine = own(seg);
    return ops.every((op) => mine.has(op)) && (ops.length > 0 || mine.size === 0);
  });
  if (segment === undefined) throw new Error('test: no segment matches the pre-flight');
  return segment;
}

async function check(s: Spec): Promise<void> {
  vi.clearAllMocks();
  const w = build(s);
  if (w.segments.length < 2) return;
  const refused = new Set(
    s.refuseDelete.flatMap((r, i) => (r ? [urlOf(`${name(i)}-0`), urlOf(`${name(i)}-1`), urlOf(`${name(i)}-2`)] : []))
  );
  const refusedUpdates = new Set(
    s.refuseUpdate.flatMap((r, i) => (r ? [urlOf(`${name(i)}-0`), urlOf(`${name(i)}-1`), urlOf(`${name(i)}-2`)] : []))
  );
  install(w, refused, refusedUpdates);
  reach.worlds++;
  const findings: string[] = [];
  let pending: Passed | undefined;
  const settle = () => {
    if (pending === undefined) return;
    const found = harm(pending, w.live);
    if (found !== undefined) findings.push(found);
    pending = undefined;
  };
  calls.on = (args: PreflightArgs, hit, replay) => {
    if (!replay) return;
    settle();
    reach.calls++;
    if (args.newerIds.size > 0) reach.newer++;
    if (hit !== undefined) reach.refused++;
    else {
      w.refusedCalls.clear();
      pending = {
        args,
        liveBefore: structuredClone(w.live),
        revision: Number(String(segmentOf(w, args).runId).slice('run-'.length)),
        unsettledIds: w.unsettledIds,
        refusedCalls: w.refusedCalls,
      };
    }
  };
  const orphan = s.orphan.flatMap((o, i) => (o ? [name(i)] : []));
  try {
    await rollbackCommand('S', {
      statePrefix: 'cdkd',
      verbose: false,
      force: true,
      ...(orphan.length > 0 && { orphan }),
      ...(s.revertFailed && { revertFailed: true }),
    } as never);
  } catch {
    // A refusal or a partial failure: the oracle reads what AWS holds.
  } finally {
    settle();
    calls.on = null;
  }
  if (findings.length > 0 && process.env['CDKD_ORACLE_LOG'] !== undefined) {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const l = getLogger() as unknown as Record<string, { mock: { calls: unknown[][] } }>;
    for (const lv of ['info', 'warn', 'error']) for (const c of l[lv]!.mock.calls) console.log(lv, String(c[0]).slice(0, 300));
  }
  expect(findings).toEqual([]);
}

beforeEach(() => {
  vi.clearAllMocks();
  setupMock.mockReset();
});

/** How far the generated worlds reach: printed with CDKD_ORACLE_STATS set. */
const reach = { worlds: 0, calls: 0, newer: 0, refused: 0 };
afterAll(() => {
  if (process.env['CDKD_ORACLE_STATS'] !== undefined) console.log(JSON.stringify(reach));
});

const RUNS = Number(process.env['CDKD_ORACLE_RUNS'] ?? 300);
const SEED = process.env['CDKD_ORACLE_SEED'];

describe('cdkd rollback: the newer-reader pre-flight against the replay', () => {
  // Worlds the property found (#9838).
  it.each<[string, Spec]>([
    [
      "a newer segment's failed update, left as AWS holds it, reads what the older one changes",
      {"ids": 6, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true], [true, true, true, true, true]], "absent": [true, true, true, true, false, true], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "update", "failed": true, "partial": true, "unsettled": true, "masked": true}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": true}], [{"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "update", "failed": true, "partial": true, "unsettled": true, "masked": true}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}]], "orphan": [false, true, true, true, false, true], "refuseDelete": [true, true, true, true, true, true], "refuseUpdate": [false, true, true, true, false, true], "revertFailed": true},
    ],
    [
      'a held delete of what an --orphan reader reads repoints it to the copy the rollback keeps',
      {"ids": 6, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true], [true, true, true, true, true]], "absent": [true, true, true, true, true, false], "deploys": [[{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true}]], "orphan": [false, true, true, true, false, true], "refuseDelete": [true, true, true, true, true, true], "refuseUpdate": [true, true, true, true, false, true], "revertFailed": false},
    ],
  ])('%s', async (_label, world) => {
    await check(world);
  });

  it('changes nothing a newer deploy left in AWS, nor anything it reads', async () => {
    await fc.assert(fc.asyncProperty(spec, check), {
      numRuns: RUNS,
      ...(SEED !== undefined && { seed: Number(SEED) }),
    });
  }, 3_600_000);
});
