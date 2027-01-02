/**
 * The newer-reader pre-flight (#9400) and the replay's guard over newer failed updates (#9838)
 * against the real `cdkd rollback` replay over generated failed deploys. Oracle, for every segment
 * the pre-flight lets run: where a newer deploy's value still lives on a record the segment leaves,
 * nothing that record reads in AWS changes, directly or through other records that carry one; and
 * a newer failed update the run leaves as AWS holds it is not changed either. The pre-flight stays
 * main's rule (`_newer-readers-base.ts`) on every call, and every hold the guard makes is earned:
 * the run with the guard off at that segment harms it.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';
import { deepEqual } from '../../../src/deployment/rollback-executor/plan/classify.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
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
  startRunRecorder: () => ({
    record: vi.fn(),
    finalize: vi.fn().mockResolvedValue(undefined),
  }),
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
  return {
    ...actual,
    setupStateBackend: (...args: unknown[]) => setupMock(...args),
  };
});
/** The pre-flight's calls, and the guard's, as the run makes them. */
const calls = vi.hoisted(() => ({
  on: null as null | ((args: never, hit: unknown, replay: boolean) => void),
  /** Set: whether the segment now replaying runs with the guard off (the base run). */
  guardOff: null as null | (() => boolean),
  /** The revision of the segment now replaying. */
  revision: (): number => 0,
  /** The last guard built, with its segment's revision. */
  guard: null as null | { revision: number; remaining: () => readonly unknown[] },
  held: null as null | ((revision: number, target: string, orphanExit: boolean) => void),
  /** Whether the run has died: a hold a dead write raises is the death, not a decision. */
  dead: (): boolean => false,
  /** What AWS holds for a physical id, to tell what a hold stands on. */
  liveOf: null as null | ((physicalId: string) => Record<string, unknown> | undefined),
  /** A hold where AWS holds no value a named entry's attempt sent. */
  unshown: null as null | ((revision: number, target: string) => void),
  /** A retirement, or a send the guard could not check, where a full read shows an attempt landed. */
  missed: null as null | ((revision: number, what: string) => void),
  /** A send the guard could not check, by revision. */
  unproved: null as null | ((revision: number, logicalId: string) => void),
  /** Whether a read of AWS shows each key as AWS holds it (the full, live reader). */
  fullRead: (): boolean => false,
  /** An admit an entry matched, by revision: the guard decided something there. */
  decided: null as null | ((revision: number) => void),
  retired: null as null | ((revision: number) => void),
  /** The guard's reads of AWS, and those an admit no entry matched made: never. */
  guardReads: 0,
  readOnUnmatched: 0,
  built: 0,
  admits: 0,
  matched: 0,
}));
vi.mock(
  '../../../src/deployment/rollback-executor/newer-readers-preflight.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../../src/deployment/rollback-executor/newer-readers-preflight.js')
      >();
    return {
      ...actual,
      newerReaderHit: (args: Parameters<typeof actual.newerReaderHit>[0]) => {
        const stack = new Error().stack ?? '';
        // The run's own check: the plan it prints first asks the rule too.
        const replay = stack.includes('rollback/replay.') && !stack.includes('rollback/preview.');
        const snapshot = structuredClone(args.stateResources);
        const hit = actual.newerReaderHit(args);
        calls.on?.({ ...args, stateResources: snapshot } as never, hit, replay);
        return hit;
      },
    };
  }
);
vi.mock('../../../src/deployment/rollback-executor/attempt-guard.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/rollback-executor/attempt-guard.js')>();
  const { mentionsMask } = await import('../../../src/deployment/secret-redaction/recorded-secrecy.js');
  const { deepEqual: same } = await import('../../../src/deployment/rollback-executor/plan/classify.js');
  return {
    ...actual,
    attemptGuard: (args: Parameters<typeof actual.attemptGuard>[0]) => {
      if (calls.guardOff?.() === true) return undefined;
      const revision = calls.revision();
      // An attempt landed where AWS holds a plain value it sent, on a key the record names, and not
      // the record's value there.
      const landedOn = (entry: (typeof args.entries & object)[number]): boolean => {
        const record = args.records[entry.logicalId];
        const live = calls.liveOf?.(entry.physicalId);
        if (record === undefined || live === undefined || entry.keys === '*') return false;
        const props = record.properties ?? {};
        return (entry.sent ?? []).some((sent) =>
          Object.entries(sent).some(
            ([key, value]) =>
              Object.hasOwn(props, key) &&
              !mentionsMask(value) &&
              !mentionsMask(props[key]) &&
              same(live[key], value) &&
              !same(live[key], props[key])
          )
        );
      };
      let entriesNow: readonly (typeof args.entries & object)[number][] = [];
      const guard = actual.attemptGuard({
        ...args,
        warn: (message) => {
          const id = /^Rollback: (\S+) \(/.exec(message)?.[1];
          calls.unproved?.(revision, id ?? '');
          // By id over every entry the guard began with: admits queue, so no one call's list holds it.
          // The same id may have left several copies: the guard checks only the one its record names.
          const record = id === undefined ? undefined : args.records[id];
          const entry = (args.entries ?? []).find(
            (e) =>
              e.logicalId === id &&
              e.physicalId === record?.physicalId &&
              e.resourceType === record?.resourceType
          );
          if (calls.fullRead() && !calls.dead() && entry !== undefined && landedOn(entry)) {
            calls.missed?.(revision, `cannot check ${id}`);
          }
          args.warn?.(message);
        },
      });
      if (guard === undefined) return undefined;
      calls.built++;
      calls.guard = { revision, remaining: () => guard.remaining() };
      const names = (message: string, id: string) =>
        message.includes(`touches ${id} `) || message.includes(`${id}, whose copy`);
      const observed: typeof guard = {
        remaining: () => guard.remaining(),
        admit: async (target) => {
          calls.admits++;
          const reads = calls.guardReads;
          const before = guard.remaining().length;
          const retired = () => guard.remaining().length < before && calls.guardReads > reads;
          entriesNow = guard.remaining() as typeof entriesNow;
          const checkRetired = () => {
            if (!retired() || calls.dead()) return;
            const left = new Set(guard.remaining());
            for (const entry of entriesNow) {
              if (!left.has(entry) && landedOn(entry)) calls.missed?.(revision, `retires ${entry.logicalId}`);
            }
          };
          try {
            const verdict = await guard.admit(target);
            checkRetired();
            if (verdict === 'none' && calls.guardReads > reads) calls.readOnUnmatched++;
            if (verdict !== 'none') {
              calls.matched++;
              calls.decided?.(revision);
            }
            if (retired()) calls.retired?.(revision);
            return verdict;
          } catch (error) {
            checkRetired();
            calls.matched++;
            calls.decided?.(revision);
            if (retired()) calls.retired?.(revision);
            if (actual.isAttemptHold(error) && !calls.dead()) {
              calls.held?.(revision, target.logicalId, String((error as Error).message).includes('--orphan'));
              const message = String((error as Error).message);
              // A hold needs AWS to hold, on a named entry's copy, a value its attempt sent.
              const shown = guard.remaining().some((entry) => {
                const record = args.records[entry.logicalId];
                const live = calls.liveOf?.(entry.physicalId);
                if (record === undefined || live === undefined || !names(message, entry.logicalId)) return false;
                const props = record.properties ?? {};
                return (entry.sent ?? []).some((sent) =>
                  Object.entries(sent).some(
                    ([key, value]) =>
                      !mentionsMask(value) && same(live[key], value) && !same(live[key], props[key])
                  )
                );
              });
              if (!shown) calls.unshown?.(revision, target.logicalId);
            }
            throw error;
          }
        },
      };
      return observed;
    },
  };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { resetLetGoForTests } from '../../../src/deployment/dependent-release-wait.js';
import { getLogger } from '../../../src/utils/logger.js';
import { baseNewerReaderHit } from './_newer-readers-base.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor.js';
import type { newerReaderHit } from '../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import { addSuperseded } from '../../../src/deployment/superseded-resources.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction/pairs.js';
import {
  addRollbackJournalEvidence,
  dropRollbackJournalFailedOperations,
  dropRollbackJournalSegments,
  markRollbackJournalSuperseded,
  popRollbackJournalSegment,
  reduceRollbackJournalToFailedOperations,
  rewriteRollbackJournalFailedOperations,
  rewriteRollbackJournalOperations,
  setRollbackJournalFailedOperations,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import type {
  RollbackJournal,
  RollbackJournalSegment,
} from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const REGION = 'us-east-1';
const QUEUE = 'AWS::SQS::Queue';
const urlOf = (name: string) => `https://sqs.${REGION}.amazonaws.com/123456789012/${name}`;
const arnOf = (url: string) => `arn:aws:sqs:${REGION}:123456789012:${url.split('/').at(-1)}`;

type OpKind = 'none' | 'update' | 'replace' | 'create' | 'delete';
interface IdPlan {
  kind: OpKind;
  failed: boolean;
  /** For a failed update: AWS took the attempted value. */
  partial: boolean;
  unsettled: boolean;
  masked: boolean;
  /** For a failed update: an id below this one its attempt adds a read of (by index, modulo). */
  extra?: number;
  /** false, for a failed update: AWS refused it before it applied anything (no attempt journaled). */
  applied?: boolean;
  /** For a replacement: it failed, leaving its record on the old copy. */
  replaceFailed?: boolean;
  /** For a replacement: the old copy was deleted before the create (delete-first). */
  deleteFirst?: boolean;
  /** For a failed replacement: the create made its copy before the op failed. */
  madeCopy?: boolean;
  /** The failed op journals no `reads` (an older cdkd): unknown. */
  noReads?: boolean;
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
  /** Ids whose first in-place update AWS applies all but `Revision` of, and says so. */
  partialUpdate?: boolean[];
  revertFailed: boolean;
  /**
   * The first rollback runs after `split` deploys and dies after `at` writes (to AWS, state or the
   * journal); the rest of the deploys then run onto what it left, and a second rollback runs it all.
   */
  crash?: { split: number; at: number } | null;
  /** AWS assigns each created copy a fresh id: a re-create moves its record's id. */
  assigned?: boolean;
  /**
   * How the provider reads: in full; only the keys the record it is given names, echoing one (an
   * SDK reader);
   * declaring `unsettledReadHides`; or never showing `Value` (a write-only key it does not declare).
   */
  readShape?: 'full' | 'recorded' | 'hides' | 'writeOnly';
}

const idPlan = fc.record({
  kind: fc.constantFrom<OpKind>('none', 'none', 'update', 'replace', 'create', 'delete'),
  failed: fc.integer({ min: 0, max: 3 }).map((n) => n === 0),
  partial: fc.boolean(),
  unsettled: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
  masked: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
  extra: fc.integer({ min: -3, max: 5 }),
  applied: fc.integer({ min: 0, max: 3 }).map((n) => n !== 0),
  replaceFailed: fc.integer({ min: 0, max: 3 }).map((n) => n === 0),
  deleteFirst: fc.boolean(),
  madeCopy: fc.boolean(),
  noReads: fc.integer({ min: 0, max: 9 }).map((n) => n === 9),
});

/** One flag per id, or (a world-wide mode, rarely sparse otherwise) every id at once. */
const perId = (ids: number, oneIn: number): fc.Arbitrary<boolean[]> =>
  fc.oneof(
    {
      weight: 3,
      arbitrary: fc.tuple(
        ...Array.from({ length: ids }, () =>
          fc.integer({ min: 0, max: oneIn - 1 }).map((n) => n === 0)
        )
      ),
    },
    {
      weight: 1,
      arbitrary: fc.tuple(
        ...Array.from({ length: ids }, () => fc.integer({ min: 0, max: 4 }).map((n) => n !== 0))
      ),
    }
  );

const spec: fc.Arbitrary<Spec> = fc.integer({ min: 3, max: 6 }).chain((ids) =>
  fc.record({
    ids: fc.constant(ids),
    reads: fc.tuple(
      ...Array.from({ length: ids }, (_, i) =>
        fc.tuple(
          ...Array.from({ length: i }, () => fc.integer({ min: 0, max: 2 }).map((n) => n === 0))
        )
      )
    ) as fc.Arbitrary<boolean[][]>,
    absent: fc.tuple(
      ...Array.from({ length: ids }, () => fc.integer({ min: 0, max: 4 }).map((n) => n === 0))
    ),
    deploys: fc
      .integer({ min: 2, max: 3 })
      .chain((n) =>
        fc.tuple(
          ...Array.from({ length: n }, () => fc.tuple(...Array.from({ length: ids }, () => idPlan)))
        )
      ),
    orphan: perId(ids, 5),
    refuseDelete: perId(ids, 6),
    refuseUpdate: perId(ids, 6),
    partialUpdate: perId(ids, 6),
    revertFailed: fc.boolean(),
    assigned: fc.boolean(),
    readShape: fc.constantFrom<NonNullable<Spec['readShape']>>('full', 'full', 'recorded', 'hides', 'writeOnly'),
    crash: fc.option(
      fc.record({
        split: fc.integer({ min: 1, max: 3 }),
        at: fc.integer({ min: 1, max: 14 }),
      }),
      {
        freq: 2,
      }
    ),
  })
);

const name = (i: number) => `R${i}`;

const revisionOf = (segment: { runId?: unknown }): number =>
  Number(String(segment.runId).slice('run-'.length));

/** AWS, state and what each deploy journaled, as the deploys and rollbacks leave them. */
function makeWorld(s: Spec) {
  const live = new Map<string, Record<string, unknown>>();
  const state = {
    version: 10,
    stackName: 'S',
    region: REGION,
    resources: {} as Record<string, ResourceState>,
    outputs: {},
    lastModified: 1,
    supersededResources: [],
  } as StackState;
  const w = {
    live,
    /** Ids some deploy left unsettled: AWS may hold any value of the property. */
    unsettledIds: new Set<string>(),
    refusedCalls: new Set<string>(),
    calledIds: new Set<string>(),
    /** Every call the rollbacks send AWS, in order. */
    sent: [] as string[],
    state,
    /** Each deploy's segment as it journaled it. */
    built: [] as RollbackJournalSegment[],
    /** `${revision}:${id}`: a failed UPDATE of which AWS may hold something under its record's copy. */
    applied: new Set<string>(),
    /** The copies a deploy deleted, by the latest deploy that did: an older attempt on one is gone. */
    deletedByDeploys: new Map<string, number>(),
    /** How many copies the rollbacks created (an assigned id's suffix). */
    created: 0,
    assigned: s.assigned === true,
    /** The one rollback revision at which AWS names created copies the other way (a twin world). */
    twinAt: undefined as number | undefined,
    /** How AWS answers a read: as it holds, refusing it, or with nothing (an unreadable twin). */
    readMode: 'live' as 'live' | 'denied' | 'empty',
    readShape: s.readShape ?? 'full',
    revisionNow: (): number => 0,
  };
  for (let i = 0; i < s.ids; i++) {
    if (s.absent[i] && i > 0) continue;
    const resources = state.resources;
    const deps = s.reads[i]!.flatMap((r, j) => (r ? [name(j)] : [])).filter((d) => d in resources);
    const p = {
      QueueName: `${name(i)}-0`,
      Reads: deps.map((d) => arnOf(resources[d]!.physicalId)),
      Revision: 0,
      Value: 'v0',
    };
    resources[name(i)] = {
      physicalId: urlOf(`${name(i)}-0`),
      resourceType: QUEUE,
      properties: p,
      attributes: { Arn: arnOf(urlOf(`${name(i)}-0`)) },
      dependencies: deps,
      provisionedBy: 'sdk',
    };
    live.set(urlOf(`${name(i)}-0`), p);
  }
  return w;
}
type World = ReturnType<typeof makeWorld>;

/** A provider's update: it sends only what differs from the record's properties. */
function sentOnto(
  live: Record<string, unknown> | undefined,
  properties: Record<string, unknown>,
  previous: Record<string, unknown>
): Record<string, unknown> {
  const next = { ...live };
  for (const key of new Set([...Object.keys(properties), ...Object.keys(previous)])) {
    if (JSON.stringify(properties[key]) === JSON.stringify(previous[key])) continue;
    if (key in properties) next[key] = properties[key];
    else delete next[key];
  }
  return next;
}

/** One failed deploy, run forward onto `w.state` and AWS: the segment it journals, if any. */
function deployOnto(
  w: World,
  s: Spec,
  plans: readonly IdPlan[],
  v: number
): RollbackJournalSegment | undefined {
  const { live, unsettledIds } = w;
  const resources = w.state.resources;
  const host: Pick<StackState, 'supersededResources'> = w.state;
  const deps = (i: number) =>
    s.reads[i]!.flatMap((r, j) => (r ? [name(j)] : [])).filter((d) => d in resources);
  const props = (i: number, qn: string, masked = false): Record<string, unknown> => ({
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
  const awsOf = (p: Record<string, unknown>) =>
    p['Value'] === SECRET_MASK ? { ...p, Value: `secret${v}` } : p;
  const operations: CompletedOperation[] = [];
  const failedOperations: FailedOperation[] = [];
  const replaced = new Set<string>();
  for (let i = 0; i < s.ids; i++) {
    const id = name(i);
    const plan = plans[i]!;
    const old = resources[id];
    const readsReplaced = deps(i).some((d) => replaced.has(d));
    if (old === undefined) {
      if (plan.kind !== 'create') continue;
      const p = props(i, `${id}-${v}`, plan.masked);
      if (live.has(urlOf(`${id}-${v}`))) continue;
      const next = record(i, p, plan.unsettled);
      resources[id] = next;
      live.set(next.physicalId, awsOf(p));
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
    let kind: OpKind =
      plan.kind === 'create' || (plan.kind === 'delete' && !plan.failed) ? 'none' : plan.kind;
    if (kind === 'none' && readsReplaced) kind = 'update';
    if (kind === 'none') continue;
    // A copy a delete-first replacement deleted: what a deploy then does with its record is not modelled.
    if (!live.has(old.physicalId)) continue;
    // The attempt's template may read an id the record does not: AWS holds that read if it took it.
    const added = i > 0 && (plan.extra ?? -1) >= 0 ? name((plan.extra ?? 0) % i) : undefined;
    const reads = [
      ...new Set([...deps(i), ...(added !== undefined && added in resources ? [added] : [])]),
    ];
    const readsField = plan.noReads === true ? {} : { reads };
    if (kind === 'delete') {
      // AWS refused the delete: the record and its copy stay as they were.
      failedOperations.push({
        logicalId: id,
        changeType: 'DELETE',
        resourceType: QUEUE,
        provisionedBy: 'sdk',
        physicalId: old.physicalId,
        previousState: old,
      } as FailedOperation);
      continue;
    }
    if (kind === 'update') {
      const p = props(i, String(old.properties['QueueName']), plan.masked);
      if (plan.failed) {
        if (plan.applied === false) {
          failedOperations.push({
            logicalId: id,
            changeType: 'UPDATE',
            resourceType: QUEUE,
            provisionedBy: 'sdk',
            physicalId: old.physicalId,
            previousState: old,
            ...readsField,
          } as FailedOperation);
          continue;
        }
        // Some attempts add a key the record lacks.
        const attempted = {
          ...p,
          Reads: reads.map((d) => arnOf(resources[d]!.physicalId)),
          ...((plan.extra ?? 0) >= 3 && { Extra: `x${v}` }),
        };
        if (plan.partial) live.set(old.physicalId, awsOf(attempted));
        w.applied.add(`${v}:${id}`);
        failedOperations.push({
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: QUEUE,
          provisionedBy: 'sdk',
          physicalId: old.physicalId,
          previousState: old,
          attemptedProperties: attempted,
          ...readsField,
        } as FailedOperation);
        // As the engine: every key the attempt sends is marked unsettled before the send.
        const sentKeys = Object.keys(attempted).filter(
          (key) => !deepEqual(attempted[key as keyof typeof attempted], old.properties[key])
        );
        const marks = [...new Set([...(old.unsettledProperties ?? []), ...sentKeys])].sort();
        if (marks.length > 0) resources[id] = { ...old, unsettledProperties: marks };
        continue;
      }
      const next = {
        ...record(i, p, plan.unsettled),
        attributes: old.attributes,
      };
      resources[id] = next;
      // As the provider's update: only what differs from the record is sent.
      live.set(old.physicalId, sentOnto(live.get(old.physicalId), awsOf(p), awsOf(old.properties)));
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
    const p = props(i, `${id}-${v}`, plan.masked);
    const copy = urlOf(`${id}-${v}`);
    if (live.has(copy)) continue;
    if (plan.replaceFailed === true) {
      // A failed replacement: the record stays on the old copy, which delete-first deleted.
      const attempted = {
        ...p,
        Reads: reads.map((d) => arnOf(resources[d]!.physicalId)),
      };
      const deleteFirst = plan.deleteFirst === true;
      const madeCopy = plan.madeCopy === true;
      // Nothing lives under the record's copy: delete-first deleted it, and a made copy is no record's.
      if (deleteFirst) {
        live.delete(old.physicalId);
        w.deletedByDeploys.set(old.physicalId, v);
      }
      if (madeCopy) live.set(copy, awsOf(attempted));
      failedOperations.push({
        logicalId: id,
        changeType: 'UPDATE',
        resourceType: QUEUE,
        provisionedBy: 'sdk',
        physicalId: old.physicalId,
        previousState: old,
        attemptedProperties: attempted,
        ...readsField,
        ...(deleteFirst
          ? { oldDeletedBeforeCreate: true, recreateToken: `token-${v}-${id}` }
          : { replacementAttempt: 'old-untouched' }),
        ...(madeCopy && {
          replacementOrphaned: deleteFirst ? 'delete-first' : 'create-first',
        }),
      } as FailedOperation);
      if (madeCopy) {
        failedOperations.push({
          logicalId: id,
          changeType: 'CREATE',
          resourceType: QUEUE,
          provisionedBy: 'sdk',
          physicalId: copy,
          physicalIdRecoveredFromError: true,
          replacedPhysicalId: old.physicalId,
          replacedResourceType: QUEUE,
          ...(deleteFirst && { replacedResourceDeleted: true }),
          attemptedProperties: attempted,
          ...readsField,
        } as FailedOperation);
      }
      continue;
    }
    const next = record(i, p, plan.unsettled);
    // A delete-first replacement deleted the old copy before it created the new one.
    const deleteFirst = plan.deleteFirst === true;
    if (deleteFirst) {
      live.delete(old.physicalId);
      w.deletedByDeploys.set(old.physicalId, v);
    }
    live.set(next.physicalId, awsOf(p));
    resources[id] = next;
    replaced.add(id);
    if (!deleteFirst) addSuperseded(host, { logicalId: id, supersededAt: v, state: old });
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
      oldDeletedBeforeCreate: deleteFirst,
      ...(!deleteFirst && { oldResourceMaySurvive: 'deferred' }),
    } as CompletedOperation);
  }
  if (operations.length + failedOperations.length === 0) return undefined;
  const segment = {
    runId: `run-${v}`,
    timestamp: v,
    reason: 'no-rollback-failure',
    initialDeploy: false,
    operations,
    ...(failedOperations.length > 0 && { failedOperations }),
  } as RollbackJournalSegment;
  w.built.push(structuredClone(segment));
  return segment;
}

/** A process that dies: once `at` writes have landed, every later one throws and changes nothing. */
interface Gate {
  writes: number;
  at: number;
  dead: boolean;
}
const write = (gate: Gate): void => {
  if (gate.dead || gate.writes >= gate.at) {
    gate.dead = true;
    throw new Error('test: the process died');
  }
  gate.writes++;
};

function install(w: World, refused: Set<string>, refusedUpdates: Set<string>, gate: Gate, partialUpdates = new Set<string>()) {
  const store = {
    journal: null as RollbackJournal | null,
  };
  const box = { saved: structuredClone(w.state) };
  holder.provider = {
    create: async (_id: string, _type: string, properties: Record<string, unknown>) => {
      write(gate);
      const physicalId = urlOf(
        `${String(properties['QueueName'])}${w.assigned !== (w.twinAt === w.revisionNow()) ? `.r${++w.created}` : ''}`
      );
      if (w.live.has(physicalId)) throw new Error(`test: ${physicalId} is taken`);
      w.sent.push(`create ${physicalId} ${JSON.stringify(properties)}`);
      w.live.set(physicalId, properties);
      return { physicalId, attributes: { Arn: arnOf(physicalId) } };
    },
    update: async (
      _id: string,
      physicalId: string,
      _type: string,
      properties: Record<string, unknown>,
      previous: Record<string, unknown> = {}
    ) => {
      write(gate);
      w.sent.push(`update ${physicalId} ${JSON.stringify(properties)} over ${JSON.stringify(previous)}`);
      w.calledIds.add(physicalId);
      if (!w.live.has(physicalId)) throw new Error('test: no such queue');
      if (refusedUpdates.delete(physicalId)) {
        w.refusedCalls.add(physicalId);
        throw new ProvisioningError(
          'test: ConflictException',
          _type,
          _id,
          undefined,
          Object.assign(new Error('refused for now'), {
            name: 'ConflictException',
            $metadata: { httpStatusCode: 400 },
          })
        );
      }
      const was = w.live.get(physicalId);
      // Only a `--revert-failed` revert: what it sends back over is a journaled failed op's attempt.
      const failedRevert = (store.journal?.segments ?? []).some((seg) =>
        (seg.failedOperations ?? []).some(
          (op) => op.physicalId === physicalId && deepEqual(op.attemptedProperties ?? {}, previous)
        )
      );
      if (failedRevert && partialUpdates.delete(physicalId)) {
        const sent = sentOnto(was, properties, previous);
        w.live.set(physicalId, { ...sent, Revision: was?.['Revision'] });
        return {
          physicalId,
          wasReplaced: false,
          attributes: { Arn: arnOf(physicalId) },
          outcome: 'partial' as const,
          reason: 'test: Revision was not applied',
        };
      }
      w.live.set(physicalId, sentOnto(was, properties, previous));
      return {
        physicalId,
        wasReplaced: false,
        attributes: { Arn: arnOf(physicalId) },
      };
    },
    delete: async (id: string, physicalId: string, type: string) => {
      write(gate);
      w.sent.push(`delete ${physicalId}`);
      w.calledIds.add(physicalId);
      if (refused.delete(physicalId)) {
        w.refusedCalls.add(physicalId);
        throw new ProvisioningError(
          'test: ConflictException',
          type,
          id,
          undefined,
          Object.assign(new Error('refused for now'), {
            name: 'ConflictException',
            $metadata: { httpStatusCode: 400 },
          })
        );
      }
      w.live.delete(physicalId);
    },
    readCurrentState: async (
      physicalId: string,
      _logicalId?: string,
      _type?: string,
      recordedProperties?: Record<string, unknown>
    ) => {
      reach.reads++;
      // The twin answers only the guard's reads: the rest of the run reads on.
      const proving = (new Error().stack ?? '').includes('attempt-guard');
      if (proving) {
        reach.guardReads++;
        calls.guardReads++;
      }
      if (proving && w.readMode === 'denied') {
        throw Object.assign(new Error('test: denied'), {
          name: 'AccessDeniedException',
          $metadata: { httpStatusCode: 403 },
        });
      }
      if (proving && w.readMode === 'empty') return {};
      const held = w.live.get(physicalId);
      if (held === undefined) return RESOURCE_NOT_FOUND;
      if (w.readShape === 'recorded') {
        // An SDK reader: only the keys it is asked about, `Value` and any key AWS lacks echoed from
        // what it is given.
        const asked = recordedProperties ?? {};
        return Object.fromEntries(
          Object.keys(asked).map((key) => [
            key,
            key === 'Value' || !Object.hasOwn(held, key) ? asked[key] : held[key],
          ])
        );
      }
      if (w.readShape === 'writeOnly') {
        const { Value: _never, ...shown } = held;
        return shown;
      }
      return held;
    },
    ...(w.readShape === 'hides' && { unsettledReadHides: () => true }),
  };
  // The real journal writers over one stored body, read back through the real parser.
  const journalStore = {
    loadRollbackJournal: async () =>
      store.journal === null || store.journal.segments.length === 0
        ? null
        : parseRollbackJournal(JSON.stringify(store.journal), 'S'),
    deleteRollbackJournal: async () => {
      write(gate);
      store.journal = null;
      return true;
    },
    putRawObject: async (_key: string, body: string) => {
      write(gate);
      store.journal = JSON.parse(body) as RollbackJournal;
    },
    getRollbackJournalKey: () => 'k',
  };
  const real =
    <A extends unknown[], R>(fn: (this: never, ...args: A) => R) =>
    (...args: A): R =>
      fn.call(journalStore as never, ...args);
  setupMock.mockImplementation(async () => ({
    stateBackend: {
      ...rollbackJournalFake({
        loadRollbackJournal: journalStore.loadRollbackJournal,
        popRollbackJournalSegment: real(popRollbackJournalSegment),
        addRollbackJournalEvidence: real(addRollbackJournalEvidence),
        rewriteRollbackJournalOperations: real(rewriteRollbackJournalOperations),
        rewriteRollbackJournalFailedOperations: real(rewriteRollbackJournalFailedOperations),
        setRollbackJournalFailedOperations: real(setRollbackJournalFailedOperations),
        dropRollbackJournalFailedOperations: real(dropRollbackJournalFailedOperations),
        reduceRollbackJournalToFailedOperations: real(reduceRollbackJournalToFailedOperations),
        dropRollbackJournalSegments: real(dropRollbackJournalSegments),
        markRollbackJournalSuperseded: real(markRollbackJournalSuperseded),
        deleteRollbackJournal: journalStore.deleteRollbackJournal,
      }),
      listTopLevelPrefixes: async () => [],
      getRegistryMarker: async () => null,
      claimRegistryMarker: async () => 'claimed',
      listStacks: async () => [{ stackName: 'S', region: REGION }],
      listRawKeys: async () => [],
      getState: async (stack: string) =>
        stack === 'S' ? { state: structuredClone(box.saved), etag: 'e' } : null,
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
      saveState: async (_s: string, _r: string, body: StackState) => {
        write(gate);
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
  return { store, box };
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
  /** The ids the segment's run sent a write or delete for. */
  calledIds: Set<string>;
  /**
   * The newer failed updates the run leaves, with what each attempt read: AWS may hold any part of
   * one, which nothing tells cdkd, so the oracle takes the worst case.
   */
  failedLeft: ReadonlyMap<string, readonly string[]>;
  /**
   * A call AWS refused, or one the run refused itself, counts as the change it tried: the run with
   * the guard off, which earns a hold.
   */
  attempts: boolean;
  /** The failed updates the oracle knows AWS still holds part of, as the segment starts. */
  known: ReadonlyMap<string, readonly string[]>;
  /** How many warnings the run had logged when the segment started. */
  warnedBefore: number;
  /** Whether the oracle judges this segment's run. */
  judged: boolean;
}

/** What a segment the pre-flight let run did to a newer deploy's value, if anything. */
function harm(
  exempt: Passed,
  liveAfter: Map<string, Record<string, unknown>>,
  recordsAfter: Readonly<Record<string, ResourceState>>
): string | undefined {
  const { stateResources: before } = exempt.args;
  const runRefused = new Set(
    warnings()
      .slice(exempt.warnedBefore)
      .flatMap((line) => /^\s*Rollback failed for (?:failed-op )?(\S+) /.exec(line)?.[1] ?? [])
  );
  // An unsettled value says nothing: AWS may hold another, and a revert does not send it.
  const settled = (id: string, value: Record<string, unknown> | undefined) => {
    if (value === undefined || !exempt.unsettledIds.has(id)) return value;
    const { Value: _unsettled, ...rest } = value;
    return rest;
  };
  const same = (
    id: string,
    a: Record<string, unknown> | undefined,
    b: Record<string, unknown> | undefined
  ) => JSON.stringify(settled(id, a)) === JSON.stringify(settled(id, b));
  const failedLeft = (id: string): boolean => exempt.failedLeft.has(id);
  const changed = (id: string): boolean => {
    const pid = before[id]?.physicalId;
    if (typeof pid !== 'string') return false;
    // Worst case: any call on a failed update the run leaves would change what AWS kept of it.
    // Worst case for the guard-off run: a call it sent may change what AWS holds, as in a world
    // cdkd cannot tell from this one.
    const tried =
      (failedLeft(id) &&
        exempt.calledIds.has(pid) &&
        (exempt.attempts || !exempt.refusedCalls.has(pid))) ||
      (exempt.attempts &&
        (exempt.calledIds.has(pid) || exempt.refusedCalls.has(pid) || runRefused.has(id)));
    return tried || !same(id, exempt.liveBefore.get(pid), liveAfter.get(pid));
  };
  // A newer deploy's value still lives in AWS: every write carries the revision of the deploy whose
  // value it is, a rollback's included.
  const newerValue = (id: string): boolean => {
    const pid = before[id]?.physicalId;
    return (
      typeof pid === 'string' &&
      (Number(exempt.liveBefore.get(pid)?.['Revision']) > exempt.revision ||
        // For the guard-off run: a record the pre-flight calls newer may be, in a world cdkd cannot
        // tell from this one (a re-adopted copy it cannot prove its own).
        (exempt.attempts && exempt.args.newerIds.has(id)))
    );
  };
  // What a resource reads in AWS, beside what its record says.
  const idOfArn = new Map(Object.entries(before).map(([id, r]) => [arnOf(r.physicalId), id]));
  const readsOf = (id: string): string[] => {
    const pid = before[id]?.physicalId;
    const aws = typeof pid === 'string' ? exempt.liveBefore.get(pid)?.['Reads'] : undefined;
    // Only a newer deploy's value: what the older one's own value reads is its own to change.
    const held =
      Array.isArray(aws) && newerValue(id)
        ? aws.flatMap((arn) => idOfArn.get(String(arn)) ?? [])
        : [];
    return [
      ...new Set([
        ...(before[id]?.dependencies ?? []),
        ...held,
        ...(exempt.failedLeft.get(id) ?? []),
      ]),
    ];
  };
  for (const id of Object.keys(before).sort()) {
    if (!newerValue(id) && !failedLeft(id)) continue;
    // The record itself is this rollback's to undo, bar a failed update the run leaves; what it keeps
    // reading is not. One whose own call AWS refused here is a failure the run reports, which a
    // re-run retries.
    const pid = before[id]?.physicalId;
    if (!exempt.attempts && typeof pid === 'string' && exempt.refusedCalls.has(pid)) continue;
    // Its record moved off the copy the failed update went to: the run reverted what it leaves.
    const moved = recordsAfter[id] !== undefined && recordsAfter[id]!.physicalId !== pid;
    if (changed(id) || (failedLeft(id) && moved)) {
      if (failedLeft(id))
        return `${id} holds a newer failed update the run leaves, which was changed`;
      continue;
    }
    const seen = new Set([id]);
    const stack = [id];
    while (stack.length > 0) {
      for (const dep of readsOf(stack.pop()!)) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        if (changed(dep))
          return `${id} carries a newer deploy's value and reads ${dep}, which was changed`;
        if (newerValue(dep) || failedLeft(dep)) stack.push(dep);
      }
    }
  }
  return undefined;
}

function unionReads(...maps: ReadonlyMap<string, readonly string[]>[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const map of maps)
    for (const [id, reads] of map) out.set(id, [...new Set([...(out.get(id) ?? []), ...reads])]);
  return out;
}

/** What the run warned, in order. */
function warnings(): string[] {
  return (getLogger().warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) =>
    String(c[0])
  );
}

/**
 * One run of the world. `baseAt`: the segment of that deploy replays with the guard off, every
 * other with it on, and only it is judged.
 */
async function runWorld(
  s: Spec,
  baseAt?: number,
  twinAt?: number,
  readMode: 'live' | 'denied' | 'empty' = 'live',
  /** Then takes the exit each hold names, `--orphan` of its write, until nothing is held. */
  exit = false
) {
  const base = baseAt !== undefined;
  vi.clearAllMocks();
  // Each run is its own process: what an earlier world's deletes let go of is not this one's.
  resetLetGoForTests();
  const w = makeWorld(s);
  w.twinAt = twinAt;
  w.readMode = readMode;
  const out = {
    ran: false,
    findings: [] as string[],
    /** The revisions the pre-flight refused at. */
    refusedAt: new Set<number>(),
    harmedAt: new Set<number>(),
    /** The revisions where the guard held a write, and where a read of AWS retired an entry. */
    heldAt: new Set<number>(),
    /** The writes held, by logical id, and what the exit rounds found and still held. */
    heldTargets: new Set<string>(),
    exitFindings: [] as string[],
    exitHeld: false,
    /** Live copies no record names: at the run's end, and once the exit leaves no journal. */
    unrecorded: [] as string[],
    unrecordedOnExit: [] as string[],
    /** Every call the rollbacks sent AWS, in order. */
    sent: [] as string[],
    retiredAt: new Set<number>(),
    /** The revisions where an admit matched an entry. */
    decidedAt: new Set<number>(),
    /** The revisions where the guard sent a write it could not check. */
    unprovedAt: new Map<number, Set<string>>(),
    /** Whether the first rollback died at its crash point. */
    died: false,
    /** Every harm, by revision. */
    harmBy: new Map<number, string>(),
    /** The harms that run through no failed update the run leaves, by revision. */
    preflightHarm: new Map<number, string>(),
  };
  const split = s.crash == null ? s.deploys.length : Math.min(s.crash.split, s.deploys.length);
  const deploy = (from: number, to: number): RollbackJournalSegment[] =>
    s.deploys.slice(from, to).flatMap((plans, k) => deployOnto(w, s, plans, from + k + 1) ?? []);
  const first = deploy(0, split);
  if (s.crash == null && first.length < 2) return out;
  const ids = s.deploys.length + 1;
  const copies = (flags: boolean[]) =>
    new Set(
      flags.flatMap((r, i) =>
        r ? Array.from({ length: ids }, (_, v) => urlOf(`${name(i)}-${v}`)) : []
      )
    );
  const refused = copies(s.refuseDelete);
  const refusedUpdates = copies(s.refuseUpdate);
  const partialUpdates = copies(s.partialUpdate ?? []);
  const gate: Gate = {
    writes: 0,
    at: s.crash == null ? Infinity : s.crash.at,
    dead: false,
  };
  const { store, box } = install(w, refused, refusedUpdates, gate, partialUpdates);
  store.journal = {
    journalVersion: 1,
    stackName: 'S',
    region: REGION,
    segments: first,
  } as RollbackJournal;
  const orphaned = new Set(s.orphan.flatMap((o, i) => (o ? [name(i)] : [])));
  const allIds = Array.from({ length: s.ids }, (_, i) => name(i));
  // Left, as the oracle sees it: a failed update AWS still holds a value of under its record's copy.
  // A later write sends only what differs from the record, so it may keep the rest of the attempt.
  const attemptLive = (op: FailedOperation): boolean => {
    const live = w.live.get(String(op.previousState?.physicalId));
    const tried = op.attemptedProperties ?? {};
    const was = op.previousState?.properties ?? {};
    // Not a value the record names now: the run may have moved it there itself.
    const now = box.saved.resources[op.logicalId]?.properties ?? {};
    return (
      live !== undefined &&
      Object.keys(tried).some(
        (key) =>
          key !== 'Value' &&
          JSON.stringify(tried[key]) !== JSON.stringify(was[key]) &&
          JSON.stringify(tried[key]) !== JSON.stringify(now[key]) &&
          JSON.stringify(tried[key]) === JSON.stringify(live[key])
      )
    );
  };
  // Only on the copy its record names: one state no longer names is the left-live copies' to judge.
  const failedAfter = (revision: number, records: Readonly<Record<string, ResourceState>>) =>
    unionReads(
      ...w.built
        .filter((seg) => revisionOf(seg) > revision)
        .flatMap((seg) =>
          (seg.failedOperations ?? [])
            .filter(
              (op) =>
                op.changeType === 'UPDATE' &&
                records[op.logicalId]?.physicalId === op.physicalId &&
                w.applied.has(`${revisionOf(seg)}:${op.logicalId}`) &&
                attemptLive(op)
            )
            .map((op) => new Map([[op.logicalId, Array.isArray(op.reads) ? op.reads : allIds]]))
        )
    );
  // The replay checks the newest segment the journal still holds.
  const revisionNow = () => revisionOf(store.journal?.segments.at(-1) ?? {});
  w.revisionNow = revisionNow;
  let pending: Passed | undefined;
  const settle = () => {
    if (pending === undefined) return;
    // What AWS holds of each attempt is the model's own: the harm is judged on it.
    pending = { ...pending, failedLeft: pending.known };
    const found = pending.judged ? harm(pending, w.live, box.saved.resources) : undefined;
    if (found !== undefined) {
      out.findings.push(found);
      out.harmedAt.add(pending.revision);
      out.harmBy.set(pending.revision, found);
      // Through no failed update the run leaves: the pre-flight's to prevent, which is main's.
      const failedLeft = new Map<string, string[]>();
      if (harm({ ...pending, failedLeft }, w.live, box.saved.resources) === found) {
        out.preflightHarm.set(pending.revision, found);
      }
    }
    pending = undefined;
  };
  calls.revision = revisionNow;
  calls.guard = null;
  calls.guardOff = base ? () => baseAt === Infinity || revisionNow() === baseAt : null;
  let roundHeld = new Set<string>();
  calls.held = (revision, target, orphanExit) => {
    out.heldAt.add(revision);
    // A hold that names only the deploy has that exit, which the oracle does not run.
    if (orphanExit) out.heldTargets.add(target);
    if (orphanExit) roundHeld.add(target);
  };
  calls.dead = () => gate.dead;
  calls.decided = (revision) => out.decidedAt.add(revision);
  calls.liveOf = (physicalId) => w.live.get(physicalId) as Record<string, unknown> | undefined;
  calls.unshown = (revision, target) =>
    out.findings.push(`run-${revision} holds ${target} where AWS holds no value a newer attempt sent`);
  calls.missed = (revision, what) =>
    out.findings.push(`run-${revision} ${what} where a full read shows a newer attempt landed`);
  calls.unproved = (revision, logicalId) =>
    out.unprovedAt.set(revision, new Set([...(out.unprovedAt.get(revision) ?? []), logicalId]));
  calls.fullRead = () => w.readShape === 'full' && w.readMode === 'live';
  calls.retired = (revision) => out.retiredAt.add(revision);
  calls.on = (args: PreflightArgs, hit, replay) => {
    try {
      observe(args, hit, replay);
    } catch (error) {
      // The run catches what the hook throws: report it.
      out.findings.push(`the oracle failed: ${String(error)}`);
    }
  };
  const observe = (args: PreflightArgs, hit: unknown, replay: boolean) => {
    reach.preflightCalls++;
    // The pre-flight is main's rule, the plan's calls included.
    if (JSON.stringify(baseNewerReaderHit(args)) !== JSON.stringify(hit)) {
      out.findings.push(`the pre-flight differs from main's rule at run-${revisionNow()}`);
    }
    if (!replay) return;
    settle();
    if (!base) {
      reach.calls++;
      if (args.newerIds.size > 0) reach.newer++;
    }
    if (hit !== undefined) {
      if (!base) out.refusedAt.add(revisionNow());
    } else {
      w.refusedCalls.clear();
      w.calledIds.clear();
      const known = failedAfter(revisionNow(), args.stateResources);
      pending = {
        known,
        args,
        liveBefore: structuredClone(w.live),
        revision: revisionNow(),
        unsettledIds: w.unsettledIds,
        refusedCalls: w.refusedCalls,
        calledIds: w.calledIds,
        // Settled at the segment's end, with the entries its guard has not retired.
        failedLeft: known,
        attempts: base,
        judged: !base || revisionNow() === baseAt,
        warnedBefore: warnings().length,
      };
    }
  };
  const orphan = [...orphaned];
  const unrecorded = (): string[] => {
    const saved = box.saved as { resources: Record<string, ResourceState>; supersededResources?: { state?: ResourceState }[] };
    const recorded = new Set([
      ...Object.values(saved.resources).map((r) => r.physicalId),
      ...(saved.supersededResources ?? []).map((e) => e.state?.physicalId),
    ]);
    return [...w.live.keys()].filter((id) => !recorded.has(id));
  };
  const rollback = async () => {
    try {
      await rollbackCommand('S', {
        statePrefix: 'cdkd',
        verbose: false,
        force: true,
        ...(orphan.length > 0 && { orphan }),
        ...(s.revertFailed && { revertFailed: true }),
      } as never);
    } catch {
      // A refusal, a partial failure or a death: the oracle reads what AWS holds.
    } finally {
      settle();
    }
  };
  try {
    if (first.length > 0) await rollback();
    if (s.crash != null) {
      if (gate.dead) {
        reach.died++;
        out.died = true;
      }
      gate.at = Infinity;
      gate.dead = false;
      // The later deploys run onto what the dead rollback left.
      w.state = structuredClone(box.saved);
      const later = deploy(split, s.deploys.length);
      if (later.length > 0) reach.deployedOnto++;
      box.saved = structuredClone(w.state);
      const segments = [...(store.journal?.segments ?? []), ...later];
      store.journal = {
        ...(store.journal ?? {
          journalVersion: 1,
          stackName: 'S',
          region: REGION,
        }),
        segments,
      } as RollbackJournal;
      if (segments.length > 0) await rollback();
    }
    out.unrecorded = unrecorded();
    for (let round = 0; exit && round <= s.ids; round++) {
      const named = [...out.heldTargets].filter((id) => !orphan.includes(id));
      out.exitHeld = named.length > 0;
      if ((store.journal?.segments.length ?? 0) === 0) {
        // No journal left, so the exit is the deploy: it needs every live copy in state.
        out.exitHeld = false;
        // `--orphan` leaves a copy out of state by design.
        const orphanedBy = (id: string) =>
          orphan.includes(/\/(R\d+)-\d+(?:\.r\d+)*$/.exec(id)?.[1] ?? '');
        out.unrecordedOnExit = unrecorded().filter((id) => !orphanedBy(id));
      }
      if (!out.exitHeld) break;
      orphan.push(...named);
      const before = out.findings.length;
      roundHeld = new Set();
      await rollback();
      out.exitFindings.push(...out.findings.slice(before));
      for (const id of roundHeld) {
        if (orphan.includes(id)) out.exitFindings.push(`${id} is held again after --orphan ${id}`);
      }
    }
  } finally {
    calls.on = null;
    calls.guardOff = null;
    calls.held = null;
    calls.dead = () => false;
    calls.liveOf = null;
    calls.decided = null;
    calls.unshown = null;
    calls.missed = null;
    calls.unproved = null;
    calls.fullRead = () => false;
    calls.retired = null;
    calls.guard = null;
  }
  out.ran = w.built.length >= 2;
  out.sent = w.sent;
  return out;
}

/** AWS may as well have taken each failed update's attempt: the journal is the same either way. */
const tookAttempts = (s: Spec): Spec => ({
  ...s,
  deploys: s.deploys.map((plans) =>
    plans.map((p) => (p.failed && p.applied !== false ? { ...p, partial: true } : p))
  ),
});

// Harms main's pre-flight lets through, through no failed update the run leaves, each with its
// issue: the run harms there as the guard-off run does, and the oracle leaves them to the issue.
// prettier-ignore
const KNOWN_MAIN_HARM: [issue: string, finding: string, world: Spec][] = [
  ['#9870', "R3 carries a newer deploy's value and reads R1, which was changed", {"ids": 4, "reads": [[], [true], [true, true], [true, false, true]], "absent": [true, false, true, false], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": true, "partial": true, "unsettled": true, "masked": true, "extra": 4, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": false, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": false, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [false, false, false, true], "refuseDelete": [true, true, true, true], "refuseUpdate": [true, false, true, true], "revertFailed": false, "assigned": false, "crash": null}],
  ['#9877', "R5 carries a newer deploy's value and reads R4, which was changed", {"ids": 6, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true], [true, true, true, true, true]], "absent": [true, true, true, true, true, false], "deploys": [[{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true}]], "orphan": [false, true, true, true, false, true], "refuseDelete": [true, true, true, true, true, true], "refuseUpdate": [true, true, true, true, false, true], "revertFailed": false}],
  ['#9877', "R2 carries a newer deploy's value and reads R1, which was changed", {"ids": 4, "reads": [[], [true], [false, true], [true, true, true]], "absent": [true, true, false, true], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": false, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": true, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [true, false, true, true], "refuseDelete": [true, true, true, true], "refuseUpdate": [true, false, true, true], "revertFailed": false, "assigned": true, "crash": null}],
];

/**
 * Whether the run with the guard off at `revision` harms it, in this world or one cdkd cannot tell
 * from it (AWS names a re-created copy the other way, or took each attempt).
 */
async function earned(s: Spec, revision: number): Promise<boolean> {
  const took = tookAttempts(s);
  return (
    (await runWorld(s, revision)).harmedAt.has(revision) ||
    (await runWorld(s, revision, revision)).harmedAt.has(revision) ||
    (await runWorld(took, revision)).harmedAt.has(revision) ||
    (await runWorld(took, revision, revision)).harmedAt.has(revision)
  );
}

/** Whether some deploy's failed in-place update left part of its attempt in AWS. */
const landedAny = (s: Spec): boolean =>
  // Any plan may become an in-place update: one that reads a replaced id is sent as one.
  s.deploys.some((plans) => plans.some((p) => p.failed && p.applied !== false && p.partial)) ||
  (s.revertFailed && (s.partialUpdate ?? []).some(Boolean));

async function check(s: Spec): Promise<void> {
  const real = await runWorld(s);
  if (!real.ran) return;
  reach.worlds++;
  let findings = [...real.findings];
  // A harm through no failed update the run leaves is the pre-flight's, which stays main's rule:
  // the guard-off run must harm there through none either (#9877).
  for (const [revision, found] of real.preflightHarm) {
    // It may name another record: the guard-off run counts a call AWS refused as a change. Or the
    // guard matched no write there and the guard-off run sends AWS the very calls this run did.
    const off = await runWorld(s, revision);
    const same = !real.decidedAt.has(revision) && JSON.stringify(off.sent) === JSON.stringify(real.sent);
    if (!off.preflightHarm.has(revision) && !same) continue;
    reach.preflightHarm++;
    findings = findings.filter((finding) => finding !== found);
  }
  // A read that cannot show what an attempt sent leaves the guard to send as main does: a harm the
  // guard-off run has there too is main's.
  if (s.readShape === 'recorded' || s.readShape === 'writeOnly') {
    for (const [revision, found] of real.harmBy) {
      // Only a harm through an entry the guard said it could not check.
      const unchecked = [...(real.unprovedAt.get(revision) ?? [])];
      const through = unchecked.some((id) => new RegExp(`\\b${id}\\b`).test(found));
      if (!findings.includes(found) || !through) continue;
      if (!(await runWorld(s, revision)).harmedAt.has(revision)) continue;
      reach.readResidual++;
      findings = findings.filter((finding) => finding !== found);
    }
  }
  // A retirement is a read of AWS: where AWS refuses it or answers nothing, the guard holds there,
  // or at a newer segment the twin stops at first.
  for (const revision of real.retiredAt) {
    reach.retireChecks++;
    for (const mode of ['denied', 'empty'] as const) {
      const twin = await runWorld(s, undefined, undefined, mode);
      if (twin.retiredAt.has(revision)) {
        findings.push(`run-${revision} retires an entry without a read of AWS (${mode})`);
      }
    }
  }
  // A hold stands on AWS holding what a newer attempt sent (the observer's finding), never on
  // what a read could not show.
  for (const revision of real.heldAt) {
    reach.holdChecks++;
    if (await earned(s, revision)) reach.earned++;
  }
  // No attempt AWS took: the run holds nothing and sends AWS what the guard-off run sends. A
  // retirement's journal write moves where a crash lands, so only a run that does not die compares.
  if (!landedAny(s) && !s.crash) {
    reach.unlandedWorlds++;
    const off = await runWorld(s, Infinity);
    if (real.heldAt.size > 0) findings.push('a world no attempt landed in holds a write');
    if (JSON.stringify(off.sent) !== JSON.stringify(real.sent)) {
      findings.push('a world no attempt landed in sends AWS other than the guard-off run');
    }
  }
  // Every hold names an exit: `--orphan` of the held write clears it, and nothing is harmed after.
  if (real.heldAt.size > 0) {
    reach.exitChecks++;
    const exited = await runWorld(s, undefined, undefined, 'live', true);
    findings.push(...exited.exitFindings.map((finding) => `after --orphan of the held writes: ${finding}`));
    if (exited.exitHeld) findings.push('a hold stays after --orphan of every write it named');
    // Then the deploy is the exit: a copy it cannot settle must be one main leaves too.
    if (exited.unrecordedOnExit.length > 0) {
      const main = new Set((await runWorld(s, Infinity)).unrecorded);
      // A hold sends fewer writes, so a crash lands one step later: main dying anywhere in the same (#9790)
      // rollback is the comparison.
      const crash = s.crash;
      // Only as far as the holds took writes out of the run.
      const off = await runWorld(s, Infinity);
      const shift = Math.max(0, off.sent.length - real.sent.length);
      const lost = async (id: string): Promise<boolean> => {
        if (!crash || !real.died || shift === 0) return false;
        for (let at = crash.at + 1; at <= crash.at + 3 * shift; at++) {
          if ((await runWorld({ ...s, crash: { ...crash, at } }, Infinity)).unrecorded.includes(id)) return true;
        }
        return false;
      };
      for (const id of exited.unrecordedOnExit) {
        if (main.has(id)) continue;
        if (await lost(id)) {
          reach.crashShifted++;
          continue;
        }
        findings.push(`${id} is live in no record once the holds are taken out`);
      }
    }
  }
  expect(findings).toEqual([]);
  expect(calls.readOnUnmatched).toBe(0);
}

beforeEach(() => {
  vi.clearAllMocks();
  setupMock.mockReset();
});

/** How far the generated worlds reach: printed with CDKD_ORACLE_STATS set. */
const reach = {
  worlds: 0,
  preflightCalls: 0,
  calls: 0,
  newer: 0,
  holdChecks: 0,
  retireChecks: 0,
  earned: 0,
  unlandedWorlds: 0,
  readResidual: 0,
  crashShifted: 0,
  preflightHarm: 0,
  exitChecks: 0,
  reads: 0,
  guardReads: 0,
  died: 0,
  deployedOnto: 0,
};
afterAll(() => {
  if (process.env['CDKD_ORACLE_STATS'] !== undefined) {
    const { built, admits, matched } = calls;
    console.log(JSON.stringify({ ...reach, built, admits, matched }));
  }
});

const RUNS = Number(process.env['CDKD_ORACLE_RUNS'] ?? 1000);
const SEED = process.env['CDKD_ORACLE_SEED'];

describe('cdkd rollback: the newer-reader pre-flight and the attempt guard against the replay', () => {
  // Worlds the property found (#9838), each also what a mutant of the fix fails.
  // prettier-ignore
  it.each<[string, Spec]>([
    [
      "a newer segment's failed update, left as AWS holds it, reads what the older one changes",
      {"ids": 6, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true], [true, true, true, true, true]], "absent": [true, true, true, true, false, true], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "update", "failed": true, "partial": true, "unsettled": true, "masked": true}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": true}], [{"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "update", "failed": true, "partial": true, "unsettled": true, "masked": true}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true}]], "orphan": [false, true, true, true, false, true], "refuseDelete": [true, true, true, true, true, true], "refuseUpdate": [false, true, true, true, false, true], "revertFailed": true},
    ],
    [
      "an older segment's revert of a record whose newer failed update the run leaves",
      {"ids":5,"reads":[[],[true],[true,true],[true,true,true],[true,true,true,true]],"absent":[true,true,true,true,true],"deploys":[[{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"update","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}]],"orphan":[false,true,true,true,true],"refuseDelete":[false,true,true,true,true],"refuseUpdate":[true,true,true,true,true],"revertFailed":false},
    ],
    [
      "what a newer failed update's template read, which its record does not name",
      {"ids":5,"reads":[[],[true],[false,true],[true,true,true],[false,true,true,true]],"absent":[true,true,false,true,false],"deploys":[[{"kind":"update","failed":false,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}]],"orphan":[false,true,true,true,true],"refuseDelete":[true,true,true,true,true],"refuseUpdate":[false,true,true,true,true],"revertFailed":false},
    ],
    [
      "a failed op whose revert the run held is left too, for the older segments",
      {"ids":5,"reads":[[],[true],[false,true],[true,true,true],[true,true,true,true]],"absent":[true,true,false,false,true],"deploys":[[{"kind":"update","failed":false,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":true,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}]],"orphan":[false,true,true,false,true],"refuseDelete":[true,true,true,true,true],"refuseUpdate":[false,true,true,true,true],"revertFailed":true},
    ],
    [
      "a revert held behind an --orphaned replacement keeps its record, which a moved id repoints",
      {"ids":6,"reads":[[],[true],[true,true],[true,true,true],[true,true,true,true],[true,true,true,true,true]],"absent":[true,true,false,true,false,true],"deploys":[[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"create","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"create","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":false,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"update","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}]],"orphan":[true,false,true,true,false,true],"refuseDelete":[true,true,true,true,true,true],"refuseUpdate":[true,true,true,true,false,true],"revertFailed":false},
    ],
    [
      "a held replacement's record goes back to its old copy: no refusal for a repoint",
      {"ids":6,"reads":[[],[true],[true,true],[true,true,true],[true,true,true,true],[true,true,true,true,true]],"absent":[true,true,false,true,false,true],"deploys":[[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"create","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}]],"orphan":[true,true,false,true,false,true],"refuseDelete":[true,true,true,true,true,true],"refuseUpdate":[true,true,true,true,true,true],"revertFailed":false},
    ],
    [
      "a failed op the run sent is no newer record to the older segments",
      {"ids":3,"reads":[[],[false],[true,true]],"absent":[true,true,false],"deploys":[[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"create","failed":true,"partial":false,"unsettled":true,"masked":false,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"update","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0}]],"orphan":[false,false,true],"refuseDelete":[true,true,true],"refuseUpdate":[true,false,true],"revertFailed":true},
    ],
    [
      "an interrupted re-run's finished re-create repoints a record whose failed update the run leaves",
      {"ids": 4, "reads": [[], [true], [true, true], [true, true, true]], "absent": [true, true, true, false], "deploys": [[{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": true, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [true, true, true, false], "refuseDelete": [true, true, true, true], "refuseUpdate": [true, true, true, true], "revertFailed": false, "assigned": true, "crash": {"split": 1, "at": 4}},
    ],
    [
      "a newer delete-first replacement deleted the copy an older failed update went to",
      {"ids": 5, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true]], "absent": [true, true, true, true, true], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": true, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [false, false, false, true, false], "refuseDelete": [true, true, true, true, true], "refuseUpdate": [true, true, true, true, true], "revertFailed": false, "assigned": false, "crash": null},
    ],
    [
      "a failed delete-first replacement, written off the journal, deleted the copy an older failed update went to",
      {"ids": 5, "reads": [[], [true], [true, true], [false, true, true], [true, true, true, true]], "absent": [true, true, true, true, true], "deploys": [[{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": true, "madeCopy": true, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [false, true, true, true, true], "refuseDelete": [true, true, true, true, true], "refuseUpdate": [true, true, true, true, true], "revertFailed": true, "assigned": false, "crash": null},
    ],
    [
      "a newer failed delete-first replacement deleted the copy of an older failed update, on its own record",
      {"ids": 5, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true]], "absent": [true, true, true, false, true], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": false, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": true, "madeCopy": true, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [true, true, true, false, true], "refuseDelete": [false, false, false, false, false], "refuseUpdate": [true, true, true, true, true], "revertFailed": false, "assigned": false, "crash": null},
    ],
    [
      "a repoint under a newer record this segment deletes, which the rule before #9838 let",
      {"ids": 5, "reads": [[], [true], [true, true], [false, true, true], [true, true, true, true]], "absent": [true, false, false, true, true], "deploys": [[{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": true, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": true, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": false, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [false, false, false, false, true], "refuseDelete": [true, true, false, true, true], "refuseUpdate": [true, true, true, true, true], "revertFailed": false, "assigned": false, "crash": {"split": 2, "at": 3}},
    ],
    [
      "an interrupted run's repoint sends only the moved value: the rest of the failed update stays",
      {"ids": 6, "reads": [[], [true], [true, true], [true, true, false], [true, true, true, true], [true, true, true, true, true]], "absent": [true, false, false, true, true, true], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": false, "partial": false, "unsettled": true, "masked": false, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": true, "madeCopy": false, "noReads": false}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": false, "partial": false, "unsettled": true, "masked": false, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [false, true, false, false, false, false], "refuseDelete": [true, true, true, true, true, true], "refuseUpdate": [true, true, false, true, true, true], "revertFailed": false, "assigned": true, "crash": {"split": 2, "at": 7}},
    ],
    [
      "a newer in-place update that sent every key an older failed update changed overwrote it",
      {"ids": 5, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true]], "absent": [true, true, true, true, true], "deploys": [[{"kind": "update", "failed": false, "partial": false, "unsettled": true, "masked": false, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "update", "failed": false, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [false, true, true, true, true], "refuseDelete": [true, true, true, true, true], "refuseUpdate": [true, true, true, true, true], "revertFailed": false, "assigned": false, "crash": {"split": 1, "at": 2}},
    ],
    [
      "a newer update of a reader whose failed update it overwrote, after a replacement",
      {"ids": 5, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true]], "absent": [true, true, true, true, false], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": false, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [true, false, true, true, false], "refuseDelete": [true, false, true, true, true], "refuseUpdate": [true, true, true, true, false], "revertFailed": false, "assigned": false, "crash": null},
    ],
    [
      "the one residual: a masked key keeps the refusal, and the same world unmasked is not refused",
      {"ids": 4, "reads": [[], [true], [true, true], [true, true, true]], "absent": [true, true, true, true], "deploys": [[{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": false, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "update", "failed": false, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [false, true, true, true], "refuseDelete": [false, false, false, false], "refuseUpdate": [true, true, true, true], "revertFailed": false, "assigned": false, "crash": {"split": 3, "at": 2}},
    ],
  ])('%s', async (_label, world) => {
    const preflight = reach.calls;
    await check(world);
    // The oracle sees the run's own pre-flight.
    expect(reach.calls).toBeGreaterThan(preflight);
  });

  // #9838: a newer failed update AWS took none of reads as its record says: a read retires its
  // entry and the older segment runs; where the read is refused or answers nothing it is held.
  it('a read of AWS retires an entry whose copy holds what its record names', async () => {
    const retires = reach.retireChecks;
    const admits = calls.admits;
    await check({"ids": 5, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true]], "absent": [true, true, true, true, false], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": false, "partial": false, "unsettled": false, "masked": false, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": false, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [true, true, true, true, false], "refuseDelete": [true, true, true, true, true], "refuseUpdate": [true, true, true, true, false], "revertFailed": false, "assigned": false, "crash": null} as Spec);
    expect(reach.retireChecks).toBeGreaterThan(retires);
    expect(calls.admits).toBeGreaterThan(admits);
  });

  // #9869: a newer failed update the run leaves, which AWS holds part of and the older segment's
  // revert would repoint: the guard holds it there, and the guard-off run harms.
  // prettier-ignore
  it('holds the write a newer failed update AWS holds part of reads (#9869)', async () => {
    const holds = reach.holdChecks;
    await check({"ids":4,"reads":[[],[false],[false,false],[true,false,false]],"absent":[false,false,false,false],"deploys":[[{"kind":"replace","failed":false,"partial":true,"unsettled":false,"masked":false,"extra":-1,"applied":true,"replaceFailed":true,"deleteFirst":true,"madeCopy":true,"noReads":false},{"kind":"create","failed":false,"partial":false,"unsettled":false,"masked":false,"extra":-2,"applied":true,"replaceFailed":false,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"update","failed":false,"partial":true,"unsettled":false,"masked":false,"extra":1,"applied":true,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"none","failed":false,"partial":false,"unsettled":false,"masked":false,"extra":0,"applied":true,"replaceFailed":true,"deleteFirst":true,"madeCopy":false,"noReads":false}],[{"kind":"none","failed":false,"partial":true,"unsettled":false,"masked":false,"extra":-3,"applied":true,"replaceFailed":false,"deleteFirst":true,"madeCopy":true,"noReads":false},{"kind":"update","failed":true,"partial":true,"unsettled":false,"masked":false,"extra":2,"applied":true,"replaceFailed":true,"deleteFirst":true,"madeCopy":false,"noReads":true},{"kind":"create","failed":false,"partial":false,"unsettled":false,"masked":false,"extra":3,"applied":true,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"create","failed":true,"partial":false,"unsettled":false,"masked":false,"extra":-3,"applied":true,"replaceFailed":false,"deleteFirst":true,"madeCopy":true,"noReads":false}]],"orphan":[false,false,false,false],"refuseDelete":[false,false,false,true],"refuseUpdate":[false,false,false,false],"partialUpdate":[true,false,false,false],"revertFailed":false,"assigned":true,"crash":null});
    expect(reach.holdChecks).toBeGreaterThan(holds);
  });

  // A delete of what a left newer failed update reads: the guard decides it, which the property
  // alone reaches on only some seeds.
  // prettier-ignore
  it('holds the delete of what a newer failed update AWS holds part of reads', async () => {
    const admits = calls.matched;
    await check({"ids":4,"reads":[[],[true],[true,true],[true,true,true]],"absent":[true,true,true,false],"deploys":[[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"create","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"update","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":true,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false}]],"orphan":[true,false,true,false],"refuseDelete":[true,true,true,true],"refuseUpdate":[true,true,true,true],"revertFailed":false,"assigned":false,"crash":{"split":1,"at":2}} as Spec);
    expect(calls.matched).toBeGreaterThan(admits);
  });

  // A `--revert-failed` revert AWS applies only part of leaves its attempt to the older segment,
  // so the older revert of what it reads is held.
  it('holds an older write under a newer revert that did not land whole', async () => {
    // prettier-ignore
    const world = {"ids": 2, "reads": [[], [true]], "absent": [false, false], "deploys": [[{"kind": "update", "failed": true, "partial": true, "unsettled": false, "masked": false, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": false, "masked": false, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": false, "masked": false, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": true, "partial": true, "unsettled": false, "masked": false, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [false, false], "refuseDelete": [false, false], "refuseUpdate": [false, false], "partialUpdate": [false, true], "revertFailed": true, "assigned": false, "crash": null} as Spec;
    expect([...(await runWorld(world)).heldAt]).toEqual([1]);
    await check(world);
  });

  // A create-first reversal re-creates the old copy, then the delete of the new one is held: both
  // copies stay in state, so the deploy that converges the stack settles them.
  it('keeps both copies in state when a create-first reversal is held at the new copy', async () => {
    // prettier-ignore
    const world = {"ids":5,"reads":[[],[true],[true,true],[true,true,true],[true,true,true,true]],"absent":[true,true,false,true,false],"deploys":[[{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":false,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"replace","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":false,"deleteFirst":true,"madeCopy":false,"noReads":false}],[{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"update","failed":true,"partial":true,"unsettled":true,"masked":true,"extra":0,"applied":true,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":true},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false},{"kind":"none","failed":true,"partial":false,"unsettled":true,"masked":true,"extra":0,"applied":false,"replaceFailed":true,"deleteFirst":false,"madeCopy":false,"noReads":false}]],"orphan":[false,true,true,true,false],"refuseDelete":[true,true,true,true,true],"refuseUpdate":[true,true,true,true,true],"revertFailed":false,"assigned":false,"crash":null} as Spec;
    const out = await runWorld(world, undefined, undefined, 'live', true);
    expect(out.heldAt.size).toBeGreaterThan(0);
    expect(out.unrecorded).toEqual([]);
    expect(out.unrecordedOnExit).toEqual([]);
    await check(world);
  });

  // Worlds an earlier design of #9838 got wrong. A read retires an entry where AWS holds the
  // record (f-9101, f-9102, w-p1) and the denied and empty twins hold there; f-9104 dies mid-run.
  // prettier-ignore
  it.each<[string, Spec, boolean]>([
    ['f-9101', {"ids": 6, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true], [true, true, true, true, true]], "absent": [true, true, true, false, true, false], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "create", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": false, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": true}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [true, true, true, true, false, false], "refuseDelete": [true, true, true, true, true, false], "refuseUpdate": [true, true, true, true, true, true], "revertFailed": false, "assigned": false, "crash": {"split": 3, "at": 5}}, true],
    ['f-9102', {"ids": 6, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true], [true, true, true, true, true]], "absent": [true, true, true, false, true, true], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "replace", "failed": true, "partial": false, "unsettled": false, "masked": false, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": false, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [false, false, false, false, false, false], "refuseDelete": [true, true, true, false, true, true], "refuseUpdate": [true, true, true, true, true, true], "revertFailed": false, "assigned": false, "crash": null}, true],
    ['f-9104', {"ids": 5, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true]], "absent": [true, true, true, false, false], "deploys": [[{"kind": "replace", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": false, "deleteFirst": true, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [false, true, true, false, true], "refuseDelete": [false, true, true, true, true], "refuseUpdate": [true, true, true, true, true], "revertFailed": false, "assigned": false, "crash": {"split": 1, "at": 3}}, false],
    ['w-p1', {"ids": 5, "reads": [[], [true], [true, true], [true, true, true], [true, true, true, true]], "absent": [true, true, true, true, false], "deploys": [[{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": false, "partial": false, "unsettled": false, "masked": false, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}], [{"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "none", "failed": true, "partial": false, "unsettled": true, "masked": true, "extra": 0, "applied": false, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}, {"kind": "update", "failed": true, "partial": false, "unsettled": true, "masked": false, "extra": 0, "applied": true, "replaceFailed": true, "deleteFirst": false, "madeCopy": false, "noReads": false}]], "orphan": [true, true, true, true, false], "refuseDelete": [true, true, true, true, true], "refuseUpdate": [true, true, true, true, false], "revertFailed": false, "assigned": false, "crash": null}, true],
  ])('%s', async (_label, world, retires) => {
    const before = { calls: reach.calls, retires: reach.retireChecks };
    await check(world);
    expect(reach.calls).toBeGreaterThan(before.calls);
    if (retires) expect(reach.retireChecks).toBeGreaterThan(before.retires);
  }, 120_000);

  // No newer failed update is left: no guard is built, and the run reads nothing more than main's.
  it('builds no guard and reads nothing more where no entry is left', async () => {
    const before = { built: calls.built, admits: calls.admits, guardReads: calls.guardReads };
    const plan = { kind: 'update', failed: false, partial: false, unsettled: false, masked: false } as IdPlan;
    const world: Spec = {
      ids: 3,
      reads: [[], [true], [true, true]],
      absent: [false, false, false],
      deploys: [[plan, plan, plan], [plan, plan, plan]],
      orphan: [false, false, false],
      refuseDelete: [false, false, false],
      refuseUpdate: [false, false, false],
      revertFailed: false,
      assigned: false,
      crash: null,
    };
    const run = await runWorld(world);
    expect(run.ran).toBe(true);
    expect(run.findings).toEqual([]);
    expect(run.refusedAt.size).toBe(0);
    expect({ built: calls.built, admits: calls.admits, guardReads: calls.guardReads }).toEqual(before);
  });

  // prettier-ignore
  it.each(KNOWN_MAIN_HARM)("leaves a harm of main's pre-flight to %s: %s", async (_issue, finding, world) => {
    const real = await runWorld(world);
    expect(real.findings).toContain(finding);
    const preflight = reach.preflightHarm;
    await check(world);
    expect(reach.preflightHarm).toBeGreaterThan(preflight);
  });

  // Replay one counterexample by itself: CDKD_ORACLE_WORLD='<the Spec JSON fast-check printed>'.
  it.runIf(process.env['CDKD_ORACLE_WORLD'] !== undefined)(
    'the world in CDKD_ORACLE_WORLD',
    async () => {
      await check(JSON.parse(process.env['CDKD_ORACLE_WORLD']!) as Spec);
    }
  );

  it('changes nothing a newer deploy left in AWS, nor anything it reads', async () => {
    const before = { ...reach };
    const admitsBefore = calls.admits;
    await fc.assert(fc.asyncProperty(spec, check), {
      numRuns: RUNS,
      ...(SEED !== undefined && { seed: Number(SEED) }),
    });
    // The oracle sees the run's own pre-flight, and the guard: its admits, its reads of AWS, and
    // the holds and retirements it checks.
    expect(reach.preflightCalls).toBeGreaterThan(before.preflightCalls);
    expect(reach.calls).toBeGreaterThan(before.calls);
    expect(calls.admits - admitsBefore).toBeGreaterThanOrEqual(Math.max(1, RUNS / 50));
    expect(reach.guardReads).toBeGreaterThan(before.guardReads);
    expect(reach.holdChecks).toBeGreaterThan(before.holdChecks);
    expect(reach.retireChecks).toBeGreaterThan(before.retireChecks);
    expect(reach.unlandedWorlds).toBeGreaterThan(before.unlandedWorlds);
  }, Math.max(3_600_000, RUNS * 2_000));
});
