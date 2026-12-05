/**
 * Property test of state.json, the rollback journal and the create-token
 * ledger against AWS, with `kill -9` between any two steps and `cdkd
 * rollback`'s replay: the invariants the TLA+ model
 * `specs/tla/journal/CdkdJournal.tla` checks on its abstraction, checked
 * against the REAL code. A random command sequence (the model's `NextD`) runs
 * real `DeployEngine.deploy` (`--no-rollback`), real `rollbackCommand` and real
 * `runDestroyForStack` (`cdkd destroy`, go-to-k/cdkd#7710) processes over the REAL `S3StateBackend`, on an in-memory S3
 * (`_journal-s3.ts`) and a fake AWS whose creates honour the ledger's
 * idempotency token (EFS `CreationToken`: the same token hands the earlier
 * attempt's file system back).
 *
 * A step is one S3 write (PUT / DELETE) or one AWS effect (create, update,
 * delete). A command may be killed after its k-th step: from then on every
 * call it makes, S3 or AWS, stays pending forever; what it wrote survives.
 *
 * Model invariant -> what is checked here:
 * - NoUntrackedOrphan (CdkdJournal.tla:265), after EVERY step: each live
 *   resource is named by state.json (its physical id), by an op of the
 *   journal (operations or failedOperations), or by the ledger (the
 *   `sent[logicalId].token` it was created with).
 * - NoStaleReplay (CdkdJournal.tla:268), at every rollback AWS effect: the
 *   effect is matched to the newest journal segment that orders it (a CREATE
 *   op of that physical id for a delete; an UPDATE op whose previous `Gen` it
 *   restores), and that segment must not predate the last deploy whose
 *   success save landed (the `deferCleanup` save, deploy-flow.ts:870).
 *   Beyond the model (its RbPop follows RbAct by construction): an effect no
 *   stored segment orders at that moment fails too, since the replay pops a
 *   segment only after acting on it (replay.ts:878). No model invariant
 *   catches a pop moved before the replay; this check does.
 * - PopOnce (CdkdJournal.tla:270), at every journal write: a segment a
 *   rollback removed is never removed again, and no removed segment
 *   reappears.
 * - NoStaleJournal (CdkdJournal.tla:274), whenever no command runs (after
 *   each command ends or is killed): every segment was written by a deploy
 *   after the last success, or is named by state.json's
 *   `supersededJournalSegments` -- the model's weakened form (README,
 *   journal/P4): a kill before the journal delete may leave it, but inert.
 *
 * Scope, as the model's: one stack, resources of a ledger-token type only
 * (WriteAhead), in-place UPDATEs (no replacement), every deploy changes at
 * least one resource (J3), no nested stacks (J2), the journal read at start
 * never fails (J1), and no automatic rollback (`--no-rollback`). Half the
 * runs start with a bootstrap deploy that records BASE, half from an empty
 * stack, whose first deploy's segment is `initialDeploy`: a rollback that
 * empties it deletes the record, which the model's RbPop never does. From an
 * empty stack this property found #7704 -- the case below.
 *
 * Failures print fast-check's `{ seed, path, endOnFailure: true }`. To replay
 * one, paste that object into the `fc.assert` parameters (there is no env knob
 * for `path`); the counterexample is already shrunk. CI runs the fixed SEED
 * below; set CDKD_PBT_SEED to explore another seed and CDKD_PBT_RUNS to raise
 * the run count.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { reserveStackCreateToken } from '../../../src/provisioning/providers/create-token-ledger.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { resetIdempotencyTokensForTests } from '../../../src/provisioning/providers/idempotency-token.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { JournalS3, type Proc } from './_journal-s3.js';

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const inert = await (
    await import('../deployment/_inert-cloudformation-client.js')
  ).withInertCloudFormationClient(importOriginal);
  return {
    ...inert,
    // `cdkd rollback` builds a stack-region client set and installs it.
    AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn(() => 0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn(() => ({})),
    evaluateConditions: vi.fn(() => Promise.resolve({})),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

/** The running command's fake AWS provider (`cdkd rollback` builds its own registry). */
const current = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: current.provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn(() => Promise.resolve()) }),
}));

const setup = vi.hoisted(() => ({ next: undefined as unknown }));
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: () => Promise.resolve(setup.next) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { TemplateNoEchoReresolver } from '../../../src/deployment/noecho-delete-reresolution.js';

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 7524);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 500);
/** Per run; a command that neither ends nor is killed fails the property instead of the test. */
const RUN_TIMEOUT_MS = 5_000;
/** Room for fast-check to shrink a counterexample. */
const SHRINK_BUDGET_MS = 240_000;

const STACK = 'JournalStack';
const REGION = 'us-east-1';
/** A ledger-token type (LEDGER_TOKEN_RESOURCE_TYPES): its create token binds for life. */
const TYPE = 'AWS::EFS::FileSystem';
const RES = ['A', 'B', 'C'] as const;
/** Created by a bootstrap deploy, then never changed: the stack is never on its first deploy. */
const BASE = 'Base';

type Cmd =
  | {
      kind: 'deploy';
      /** The deploy that records BASE alone (no failure, no kill). */
      bootstrap?: true;
      /** Resources to change; the unrecorded ones are always created. */
      change: boolean[];
      /** Index into RES of the op that fails, or -1. */
      failOn: number;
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
      /** The success path's journal DeleteObject fails (the model's DeleteMayFail). */
      deleteFails: boolean;
    }
  | { kind: 'rollback'; crashAt: number }
  /** `cdkd destroy` (go-to-k/cdkd#7710), with the synthesized template. */
  | { kind: 'destroy'; crashAt: number };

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

interface RunProc extends Proc {
  kind: Cmd['kind'];
  ep: number;
  steps: number;
  crashAt: number;
  finalSave: boolean;
  onDeath: () => void;
}

/** Everything that outlives a process: S3, AWS, and the ghost variables. */
class World {
  readonly s3: JournalS3;
  readonly aws = new Map<string, Live>();
  nextPid = 0;
  ep = 0;
  /** The model's lastSuccess: the epoch of the last deploy whose success save landed. */
  lastSuccess = 0;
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
    readonly base: boolean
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
    if (key === this.keys.state && proc.kind === 'deploy' && proc.finalSave) {
      this.lastSuccess = proc.ep;
    }
    if (key === this.keys.journal) this.journalWritten(proc);
    this.checkNoUntrackedOrphan();
    proc.steps++;
    if (proc.steps === proc.crashAt) {
      this.trace.push(`${proc.id}:KILL`);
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

  /** A rollback's AWS effect: which segment ordered it, and is it stale? */
  checkRollbackAct(kind: 'delete' | 'update', pid: string, gen?: number): void {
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

function segId(seg: Pick<Segment, 'timestamp' | 'runId'>): string {
  return `${seg.timestamp}|${seg.runId ?? ''}`;
}

const never = (): Promise<never> => new Promise<never>(() => undefined);

/** The fake AWS, as one process's provider sees it. */
function providerFor(world: World, proc: RunProc, failOn?: string, failMode = 'plain') {
  const after = <T>(value: T): Promise<T> =>
    Promise.resolve().then(() => (proc.dead ? never() : value));
  return {
    create: async (logicalId: string, _type: string, properties: Record<string, unknown>) => {
      if (proc.dead) return never();
      if (failMode === 'early' && logicalId === failOn) {
        throw new Error(`injected create refusal of ${logicalId}`);
      }
      const reserved = await reserveStackCreateToken({ logicalId, immutableInputs: [], maxLength: 64 });
      if (proc.dead) return never();
      if (logicalId === failOn && failMode !== 'partial') {
        throw new Error(`injected create failure of ${logicalId}`);
      }
      const holder = [...world.aws].find(([, l]) => l.token === reserved.value);
      let pid: string;
      if (holder) pid = holder[0];
      else {
        pid = `fs-${++world.nextPid}`;
        world.aws.set(pid, { logicalId, token: reserved.value, gen: Number(properties['Gen']) });
      }
      world.step(proc, `create ${logicalId}=${pid}${holder ? ' (handed back)' : ''}`);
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
      world.aws.delete(physicalId);
      world.step(proc, `delete ${logicalId}=${physicalId}`);
      return after(undefined);
    },
    // The EFS `DescribeFileSystems --creation-token` lookup (go-to-k/cdkd#7710).
    findByCreateToken: async (_type: string, token: string) => {
      if (proc.dead) return never();
      return after([...world.aws].filter(([, l]) => l.token === token).map(([pid]) => pid));
    },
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

const lockManager = () => ({
  acquireLockWithRetry: vi.fn(() => Promise.resolve(true)),
  releaseLock: vi.fn(() => Promise.resolve()),
});

async function deploy(world: World, proc: RunProc, cmd: Extract<Cmd, { kind: 'deploy' }>) {
  const gen = proc.ep;
  const failOn = cmd.failOn >= 0 ? RES[cmd.failOn] : undefined;
  const provider = providerFor(world, proc, failOn, cmd.failMode);
  const backend = backendFor(world, proc);
  const save = backend.saveState.bind(backend);
  backend.saveState = ((...args: Parameters<S3StateBackend['saveState']>) => {
    // The success save (deploy-flow.ts:870) is the one that defers its cleanup.
    if (args[3]?.deferCleanup !== undefined) proc.finalSave = true;
    return save(...args);
  }) as S3StateBackend['saveState'];
  if (cmd.deleteFails) proc.failDeleteOf = 'rollback-journal.json';
  // The bootstrap deploy declares BASE alone; every other one declares the
  // stack's whole template, BASE (unchanged) included when bootstrapped.
  const declared: string[] = cmd.bootstrap ? [BASE] : [...(world.base ? [BASE] : []), ...RES];
  const template: CloudFormationTemplate = {
    Resources: Object.fromEntries(declared.map((r) => [r, { Type: TYPE, Properties: { Gen: gen } }])),
  };
  const engine = new DeployEngine(
    backend,
    lockManager() as never,
    {
      buildGraph: vi.fn(() => ({})),
      getExecutionLevels: vi.fn(() => [declared]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    {
      calculateDiff: vi.fn((currentState: StackState) => {
        const changes = new Map<string, ResourceChange>();
        const picked = cmd.bootstrap
          ? [BASE]
          : RES.filter((r, i) => cmd.change[i] || !currentState.resources[r]);
        // Every modelled deploy changes something (J3).
        const chosen: string[] = picked.length > 0 ? picked : [RES[0]];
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
      hasChanges: vi.fn(() => true),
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
    { concurrency: 3, noRollback: true },
    REGION
  );
  await engine.deploy(STACK, template);
}

async function rollback(world: World, proc: RunProc) {
  current.provider = providerFor(world, proc);
  setup.next = {
    stateBackend: backendFor(world, proc),
    lockManager: lockManager(),
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: {},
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
async function destroy(world: World, proc: RunProc) {
  current.provider = providerFor(world, proc);
  const backend = backendFor(world, proc);
  const loaded = await backend.getState(STACK, REGION);
  if (loaded === null) {
    world.trace.push(`${proc.id}:no record`);
    return;
  }
  const declared = [...(world.base ? [BASE] : []), ...RES];
  const template: CloudFormationTemplate = {
    Resources: Object.fromEntries(declared.map((r) => [r, { Type: TYPE, Properties: {} }])),
  };
  await runDestroyForStack(STACK, loaded.state, {
    stateBackend: backend,
    lockManager: {
      acquireLock: vi.fn(() => Promise.resolve(true)),
      releaseLock: vi.fn(() => Promise.resolve()),
    },
    providerRegistry: { getProviderFor: () => ({ provider: current.provider, provisionedBy: 'sdk' }) },
    baseAwsClients: {},
    baseRegion: REGION,
    stateBucket: 'b',
    statePrefix: 'cdkd',
    skipConfirmation: true,
    stackDestroy: true,
    noEchoReresolver: new TemplateNoEchoReresolver({ template, stackName: STACK, region: REGION }),
  } as unknown as Parameters<typeof runDestroyForStack>[2]);
}

/** Turns past the last microtask of a killed process (its calls all hang). */
async function drain(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
}

async function runCommand(world: World, cmd: Cmd, index: number): Promise<string> {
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
    finalSave: false,
    onDeath: killed,
  };
  // Process memory a real `kill -9` loses with the process.
  resetIdempotencyTokensForTests();
  const signals = {
    SIGINT: process.listeners('SIGINT'),
    SIGTERM: process.listeners('SIGTERM'),
  };
  world.trace.push(`${proc.id}:start${cmd.kind === 'deploy' ? ` ep${proc.ep}` : ''}`);

  const work = (
    cmd.kind === 'deploy'
      ? deploy(world, proc, cmd)
      : cmd.kind === 'rollback'
        ? rollback(world, proc)
        : destroy(world, proc)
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

const crashArb = fc.oneof(
  { weight: 1, arbitrary: fc.constant(0) },
  { weight: 3, arbitrary: fc.integer({ min: 1, max: 14 }) }
);
const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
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

async function runWorld(cmds: readonly Cmd[], base: boolean): Promise<World> {
  const world = new World(++worlds, base);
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

describe('journal crash consistency (specs/tla/journal/CdkdJournal.tla)', () => {
  it(
    'kill -9 between any two steps keeps NoUntrackedOrphan, NoStaleReplay, PopOnce and NoStaleJournal',
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(cmdArb, { minLength: 1, maxLength: 7 }), fc.boolean(), async (cmds, base) => {
          const world = await runWorld(cmds, base);
          expect(world.s3.unexpected).toEqual([]);
          expect(world.violations).toEqual([]);
        }),
        { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
      );
    },
    SHRINK_BUDGET_MS
  );

  // go-to-k/cdkd#7704, FOUND by this property run from an EMPTY stack (no
  // BASE), at every seed tried (7524, 1, 2, 3), always shrinking to this
  // shape. A failed FIRST deploy journals its segment `initialDeploy`; a later
  // deploy (fix-forward) is killed right after it created B, before any save,
  // so only the ledger names B. `cdkd rollback` reverts the first deploy's
  // segment, finds the journal empty and the record without resources, and
  // deletes the record (rollback/replay.ts:925) -- and with it the ledger
  // (s3-state-backend/state-record.ts:607), the one thing naming B. B is
  // left live and untracked; the next deploy mints a new nonce and creates
  // another. The model missed it: its RbPop never deleted the record or the
  // ledger. Fixed: the record (and ledger) stays while the ledger names a
  // create the replay did not undo.
  it('a rolled-back first deploy keeps the ledger that alone names a later killed create (#7704)', async () => {
    const world = await runWorld(
      [
        // First deploy: A and C created, B fails; the segment is `initialDeploy`.
        { kind: 'deploy', change: [false, false, false], failOn: 1, crashAt: 0, deleteFails: false },
        // Fix-forward: B created, killed before any save (step 1 = the create).
        { kind: 'deploy', change: [false, false, false], failOn: -1, crashAt: 1, deleteFails: false },
        { kind: 'rollback', crashAt: 0 },
      ],
      false
    );
    expect(world.s3.unexpected).toEqual([]);
    expect(world.violations).toEqual([]);
  });

  // go-to-k/cdkd#7704's first fix kept the record only while the ledger named
  // a logical id no replayed segment had created. TLC (journal/P1w) found the
  // hole: a rollback killed after it took A back but before its pop, then a
  // deploy that re-creates A and is killed before saving -- the next rollback
  // finds A's CREATE in the segment and let the ledger go, naming the NEW A.
  // Every kill point of both runs, from an empty stack.
  it('a create re-made after a killed rollback stays named (every kill point)', async () => {
    for (const failMode of ['early', 'plain', 'partial'] as const)
    for (let k = 1; k <= 12; k++) {
      for (let j = 1; j <= 8; j++) {
        const world = await runWorld(
          [
            { kind: 'deploy', change: [true, true, false], failOn: 1, failMode, crashAt: 0, deleteFails: false },
            { kind: 'rollback', crashAt: k },
            { kind: 'deploy', change: [true, true, false], failOn: -1, crashAt: j, deleteFails: false },
            { kind: 'rollback', crashAt: 0 },
          ],
          false
        );
        const at = `failMode ${failMode}, rollback killed at ${k}, deploy at ${j}`;
        expect(world.s3.unexpected, at).toEqual([]);
        expect(world.violations, at).toEqual([]);
      }
    }
  }, 120_000);

  // go-to-k/cdkd#7710: a deploy killed at any step -- after a create only the
  // create-token ledger names, among others -- then `cdkd destroy`. Before the
  // fix, the destroy deleted the record and with it the ledger, leaving that
  // create live and untracked (NoUntrackedOrphan). Now it is found by its
  // token and deleted first, so the destroy leaves nothing live.
  it('a destroy after a killed deploy leaks nothing (every kill point, #7710)', async () => {
    for (const base of [false, true]) {
      for (let j = 1; j <= 10; j++) {
        const world = await runWorld(
          [
            { kind: 'deploy', change: [true, true, true], failOn: -1, crashAt: j, deleteFails: false },
            { kind: 'destroy', crashAt: 0 },
          ],
          base
        );
        const at = `base ${base}, deploy killed at ${j}`;
        expect(world.s3.unexpected, at).toEqual([]);
        expect(world.violations, at).toEqual([]);
        // With no record the command skips the stack, and the ledger keeps
        // naming what the killed deploy made for the next deploy to take back.
        if (!world.trace.includes('d1:no record')) {
          expect([...world.aws.keys()], `${at}\n${world.trace.join('\n')}`).toEqual([]);
        }
      }
    }
  }, 60_000);
});
