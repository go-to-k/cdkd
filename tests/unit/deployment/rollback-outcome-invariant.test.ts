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
  type RollbackReplayResult,
  type FailedOpReplayResult,
} from '../../../src/deployment/rollback-executor.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';
import type { ResourceState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  ROLLBACK_OUTCOMES,
  type OutcomeKey,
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
  interrupt?: boolean;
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
  'skip-failed-unknown': () => ({
    failed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', attemptedProperties: A1 }],
    state: {},
    seed: () => {},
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
    seed: () => {},
  }),
  'recreate-failed-replaced-deleted': () => ({
    failed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: 'AWS::EC2::EIPAssociation',
        provisionedBy: 'sdk',
        physicalId: 'R-old',
        previousState: rec('R-old', A1, { resourceType: 'AWS::EC2::EIPAssociation' }),
        attemptedProperties: A2,
        oldDeletedBeforeCreate: true,
      },
    ],
    state: { R: rec('R-old', A1, { resourceType: 'AWS::EC2::EIPAssociation' }) },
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
    seed: (aws) => aws.seed('U-1', A1),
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
    seed: (aws) => aws.seed('U-1', A1, 'AWS::SNS::Topic'),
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
  interrupted: () => ({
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
    interrupt: true,
  }),
};

type Recorded = Omit<DeploymentEvent, 'timestamp'>;

interface Run {
  aws: FakeAws;
  state: Record<string, ResourceState>;
  completed?: RollbackReplayResult;
  failed?: FailedOpReplayResult;
  events: Recorded[];
}

async function run(s: Scenario): Promise<Run> {
  const aws = new FakeAws();
  s.seed(aws);
  for (const m of s.throwOn ?? []) aws.throwOn.add(m);
  const events: Recorded[] = [];
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider: aws.provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: (e) => events.push(e),
    skipFinalSnapshot: true,
  };
  const state = structuredClone(s.state);
  const isInterrupted = () => s.interrupt === true;
  const out: Run = { aws, state, events };
  if (s.failed) {
    out.failed = await replayFailedOperations(s.failed, state, 'S', ctx, { isInterrupted });
  }
  if (s.completed) {
    out.completed = await replayRollback(s.completed, state, 'S', ctx, {
      orphanLogicalIds: s.orphanLogicalIds,
      isInterrupted,
    });
  }
  return out;
}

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
  for (const o of [...(r.completed?.orphaned ?? []), ...(r.failed?.orphaned ?? [])]) {
    named.add(o.state.physicalId);
  }
  for (const id of r.aws.live.keys()) {
    if (!named.has(id)) out.push(`AWS holds ${id}, which no record names`);
  }
  return out;
}

/**
 * The automatic rollback's decision (`execute/rollback-after-failure.ts`):
 * the journal is dropped only on no failure, no skip and no interrupt, and a
 * failed op stays while it is in `remainingFailedOps`.
 */
function autoDecision(r: Run): JournalDecision {
  const results = [r.completed, r.failed].filter((x) => x !== undefined);
  const kept =
    results.some((x) => x.failures > 0 || x.skipped > 0 || x.interrupted) ||
    (r.failed?.remainingFailedOps.length ?? 0) > 0;
  return kept ? 'keep' : 'drop';
}

/**
 * `cdkd rollback`'s decision (`cli/commands/rollback/replay.ts`): the segment
 * pops on no failure and no interrupt; a failed op stays only while it is in
 * `remainingFailedOps`. A skip pops after its warning.
 */
function cliDecision(r: Run): JournalDecision {
  const results = [r.completed, r.failed].filter((x) => x !== undefined);
  const kept =
    results.some((x) => x.failures > 0 || x.interrupted) ||
    (r.failed?.remainingFailedOps.length ?? 0) > 0;
  return kept ? 'keep' : 'drop';
}

function warned(r: Run): boolean {
  const warnings = (r.completed?.warnings ?? 0) + (r.failed?.warnings ?? 0);
  return warnings > 0 && r.events.some((e) => e.eventType === 'ROLLBACK_RESOURCE_SKIPPED');
}

/** A source file with its line comments removed and whitespace collapsed. */
function squashed(repoPath: string): string {
  return readFileSync(resolve(__dirname, '../../..', repoPath), 'utf8')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\s+/g, ' ');
}

describe('rollback outcome invariant (go-to-k/cdkd#7313)', () => {
  it('every table row has a scenario, and every scenario a row', () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual(Object.keys(ROLLBACK_OUTCOMES).sort());
  });

  // `autoDecision` / `cliDecision` model the callers; a caller that changes
  // its rule must change the model (and so the rows) with it.
  it('the modelled journal rules are still the callers’ rules', () => {
    expect(squashed('src/deployment/deploy-engine/execute/rollback-after-failure.ts')).toContain(
      'autoRollbackClean = autoRollbackJournaled && rollbackResult.failures === 0 && ' +
        'rollbackResult.skipped === 0 && !rollbackResult.interrupted;'
    );
    expect(squashed('src/cli/commands/rollback/replay.ts')).toContain(
      'if (result.interrupted) { interrupted = true; break; } if (result.failures > 0) { break; } ' +
        'await setup.stateBackend.popRollbackJournalSegment(stackName, region);'
    );
  });

  for (const [key, row] of Object.entries(ROLLBACK_OUTCOMES) as Array<[OutcomeKey, OutcomeRow]>) {
    it(`${key}: the record matches AWS, or the journal is kept`, async () => {
      const s = SCENARIOS[key]();
      // The scenario reaches the arm its row names, so a classifier change
      // cannot move a row's case onto another arm unseen.
      const op = s.failed?.[0] ?? s.completed![0]!;
      const kind = s.failed
        ? classifyFailedOp(s.failed[0]!, s.state, s.failed)
        : classifyRollbackOp(s.completed![0]!, s.state, s.orphanLogicalIds ?? new Set());
      expect({ op: op.logicalId, kind }).toEqual({
        op: op.logicalId,
        kind: row.pipeline === 'any' ? kind : key,
      });

      const r = await run(s);
      const diff = disagreements(r, s);

      // Rule 4: the table says what the callers do with this result.
      expect({ auto: autoDecision(r), cli: cliDecision(r) }).toEqual({
        auto: row.journal.auto,
        cli: row.journal.cli,
      });
      // The table says whether the record agrees with AWS afterwards.
      expect({ agrees: diff.length === 0, diff }).toMatchObject({ agrees: row.recordMatchesAws });

      // Rule 3: an unresolved outcome is never the journal's last word.
      if (diff.length > 0) {
        expect(autoDecision(r)).toBe('keep');
        if (cliDecision(r) === 'drop') {
          expect(row.cliDropsAfterWarning).toBe(true);
          expect(warned(r)).toBe(true);
        }
      }
    });
  }
});
