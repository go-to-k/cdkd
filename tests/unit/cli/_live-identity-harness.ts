/**
 * A `cdkd rollback` world for go-to-k/cdkd#9741: the journal round-trips through the real load,
 * pop, drop and evidence writes as on S3, and the provider keeps a live map of what each id holds
 * and the identity AWS gave that copy (a role's RoleId), new on every create of the id.
 */
import { vi } from 'vite-plus/test';
import { RecordedIdentityMismatchError } from '../../../src/provisioning/recorded-identity.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  addRollbackJournalEvidence,
  dropRollbackJournalSegments,
  loadRollbackJournal,
  popRollbackJournalSegment,
  rewriteRollbackJournalOperations,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';

export const REGION = 'us-east-1';
/** A type whose provider records an identity at create and reads it live (RoleId). */
export const TYPE = 'AWS::IAM::Role';
export const Z = 'role-z';
export const D = 'role-d';
export const E = 'role-e';
/** The id the first re-create of a run answers. */
export const R = 'role-re-1';
/** The identity of the copy each id held when the world starts. */
export const idOf = (physicalId: string): string => `AROA-${physicalId}`;

export const rec = (physicalId: string, v: string, identity?: string, resourceType = TYPE): ResourceState =>
  ({
    physicalId,
    resourceType,
    properties: { DisplayName: v },
    attributes: { RoleId: identity ?? idOf(physicalId) },
    dependencies: [],
    provisionedBy: 'sdk',
  }) as ResourceState;

/** Saved links by logical id: `[from, to, identity?, replacedIdentity?]`, with main's pairs. */
export function linked(
  links: Record<string, Array<[string, string, string?, string?]>>
): Partial<RollbackJournalSegment> {
  return {
    recreatedCopies: Object.fromEntries(
      Object.entries(links).map(([logicalId, l]) => [logicalId, Object.fromEntries(l.map(([f, t]) => [f, t]))])
    ),
    recreatedLinks: Object.fromEntries(
      Object.entries(links).map(([logicalId, l]) => [
        logicalId,
        l.map(([from, to, identity, replacedIdentity]) => ({
          from,
          to,
          ...(identity !== undefined && { identity }),
          ...(replacedIdentity !== undefined && { replacedIdentity }),
        })),
      ])
    ),
  };
}

/** A link an older cdkd saved: no identity. */
export const legacyLinked = (links: Record<string, Record<string, string>>): Partial<RollbackJournalSegment> => ({
  recreatedCopies: links,
});

export const base = { logicalId: 'T', resourceType: TYPE, provisionedBy: 'sdk', reads: [] };
export const createOf = (physicalId: string, logicalId = 'T', resourceType = TYPE) =>
  ({ ...base, logicalId, resourceType, changeType: 'CREATE', physicalId, properties: { DisplayName: 'v1' } }) as CompletedOperation;
export const createD = createOf(D);

/** A delete-first replacement `from -> to`. */
export const replace = (from: string, to: string, v0: string, v1: string, logicalId = 'T') =>
  ({
    ...base,
    logicalId,
    changeType: 'UPDATE',
    physicalId: to,
    properties: { DisplayName: v1 },
    previousState: rec(from, v0),
    previousResourceType: TYPE,
    wasReplaced: true,
    oldResourceRetained: false,
    oldDeletedBeforeCreate: true,
  }) as CompletedOperation;
export const replaceDE = replace(D, E, 'v1', 'v2');
/** A create-first replacement Z -> D whose old copy Z survives (deferred delete). */
export const replaceZD = {
  ...replace(Z, D, 'v0', 'v1'),
  oldDeletedBeforeCreate: false,
  oldResourceMaySurvive: 'deferred',
} as CompletedOperation;

export const segment = (
  timestamp: number,
  operations: CompletedOperation[],
  extra: Partial<RollbackJournalSegment> = {}
): RollbackJournalSegment =>
  ({
    runId: `run-${timestamp}`,
    timestamp,
    reason: 'no-rollback-failure',
    initialDeploy: false,
    operations,
    ...extra,
  }) as RollbackJournalSegment;

export interface World {
  segments: RollbackJournalSegment[];
  resources: Record<string, ResourceState>;
  live: Array<[string, Record<string, unknown>]>;
  superseded?: StackState['supersededResources'];
}

/** S1 created T at D; S2 replaced D with E, deleting D first. */
export const defaultWorld = (): World => ({
  segments: [segment(1, [createD]), segment(2, [replaceDE])],
  resources: { T: rec(E, 'v2') },
  live: [[E, { DisplayName: 'v2' }]],
});

/** The older op of T on D, by kind, and the world around it. */
export const OLDER: Record<'CREATE' | 'replacement reversal', { op: CompletedOperation; world: Partial<World> }> = {
  CREATE: { op: createD, world: {} },
  'replacement reversal': {
    op: replaceZD,
    world: {
      live: [[Z, { DisplayName: 'v0' }]],
      superseded: [{ logicalId: 'T', supersededAt: 1, state: rec(Z, 'v0') }],
    },
  },
};

/** The older op of `kind` as S1, S2 the delete-first replacement D -> E, T on E. */
export const olderWorld = (kind: keyof typeof OLDER, extra: Partial<World> = {}): World => {
  const { op, world } = OLDER[kind];
  const w = defaultWorld();
  return {
    ...w,
    ...world,
    segments: [segment(1, [op]), w.segments[1]!],
    live: [...w.live, ...(world.live ?? [])],
    ...extra,
  };
};

export interface Options {
  world?: World;
  /** The process dies right after the n-th pop's write lands (counted across runs). */
  killAfterPop?: number | number[];
  /** The process dies before the n-th pop's write (after the state save). */
  killBeforePop?: number;
  /** The first journal PUT lands, but its acknowledgement is lost: the call throws. */
  lostFirstAck?: boolean;
  /** Every write of re-create evidence fails. */
  failEvidence?: boolean;
  /** The first `n` evidence writes fail, as a transient refusal. */
  failEvidenceTimes?: number;
  /** The id an update answers, by logical id (a handler answering another row's id). */
  answers?: Record<string, string>;
  /** Logical ids whose update reports a replacement under the same id. */
  replacesSameId?: string[];
  /** Physical ids whose delete fails. */
  failDeletes?: string[];
  /** A name-idempotent create: it answers this live id instead of making a copy. */
  createAnswers?: string | Record<string, string>;
  /** Physical ids whose delete call snapshots the saved state: what a kill there leaves. */
  snapshotAtDelete?: string[];
  /**
   * The process dies at the first delete of `id`, after AWS took it or before it was sent: no
   * write of that run lands after it. The next `run()` is a fresh process.
   */
  killAtDelete?: { id: string; sent: boolean };
  /** Someone frees and re-creates `id` right after its `after`-th identity read answers. */
  reuseAfterRead?: { id: string; after: number };
  /** An update keeps every setting it does not send. */
  mergeUpdates?: boolean;
  /** The process dies right after the first re-create evidence write lands. */
  killAfterFirstEvidence?: boolean;
}

export interface Mocks {
  holder: { provider: Record<string, unknown> };
  setupMock: ReturnType<typeof vi.fn>;
}

export function harness(mocks: Mocks, opts: Options = {}) {
  const world = opts.world ?? defaultWorld();
  const live = new Map<string, Record<string, unknown>>(world.live);
  const identities = new Map<string, string>(world.live.map(([id]) => [id, idOf(id)]));
  let minted = 0;
  let incarnations = 0;
  const identityReads: string[] = [];
  const updates: Array<{ physicalId: string; desired: Record<string, unknown> }> = [];
  const deletes: string[] = [];
  let evidenceFails = opts.failEvidence === true;
  let evidenceFailuresLeft = opts.failEvidenceTimes ?? 0;
  const guardRefusals: string[] = [];
  const atDelete = new Map<string, StackState>();
  let dead = false;
  let killedAtDelete = false;
  let killedAfterEvidence = false;
  let reusedAfterRead = false;
  let statePuts = 0;
  const stateBodies: StackState[] = [];
  let updateFault:
    | {
        id: string;
        throttle?: { reuse: Record<string, unknown>; owes?: string };
        killAfter?: boolean;
        /** Someone frees and re-creates the id right after this update lands. */
        reuseAfter?: Record<string, unknown>;
      }
    | undefined;
  const dies = (): void => {
    if (dead) throw new Error('test: killed');
  };
  mocks.holder.provider = {
    create: async (logicalId: string, _type: string, properties: Record<string, unknown>) => {
      const answer = typeof opts.createAnswers === 'string' ? opts.createAnswers : opts.createAnswers?.[logicalId];
      const physicalId = answer ?? `role-re-${++minted}`;
      live.set(physicalId, properties);
      if (answer === undefined || !identities.has(physicalId)) {
        identities.set(physicalId, `AROA-made-${++incarnations}`);
      }
      return { physicalId, attributes: { RoleId: identities.get(physicalId) } };
    },
    update: async (
      logicalId: string,
      physicalId: string,
      _type: string,
      desired: Record<string, unknown>,
      _previous?: unknown,
      context?: { markAttempted?: (path: string, items: readonly string[]) => void }
    ) => {
      if (!live.has(physicalId)) throw new Error(`test: ${physicalId} is not live`);
      const fault = updateFault?.id === physicalId ? updateFault : undefined;
      if (fault?.throttle !== undefined) {
        // The attempt sent part of the update before it failed: it owes that item.
        if (fault.throttle.owes !== undefined) context?.markAttempted?.(fault.throttle.owes, ['item-1']);
        // Someone frees and re-creates the id during the retry's backoff.
        live.set(physicalId, fault.throttle.reuse);
        identities.set(physicalId, `AROA-reused-${++incarnations}`);
        delete fault.throttle;
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
      }
      const answered = opts.answers?.[logicalId] ?? physicalId;
      updates.push({ physicalId, desired });
      // A provider that leaves an undeclared setting as it is (what a put-back sends back).
      live.set(answered, opts.mergeUpdates === true ? { ...live.get(physicalId), ...desired } : desired);
      if (fault?.reuseAfter !== undefined) {
        live.set(physicalId, fault.reuseAfter);
        identities.set(physicalId, `AROA-reused-${++incarnations}`);
        updateFault = undefined;
      }
      if (fault?.killAfter === true) {
        dead = true;
        throw new Error('test: killed');
      }
      return {
        physicalId: answered,
        wasReplaced: answered !== physicalId || opts.replacesSameId?.includes(logicalId) === true,
        attributes: {},
      };
    },
    delete: async (
      logicalId: string,
      physicalId: string,
      resourceType: string,
      _properties: unknown,
      context?: { recordedAttributes?: Record<string, unknown> }
    ) => {
      dies();
      // A role already gone: IAM answers NoSuchEntity and the provider sends nothing.
      if (!live.has(physicalId)) return;
      // The provider's delete guard: a recorded RoleId the live role no longer has stops the send.
      const recorded = context?.recordedAttributes?.['RoleId'];
      if (typeof recorded === 'string' && recorded !== identities.get(physicalId)) {
        guardRefusals.push(physicalId);
        throw new RecordedIdentityMismatchError({
          label: 'IAM role',
          resourceType,
          logicalId,
          physicalId,
          attribute: 'RoleId',
          context: context as never,
        });
      }
      if (opts.killAtDelete?.id === physicalId && !killedAtDelete) {
        killedAtDelete = true;
        if (opts.killAtDelete.sent) {
          deletes.push(physicalId);
          live.delete(physicalId);
          identities.delete(physicalId);
        }
        dead = true;
        throw new Error('test: killed');
      }
      if (opts.snapshotAtDelete?.includes(physicalId) === true) atDelete.set(physicalId, structuredClone(saved));
      if (opts.failDeletes?.includes(physicalId) === true) throw new Error('test: delete refused');
      deletes.push(physicalId);
      live.delete(physicalId);
      identities.delete(physicalId);
    },
    readCurrentState: async (physicalId: string) => live.get(physicalId) ?? RESOURCE_NOT_FOUND,
    replacedSurvivorIdentity: async (physicalId: string) => {
      const identity = identities.get(physicalId);
      return identity === undefined ? { kind: 'gone' } : { kind: 'owned', identity };
    },
    resourceIdentity: async (physicalId: string) => {
      identityReads.push(physicalId);
      const answer = identities.get(physicalId) ?? RESOURCE_NOT_FOUND;
      if (
        opts.reuseAfterRead?.id === physicalId &&
        !reusedAfterRead &&
        identityReads.filter((id) => id === physicalId).length === opts.reuseAfterRead.after
      ) {
        reusedAfterRead = true;
        live.set(physicalId, { reusedBy: 'another' });
        identities.set(physicalId, `AROA-reused-${++incarnations}`);
      }
      return answer;
    },
  };
  const journal = { journalVersion: 1, stackName: 'S', region: REGION, segments: world.segments } as RollbackJournal;
  let saved = {
    version: 10,
    stackName: 'S',
    region: REGION,
    resources: world.resources,
    outputs: {},
    lastModified: 1,
    ...(world.superseded !== undefined && { supersededResources: world.superseded }),
  } as StackState;
  let pops = 0;
  let puts = 0;
  const journalStore = {
    loadRollbackJournal: (): Promise<RollbackJournal | null> =>
      loadRollbackJournal.call(journalStore as never, 'S', REGION),
    deleteRollbackJournal: async () => {
      journal.segments.length = 0;
    },
    putRawObject: async (_key: string, body: string) => {
      dies();
      // The whole body replaces the journal: a key the PUT dropped is gone, as in S3.
      for (const key of Object.keys(journal)) delete (journal as unknown as Record<string, unknown>)[key];
      Object.assign(journal, JSON.parse(body));
      if (opts.lostFirstAck === true && ++puts === 1) throw new Error('test: acknowledgement lost');
    },
    getRollbackJournalKey: () => 'k',
    rollbackJournalKey: () => 'k',
    journalTouches: new Map(),
    journalsReadAbsent: new Set(),
    readStackFile: async () => (journal.segments.length === 0 ? null : JSON.stringify(journal)),
  };
  mocks.setupMock.mockImplementation(async () => ({
    stateBackend: {
      ...rollbackJournalFake({
        loadRollbackJournal: () => journalStore.loadRollbackJournal(),
        popRollbackJournalSegment: async (stack, region, ...rest) => {
          dies();
          const n = ++pops;
          if (opts.killBeforePop === n) throw new Error('test: killed');
          const left = await popRollbackJournalSegment.call(journalStore as never, stack, region, ...rest);
          if ([opts.killAfterPop].flat().includes(n)) throw new Error('test: killed');
          return left;
        },
        addRollbackJournalEvidence: async (stack, region, evidence, at) => {
          const e = evidence as Record<string, unknown>;
          if ((evidenceFails || evidenceFailuresLeft-- > 0) && e['recreatedCopies'] !== undefined) {
            throw new Error('test: evidence write failed');
          }
          const out = await addRollbackJournalEvidence.call(journalStore as never, stack, region, evidence, at);
          if (
            opts.killAfterFirstEvidence === true &&
            !killedAfterEvidence &&
            e['recreatedCopies'] !== undefined
          ) {
            killedAfterEvidence = true;
            dead = true;
            throw new Error('test: killed');
          }
          return out;
        },
        dropRollbackJournalSegments: async (stack, region, drop) => {
          dies();
          return dropRollbackJournalSegments.call(journalStore as never, stack, region, drop);
        },
        rewriteRollbackJournalOperations: async (stack, region, rewrite) => {
          dies();
          return rewriteRollbackJournalOperations.call(journalStore as never, stack, region, rewrite);
        },
        setRollbackJournalFailedOperations: async () => undefined,
        deleteRollbackJournal: async () => {
          dies();
          journal.segments.length = 0;
          return true;
        },
      }),
      listTopLevelPrefixes: async () => [],
      getRegistryMarker: async () => null,
      claimRegistryMarker: async () => 'claimed',
      listStacks: async () => [{ stackName: 'S', region: REGION }],
      listRawKeys: async () => [],
      getState: async (name: string) => (name === 'S' ? { state: structuredClone(saved), etag: 'e' } : null),
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
      saveState: async (_s: string, _r: string, body: StackState) => {
        dies();
        statePuts++;
        saved = structuredClone(body);
        stateBodies.push(saved);
        return 'e';
      },
      rollbackJournalKey: () => 'k',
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
  const logger = getLogger();
  return {
    live,
    journal,
    updates,
    deletes,
    atDelete,
    identities,
    identityReads,
    guardRefusals,
    saved: () => saved,
    statePuts: () => statePuts,
    /** Every state body this harness accepted, across runs. */
    stateBodies,
    /** The journal accepts evidence again, as after a transient refusal. */
    healEvidence: () => {
      evidenceFails = false;
    },
    /** The next update of `id` is throttled while the id is reused, or the process dies after it lands. */
    armUpdate: (fault: NonNullable<typeof updateFault>) => {
      updateFault = fault;
    },
    /** Anyone frees `id` and creates a new copy under it: AWS gives it a new identity. */
    reuse: (id: string, props: Record<string, unknown>) => {
      live.set(id, props);
      identities.set(id, `AROA-reused-${++incarnations}`);
    },
    /** Another writer between two runs (a deploy, a handler): what the next run reads. */
    edit: (change: (state: StackState, journal: RollbackJournal) => void) => change(saved, journal),
    run: async () => {
      for (const fn of [logger.info, logger.warn, logger.error]) vi.mocked(fn).mockClear();
      dead = false;
      deletes.length = 0;
      updates.length = 0;
      identityReads.length = 0;
      let error: unknown;
      const failed = await rollbackCommand('S', { statePrefix: 'cdkd', verbose: false, force: true } as never).then(
        () => false,
        (e: unknown) => {
          error = e;
          return true;
        }
      );
      const warnings = vi.mocked(logger.warn).mock.calls.map((c) => String(c[0]));
      const lines = [logger.info, logger.error, logger.warn].flatMap((fn) =>
        vi.mocked(fn).mock.calls.map((c) => String(c[0]))
      );
      return { failed, error, lines, warnings };
    },
  };
}

/** The older op's skip: it names the id and the next step, and is no refusal. */
export const skipsOf = (warnings: string[], logicalId: string, id: string) =>
  warnings.filter((l) => l.includes(`Skipping ${logicalId}`) && l.includes(id));
