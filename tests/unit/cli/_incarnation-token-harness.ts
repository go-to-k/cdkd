/**
 * A `cdkd rollback` world for go-to-k/cdkd#9741: the journal round-trips through the real load,
 * pop, drop and evidence writes as on S3, and the provider keeps a live map. On a tree before
 * re-create tokens the same scenario is written in that tree's own evidence (`recreatedCopies`).
 */
import { vi } from 'vite-plus/test';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  addRollbackJournalEvidence,
  dropRollbackJournalSegments,
  loadRollbackJournal,
  popRollbackJournalSegment,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import * as journalTypes from '../../../src/types/rollback-journal.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';

export const TOKENS = 'TOKEN_JOURNAL_VERSION' in journalTypes;

export const REGION = 'us-east-1';
export const TYPE = 'AWS::SNS::Topic';
export const Z = 'topic-z';
export const D = 'topic-d';
export const E = 'topic-e';
/** The id the first re-create of a run answers. */
export const R = 'topic-re-1';

export const rec = (physicalId: string, v: string, token?: string, resourceType = TYPE): ResourceState =>
  ({
    physicalId,
    resourceType,
    properties: { DisplayName: v },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...(token !== undefined && TOKENS && { incarnation: { id: physicalId, token } }),
  }) as ResourceState;

/** Saved links `from -> to` by logical id, as each tree writes them: `[from, to, token, prevToken?]`. */
export function linked(
  links: Record<string, Array<[string, string, string, string?]>>
): Partial<RollbackJournalSegment> {
  if (!TOKENS) {
    return {
      recreatedCopies: Object.fromEntries(
        Object.entries(links).map(([logicalId, l]) => [logicalId, Object.fromEntries(l.map(([f, t]) => [f, t]))])
      ),
    };
  }
  return {
    provenCopies: Object.fromEntries(
      Object.entries(links).map(([logicalId, l]) => [
        logicalId,
        Object.fromEntries(l.map(([from, to, token, prevToken]) => [from, { to, token, ...(prevToken && { prevToken }) }])),
      ])
    ),
  } as Partial<RollbackJournalSegment>;
}

/** A link an older cdkd saved: no token, on either tree. */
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
  /** The id an update answers, by logical id (a handler answering another row's id). */
  answers?: Record<string, string>;
  /** Logical ids whose update reports a replacement under the same id. */
  replacesSameId?: string[];
}

export interface Mocks {
  holder: { provider: Record<string, unknown> };
  setupMock: ReturnType<typeof vi.fn>;
}

export function harness(mocks: Mocks, opts: Options = {}) {
  const world = opts.world ?? defaultWorld();
  const live = new Map<string, Record<string, unknown>>(world.live);
  let minted = 0;
  const updates: Array<{ physicalId: string; desired: Record<string, unknown> }> = [];
  const deletes: string[] = [];
  mocks.holder.provider = {
    create: async (_id: string, _type: string, properties: Record<string, unknown>) => {
      const physicalId = `topic-re-${++minted}`;
      live.set(physicalId, properties);
      return { physicalId, attributes: {} };
    },
    update: async (logicalId: string, physicalId: string, _type: string, desired: Record<string, unknown>) => {
      if (!live.has(physicalId)) throw new Error(`test: ${physicalId} is not live`);
      const answered = opts.answers?.[logicalId] ?? physicalId;
      updates.push({ physicalId, desired });
      live.set(answered, desired);
      return {
        physicalId: answered,
        wasReplaced: answered !== physicalId || opts.replacesSameId?.includes(logicalId) === true,
        attributes: {},
      };
    },
    delete: async (_id: string, physicalId: string) => {
      deletes.push(physicalId);
      live.delete(physicalId);
    },
    readCurrentState: async (physicalId: string) => live.get(physicalId) ?? RESOURCE_NOT_FOUND,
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
          const n = ++pops;
          if (opts.killBeforePop === n) throw new Error('test: killed');
          const left = await popRollbackJournalSegment.call(journalStore as never, stack, region, ...rest);
          if ([opts.killAfterPop].flat().includes(n)) throw new Error('test: killed');
          return left;
        },
        addRollbackJournalEvidence: async (stack, region, evidence, at) => {
          const e = evidence as Record<string, unknown>;
          if (opts.failEvidence === true && (e['provenCopies'] ?? e['recreatedCopies']) !== undefined) {
            throw new Error('test: evidence write failed');
          }
          return addRollbackJournalEvidence.call(journalStore as never, stack, region, evidence, at);
        },
        dropRollbackJournalSegments: (stack, region, drop) =>
          dropRollbackJournalSegments.call(journalStore as never, stack, region, drop),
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
      getState: async (name: string) => (name === 'S' ? { state: structuredClone(saved), etag: 'e' } : null),
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
      saveState: async (_s: string, _r: string, body: StackState) => {
        saved = structuredClone(body);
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
  const logger = getLogger();
  return {
    live,
    journal,
    updates,
    deletes,
    saved: () => saved,
    /** Another writer between two runs (a deploy, a handler): what the next run reads. */
    edit: (change: (state: StackState, journal: RollbackJournal) => void) => change(saved, journal),
    run: async () => {
      for (const fn of [logger.info, logger.warn, logger.error]) vi.mocked(fn).mockClear();
      deletes.length = 0;
      updates.length = 0;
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
