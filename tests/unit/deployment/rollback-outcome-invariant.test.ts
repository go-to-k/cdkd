/**
 * go-to-k/cdkd#7313: after every outcome the rollback replay can meet, the
 * stack's record agrees with what AWS holds, or the replay leaves the journal
 * a later `cdkd rollback` resumes from.
 *
 * The outcomes are the rows of `scripts/rollback-outcomes.ts` (rendered to
 * `docs/_generated/rollback-outcomes.md`). Each row runs here against a fake
 * AWS: every resource it holds, and every create / update / delete the replay
 * sends, goes through one in-memory map, which is also what `readCurrentState`
 * reads back. After the replay:
 *
 * 1. The record of every logical id names a resource AWS holds, with the
 *    properties AWS reports (the provider's read-back), or the record is
 *    absent.
 * 2. Every resource AWS still holds is named by a record, by an orphan record
 *    the replay returned, or by the row's own declaration that the user asked
 *    for it to leave management (`--orphan`).
 * 3. When (1) or (2) fails, the replay left the stack unresolved: the
 *    automatic rollback keeps its journal, and `cdkd rollback` keeps the
 *    segment (or the failed op) -- or, for a row that declines with a
 *    warning, records the skip event and counts the warning.
 * 4. The journal decisions both callers reach from the result are the ones
 *    the row declares, so the table cannot drift from the replay.
 *
 * The same outcome is also checked after a provider throw and after an
 * interrupt (the `thrown` / `interrupted` rows).
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  classifyFailedOp,
  classifyRollbackOp,
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  performRollback,
  type RollbackDeps,
} from '../../../src/deployment/deploy-engine/rollback.js';
import { deletedOutsideReadDeps } from '../../../src/deployment/deploy-engine/rollback/deleted-outside-read.js';
import { partitionDeletedOutsideCdkd } from '../../../src/deployment/deleted-outside-cdkd.js';
import type { ForeignHolding } from '../../../src/deployment/rollback-executor/journaled-orphans/foreign-holder-scan.js';
import { SecretsRunState } from '../../../src/deployment/deploy-engine/masking.js';
import { failedOpsToReplay } from '../../../src/cli/commands/rollback/render.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  ROLLBACK_OUTCOMES,
  type OutcomeKey,
  type Caller,
  type OutcomeRow,
  type JournalDecision,
} from '../../../scripts/rollback-outcomes.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const __dirname = dirname(fileURLToPath(import.meta.url));
const TYPE = 'AWS::SQS::Queue';

type Live = { type: string; props: Record<string, unknown> };

/** One in-memory AWS: what the replay sends and what it reads back. */
class FakeAws {
  readonly live = new Map<string, Live>();
  private seq = 0;
  /** Calls that throw, by method, to drive the `thrown` row. */
  readonly throwOn = new Set<'create' | 'update' | 'delete'>();

  seed(physicalId: string, props: Record<string, unknown>, type = TYPE): void {
    this.live.set(physicalId, { type, props: structuredClone(props) });
  }

  readonly provider = {
    create: async (logicalId: string, type: string, props: Record<string, unknown>) => {
      if (this.throwOn.has('create')) throw new Error('create refused');
      const physicalId = `${logicalId}-made-${++this.seq}`;
      this.live.set(physicalId, { type, props: structuredClone(props) });
      return { physicalId, attributes: {} };
    },
    update: async (
      _logicalId: string,
      physicalId: string,
      type: string,
      props: Record<string, unknown>
    ) => {
      if (this.throwOn.has('update')) throw new Error('update refused');
      if (!this.live.has(physicalId)) throw new Error(`Resource ${physicalId} not found`);
      this.live.set(physicalId, { type, props: structuredClone(props) });
      return { physicalId, wasReplaced: false, attributes: {} };
    },
    delete: async (_logicalId: string, physicalId: string) => {
      if (this.throwOn.has('delete')) throw new Error('delete refused');
      this.live.delete(physicalId);
    },
    readCurrentState: async (physicalId: string) => {
      const hit = this.live.get(physicalId);
      return hit ? structuredClone(hit.props) : RESOURCE_NOT_FOUND;
    },
  };
}

function rec(physicalId: string, props: Record<string, unknown>, extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    provisionedBy: 'sdk',
    properties: structuredClone(props),
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

/** What a row runs: the journal segment, the state, and what AWS holds. */
interface Scenario {
  completed?: CompletedOperation[];
  failed?: FailedOperation[];
  state: Record<string, ResourceState>;
  seed: (aws: FakeAws) => void;
  orphanLogicalIds?: Set<string>;
  /** Live physical ids the user asked to leave management (`--orphan`). */
  unmanaged?: string[];
  throwOn?: Array<'create' | 'update' | 'delete'>;
  /** The replay is interrupted after this many of its interrupt polls. */
  interruptAfter?: number;
  /**
   * What the holder checks answer (the automatic rollback's cross-prefix
   * `crossPrefixHolder`, `cdkd rollback`'s `foreignHolder`); both are always
   * wired, as in production, and answer "no other holder" by default.
   */
  holding?: ForeignHolding;
}

const A1 = { a: 1 };
const A2 = { a: 2 };

/**
 * One scenario per row. Typed by the row keys, so a row added to the table
 * without a scenario fails the typecheck as well as the coverage case below.
 */
const SCENARIOS: Record<OutcomeKey, () => Scenario> = {
  // ---- completed ops ----
  delete: () => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: rec('C-1', A1) },
    seed: (aws) => aws.seed('C-1', A1),
  }),
  'delete-with-final-snapshot': () => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: rec('C-1', A1, { deletionPolicy: 'Snapshot' }) },
    seed: (aws) => aws.seed('C-1', A1),
  }),
  'orphan-retain': () => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: rec('C-1', A1, { deletionPolicy: 'Retain' }) },
    seed: (aws) => aws.seed('C-1', A1),
  }),
  'orphan-flag': () => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: rec('C-1', A1) },
    seed: (aws) => aws.seed('C-1', A1),
    orphanLogicalIds: new Set(['C']),
    unmanaged: ['C-1'],
  }),
  revert: () => ({
    completed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: A2,
        previousState: rec('U-1', A1),
      },
    ],
    state: { U: rec('U-1', A2) },
    seed: (aws) => aws.seed('U-1', A2),
  }),
  'restore-policies': () => ({
    completed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: A1,
        previousState: rec('U-1', A1, { deletionPolicy: 'Delete' }),
      },
    ],
    state: { U: rec('U-1', A1, { deletionPolicy: 'Retain' }) },
    seed: (aws) => aws.seed('U-1', A1),
  }),
  'reverse-replacement': () => ({
    completed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'R-new',
        properties: A2,
        previousState: rec('R-old', A1),
        oldResourceRetained: false,
      },
    ],
    state: { R: rec('R-new', A2) },
    seed: (aws) => aws.seed('R-new', A2),
  }),
  'reverse-replacement-readopt': () => ({
    completed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'R-new',
        properties: A2,
        previousState: rec('R-old', A1),
        oldResourceRetained: true,
      },
    ],
    state: { R: rec('R-new', A2) },
    seed: (aws) => {
      aws.seed('R-old', A1);
      aws.seed('R-new', A2);
    },
  }),
  'skip-already-done': () => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: {},
    seed: () => {},
  }),
  // The op's own resource is still alive: the replay cannot tell a later
  // attempt's replacement from a leftover, so it must not be the last word.
  'skip-mismatch': () => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: rec('C-2', A1) },
    seed: (aws) => {
      aws.seed('C-1', A1);
      aws.seed('C-2', A1);
    },
  }),
  'skip-absent': () => ({
    completed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: A2,
        previousState: rec('U-1', A1),
      },
    ],
    state: {},
    seed: (aws) => aws.seed('U-1', A2),
  }),
  'refuse-replacement-routing': () => ({
    completed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'R-new',
        properties: A2,
        // Two different journaled old types: the replay cannot route the
        // re-create, so it refuses.
        previousResourceType: 'AWS::SNS::Topic',
        previousState: rec('R-old', A1),
        oldResourceRetained: false,
      },
    ],
    state: { R: rec('R-new', A2) },
    seed: (aws) => aws.seed('R-new', A2),
  }),
  'unrecoverable-delete': () => ({
    completed: [
      { logicalId: 'D', changeType: 'DELETE', resourceType: TYPE, provisionedBy: 'sdk', previousState: rec('D-1', A1) },
    ],
    state: {},
    seed: () => {},
  }),

  // ---- failed ops ----
  'revert-failed-update': () => ({
    failed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        previousState: rec('U-1', A1),
        attemptedProperties: A2,
      },
    ],
    state: { U: rec('U-1', A1) },
    // Partly applied: AWS took the attempted properties before the failure.
    seed: (aws) => aws.seed('U-1', A2),
  }),
  'delete-failed-create': () => ({
    failed: [
      { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1', attemptedProperties: A1 },
    ],
    state: { C: rec('C-1', A1) },
    seed: (aws) => aws.seed('C-1', A1),
  }),
  'delete-failed-create-with-final-snapshot': () => ({
    failed: [
      { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1', attemptedProperties: A1 },
    ],
    state: { C: rec('C-1', A1, { deletionPolicy: 'Snapshot' }) },
    seed: (aws) => aws.seed('C-1', A1),
  }),
  'orphan-failed-create-retain': () => ({
    failed: [
      { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1', attemptedProperties: A1 },
    ],
    state: { C: rec('C-1', A1, { deletionPolicy: 'Retain' }) },
    seed: (aws) => aws.seed('C-1', A1),
  }),
  // The create may have made something before failing; nothing names it.
  'skip-failed-unknown': () => ({
    failed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', attemptedProperties: A1 }],
    state: {},
    seed: (aws) => aws.seed('C-unrecorded', A1),
  }),
  'skip-failed-noop': () => ({
    failed: [{ logicalId: 'D', changeType: 'DELETE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'D-1', previousState: rec('D-1', A1) }],
    state: { D: rec('D-1', A1) },
    seed: (aws) => aws.seed('D-1', A1),
  }),
  'skip-failed-replaced-deleted': () => ({
    failed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'R-old',
        previousState: rec('R-old', A1),
        attemptedProperties: A2,
        replacementOrphaned: 'delete-first',
      },
    ],
    state: { R: rec('R-old', A1) },
    // The delete-first removed the old resource; the new one never came up.
    // Journaled without `oldDeletedBeforeCreate`, which only the stamp says.
    seed: () => {},
  }),
  // go-to-k/cdkd#7340: any type, `--replace`'s delete-first fallback
  // included; a type CloudFormation replaces delete-first is #6958's.
  'recreate-failed-replaced-deleted': () => ({
    failed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'R-old',
        previousState: rec('R-old', A1),
        attemptedProperties: A2,
        replacementOrphaned: 'delete-first',
        oldDeletedBeforeCreate: true,
      },
    ],
    state: { R: rec('R-old', A1) },
    seed: () => {},
  }),
  'skip-failed-superseded': () => ({
    failed: [
      {
        logicalId: 'C',
        changeType: 'CREATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'C-1',
        physicalIdRecoveredFromError: false,
        attemptedProperties: A1,
      },
    ],
    state: {},
    seed: (aws) => aws.seed('C-1', A1),
  }),
  'skip-failed-mismatch': () => ({
    failed: [
      { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1', attemptedProperties: A1 },
    ],
    state: { C: rec('C-2', A1) },
    seed: (aws) => {
      aws.seed('C-1', A1);
      aws.seed('C-2', A1);
    },
  }),
  'skip-failed-absent': () => ({
    failed: [
      { logicalId: 'U', changeType: 'UPDATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'U-1', attemptedProperties: A2 },
    ],
    state: { U: rec('U-1', A1) },
    // Partly applied, as a failed UPDATE may be.
    seed: (aws) => aws.seed('U-1', A2),
  }),
  'skip-failed-type-change': () => ({
    failed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        previousState: rec('U-1', A1, { resourceType: 'AWS::SNS::Topic' }),
        attemptedProperties: A2,
      },
    ],
    state: { U: rec('U-1', A1, { resourceType: 'AWS::SNS::Topic' }) },
    // Partly applied, as a failed UPDATE may be.
    seed: (aws) => aws.seed('U-1', A2, 'AWS::SNS::Topic'),
  }),

  // ---- cross-cutting ----
  thrown: () => ({
    completed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: A2,
        previousState: rec('U-1', A1),
      },
    ],
    state: { U: rec('U-1', A2) },
    seed: (aws) => aws.seed('U-1', A2),
    throwOn: ['update'],
  }),
  'thrown-failed-op': () => ({
    failed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        previousState: rec('U-1', A1),
        attemptedProperties: A2,
      },
    ],
    state: { U: rec('U-1', A1) },
    seed: (aws) => aws.seed('U-1', A2),
    throwOn: ['update'],
  }),
  // A failed UPDATE whose resource AWS reports gone (go-to-k/cdkd#6106).
  'deleted-outside': () => ({
    failed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        previousState: rec('U-1', A1),
        attemptedProperties: A2,
      },
    ],
    state: { U: rec('U-1', A1) },
    seed: () => {},
  }),
  // The same stack under another state prefix holds the created resource
  // (go-to-k/cdkd#4705): the automatic rollback keeps it.
  'held-by-another': () => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: rec('C-1', A1) },
    seed: (aws) => aws.seed('C-1', A1),
    holding: { kind: 'held', by: 'S under prefix other/' },
  }),
  // Two ops; the interrupt lands after the first.
  interrupted: () => ({
    completed: [
      {
        logicalId: 'V',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'V-1',
        properties: A2,
        previousState: rec('V-1', A1),
      },
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: A2,
        previousState: rec('U-1', A1),
      },
    ],
    state: { U: rec('U-1', A2), V: rec('V-1', A2) },
    seed: (aws) => {
      aws.seed('U-1', A2);
      aws.seed('V-1', A2);
    },
    interruptAfter: 1,
  }),
};

type Recorded = Omit<DeploymentEvent, 'timestamp'>;

/** One caller's run of a scenario, on its own copy of AWS and the state. */
interface Run {
  aws: FakeAws;
  state: Record<string, ResourceState>;
  decision: JournalDecision;
  /** The failed ops this caller replayed (the rest it left as they are). */
  replayedFailed: FailedOperation[];
  /** Physical ids of the orphan records the replay returned. */
  orphaned: string[];
  /** The automatic rollback warned a failed op's resource deleted outside cdkd. */
  goneWarned: boolean;
  warnings: number;
  events: Recorded[];
}

function fakeLogger(): RollbackExecutorContext['logger'] {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  return logger;
}

function setUp(s: Scenario): { aws: FakeAws; state: Record<string, ResourceState>; events: Recorded[] } {
  const aws = new FakeAws();
  s.seed(aws);
  for (const m of s.throwOn ?? []) aws.throwOn.add(m);
  return { aws, state: structuredClone(s.state), events: [] };
}

/** Polls the replay's interrupt check; true from the `interruptAfter + 1`th poll on. */
function interruptAfter(s: Scenario): () => boolean {
  let polls = 0;
  return () => s.interruptAfter !== undefined && polls++ >= s.interruptAfter;
}

/**
 * The automatic rollback, through its real entry (`performRollback`), and
 * the journal decision `execute/rollback-after-failure.ts` reaches from its
 * result: the whole segment is kept on a failure, skip or interrupt; after a
 * clean rollback the failed ops it did not settle are re-written as a
 * failed-only segment (`settle.ts`) for `cdkd rollback --revert-failed`.
 */
async function runAuto(s: Scenario): Promise<Run> {
  const { aws, state, events } = setUp(s);
  const interrupted = interruptAfter(s);
  const secretsRun = new SecretsRunState();
  const deps = {
    options: {
      eventRecorder: { runId: 'run-1' },
      skipFinalSnapshot: true,
      crossPrefixHolder: async () => s.holding,
    },
    logger: fakeLogger(),
    providerRegistry: {
      getProviderFor: () => ({ provider: aws.provider, provisionedBy: 'sdk' }),
    },
    stackRegion: 'us-east-1',
    recordEvent: (e: Recorded) => events.push(e),
    recordedImports: () => [],
    recordedOutputReads: () => [],
    crossStackReadKeyNormalizer: () => (name: string) => name,
    secretsRun: () => secretsRun,
    userInterrupted: interrupted,
  } as unknown as RollbackDeps;
  const previous: StackState = {
    version: 10,
    stackName: 'S',
    region: 'us-east-1',
    resources: structuredClone(s.state),
    outputs: {},
    lastModified: 0,
  };
  const failed = s.failed ?? [];
  const result = await performRollback(deps, s.completed ?? [], state, 'S', previous, failed);
  const clean = result.failures === 0 && result.skipped === 0 && !result.interrupted;
  const remaining = new Set(result.remainingFailedOps.map((op) => op.logicalId));
  // After a clean rollback, `settle.ts` drops the failed ops whose resource
  // AWS reports gone (warning each) and re-writes the rest.
  const { gone, kept } = clean
    ? await partitionDeletedOutsideCdkd(deletedOutsideReadDeps(deps), result.remainingFailedOps)
    : { gone: [], kept: result.remainingFailedOps };
  return {
    aws,
    state,
    events,
    goneWarned: gone.length > 0,
    decision: !clean ? 'keep' : kept.length > 0 ? 'keep-failed' : 'drop',
    replayedFailed: failed.filter((op) => !remaining.has(op.logicalId)),
    orphaned: result.orphaned.map((o) => o.state.physicalId),
    warnings: result.warnings,
  };
}

/**
 * `cdkd rollback` (`cli/commands/rollback/replay.ts`): the failed ops
 * `failedOpsToReplay` selects (all of them under `--revert-failed`), then the
 * completed ops; the segment pops on no failure and no interrupt, dropping
 * the failed ops it left as they are.
 */
async function runCli(s: Scenario, revertFailed: boolean): Promise<Run> {
  const { aws, state, events } = setUp(s);
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: fakeLogger(),
    providerRegistry: {
      getProviderFor: () => ({ provider: aws.provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: (e) => events.push(e),
    skipFinalSnapshot: true,
    foreignHolder: async () => s.holding,
  };
  const isInterrupted = interruptAfter(s);
  const toReplay = failedOpsToReplay(s.failed ?? [], revertFailed);
  let failures = 0;
  let interrupted = false;
  let warnings = 0;
  const orphaned: string[] = [];
  if (toReplay.length > 0) {
    const r = await replayFailedOperations(toReplay, state, 'S', ctx, { isInterrupted });
    failures += r.failures;
    warnings += r.warnings;
    interrupted ||= r.interrupted;
    orphaned.push(...r.orphaned.map((o) => o.state.physicalId));
  }
  if (!interrupted && s.completed) {
    const r = await replayRollback(s.completed, state, 'S', ctx, {
      orphanLogicalIds: s.orphanLogicalIds,
      isInterrupted,
    });
    failures += r.failures;
    warnings += r.warnings;
    interrupted ||= r.interrupted;
    orphaned.push(...r.orphaned.map((o) => o.state.physicalId));
  }
  return {
    aws,
    state,
    events,
    decision: failures === 0 && !interrupted ? 'drop' : 'keep',
    replayedFailed: toReplay,
    orphaned,
    goneWarned: false,
    warnings,
  };
}

const CALLERS: Record<Caller, (s: Scenario) => Promise<Run>> = {
  auto: runAuto,
  cli: (s) => runCli(s, false),
  cliRevertFailed: (s) => runCli(s, true),
};

/** Disagreements between the record and AWS after the replay (rules 1-2). */
function disagreements(r: Run, s: Scenario): string[] {
  const out: string[] = [];
  const named = new Set<string>(s.unmanaged ?? []);
  for (const [id, record] of Object.entries(r.state)) {
    named.add(record.physicalId);
    const hit = r.aws.live.get(record.physicalId);
    if (!hit) out.push(`${id}: record names ${record.physicalId}, which AWS does not hold`);
    else if (JSON.stringify(hit.props) !== JSON.stringify(record.properties)) {
      out.push(`${id}: record ${JSON.stringify(record.properties)} != AWS ${JSON.stringify(hit.props)}`);
    }
  }
  // An orphan record the caller saves on `StackState.orphans` names it too.
  for (const id of r.orphaned) named.add(id);
  for (const id of r.aws.live.keys()) {
    if (!named.has(id)) out.push(`AWS holds ${id}, which no record names`);
  }
  return out;
}

/** A sentinel the decisions are compared through, so a row reads in one line. */
function observed(r: Run, s: Scenario): { decision: JournalDecision; recordMatchesAws: boolean } {
  return { decision: r.decision, recordMatchesAws: disagreements(r, s).length === 0 };
}

/** A source file with its line comments removed and whitespace collapsed. */
function squashed(repoPath: string): string {
  return readFileSync(resolve(__dirname, '../../..', repoPath), 'utf8')
    .replace(/^\s*\/\/[^\n]*/gm, '')
    .replace(/\s+/g, ' ');
}

describe('rollback outcome invariant (go-to-k/cdkd#7313)', () => {
  it('every table row has a scenario, and every scenario a row', () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual(Object.keys(ROLLBACK_OUTCOMES).sort());
  });

  // The journal decisions above model the callers; a caller that changes its
  // rule must change the model (and so the rows) with it.
  it('the modelled journal rules are still the callers’ rules', () => {
    expect(squashed('src/deployment/deploy-engine/execute/rollback-after-failure.ts')).toContain(
      'autoRollbackClean = autoRollbackJournaled && rollbackResult.failures === 0 && ' +
        'rollbackResult.skipped === 0 && !rollbackResult.interrupted;'
    );
    expect(squashed('src/deployment/deploy-engine/execute/rollback-after-failure.ts')).toContain(
      'rollbackRemainingFailedOps = rollbackResult.remainingFailedOps;'
    );
    expect(squashed('src/deployment/deploy-engine/rollback/settle.ts')).toContain(
      "if (revertable.length === 0) return true; const kept = await writeRollbackJournalSegment( deps, stackName, [], revertable, 'auto-rollback-clean',"
    );
    expect(squashed('src/cli/commands/rollback/replay.ts')).toContain(
      'if (result.interrupted) { interrupted = true; break; } if (result.failures > 0) { break; } ' +
        'await setup.stateBackend.popRollbackJournalSegment(stackName, region);'
    );
    expect(squashed('src/cli/commands/rollback/replay.ts')).toContain(
      'failedOpsToReplay(failedOps.replay, options.revertFailed === true)'
    );
  });

  for (const [key, row] of Object.entries(ROLLBACK_OUTCOMES) as Array<[OutcomeKey, OutcomeRow]>) {
    describe(key, () => {
      const s = SCENARIOS[key]();

      if (row.pipeline !== 'any') {
        // The scenario reaches the arm its row names, so a classifier change
        // cannot move a row's case onto another arm unseen.
        it('reaches its arm', () => {
          const kind = s.failed
            ? classifyFailedOp(s.failed[0]!, s.state, s.failed)
            : classifyRollbackOp(s.completed![0]!, s.state, s.orphanLogicalIds ?? new Set());
          expect(kind).toBe(key);
        });
      }

      for (const caller of Object.keys(CALLERS) as Caller[]) {
        it(`${caller}: as the row says, and the record matches AWS or the journal stays`, async () => {
          const r = await CALLERS[caller](s);
          const diff = disagreements(r, s);
          // Rule 4: the table says what this caller does.
          expect(observed(r, s)).toEqual(row.callers[caller]);

          // Rule 3: an unresolved outcome is never the journal's last word.
          if (diff.length > 0 && r.decision === 'drop') {
            const reason = row.dropOverMismatch?.[caller];
            expect({ caller, diff, reason }).toMatchObject({ reason: expect.any(String) });
            if (reason === 'warned-gone') {
              expect(caller).toBe('auto');
              expect(r.goneWarned).toBe(true);
            } else if (reason === 'recorded-skip') {
              expect(r.warnings).toBeGreaterThan(0);
              expect(r.events.some((e) => e.eventType === 'ROLLBACK_RESOURCE_SKIPPED')).toBe(true);
            } else {
              // Left as it is: the caller did not replay the op, and its
              // preview names it `(left as-is)`.
              expect(caller).toBe('cli');
              expect(r.replayedFailed).not.toContain(s.failed?.[0]);
            }
          }
        });
      }
    });
  }
});

