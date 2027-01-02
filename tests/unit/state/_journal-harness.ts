/**
 * The journal crash-consistency harness (specs/tla/journal/CdkdJournal.tla):
 * real `DeployEngine.deploy` (`--no-rollback`), `rollbackCommand` and
 * `runDestroyForStack` processes over the real `S3StateBackend` on an
 * in-memory S3 (`_journal-s3.ts`), a fake AWS honouring the create-token
 * ledger, `kill -9` at a step, and the model's invariants checked as the
 * steps land. Shared by the property test
 * (`journal-crash-consistency-pbt.test.ts`) and the model-based test
 * (`tests/unit/deployment/journal-mbt.test.ts`).
 *
 * The importing test file mocks the modules the harness drives (see the
 * property test's `vi.mock` calls); the mocked provider registry and state
 * setup read {@link journalHooks}.
 */
import { vi } from 'vite-plus/test';
import fc from 'fast-check';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import {
  noteTokenCreated,
  reserveStackCreateToken,
} from '../../../src/provisioning/providers/create-token-ledger.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { resetIdempotencyTokensForTests } from '../../../src/provisioning/providers/idempotency-token.js';
import { RESOURCE_NOT_FOUND, type CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { TemplateNoEchoReresolver } from '../../../src/deployment/noecho-delete-reresolution.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { JournalS3, type Proc } from './_journal-s3.js';
import { journalHooks } from './_journal-hooks.js';
import { noteStackLockAcquired } from '../../../src/state/stack-lock-epochs.js';

export const STACK = 'JournalStack';
export const REGION = 'us-east-1';
/** A ledger-token type (LEDGER_TOKEN_RESOURCE_TYPES): its create token binds for life. */
export const TYPE = 'AWS::EFS::FileSystem';
export const RES = ['A', 'B', 'C'] as const;
/** Created by a bootstrap deploy, then never changed: the stack is never on its first deploy. */
export const BASE = 'Base';

export type Cmd =
  | {
      kind: 'deploy';
      /** The deploy that records BASE alone (no failure, no kill). */
      bootstrap?: true;
      /** Resources to change; the unrecorded ones are always created. */
      change: boolean[];
      /** The template no longer declares these; nothing else changes. */
      drop?: string[];
      /** Index into RES of the op that fails, or -1. */
      failOn: number;
      /** MBT: more ops that fail as `plain` does (after their intent), in flight beside `failOn`. */
      alsoFail?: string[];
      /**
       * How the failing create fails: `early`, refused before it reserves its
       * token (a pre-flight refusal, or a non-token resource), so it leaves no
       * ledger entry; `partial`, after AWS made the resource, its id carried by
       * the error (a proven orphan the rollback deletes); otherwise after the
       * reservation, having made nothing.
       */
      failMode?: 'early' | 'plain' | 'partial';
      /** Kill after this many steps (0: never). */
      crashAt: number;
      /** Kill once this says so of a landed step (MBT: the model's crash point). */
      killWhen?: (step: string) => boolean;
      /**
       * MBT: each resource's dependencies (the deploy runs every op at once
       * otherwise, concurrency = the resource count), and the hold that
       * releases each write and provider call at the model's step.
       */
      deps?: Record<string, string[]>;
      hold?: RunProc['hold'] & {};
      /** MBT: hands the running process to the test (to kill it at the model's crash). */
      onProc?: (proc: RunProc) => void;
      /** The success path's journal DeleteObject fails (the model's DeleteMayFail). */
      deleteFails: boolean;
    }
  | { kind: 'rollback'; crashAt: number; killWhen?: (step: string) => boolean; onProc?: (proc: RunProc) => void }
  /** `cdkd destroy` (go-to-k/cdkd#7710), with the synthesized template. */
  | {
      kind: 'destroy';
      crashAt: number;
      killWhen?: (step: string) => boolean;
      /** MBT: the logical ids whose delete AWS refuses (the model's DsKeep). */
      failDeleteOf?: string[];
      /** MBT: DsKeep with nothing live: deleteState's delete of this object fails, stopping it. */
      failRecordDelete?: 'ledger' | 'journal' | 'record';
      /** The logical ids the app no longer declares, or no app at all (`cdkd state destroy`). */
      drop?: string[] | 'no-app';
      /** MBT: releases each write and provider delete at the model's step, as a deploy's. */
      hold?: RunProc['hold'] & {};
      onProc?: (proc: RunProc) => void;
    };

interface Live {
  logicalId: string;
  token: string;
  gen: number;
}

interface Segment {
  timestamp: number;
  runId?: string;
  operations?: Array<Record<string, unknown>>;
  failedOperations?: Array<Record<string, unknown>>;
}

export interface RunProc extends Proc {
  kind: Cmd['kind'];
  ep: number;
  steps: number;
  crashAt: number;
  killWhen?: (step: string) => boolean;
  /** MBT: holds a provider call (`entry` at its start, `aws` before its effect) as `Proc.hold` holds a write. */
  hold?: (call: { kind: 'put' | 'delete' | 'entry' | 'aws'; key?: string; body?: string; verb?: string; res?: string; pid?: string }) => Promise<void>;
  finalSave: boolean;
  onDeath: () => void;
}

/** Everything that outlives a process: S3, AWS, and the ghost variables. */
/**
 * One observable effect of a run in CdkdJournal's vocabulary, for trace
 * validation (specs/tla/journal/CdkdJournalTrace.tla, `journal-trace.test.ts`):
 * a command's start (with the deploy's changed set), a write of state.json
 * (the records it holds, or its delete), of the journal (its segment count),
 * of the ledger (the logical ids it names), a provider call, a refused
 * journal delete, a kill, a command's end. Other objects (stack-instance,
 * retained) are not in the model and are not recorded.
 */
export type JournalEvent =
  | { k: 'start'; cmd: Cmd['kind']; todo: string[] }
  /** `final`: the success save (the deploy's `deferCleanup` save, deploy-flow.ts), the first one only. */
  | { k: 'state'; cmd: Cmd['kind']; rec: boolean; st: Record<string, number>; final: boolean }
  /** `segs`: each segment's completed ops (logical id, C / U, pid), oldest first. */
  | { k: 'journal'; cmd: Cmd['kind']; n: number; segs: { seq: Array<Array<{ r: string; kind: string; pid: number }>> } }
  | { k: 'ledger'; cmd: Cmd['kind']; ledger: string[] }
  | { k: 'aws'; cmd: Cmd['kind']; op: 'create' | 'update' | 'delete'; r: string; pid: number }
  | { k: 'delfail'; cmd: Cmd['kind'] }
  | { k: 'kill'; cmd: Cmd['kind'] }
  | { k: 'end'; cmd: Cmd['kind']; ok: boolean };

export class World {
  /** Trace validation: the run's events, when recording (`record` of {@link runWorld}). */
  events: JournalEvent[] | undefined;
  private readonly delFailsSeen = new Map<string, number>();
  private readonly finalSeen = new Set<string>();

  /** Record a landed step (and a refused journal delete before it). */
  record(proc: RunProc, what: string, key?: string): void {
    if (this.events === undefined) return;
    const cmd = proc.kind;
    if ((this.delFailsSeen.get(proc.id) ?? 0) < proc.deletesFailed) {
      this.delFailsSeen.set(proc.id, proc.deletesFailed);
      this.events.push({ k: 'delfail', cmd });
    }
    const pid = (id: unknown): number => Number(/^fs-(\d+)$/.exec(String(id))?.[1] ?? 0);
    if (key !== undefined) {
      const file = key.split('/').pop();
      if (file === 'state.json') {
        const state = this.state();
        const final = proc.finalSave && !this.finalSeen.has(proc.id);
        if (final) this.finalSeen.add(proc.id);
        this.events.push({
          k: 'state',
          cmd,
          final,
          rec: state !== undefined,
          st: Object.fromEntries(this.res.map((r) => [r, state?.resources[r] ? pid(state.resources[r]!.physicalId) : 0])),
        });
      } else if (file === 'rollback-journal.json') {
        const segs = this.segments().map((seg) =>
          (seg.operations ?? [])
            .filter((op) => this.res.includes(String(op['logicalId'])))
            .map((op) => ({
              r: String(op['logicalId']),
              kind: op['changeType'] === 'CREATE' ? 'C' : 'U',
              pid: pid(op['physicalId']),
            }))
        );
        this.events.push({ k: 'journal', cmd, n: segs.length, segs: { seq: segs } });
      } else if (file === 'create-tokens.json') {
        const sent = this.json<{ sent: Record<string, unknown> }>(this.keys.ledger)?.sent ?? {};
        this.events.push({ k: 'ledger', cmd, ledger: Object.keys(sent).filter((r) => this.res.includes(r)).sort() });
      }
      return;
    }
    const m = /^(create|update|delete) ([A-Za-z]+)=(fs-\d+)/.exec(what);
    if (m) this.events.push({ k: 'aws', cmd, op: m[1] as 'create', r: m[2]!, pid: pid(m[3]) });
  }

  readonly s3: JournalS3;
  readonly aws = new Map<string, Live>();
  nextPid = 0;
  /**
   * As FSx: a create records its type and what it returned, and AWS reports no create token, only
   * when each resource was made. `strangers` are another stack's, made after everything here.
   */
  tokenless: { strangers: string[] } | undefined;
  readonly madeAt = new Map<string, number>();
  ep = 0;
  /** The model's lastSuccess: the epoch of the last deploy whose success save landed. */
  lastSuccess = 0;
  /** The model's dsGone: every physical id a destroy deleted (#9194). */
  readonly destroyDeleted = new Set<string>();
  /** Segment identity -> the epoch of the deploy that wrote it. */
  readonly segEpoch = new Map<string, number>();
  /** Segment identities in the stored journal after the last write. */
  journalIds = new Set<string>();
  /** Segments a rollback removed (the model's `popped`). */
  readonly popped = new Set<string>();
  /** Segments removed by anyone. */
  readonly removed = new Set<string>();
  readonly violations: string[] = [];
  readonly trace: string[] = [];
  readonly keys = {
    state: `cdkd/${STACK}/${REGION}/state.json`,
    journal: `cdkd/${STACK}/${REGION}/rollback-journal.json`,
    ledger: `cdkd/${STACK}/${REGION}/create-tokens.json`,
  };

  constructor(
    readonly id: number,
    /** BASE is recorded before the commands run. */
    readonly base: boolean,
    /** The stack's resources besides BASE. */
    readonly res: readonly string[] = RES
  ) {
    this.s3 = new JournalS3((proc, key) => this.step(proc as RunProc, `s3 ${key.split('/').pop()}`, key));
  }

  json<T>(key: string): T | undefined {
    const body = this.s3.body(key);
    return body === undefined ? undefined : (JSON.parse(body) as T);
  }

  state(): StackState | undefined {
    return this.json<StackState>(this.keys.state);
  }

  segments(): Segment[] {
    return this.json<{ segments: Segment[] }>(this.keys.journal)?.segments ?? [];
  }

  violate(what: string): void {
    // Once per finding: every later step would report it again.
    if (this.violations.some((v) => v.startsWith(`${what}\n`))) return;
    this.violations.push(`${what}\n  trace: ${this.trace.join(' | ')}`);
  }

  /** One step of `proc` landed: count it toward the kill, check the invariants. */
  step(proc: RunProc, what: string, key?: string): void {
    this.trace.push(`${proc.id}:${what}`);
    this.record(proc, what, key);
    if (key === this.keys.state && proc.kind === 'deploy' && proc.finalSave) {
      this.lastSuccess = proc.ep;
      this.checkDeployConverges();
    }
    if (key === this.keys.journal) this.journalWritten(proc);
    this.checkNoUntrackedOrphan();
    proc.steps++;
    if (proc.steps === proc.crashAt || (!proc.dead && proc.killWhen?.(what) === true)) {
      this.trace.push(`${proc.id}:KILL`);
      this.events?.push({ k: 'kill', cmd: proc.kind });
      proc.dead = true;
      proc.onDeath();
    }
  }

  private journalWritten(proc: RunProc): void {
    const now = new Set(this.segments().map(segId));
    for (const id of now) {
      if (this.journalIds.has(id)) continue;
      if (this.removed.has(id)) this.violate(`PopOnce: segment ${id} reappeared after its removal`);
      if (!this.segEpoch.has(id)) {
        if (proc.kind !== 'deploy') this.violate(`a rollback wrote a new segment ${id}`);
        this.segEpoch.set(id, proc.ep);
      }
    }
    for (const id of this.journalIds) {
      if (now.has(id)) continue;
      this.removed.add(id);
      if (proc.kind === 'rollback') {
        if (this.popped.has(id)) this.violate(`PopOnce: segment ${id} popped twice`);
        this.popped.add(id);
      }
    }
    this.journalIds = now;
  }

  checkNoUntrackedOrphan(): void {
    const state = this.state();
    const ops = this.segments().flatMap((s) => [...(s.operations ?? []), ...(s.failedOperations ?? [])]);
    const sent = this.json<{ sent: Record<string, { token: string }> }>(this.keys.ledger)?.sent ?? {};
    for (const [pid, live] of this.aws) {
      const inState = Object.values(state?.resources ?? {}).some((r) => r.physicalId === pid);
      const inJournal = ops.some((op) => op['physicalId'] === pid);
      const inLedger = sent[live.logicalId]?.token === live.token;
      if (!inState && !inJournal && !inLedger) {
        this.violate(`NoUntrackedOrphan: ${pid} (${live.logicalId}) is live but untracked`);
      }
    }
  }

  private isUnrecordedLeftover(pid: string): boolean {
    const state = this.json<{ resources?: Record<string, { physicalId?: string }> }>(this.keys.state);
    if (Object.values(state?.resources ?? {}).some((r) => r.physicalId === pid)) return false;
    const segments = this.segments();
    if (segments.some((seg) => (seg.operations ?? []).some((op) => op['physicalId'] === pid))) return false;
    return segments.some((seg) =>
      (seg.failedOperations ?? []).some(
        (op) => op['physicalId'] === pid && op['physicalIdRecoveredFromError'] === true
      )
    );
  }

  /** A rollback's AWS effect: which segment ordered it, and is it stale? */
  checkRollbackAct(kind: 'delete' | 'update', pid: string, gen?: number): void {
    // The model has no delete of a failed create's own leftover: no record or completed create ever
    // named it, so deleting it late undoes nothing.
    if (kind === 'delete' && this.isUnrecordedLeftover(pid)) return;
    let newest: number | undefined;
    for (const seg of this.segments()) {
      const orders = [...(seg.operations ?? []), ...(seg.failedOperations ?? [])].some((op) =>
        op['physicalId'] !== pid
          ? false
          : kind === 'delete'
            ? op['changeType'] === 'CREATE'
            : op['changeType'] === 'UPDATE' &&
              (op['previousState'] as { properties?: { Gen?: number } } | undefined)?.properties
                ?.Gen === gen
      );
      if (!orders) continue;
      const ep = this.segEpoch.get(segId(seg)) ?? 0;
      newest = newest === undefined ? ep : Math.max(newest, ep);
    }
    if (newest === undefined) {
      this.violate(`rollback ${kind} of ${pid} that no stored journal segment orders`);
    } else if (newest < this.lastSuccess) {
      this.violate(
        `NoStaleReplay: rollback ${kind} of ${pid} replays a segment of deploy ${newest}, older than the success of deploy ${this.lastSuccess}`
      );
    }
  }

  /** DeployConverges (CdkdJournal.tla): a success save names no resource a destroy deleted. */
  checkDeployConverges(): void {
    for (const [r, record] of Object.entries(this.state()?.resources ?? {})) {
      if (this.destroyDeleted.has(String(record.physicalId))) {
        this.violate(`DeployConverges: the success save names ${r}=${record.physicalId}, which a destroy deleted`);
      }
    }
  }

  checkNoStaleJournal(): void {
    const stamp = new Set(
      ((this.state()?.supersededJournalSegments ?? []) as Segment[]).map(segId)
    );
    for (const seg of this.segments()) {
      const id = segId(seg);
      const ep = this.segEpoch.get(id) ?? 0;
      if (ep <= this.lastSuccess && !stamp.has(id)) {
        this.violate(
          `NoStaleJournal: segment of deploy ${ep} survives the success of deploy ${this.lastSuccess} unnamed by the record`
        );
      }
    }
  }
}

export function segId(seg: Pick<Segment, 'timestamp' | 'runId'>): string {
  return `${seg.timestamp}|${seg.runId ?? ''}`;
}

const never = (): Promise<never> => new Promise<never>(() => undefined);

/** The fake AWS, as one process's provider sees it. */
function providerFor(
  world: World,
  proc: RunProc,
  failOn?: string,
  failMode = 'plain',
  failDeleteOf: readonly string[] = [],
  alsoFail: readonly string[] = []
) {
  const after = <T>(value: T): Promise<T> =>
    Promise.resolve().then(() => (proc.dead ? never() : value));
  return {
    create: async (logicalId: string, _type: string, properties: Record<string, unknown>) => {
      if (proc.dead) return never();
      if (proc.hold) await proc.hold({ kind: 'entry', verb: 'create', res: logicalId });
      if (proc.dead) return never();
      if (failMode === 'early' && logicalId === failOn) {
        throw new Error(`injected create refusal of ${logicalId}`);
      }
      const reserved = await reserveStackCreateToken({
        logicalId,
        immutableInputs: [],
        maxLength: 64,
        ...(world.tokenless !== undefined && { resourceType: TYPE }),
      });
      if (proc.dead) return never();
      if (proc.hold) await proc.hold({ kind: 'aws', verb: 'create', res: logicalId });
      if (proc.dead) return never();
      if ((logicalId === failOn && failMode !== 'partial') || alsoFail.includes(logicalId)) {
        throw new Error(`injected create failure of ${logicalId}`);
      }
      const holder = [...world.aws].find(([, l]) => l.token === reserved.value);
      let pid: string;
      if (holder) pid = holder[0];
      else {
        pid = `fs-${++world.nextPid}`;
        world.aws.set(pid, { logicalId, token: reserved.value, gen: Number(properties['Gen']) });
        world.madeAt.set(pid, Date.now());
      }
      world.step(proc, `create ${logicalId}=${pid}${holder ? ' (handed back)' : ''}`);
      if (proc.dead) return never();
      if (world.tokenless !== undefined) noteTokenCreated(reserved.value, TYPE, pid);
      if (logicalId === failOn) {
        throw markCreatedBeforeFailure(new Error(`injected post-create failure of ${logicalId}`), logicalId, TYPE, pid);
      }
      return after({ physicalId: pid, attributes: {} });
    },
    update: async (
      logicalId: string,
      physicalId: string,
      _type: string,
      properties: Record<string, unknown>
    ) => {
      if (proc.dead) return never();
      if (proc.hold) await proc.hold({ kind: 'aws', verb: 'update', res: logicalId });
      if (proc.dead) return never();
      if (logicalId === failOn) throw new Error(`injected update failure of ${logicalId}`);
      const live = world.aws.get(physicalId);
      if (!live) throw new Error(`fake AWS: no resource ${physicalId}`);
      const gen = Number(properties['Gen']);
      if (proc.kind === 'rollback') world.checkRollbackAct('update', physicalId, gen);
      live.gen = gen;
      world.step(proc, `update ${logicalId}=${physicalId} gen ${gen}`);
      return after({ physicalId, wasReplaced: false, attributes: {} });
    },
    delete: async (logicalId: string, physicalId: string) => {
      if (proc.dead) return never();
      if (proc.kind === 'rollback') world.checkRollbackAct('delete', physicalId);
      if (failDeleteOf.includes(logicalId)) {
        throw new ProvisioningError(
          `Failed to delete ${logicalId}: injected refusal`,
          TYPE,
          logicalId,
          physicalId,
          Object.assign(new Error('injected delete refusal'), { name: 'ValidationException' })
        );
      }
      if (proc.hold) await proc.hold({ kind: 'aws', verb: 'delete', res: logicalId, pid: physicalId });
      if (proc.dead) return never();
      // `(gone)`: AWS held nothing (a killed destroy's row); the model's aws is unchanged.
      const gone = !world.aws.delete(physicalId);
      if (proc.kind === 'destroy' && !gone) world.destroyDeleted.add(physicalId);
      world.step(proc, `delete ${logicalId}=${physicalId}${gone ? ' (gone)' : ''}`);
      return after(undefined);
    },
    // What a deploy after a killed destroy reads (go-to-k/cdkd#9194): the fake AWS, not a step.
    readCurrentState: async (physicalId: string) => {
      if (proc.dead) return never();
      const live = world.aws.get(physicalId);
      return after(live === undefined ? RESOURCE_NOT_FOUND : { Gen: live.gen });
    },
    ...(world.tokenless === undefined
      ? {
          // The EFS `DescribeFileSystems --creation-token` lookup (go-to-k/cdkd#7710).
          findByCreateToken: async (_type: string, token: string) => {
            if (proc.dead) return never();
            return after([...world.aws].filter(([, l]) => l.token === token).map(([pid]) => pid));
          },
        }
      : {
          createdResourceExists: async (_type: string, pid: string) => {
            if (proc.dead) return never();
            return after(world.aws.has(pid));
          },
          findCreatedSince: async (_type: string, sentAt: number) => {
            if (proc.dead) return never();
            return after([
              ...[...world.aws.keys()]
                .filter((pid) => (world.madeAt.get(pid) ?? 0) >= sentAt)
                .map((id) => ({ id, afterSend: true })),
              ...world.tokenless!.strangers.map((id) => ({ id, afterSend: true })),
            ]);
          },
        }),
  };
}

function changeFor(
  logicalId: string,
  record: StackState['resources'][string] | undefined,
  gen: number
): ResourceChange {
  return (
    record === undefined
      ? {
          logicalId,
          changeType: 'CREATE',
          resourceType: TYPE,
          desiredProperties: { Gen: gen },
          propertyChanges: [],
        }
      : {
          logicalId,
          changeType: 'UPDATE',
          resourceType: TYPE,
          currentProperties: record.properties,
          desiredProperties: { Gen: gen },
          propertyChanges: [
            {
              path: 'Gen',
              oldValue: record.properties['Gen'],
              newValue: gen,
              requiresReplacement: false,
            },
          ],
        }
  ) as unknown as ResourceChange;
}

function backendFor(world: World, proc: RunProc): S3StateBackend {
  // One bucket NAME per process: `readOwnStateWrite` remembers what a process
  // landed in a module-level map keyed by bucket + key (state-record.ts), and
  // two real processes do not share it. The fake ignores `Bucket`.
  return new S3StateBackend(world.s3.clientFor(proc), {
    bucket: `journal-${world.id}-${proc.id}`,
    prefix: 'cdkd',
  });
}

/** Each acquire starts a lock epoch, as `LockManager` does: a body read before it is read again. */
const acquired = (backend: S3StateBackend) => (stackName: string, region: string) => {
  noteStackLockAcquired(backend.config.bucket, `cdkd/${stackName}/${region}/lock.json`);
  return Promise.resolve(true);
};

const lockManager = (backend: S3StateBackend) => ({
  acquireLockWithRetry: vi.fn(acquired(backend)),
  releaseLock: vi.fn(() => Promise.resolve()),
});

async function deploy(world: World, proc: RunProc, cmd: Extract<Cmd, { kind: 'deploy' }>) {
  const gen = proc.ep;
  const failOn = cmd.failOn >= 0 ? world.res[cmd.failOn] : undefined;
  const provider = providerFor(world, proc, failOn, cmd.failMode, [], cmd.alsoFail ?? []);
  const backend = backendFor(world, proc);
  const save = backend.saveState.bind(backend);
  backend.saveState = ((...args: Parameters<S3StateBackend['saveState']>) => {
    // The success save (doDeployWithPrefetch) is the one that defers its cleanup.
    if (args[3]?.deferCleanup !== undefined) proc.finalSave = true;
    return save(...args);
  }) as S3StateBackend['saveState'];
  if (cmd.deleteFails) proc.failDeleteOf = 'rollback-journal.json';
  if (cmd.hold) proc.hold = cmd.hold;
  // The bootstrap deploy declares BASE alone; every other one declares the
  // stack's whole template, BASE (unchanged) included when bootstrapped.
  const declared: string[] = cmd.bootstrap ? [BASE] : [...(world.base ? [BASE] : []), ...world.res].filter((r) => !cmd.drop?.includes(r));
  const template: CloudFormationTemplate = {
    Resources: Object.fromEntries(declared.map((r) => [r, { Type: TYPE, Properties: { Gen: gen } }])),
  };
  const deps = cmd.deps;
  const engine = new DeployEngine(
    backend,
    lockManager(backend) as never,
    {
      buildGraph: vi.fn(() => ({})),
      getExecutionLevels: vi.fn(() =>
        deps === undefined
          ? [declared]
          : [declared.filter((r) => (deps[r] ?? []).length === 0), declared.filter((r) => (deps[r] ?? []).length > 0)].filter((l) => l.length > 0)
      ),
      getDirectDependencies: vi.fn((_dag: unknown, id: string) => deps?.[id] ?? []),
    } as never,
    {
      calculateDiff: vi.fn((currentState: StackState) => {
        const changes = new Map<string, ResourceChange>();
        if (cmd.drop !== undefined) {
          for (const [r, record] of Object.entries(currentState.resources)) {
            changes.set(r, {
              logicalId: r,
              changeType: cmd.drop.includes(r) ? 'DELETE' : 'NO_CHANGE',
              resourceType: TYPE,
              currentProperties: record.properties,
              ...(!cmd.drop.includes(r) && { desiredProperties: record.properties, propertyChanges: [] }),
            } as unknown as ResourceChange);
          }
          return Promise.resolve(changes);
        }
        const picked = cmd.bootstrap
          ? [BASE]
          : world.res.filter((r, i) => cmd.change[i] || !currentState.resources[r]);
        // Every modelled deploy changes something (J3).
        const chosen: string[] = picked.length > 0 ? picked : [world.res[0]!];
        if (!cmd.bootstrap) world.events?.push({ k: 'start', cmd: 'deploy', todo: [...chosen].sort() });
        for (const r of declared) {
          const record = currentState.resources[r];
          changes.set(
            r,
            chosen.includes(r)
              ? changeFor(r, record, gen)
              : ({
                  logicalId: r,
                  changeType: 'NO_CHANGE',
                  resourceType: TYPE,
                  currentProperties: record!.properties,
                  desiredProperties: record!.properties,
                  propertyChanges: [],
                } as unknown as ResourceChange)
          );
        }
        return Promise.resolve(changes);
      }),
      hasChanges: vi.fn((all: Map<string, ResourceChange>) =>
        cmd.drop === undefined || [...all.values()].some((c) => c.changeType !== 'NO_CHANGE')
      ),
      filterByType: vi.fn((all: Map<string, ResourceChange>, type: string) =>
        [...all.values()].filter((c) => c.changeType === type)
      ),
    } as never,
    {
      getProvider: vi.fn(() => provider),
      getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
      getRegisteredTypes: vi.fn(() => [TYPE]),
      getCloudControlProvider: vi.fn(() => provider),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { concurrency: deps === undefined ? 3 : declared.length, noRollback: true },
    REGION
  );
  await engine.deploy(STACK, template);
}

async function rollback(world: World, proc: RunProc) {
  journalHooks.provider = providerFor(world, proc);
  const backend = backendFor(world, proc);
  journalHooks.setupNext = {
    stateBackend: backend,
    lockManager: lockManager(backend),
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  };
  await rollbackCommand(STACK, {
    yes: true,
    stateBucket: 'b',
    region: REGION,
  } as unknown as Parameters<typeof rollbackCommand>[1]);
}

/**
 * `cdkd destroy` of the stack (go-to-k/cdkd#7710): the runner the command
 * drives, with the stack's synthesized template. No record, nothing to do, as
 * the command skips such a stack.
 */
async function destroy(
  world: World,
  proc: RunProc,
  failDeleteOf: readonly string[] = [],
  failRecordDelete?: 'ledger' | 'journal' | 'record',
  drop: string[] | 'no-app' = [],
  hold?: RunProc['hold']
) {
  journalHooks.provider = providerFor(world, proc, undefined, 'plain', failDeleteOf);
  if (hold) proc.hold = hold;
  // deleteState deletes the ledger, the journal, then the record, each failing it closed.
  if (failRecordDelete !== undefined) {
    proc.failDeleteOf = { ledger: 'create-tokens.json', journal: 'rollback-journal.json', record: '/state.json' }[failRecordDelete];
  }
  const backend = backendFor(world, proc);
  const loaded = await backend.getState(STACK, REGION);
  if (loaded === null) {
    world.trace.push(`${proc.id}:no record`);
    return;
  }
  const declared = [...(world.base ? [BASE] : []), ...world.res].filter((r) => !drop.includes(r));
  const template: CloudFormationTemplate = {
    Resources: Object.fromEntries(declared.map((r) => [r, { Type: TYPE, Properties: {} }])),
  };
  await runDestroyForStack(STACK, loaded.state, {
    stateBackend: backend,
    lockManager: {
      acquireLock: vi.fn(acquired(backend)),
      releaseLock: vi.fn(() => Promise.resolve()),
    },
    providerRegistry: { getProviderFor: () => ({ provider: journalHooks.provider, provisionedBy: 'sdk' }) },
    baseAwsClients: {},
    baseRegion: REGION,
    stateBucket: 'b',
    statePrefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
    skipConfirmation: true,
    stackDestroy: true,
    ...(drop !== 'no-app' && {
      noEchoReresolver: new TemplateNoEchoReresolver({ template, stackName: STACK, region: REGION }),
    }),
  } as unknown as Parameters<typeof runDestroyForStack>[2]);
}

/** Turns past the last microtask of a killed process (its calls all hang). */
async function drain(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
}

export async function runCommand(world: World, cmd: Cmd, index: number): Promise<string> {
  if (cmd.kind === 'deploy') world.ep++;
  let killed!: () => void;
  const death = new Promise<'killed'>((resolve) => (killed = () => resolve('killed')));
  const proc: RunProc = {
    id: `${cmd.kind[0]}${index}`,
    kind: cmd.kind,
    dead: false,
    deletesFailed: 0,
    ep: world.ep,
    steps: 0,
    crashAt: cmd.crashAt,
    ...(cmd.killWhen !== undefined ? { killWhen: cmd.killWhen } : {}),
    finalSave: false,
    onDeath: killed,
  };
  cmd.onProc?.(proc);
  // Process memory a real `kill -9` loses with the process.
  resetIdempotencyTokensForTests();
  const signals = {
    SIGINT: process.listeners('SIGINT'),
    SIGTERM: process.listeners('SIGTERM'),
  };
  world.trace.push(`${proc.id}:start${cmd.kind === 'deploy' ? ` ep${proc.ep}` : ''}`);
  if (cmd.kind !== 'deploy') world.events?.push({ k: 'start', cmd: cmd.kind, todo: [] });

  const work = (
    cmd.kind === 'deploy'
      ? deploy(world, proc, cmd)
      : cmd.kind === 'rollback'
        ? rollback(world, proc)
        : destroy(world, proc, cmd.failDeleteOf, cmd.failRecordDelete, cmd.drop, cmd.hold)
  ).then(
    () => 'ok' as const,
    (error: unknown) => {
      world.trace.push(`${proc.id}:error ${String((error as Error)?.message ?? error).slice(0, 120)}`);
      return 'error' as const;
    }
  );
  const outcome = await Promise.race([work, death]);
  // A process that ended still finishes what it had in flight before it exits.
  await drain();
  if (outcome !== 'killed' && world.events !== undefined) {
    if ((world['delFailsSeen'].get(proc.id) ?? 0) < proc.deletesFailed) world.events.push({ k: 'delfail', cmd: proc.kind });
    world.events.push({ k: 'end', cmd: proc.kind, ok: outcome === 'ok' });
  }
  if (outcome === 'killed') {
    // The killed process's signal handlers go with it.
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      for (const l of process.listeners(sig)) {
        if (!signals[sig].includes(l)) process.removeListener(sig, l);
      }
    }
  }
  if (proc.deletesFailed > 0) world.trace.push(`${proc.id}:journal delete failed`);
  world.checkNoStaleJournal();
  return outcome;
}

export const crashArb = fc.oneof(
  { weight: 1, arbitrary: fc.constant(0) },
  { weight: 3, arbitrary: fc.integer({ min: 1, max: 14 }) }
);
export const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('deploy' as const),
      change: fc.array(fc.boolean(), { minLength: RES.length, maxLength: RES.length }),
      failOn: fc.integer({ min: -1, max: RES.length - 1 }),
      failMode: fc.constantFrom<'early' | 'plain' | 'partial'>('early', 'plain', 'partial'),
      crashAt: crashArb,
      deleteFails: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant('rollback' as const), crashAt: crashArb }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('destroy' as const), crashAt: crashArb }),
  }
);

let worlds = 0;

export async function runWorld(
  cmds: readonly Cmd[],
  base: boolean,
  res: readonly string[] = RES,
  /** Trace validation: record the run's events (`world.events`). */
  record = false
): Promise<World> {
  const world = new World(++worlds, base, res);
  if (record) world.events = [];
  if (base) {
    await runCommand(
      world,
      { kind: 'deploy', bootstrap: true, change: [], failOn: -1, crashAt: 0, deleteFails: false },
      -1
    );
  }
  for (const [i, cmd] of cmds.entries()) await runCommand(world, cmd, i);

  return world;
}
