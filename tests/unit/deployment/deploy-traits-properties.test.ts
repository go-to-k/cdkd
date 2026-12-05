/**
 * Property test of cdkd's create, automatic rollback, destroy-then-create /
 * create-then-delete replacement and destroy under AWS timing traits: the
 * invariants the TLA+ model `specs/tla/traits/CdkdTraits.tla` checks on one
 * producer / consumer pair, checked against the REAL code over random graphs
 * of up to 5 resources. A random command sequence runs real
 * `DeployEngine.deploy` processes (automatic rollback on) and real
 * `runDestroyForStack` (`cdkd destroy`) over the REAL `S3StateBackend`, on an
 * in-memory S3 (`../state/_journal-s3.ts`) and a fake AWS whose resources
 * reference their producers' physical ids (`Ref`) and carry the model's traits
 * (CdkdTraits.tla:83-106), each one's window drawn per resource:
 *
 * - prop: a consumer's create / update is refused while its producer's
 *   principal propagates (IAM's `cannot be assumed`), trait 1;
 * - asyncDel: a deleted resource stays DELETING, holding its name (a re-create
 *   is refused with SQS's `wait 60 seconds`) and its references, trait 2;
 * - pend: a producer is Pending after its create; a consumer is refused with
 *   Lambda's `currently in the following state: Pending`, trait 3;
 * - inuse: a producer's delete is refused (`DependencyViolation`) while a
 *   consumer references it: transient while that consumer is only DELETING,
 *   permanent while it is live, trait 4;
 * - refuse / refuseRead: a replacement's create refuses its template, before
 *   any call (`refuseCreate`) or after a read (`refuseCreateAfterReads`), trait
 *   5 / 6; armed for the new copy (the deploy arms) or the old copy (the
 *   rollback's reversal);
 * - conf: an `AWS::BedrockAgentCore::Evaluator` delete is refused with
 *   `ConflictException: Concurrent Modification of Evaluator` for its window
 *   after the command's first accepted sibling delete, through the REAL
 *   `AgentCoreEvaluatorProvider.delete` and its re-send (#7653), trait 7.
 *
 * The error shapes are AWS's, so cdkd's own classifiers decide each retry
 * (the first case below pins how they classify each shape).
 *
 * Time is the model's (CdkdTraits.tla:108-110): it advances only by the
 * retry sleeps cdkd takes (`withRetry`'s, the destroy loop's and the
 * superseded copy's in-use loop's, recorded, not slept) and by environment
 * ticks fast-check's scheduler interleaves with every AWS call. A SHORT window
 * (<= 12 s) clears within every retry budget, as the model's `Bound`; a LONG
 * one never does, so a budget runs out (a quarter of the runs allow one).
 *
 * Model invariant -> what is checked here, after every command:
 * - P1 (CdkdTraits.tla:300) and, beyond the model, NoUntracked: every
 *   resource live in AWS (pending / active) is named by state.json or by a
 *   rollback-journal segment, by its physical id.
 * - P2 (CdkdTraits.tla:303), on the outcome: a command whose only AWS
 *   refusals are SHORT-window traits ends as if they never fired -- a deploy
 *   with nothing failing succeeds; a deploy whose sibling fails is rolled back
 *   to exactly the copies recorded before it (nothing it made is live, every
 *   earlier record is live and recorded); a destroy succeeds and leaves
 *   nothing live.
 * - P3rb (CdkdTraits.tla:305): after a rolled-back deploy (under the Bound),
 *   no recorded resource references a producer that has no record and no
 *   live copy. Read by logical id, as the model's `st`.
 * - ReaderOnLiveCopy (CdkdTraits.tla, go-to-k/cdkd#7723): after a rolled-back
 *   deploy or a `cdkd rollback`, no reader is left on a deleted physical id of
 *   a producer the rollback recorded under a new one (`staleReaders`), unless
 *   AWS refused something for good in that command (the replay reports it and
 *   leaves that reader for the re-run) or an earlier command left it.
 * - KeptForFailedReader (go-to-k/cdkd#7724, beyond the model): after a
 *   `cdkd rollback` run whose reverts onto the re-adopted old copies were
 *   refused (`staleOld`), no reader references a deleted copy of a
 *   create-first producer: its re-adopt keeps the copy a reader whose revert
 *   failed still uses, for the re-run.
 * - P3destroy (CdkdTraits.tla:308): a destroy that reports success leaves
 *   nothing live.
 * - RefusedReplacementKeepsOld (CdkdTraits.tla:316): once a replacement's
 *   create refused its template, the resource still has a live copy, and it
 *   is the recorded one -- unless it had none live when the deploy started,
 *   or its create had already failed for an AWS reason after the delete (the
 *   accepted risk of destroy-then-create, CdkdTraits.tla:313-315).
 * - P4 (CdkdTraits.tla:319): every command ends within the per-run timeout.
 *
 * The diff double resolves each `Ref` against the record, as the real one
 * does: a reader recorded on another id than its producer's is updated.
 *
 * A `--no-rollback` deploy is followed by `cdkd rollback`, its first run
 * maybe under an outage (nothing it creates propagates), then maybe a re-run
 * once AWS accepts again (`heal`). The deploy may run over older segments a
 * failed automatic rollback kept (`overKeptSegments`, go-to-k/cdkd#7726),
 * which the rollback replays too. The re-run must converge
 * (go-to-k/cdkd#7723, #7725): it never sends AWS an id a rollback replaced by
 * a live copy (in an update, or in the failed-op replay's re-create of a
 * failed delete-first replacement's old copy), and leaves no reader on a
 * deleted copy, whichever command left it.
 *
 * Beyond the model (one pair, one path per run): up to 5 resources with
 * random edges, concurrent creates and deletes in a random order, several
 * commands per run (a replacement after a rolled-back create, a destroy after
 * a failed one), both replacement orders (create-first, and delete-first for
 * a `DELETE_FIRST_REPLACEMENT_TYPES` type), the rollback's reversal of a
 * delete-first replacement, and the consumers' in-place update onto the new
 * copy. The mutation probes this was checked against: `deleteWithRollbackRetry`
 * as one call (#7532), no `refuseCreateBeforeDelete` (#7619 / #7627), no
 * `refuseCreateAfterReadsBeforeDelete` (#7632), no evaluator re-send (#7653):
 * each fails this property.
 *
 * Failures print fast-check's `{ seed, path, endOnFailure: true }`. To replay
 * one, paste that object into the `fc.assert` parameters (there is no env knob
 * for `path`); the counterexample is already shrunk. CI runs the fixed SEED
 * below; set CDKD_PBT_SEED to explore another seed and CDKD_PBT_RUNS to raise
 * the run count.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  ConflictException,
  DeleteEvaluatorCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { AgentCoreEvaluatorProvider } from '../../../src/provisioning/providers/agentcore-evaluator-provider.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { JournalS3, type Proc } from '../state/_journal-s3.js';
import { awsSdkError } from '../_aws-sdk-error.js';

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

/** The fake AWS the running command talks to, and its clock. */
const fakeRef = vi.hoisted(() => ({
  aws: undefined as
    | undefined
    | {
        sleep: (ms: number) => void;
        evaluatorClient: { send: (command: unknown) => Promise<unknown> };
      },
}));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const inert = await (
    await import('./_inert-cloudformation-client.js')
  ).withInertCloudFormationClient(importOriginal);
  return {
    ...inert,
    // The evaluator provider reads its SDK client here; every other client is inert.
    getAwsClients: (...args: Parameters<typeof inert.getAwsClients>) =>
      new Proxy(inert.getAwsClients(...args), {
        get: (target, key) =>
          key === 'bedrockAgentCoreControl'
            ? {
                send: (command: unknown) => fakeRef.aws!.evaluatorClient.send(command),
                config: { region: () => Promise.resolve('us-east-1') },
              }
            : (Reflect.get(target, key) as unknown),
      }),
    AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  };
});

/**
 * Every `withRetry` wait is recorded on the fake AWS clock, not slept: the
 * classification and the budgets are the subject (as rollback-delete-retry-7532).
 */
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return {
    ...actual,
    withRetry: (operation: () => Promise<unknown>, logicalId: string, opts: Record<string, unknown> = {}) =>
      actual.withRetry(operation, logicalId, {
        ...opts,
        sleep: async (ms: number) => {
          fakeRef.aws?.sleep(ms);
          await Promise.resolve();
        },
      }),
  };
});

/** `Ref` to a recorded resource's physical id; everything else as written. */
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => {
  const resolveRefs = (value: unknown, resources: Record<string, { physicalId: string }>): unknown => {
    if (Array.isArray(value)) return value.map((v) => resolveRefs(v, resources));
    if (value !== null && typeof value === 'object') {
      const ref = (value as { Ref?: unknown }).Ref;
      if (typeof ref === 'string' && Object.keys(value).length === 1) {
        const record = resources[ref];
        if (record === undefined) throw new Error(`test resolver: ${ref} is not recorded`);
        return record.physicalId;
      }
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, resources)]));
    }
    return value;
  };
  return {
    IntrinsicFunctionResolver: vi.fn(() => ({
      getPhysicalIdFallbackCount: vi.fn(() => 0),
      resetPhysicalIdFallbackCount: vi.fn(),
      resolve: vi.fn((value: unknown, context: { resources?: Record<string, { physicalId: string }> }) =>
        Promise.resolve(resolveRefs(value, context?.resources ?? {}))
      ),
      resolveParameters: vi.fn(() => ({})),
      evaluateConditions: vi.fn(() => Promise.resolve({})),
    })),
  };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn(() => Promise.resolve()) }),
}));

/** What `cdkd rollback` builds for itself: the fake AWS's registry and the in-memory S3's backend. */
const cli = vi.hoisted(() => ({ registry: undefined as unknown, setup: undefined as unknown }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => cli.registry),
}));
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: () => Promise.resolve(cli.setup) };
});

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { TemplateNoEchoReresolver } from '../../../src/deployment/noecho-delete-reresolution.js';

function intEnv(name: string, fallback: number, min = Number.MIN_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer of at least ${min}, got ${JSON.stringify(raw)}`);
  }
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 7653);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 300, 1);
/** Per run; a command that never ends fails the property (P4) instead of the test. */
const RUN_TIMEOUT_MS = 10_000;
/** Room for fast-check to shrink a counterexample. */
const SHRINK_BUDGET_MS = 300_000;

const STACK = 'TraitsStack';
const REGION = 'us-east-1';

/** A type no code path special-cases: replaced create-first. */
const GENERIC = 'AWS::AppSync::Resolver';
/** A `DELETE_FIRST_REPLACEMENT_TYPES` type: replaced destroy-then-create. */
const DELETE_FIRST = 'AWS::EC2::SubnetRouteTableAssociation';
/** Deleted through the REAL provider: the concurrent-delete refusal (#7653). */
const EVALUATOR = 'AWS::BedrockAgentCore::Evaluator';
type Kind = 'generic' | 'deleteFirst' | 'evaluator';
const TYPE_OF: Record<Kind, string> = { generic: GENERIC, deleteFirst: DELETE_FIRST, evaluator: EVALUATOR };

/** A window that never clears in a run: a retry budget runs out. */
const LONG = 1_000_000_000;
/** The longest SHORT window: under every retry budget (the smallest, the rollback delete's, sleeps 21 s). */
const SHORT_MAX = 12_000;

interface Traits {
  /** Consumers refused for this long after this producer's create (trait 1). */
  prop: number;
  /** Pending for this long after create (trait 3). */
  pend: number;
  /** DELETING for this long after its delete returns (trait 2). */
  asyncDel: number;
  /** Its delete is refused while a consumer references it (trait 4). */
  inuse: boolean;
  /** An evaluator's delete is refused this long after the command's first accepted sibling delete (trait 7). */
  conf: number;
}

interface Scenario {
  n: number;
  /** deps[i]: indices j < i that resource i references (`Ref`). */
  deps: number[][];
  kinds: Kind[];
  traits: Traits[];
  cmds: Cmd[];
  concurrency: number;
}

type Cmd =
  | {
      kind: 'deploy';
      /** Resources whose replacement key changes (replaced when recorded). */
      replace: boolean[];
      /** A new sibling whose create fails, so the deploy rolls back. */
      fail: boolean;
      /** Its dependencies (indices), so it can fail at any point. */
      failDeps: number[];
      /** A refusal armed for this command (trait 5 / 6). */
      refuse: { target: number; copy: 'new' | 'old'; mode: 'sync' | 'read' } | null;
      /** Environment ticks the scheduler interleaves (ms each). */
      envTicks: number[];
      /** `--no-rollback`: the failure is left for a later `cdkd rollback`. */
      noRollback?: true;
      /**
       * `--no-rollback` even over older segments a failed automatic rollback
       * kept (CdkdJournal.tla `DeployStart`: the journal is advisory), so the
       * `cdkd rollback` after it replays them too (go-to-k/cdkd#7726).
       */
      overKeptSegments?: true;
    }
  | { kind: 'destroy'; envTicks: number[] }
  /**
   * `cdkd rollback` of what a `noRollback` deploy (or an earlier rollback)
   * left. `heal`: every LONG window has run out first (time passed), so a
   * re-run meets an AWS that accepts what the last run was refused.
   */
  | {
      kind: 'rollback';
      heal?: boolean;
      outage?: boolean;
      /**
       * go-to-k/cdkd#7724: every old copy still live beside a newer recorded
       * one (a create-first replacement's, whose delete waits for the deploy
       * to succeed) re-propagates for the run, so a reader's revert onto it
       * is refused while the rollback re-adopts it. The re-run (`heal`)
       * meets it propagated.
       */
      staleOld?: boolean;
    };

const lid = (i: number): string => `R${i}`;
const FAIL = 'Failing';

interface Live {
  physicalId: string;
  logicalId: string;
  type: string;
  key: string;
  refs: string[];
  pendingUntil: number;
  deletingUntil: number | undefined;
  propUntil: number;
  /** Re-propagating for a `staleOld` rollback run (go-to-k/cdkd#7724). */
  stale?: true;
}

/** What the fake AWS refused during one command. */
interface Fired {
  refusals: string[];
  refusedReplacement: boolean;
  /**
   * The refused resource's create had already failed for an AWS reason in
   * this command (a name hold past its budget, after the destroy-then-create
   * delete): the accepted risk of destroy-then-create (CdkdTraits.tla:313-315),
   * so the refusal had no copy left to keep.
   */
  lostBeforeRefusal: boolean;
  /**
   * The deleted physical ids a create or an update named (`missingProducer`):
   * a re-create of a failed delete-first replacement's old copy is sent the
   * ids the rollback restored too (go-to-k/cdkd#7725).
   */
  missing: Array<{ pid: string; reader: string }>;
}

/** The fake AWS: every resource with its traits, on the model's clock. */
class FakeAws {
  clock = 0;
  nextId = 0;
  readonly live = new Map<string, Live>();
  /** physicalId -> logicalId, for every copy ever made. */
  readonly owner = new Map<string, string>();
  /**
   * The command's first accepted evaluator delete: a sibling's delete is
   * refused for its window from then, bounded as the model's `cw` is from the
   * run's start (CdkdTraits.tla:142) -- AWS accepted every refused delete
   * within 13.4 s even at 30-way (#7653), so a window never restarts with each
   * later sibling's accepted delete.
   */
  firstEvaluatorDelete: { logicalId: string; at: number } | undefined;
  armed: Extract<Cmd, { kind: 'deploy' }>['refuse'] = null;
  /** The refused copy's key, while `armed`. */
  armedKey: string | undefined;
  fired: Fired = { refusals: [], refusedReplacement: false, lostBeforeRefusal: false, missing: [] };
  sched: fc.Scheduler | undefined;
  readonly evaluator: AgentCoreEvaluatorProvider;
  readonly evaluatorClient = { send: (command: unknown) => this.sendEvaluator(command) };

  constructor(readonly sc: Scenario) {
    fakeRef.aws = this;
    this.evaluator = new AgentCoreEvaluatorProvider();
  }

  sleep(ms: number): void {
    this.clock += ms;
  }

  private traitsOf(logicalId: string): Traits | undefined {
    const i = Number(logicalId.slice(1));
    return logicalId.startsWith('R') ? this.sc.traits[i] : undefined;
  }

  /** The copy's status now; a DELETING copy past its window is gone. */
  status(l: Live): 'pending' | 'active' | 'deleting' | 'gone' {
    if (l.deletingUntil !== undefined) {
      if (this.clock >= l.deletingUntil) {
        this.live.delete(l.physicalId);
        return 'gone';
      }
      return 'deleting';
    }
    return this.clock < l.pendingUntil ? 'pending' : 'active';
  }

  /** Copies that exist (the model's Exists: pending or active). */
  existing(): Live[] {
    return [...this.live.values()].filter((l) => ['pending', 'active'].includes(this.status(l)));
  }

  async step(label: string): Promise<void> {
    if (this.sched !== undefined) await this.sched.schedule(Promise.resolve(), label);
  }

  private refuse(trait: string, error: Error): never {
    this.fired.refusals.push(trait);
    throw error;
  }

  /** A consumer's create / update against the producers it references. */
  private checkRefs(logicalId: string, refs: string[], by: 'create' | 'update'): void {
    for (const pid of refs) {
      const producer = this.live.get(pid);
      const st = producer === undefined ? 'gone' : this.status(producer);
      if (st === 'gone' || st === 'deleting') {
        this.fired.missing.push({ pid, reader: logicalId });
        // Shaped as a real SDK provider throws it: AWS's error wrapped in a
        // ProvisioningError (go-to-k/cdkd#7747's settle reads the cause chain).
        const aws = awsSdkError(`Invalid request: the referenced resource ${pid} was not found`, 'InvalidRequestException');
        this.refuse(
          'missingProducer',
          new ProvisioningError(`Failed to ${by} ${logicalId}: ${aws.message}`, this.typeOf(logicalId), logicalId, undefined, aws)
        );
      }
      if (st === 'pending') {
        this.refuse(
          'pend',
          awsSdkError(
            'The operation cannot be performed at this time. The function is currently in the following state: Pending',
            'ResourceConflictException'
          )
        );
      }
      if (this.clock < producer!.propUntil) {
        this.refuse(
          producer!.stale === true ? 'staleOld' : 'prop',
          awsSdkError(
            `The role defined for ${logicalId} cannot be assumed by Lambda.`,
            'InvalidParameterValueException'
          )
        );
      }
    }
  }

  private refusalFor(logicalId: string, props: Record<string, unknown>, mode: 'sync' | 'read'): void {
    if (this.armed === null || this.armed.mode !== mode) return;
    if (logicalId !== lid(this.armed.target) || props['Key'] !== this.armedKey) return;
    this.fired.refusedReplacement = true;
    if (this.failedCreate.has(logicalId)) this.fired.lostBeforeRefusal = true;
    this.refuse(
      mode === 'sync' ? 'refuse' : 'refuseRead',
      markNonRetryable(
        new ProvisioningError(
          `${logicalId}: the template declares a shape CloudFormation refuses (${mode}). Nothing was created`,
          this.typeOf(logicalId),
          logicalId,
          undefined
        )
      )
    );
  }

  typeOf(logicalId: string): string {
    if (logicalId === FAIL) return GENERIC;
    return TYPE_OF[this.sc.kinds[Number(logicalId.slice(1))]!];
  }

  // The provider surface.

  refuseCreate(logicalId: string, _type: string, props: Record<string, unknown>): void {
    this.refusalFor(logicalId, props, 'sync');
  }

  async refuseCreateAfterReads(logicalId: string, _type: string, props: Record<string, unknown>): Promise<void> {
    await this.step(`read ${logicalId}`);
    this.refusalFor(logicalId, props, 'read');
  }

  async create(logicalId: string, type: string, props: Record<string, unknown>) {
    await this.step(`create ${logicalId}`);
    try {
      const made = this.createNow(logicalId, type, props);
      this.failedCreate.delete(logicalId);
      return made;
    } catch (error) {
      if (!this.fired.refusedReplacement) this.failedCreate.add(logicalId);
      throw error;
    }
  }

  /** During this command, nothing created finishes propagating (a stuck outage). */
  outage = false;
  /** Every applied update, by logical id, in order. */
  updates: string[] = [];
  /** Called after each applied update (a test's Ctrl-C). */
  onUpdate: ((logicalId: string) => void) | undefined;

  /** Creates that failed for an AWS reason in this command, by logical id. */
  failedCreate = new Set<string>();

  private createNow(logicalId: string, type: string, props: Record<string, unknown>) {
    // The provider mirrors its refusals inside create (provider.ts contract).
    this.refusalFor(logicalId, props, 'sync');
    this.refusalFor(logicalId, props, 'read');
    if (logicalId === FAIL) {
      this.refuse(
        'fail',
        awsSdkError('1 validation error detected: Value at injected failure', 'ValidationException')
      );
    }
    const holder = [...this.live.values()].find(
      (l) => l.logicalId === logicalId && this.status(l) === 'deleting'
    );
    if (holder !== undefined) {
      this.refuse(
        'nameHold',
        awsSdkError(
          'You must wait 60 seconds after deleting a queue before you can create another with the same name.',
          'QueueDeletedRecently'
        )
      );
    }
    const refs = (props['Refs'] as string[] | undefined) ?? [];
    this.checkRefs(logicalId, refs, 'create');
    const traits = this.traitsOf(logicalId);
    const n = ++this.nextId;
    const physicalId =
      type === EVALUATOR
        ? `arn:aws:bedrock-agentcore:${REGION}:123456789012:evaluator/${logicalId}-${n}`
        : `${logicalId}-${String(n).padStart(6, '0')}`;
    this.live.set(physicalId, {
      physicalId,
      logicalId,
      type,
      key: String(props['Key']),
      refs,
      pendingUntil: this.clock + (traits?.pend ?? 0),
      deletingUntil: undefined,
      propUntil: this.clock + (this.outage ? LONG : (traits?.prop ?? 0)),
    });
    this.owner.set(physicalId, logicalId);
    return { physicalId, attributes: {} };
  }

  async update(logicalId: string, physicalId: string, _type: string, props: Record<string, unknown>) {
    await this.step(`update ${logicalId}`);
    const l = this.live.get(physicalId);
    if (l === undefined || !['pending', 'active'].includes(this.status(l))) {
      throw awsSdkError(`Resource ${physicalId} was not found`, 'ResourceNotFoundException');
    }
    const refs = (props['Refs'] as string[] | undefined) ?? [];
    this.checkRefs(logicalId, refs, 'update');
    l.refs = refs;
    this.updates.push(logicalId);
    this.onUpdate?.(logicalId);
    return { physicalId, wasReplaced: false, attributes: {} };
  }

  async delete(logicalId: string, physicalId: string): Promise<void> {
    await this.step(`delete ${logicalId}`);
    this.deleteNow(logicalId, physicalId);
  }

  /** One delete call: refused (trait 4), or applied (DELETING under trait 2). */
  private deleteNow(logicalId: string, physicalId: string): void {
    const l = this.live.get(physicalId);
    if (l === undefined) return;
    const st = this.status(l);
    if (st === 'gone' || st === 'deleting') return;
    const traits = this.traitsOf(logicalId);
    if (traits?.inuse) {
      const users = [...this.live.values()].filter(
        (u) => u.refs.includes(physicalId) && this.status(u) !== 'gone'
      );
      if (users.length > 0) {
        const liveUser = users.some((u) => this.status(u) !== 'deleting');
        this.refuse(
          liveUser ? 'inuseLive' : 'inuse',
          awsSdkError(`DependencyViolation: resource ${physicalId} has a dependent object`, 'DependencyViolation')
        );
      }
    }
    if (traits !== undefined && traits.asyncDel > 0) {
      l.deletingUntil = this.clock + traits.asyncDel;
    } else {
      this.live.delete(physicalId);
    }
  }

  /** The evaluator's SDK client: `DeleteEvaluator` against this AWS (#7653). */
  private async sendEvaluator(command: unknown): Promise<unknown> {
    if (!(command instanceof DeleteEvaluatorCommand)) {
      throw new Error(`fake AWS: unexpected evaluator call ${String((command as object)?.constructor?.name)}`);
    }
    const id = command.input.evaluatorId!;
    const l = [...this.live.values()].find((x) => x.physicalId.endsWith(`:evaluator/${id}`));
    const logicalId = id.replace(/-\d+$/, '');
    await this.step(`DeleteEvaluator ${logicalId}`);
    if (l === undefined || ['gone', 'deleting'].includes(this.status(l))) {
      throw new ResourceNotFoundException({ $metadata: { httpStatusCode: 404 }, message: 'Evaluator not found' });
    }
    const window = this.traitsOf(logicalId)?.conf ?? 0;
    const first = this.firstEvaluatorDelete;
    const sibling = first !== undefined && first.logicalId !== logicalId && this.clock < first.at + window;
    if (window > 0 && sibling) {
      this.refuse(
        'conf',
        new ConflictException({
          $metadata: { httpStatusCode: 409 },
          message: 'Concurrent Modification of Evaluator, please wait and try again',
        })
      );
    }
    this.deleteNow(logicalId, l.physicalId);
    // An accepted delete is in flight for the window; a refused one is not.
    this.firstEvaluatorDelete ??= { logicalId, at: this.clock };
    return {};
  }

  /** The provider the registry hands out for `type`. */
  providerFor(type: string): Record<string, unknown> {
    return {
      refuseCreate: this.refuseCreate.bind(this),
      refuseCreateAfterReads: this.refuseCreateAfterReads.bind(this),
      create: this.create.bind(this),
      update: this.update.bind(this),
      delete:
        type === EVALUATOR
          ? (...args: Parameters<AgentCoreEvaluatorProvider['delete']>) => this.evaluator.delete(...args)
          : this.delete.bind(this),
    };
  }
}

/** Every `physicalId` string anywhere inside `value`. */
function physicalIds(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) physicalIds(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'physicalId' && typeof v === 'string') out.add(v);
      else physicalIds(v, out);
    }
  }
  return out;
}

class World {
  readonly s3: JournalS3;
  readonly aws: FakeAws;
  readonly violations: string[] = [];
  readonly trace: string[] = [];
  /** Each resource's current replacement key in the template. */
  readonly keys: number[];
  nextProc = 0;
  readonly stateKey = `cdkd/${STACK}/${REGION}/state.json`;
  readonly journalKey = `cdkd/${STACK}/${REGION}/rollback-journal.json`;

  constructor(
    readonly id: number,
    readonly sc: Scenario
  ) {
    this.s3 = new JournalS3(() => undefined);
    this.aws = new FakeAws(sc);
    this.keys = Array.from({ length: sc.n }, () => 0);
  }

  json<T>(key: string): T | undefined {
    const body = this.s3.body(key);
    return body === undefined ? undefined : (JSON.parse(body) as T);
  }

  state(): StackState | undefined {
    return this.json<StackState>(this.stateKey);
  }

  violate(what: string): void {
    this.violations.push(`${what}\n  trace: ${this.trace.join(' | ')}`);
  }

  /** The recorded copy of each logical id. */
  recorded(): Map<string, string> {
    return new Map(Object.entries(this.state()?.resources ?? {}).map(([k, r]) => [k, r.physicalId]));
  }

  template(withFail: Extract<Cmd, { kind: 'deploy' }> | undefined): CloudFormationTemplate {
    const resources: CloudFormationTemplate['Resources'] = {};
    for (let i = 0; i < this.sc.n; i++) {
      resources[lid(i)] = {
        Type: TYPE_OF[this.sc.kinds[i]!],
        Properties: { Key: `k${this.keys[i]}`, Refs: this.sc.deps[i]!.map((j) => ({ Ref: lid(j) })) },
      };
    }
    if (withFail?.fail) {
      resources[FAIL] = {
        Type: GENERIC,
        Properties: { Key: 'k0', Refs: withFail.failDeps.map((j) => ({ Ref: lid(j) })) },
      };
    }
    return { Resources: resources };
  }

  /** P1 + NoUntracked: every live copy is named by state.json or the journal. */
  checkNoUntracked(when: string): void {
    const named = physicalIds(this.state());
    physicalIds(this.json(this.journalKey), named);
    for (const l of this.aws.existing()) {
      if (!named.has(l.physicalId)) {
        this.violate(`P1/NoUntracked (${when}): ${l.physicalId} (${l.logicalId}) is live but untracked`);
      }
    }
  }

  /**
   * P3rb: no recorded resource references a producer with no record and no
   * live copy. Read by logical id, as the model's `st` is: a producer whose
   * logical id is recorded under ANOTHER physical id than the one a reader
   * holds is `staleReaders` (go-to-k/cdkd#7723), not a P3rb violation.
   */
  checkNoDanglingRecord(
    when: string,
    flagStale: boolean,
    p3rb = true,
    by: 'rollback' | 'other' = 'other',
    rerun = false,
    /** `reader->pid` pairs dangling before the command ({@link danglingRefs}). */
    preexisting: ReadonlySet<string> = new Set()
  ): void {
    const resources = this.state()?.resources ?? {};
    for (const [logicalId, record] of Object.entries(resources)) {
      const refs = (record.properties?.['Refs'] as string[] | undefined) ?? [];
      // A reader back on live copies is no longer excused.
      if (refs.every((pid) => this.aws.existing().some((l) => l.physicalId === pid))) {
        this.leftBy.delete(logicalId);
      }
      for (const pid of (record.properties?.['Refs'] as string[] | undefined) ?? []) {
        const producer = this.aws.live.get(pid);
        const alive = producer !== undefined && ['pending', 'active'].includes(this.aws.status(producer));
        if (alive) continue;
        const owner = this.aws.owner.get(pid)!;
        const ownerRecord = resources[owner];
        const ownerAlive = [...this.aws.live.values()].some(
          (l) => l.physicalId === ownerRecord?.physicalId && ['pending', 'active'].includes(this.aws.status(l))
        );
        if (ownerRecord !== undefined && ownerAlive) {
          // A reader left by a command that REPORTED a failure (`flagStale`
          // false) is excused there and until a check sees it on live copies
          // again (a later revert restores the stale record it was left
          // with); any other is a violation where it is first seen.
          if (!flagStale && !this.leftBy.has(logicalId)) this.leftBy.set(logicalId, by);
          if (flagStale && !this.excused(logicalId, rerun)) this.staleReaders.push(`${when}: ${logicalId} references ${pid}, gone; ${owner} is now ${ownerRecord.physicalId}`);
          continue;
        }
        if (p3rb && !preexisting.has(`${logicalId}->${pid}`)) {
          this.violate(`P3rb (${when}): ${logicalId} is recorded referencing ${pid} (${owner}), which is neither recorded nor live`);
        }
      }
    }
  }

  /**
   * The recorded references whose producer has neither a record nor a live
   * copy, as `reader->pid` (P3rb's subject).
   */
  danglingRefs(): Set<string> {
    const resources = this.state()?.resources ?? {};
    const live = new Set(this.aws.existing().map((l) => l.physicalId));
    const out = new Set<string>();
    for (const [logicalId, record] of Object.entries(resources)) {
      for (const pid of (record.properties?.['Refs'] as string[] | undefined) ?? []) {
        const owner = this.aws.owner.get(pid)!;
        const ownerId = resources[owner]?.physicalId;
        if (!live.has(pid) && (ownerId === undefined || !live.has(ownerId))) out.add(`${logicalId}->${pid}`);
      }
    }
    return out;
  }

  /**
   * After a command's own checks: every reader now left on a deleted copy is
   * that command's. A checked command already flagged it unless it reported
   * a failure; an unchecked one (past the Bound) is excused, as the model's
   * invariants hold only under it.
   */
  excuseLeftReaders(by: 'rollback' | 'other'): void {
    const resources = this.state()?.resources ?? {};
    const live = new Set(this.aws.existing().map((l) => l.physicalId));
    for (const [logicalId, record] of Object.entries(resources)) {
      const refs = (record.properties?.['Refs'] as string[] | undefined) ?? [];
      if (refs.some((pid) => !live.has(pid)) && !this.leftBy.has(logicalId)) {
        this.leftBy.set(logicalId, by);
      }
    }
  }

  /**
   * Whether a reader left on a deleted copy is excused. A re-run of `cdkd
   * rollback` (`rerun`) must converge: no reader is excused there, whoever
   * left it (go-to-k/cdkd#7725: the failed-op re-create moves its readers
   * too), unless one of its producers is lost outright.
   */
  excused(logicalId: string, rerun: boolean): boolean {
    const by = this.leftBy.get(logicalId);
    // A producer of it is lost outright (no live recorded copy, after a
    // failure reported earlier): its update cannot succeed, moved or not.
    const resources = this.state()?.resources ?? {};
    const live = new Set(this.existing().map((l) => l.physicalId));
    const i = Number(logicalId.slice(1));
    const lostProducer =
      logicalId.startsWith('R') &&
      (this.sc.deps[i] ?? []).some((j) => {
        const id = resources[lid(j)]?.physicalId;
        return id === undefined || !live.has(id);
      });
    if (lostProducer && by !== undefined) return true;
    return !rerun && by !== undefined;
  }

  private existing(): Live[] {
    return this.aws.existing();
  }

  /** Readers left on a deleted copy of a producer recorded under a new id. */
  readonly staleReaders: string[] = [];
  /** The pair's first `cdkd rollback` run met an outage (past the Bound). */
  pairOutage = false;
  /** The last deploy ran `--no-rollback`: the `cdkd rollback` runs after it apply. */
  pairActive = false;
  /** Such readers a command that reported a failure left, by logical id, and its kind. */
  readonly leftBy = new Map<string, 'rollback' | 'other'>();
}

const lockManager = () => ({
  acquireLockWithRetry: vi.fn(() => Promise.resolve(true)),
  releaseLock: vi.fn(() => Promise.resolve()),
  acquireLock: vi.fn(() => Promise.resolve(true)),
});

function procFor(world: World, kind: string): Proc {
  return { id: `${kind[0]}${world.nextProc++}`, dead: false, deletesFailed: 0 };
}

function backendFor(world: World, proc: Proc): S3StateBackend {
  // One bucket NAME per process, as the journal harness: `readOwnStateWrite`
  // remembers what a process landed in a module-level map keyed by bucket.
  return new S3StateBackend(world.s3.clientFor(proc), {
    bucket: `traits-${world.id}-${proc.id}`,
    prefix: 'cdkd',
  });
}

function registryFor(world: World) {
  const providers = new Map<string, Record<string, unknown>>();
  const providerOf = (type: string) => {
    if (!providers.has(type)) providers.set(type, world.aws.providerFor(type));
    return providers.get(type)!;
  };
  return {
    getProvider: vi.fn((type: string) => providerOf(type)),
    getProviderFor: vi.fn((input: { resourceType: string }) => ({
      provider: providerOf(input.resourceType),
      provisionedBy: 'sdk',
    })),
    getRegisteredTypes: vi.fn(() => [GENERIC, DELETE_FIRST, EVALUATOR]),
    getCloudControlProvider: vi.fn(() => providerOf(GENERIC)),
    validateResourceTypes: vi.fn(),
    validateResourceProperties: vi.fn(),
    ccRouteUnavailableReason: vi.fn(() => undefined),
    setCustomResourceResponseBucket: vi.fn(),
  };
}

function diffFor(world: World, template: CloudFormationTemplate) {
  return {
    calculateDiff: vi.fn((currentState: StackState) => {
      const changes = new Map<string, ResourceChange>();
      const replaced = new Set<string>();
      for (const [logicalId, res] of Object.entries(template.Resources)) {
        const record = currentState.resources[logicalId];
        if (record !== undefined && record.properties['Key'] !== res.Properties!['Key']) replaced.add(logicalId);
      }
      for (const [logicalId, res] of Object.entries(template.Resources)) {
        const record = currentState.resources[logicalId];
        const desired = res.Properties!;
        // As the real diff resolves each `Ref` against the record: a producer
        // replaced now, or recorded under another id than the reader holds.
        const refs = (desired['Refs'] as Array<{ Ref: string }>) ?? [];
        const held = (record?.properties['Refs'] as string[] | undefined) ?? [];
        const refsReplaced =
          refs.some((r) => replaced.has(r.Ref)) ||
          refs.some((r, k) => currentState.resources[r.Ref]?.physicalId !== held[k]);
        const change =
          record === undefined
            ? { changeType: 'CREATE', desiredProperties: desired, propertyChanges: [] }
            : replaced.has(logicalId)
              ? {
                  changeType: 'UPDATE',
                  currentProperties: record.properties,
                  desiredProperties: desired,
                  propertyChanges: [
                    {
                      path: 'Key',
                      oldValue: record.properties['Key'],
                      newValue: desired['Key'],
                      requiresReplacement: true,
                    },
                  ],
                }
              : refsReplaced
                ? {
                    changeType: 'UPDATE',
                    currentProperties: record.properties,
                    desiredProperties: desired,
                    propertyChanges: [
                      { path: 'Refs', oldValue: record.properties['Refs'], newValue: desired['Refs'], requiresReplacement: false },
                    ],
                  }
                : {
                    changeType: 'NO_CHANGE',
                    currentProperties: record.properties,
                    desiredProperties: record.properties,
                    propertyChanges: [],
                  };
        changes.set(logicalId, { logicalId, resourceType: res.Type, ...change } as unknown as ResourceChange);
      }
      return Promise.resolve(changes);
    }),
    hasChanges: vi.fn(() => true),
    filterByType: vi.fn((all: Map<string, ResourceChange>, type: string) =>
      [...all.values()].filter((c) => c.changeType === type)
    ),
  };
}

/**
 * Whether AWS refused something for good in this command: a failure the
 * replay reports. A reader whose own revert failed that way is left for the
 * re-run that reverts it (go-to-k/cdkd#7723), so `staleReaders` excuses it
 * there. Never `missingProducer`: cdkd sending AWS an id it deleted is
 * itself the violation, not an excuse.
 */
function refusedPermanently(fired: Fired): boolean {
  return fired.refusals.some((r) => ['refuse', 'refuseRead', 'inuseLive', 'staleOld'].includes(r));
}

/** Whether every window in the scenario is SHORT (the model's Bound). */
function allShort(sc: Scenario): boolean {
  return sc.traits.every((t) => t.prop < LONG && t.pend < LONG && t.asyncDel < LONG && t.conf < LONG);
}

async function deploy(world: World, cmd: Extract<Cmd, { kind: 'deploy' }>, s: fc.Scheduler, index: number) {
  const before = world.recorded();
  // References already dangling when the deploy starts (an earlier command
  // past the Bound lost their producer): its rollback restores them as they
  // were, which P3rb does not count against it.
  const danglingBefore = world.danglingRefs();
  // `--no-rollback` over an empty journal, or (`overKeptSegments`) over the
  // older segments a failed automatic rollback kept: the `cdkd rollback`
  // after it then replays those too (go-to-k/cdkd#7726).
  const noRollback =
    cmd.noRollback === true &&
    (cmd.overKeptSegments === true ||
      (world.json<{ segments: unknown[] }>(world.journalKey)?.segments.length ?? 0) === 0);
  world.pairActive = noRollback;
  const liveAtStart = new Set(
    world.aws
      .existing()
      .filter((l) => before.get(l.logicalId) === l.physicalId)
      .map((l) => l.logicalId)
  );
  for (let i = 0; i < world.sc.n; i++) if (cmd.replace[i] && before.has(lid(i))) world.keys[i]++;
  const template = world.template(cmd);
  const replacedNow = new Set(
    Array.from({ length: world.sc.n }, (_, i) => i).filter((i) => cmd.replace[i] && before.has(lid(i)))
  );
  // A refusal of the NEW copy needs a replacement; of the OLD one, a rollback
  // of it: armed on one of this deploy's replacements (`target` picks which).
  // The old copy is re-created only where it was deleted first.
  const replacedList = [...replacedNow]
    .filter((i) => cmd.refuse?.copy !== 'old' || world.sc.kinds[i] === 'deleteFirst')
    .sort((a, b) => a - b);
  world.aws.armed =
    cmd.refuse !== null && replacedList.length > 0
      ? { ...cmd.refuse, target: replacedList[cmd.refuse.target % replacedList.length]! }
      : null;
  world.aws.armedKey =
    world.aws.armed === null
      ? undefined
      : `k${world.keys[world.aws.armed.target] - (world.aws.armed.copy === 'old' ? 1 : 0)}`;
  world.aws.fired = { refusals: [], refusedReplacement: false, lostBeforeRefusal: false, missing: [] };
  const proc = procFor(world, 'deploy');
  const engine = new DeployEngine(
    backendFor(world, proc),
    lockManager() as never,
    new DagBuilder(),
    diffFor(world, template) as never,
    registryFor(world) as never,
    { concurrency: world.sc.concurrency, noRollback },
    REGION
  );
  for (const ms of cmd.envTicks) {
    void s.schedule(Promise.resolve(), `env tick ${ms}`).then(() => world.aws.sleep(ms));
  }
  let error: unknown;
  const ok = await s.waitFor(
    engine.deploy(STACK, template).then(
      () => true,
      (e: unknown) => {
        error = e;
        return false;
      }
    )
  );
  world.trace.push(
    `d${index}:${ok ? 'ok' : `error ${String((error as Error)?.message ?? error).slice(0, 160)}`} refusals=[${world.aws.fired.refusals.join(',')}]`
  );
  const after = world.recorded();
  const when = `deploy ${index}`;
  world.checkNoUntracked(when);
  const fired = world.aws.fired;

  // P3rb, on the model's scope: a deploy that failed was rolled back, under
  // the model's Bound (every window SHORT). Past it, a dependent whose
  // rollback delete ran out of budget is left recorded while the replay goes
  // on to delete its producer (best-effort, replay-completed.ts), as `cdkd
  // destroy` does by design (delete-dag.ts): the model's P3rb holds only
  // because no delete there outlasts its budget.
  if (!ok && allShort(world.sc) && !noRollback) {
    world.checkNoDanglingRecord(when, !refusedPermanently(world.aws.fired), true, 'other', false, danglingBefore);
  }

  // RefusedReplacementKeepsOld.
  // Only a copy live and recorded when the deploy started can be kept: an
  // earlier command may have lost it already (the same accepted risk).
  if (fired.refusedReplacement && !fired.lostBeforeRefusal && liveAtStart.has(lid(world.aws.armed!.target))) {
    const target = lid(world.aws.armed!.target);
    const recordedId = after.get(target);
    const copy = recordedId === undefined ? undefined : world.aws.live.get(recordedId);
    if (copy === undefined || !['pending', 'active'].includes(world.aws.status(copy))) {
      world.violate(
        `RefusedReplacementKeepsOld (${when}): ${target}'s replacement refused its template, and ${target} has no live recorded copy (record: ${recordedId ?? 'none'})`
      );
    }
  }

  // P2 on the outcome: only SHORT-window refusals, nothing permanent.
  const permanent = refusedPermanently(fired) || fired.refusals.includes('missingProducer');
  // A deploy that starts over a reader already on a lost copy cannot be rolled
  // back exactly: the rollback keeps what it creates for that reader
  // (go-to-k/cdkd#7747), so P2's exact restore is not read there.
  // A deploy that starts over a reader already on a lost copy may leave the
  // producer it creates for that reader (go-to-k/cdkd#7747): only those
  // producers are excused from P2's exact restore.
  const danglingProducers = new Set(
    [...danglingBefore].map((ref) => world.aws.owner.get(ref.split('->')[1]!)!)
  );
  if (allShort(world.sc) && !permanent && !noRollback) {
    if (!cmd.fail) {
      if (!ok) world.violate(`P2 (${when}): a deploy with only transient refusals failed`);
    } else {
      const made = world.aws
        .existing()
        .filter(
          (l) =>
            before.get(l.logicalId) !== l.physicalId && l.logicalId !== FAIL && !danglingProducers.has(l.logicalId)
        );
      const restored = [...before].every(([logicalId]) => {
        const id = after.get(logicalId);
        const copy = id === undefined ? undefined : world.aws.live.get(id);
        return copy !== undefined && ['pending', 'active'].includes(world.aws.status(copy));
      });
      const extra = [...after.keys()].filter((k) => !before.has(k) && !danglingProducers.has(k));
      if (ok) world.violate(`${when}: a deploy whose sibling failed reported success`);
      else if (!restored || extra.length > 0 || made.some((l) => !before.has(l.logicalId))) {
        world.violate(
          `P2 (${when}): the rollback did not restore the records before the deploy: before=[${[...before]}] after=[${[...after]}] live=[${world.aws.existing().map((l) => l.physicalId)}]`
        );
      }
    }
  }
  world.aws.armed = null;
  world.aws.armedKey = undefined;
}

async function destroy(world: World, s: fc.Scheduler, index: number, cmd: Extract<Cmd, { kind: 'destroy' }>) {
  const proc = procFor(world, 'destroy');
  const backend = backendFor(world, proc);
  world.aws.fired = { refusals: [], refusedReplacement: false, lostBeforeRefusal: false, missing: [] };
  const loaded = await s.waitFor(backend.getState(STACK, REGION));
  if (loaded === null) {
    world.trace.push(`x${index}:no record`);
    return;
  }
  const template = world.template(undefined);
  for (const ms of cmd.envTicks) {
    void s.schedule(Promise.resolve(), `env tick ${ms}`).then(() => world.aws.sleep(ms));
  }
  let error: unknown;
  const ok = await s.waitFor(
    runDestroyForStack(STACK, loaded.state, {
      stateBackend: backend,
      lockManager: lockManager(),
      providerRegistry: registryFor(world),
      baseAwsClients: {},
      baseRegion: REGION,
      stateBucket: 'b',
      statePrefix: 'cdkd',
      skipConfirmation: true,
      stackDestroy: true,
      noEchoReresolver: new TemplateNoEchoReresolver({ template, stackName: STACK, region: REGION }),
    } as unknown as Parameters<typeof runDestroyForStack>[2]).then(
      // What `cdkd destroy` reads for its exit code (destroy/command.ts).
      (result) => {
        if (result.errorCount > 0 || result.skippedCount > 0 || result.interrupted) {
          error = new Error(`errorCount ${result.errorCount}, skippedCount ${result.skippedCount}`);
          return false;
        }
        return true;
      },
      (e: unknown) => {
        error = e;
        return false;
      }
    )
  );
  const fired = world.aws.fired;
  world.trace.push(
    `x${index}:${ok ? 'ok' : `error ${String((error as Error)?.message ?? error).slice(0, 160)}`} refusals=[${fired.refusals.join(',')}]`
  );
  const when = `destroy ${index}`;
  world.checkNoUntracked(when);
  // P3destroy.
  if (ok && world.aws.existing().length > 0) {
    world.violate(
      `P3destroy (${when}): the destroy reported success, and ${world.aws.existing().map((l) => l.physicalId).join(', ')} is live`
    );
  }
  // P2 on the outcome.
  const permanent = fired.refusals.some((r) => ['inuseLive'].includes(r));
  if (allShort(world.sc) && !permanent && !ok) {
    world.violate(`P2 (${when}): a destroy with only transient refusals failed`);
  }
}

/** `cdkd rollback` of the journal a `--no-rollback` deploy left. */
async function cliRollback(
  world: World,
  s: fc.Scheduler,
  index: number,
  cmd: Extract<Cmd, { kind: 'rollback' }>
): Promise<void> {
  // Only after the `--no-rollback` deploy it pairs with (see `deploy`).
  if (!world.pairActive) {
    world.trace.push(`r${index}:skipped (no --no-rollback deploy before it)`);
    return;
  }
  if (cmd.heal === true) world.aws.sleep(2 * LONG);
  if (cmd.staleOld === true) {
    const recorded = new Set(world.recorded().values());
    for (const l of world.aws.existing()) {
      if (!recorded.has(l.physicalId) && world.recorded().has(l.logicalId)) {
        l.propUntil = world.aws.clock + LONG;
        l.stale = true;
      }
    }
  }
  // A re-run is held to converge over every segment it replays, an older one
  // a failed automatic rollback kept included (go-to-k/cdkd#7726).
  const strict = cmd.heal === true;
  // A first run under an outage is past the Bound: its leftovers are its own,
  // for the re-run to finish.
  world.aws.outage = cmd.outage === true;
  if (cmd.heal !== true) world.pairOutage = cmd.outage === true;
  const proc = procFor(world, 'rollback');
  world.aws.fired = { refusals: [], refusedReplacement: false, lostBeforeRefusal: false, missing: [] };
  cli.registry = registryFor(world);
  cli.setup = {
    stateBackend: backendFor(world, proc),
    lockManager: lockManager(),
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: {},
    dispose: vi.fn(),
  };
  let error: unknown;
  const ok = await s.waitFor(
    rollbackCommand(STACK, {
      yes: true,
      stateBucket: 'b',
      region: REGION,
    } as unknown as Parameters<typeof rollbackCommand>[1]).then(
      () => true,
      (e: unknown) => {
        error = e;
        return false;
      }
    )
  );
  world.trace.push(
    `r${index}:${ok ? 'ok' : `error ${String((error as Error)?.message ?? error).slice(0, 160)}`} refusals=[${world.aws.fired.refusals.join(',')}]`
  );
  const when = `rollback ${index}`;
  world.checkNoUntracked(when);
  // go-to-k/cdkd#7723: a re-run meets an AWS that refuses nothing it was
  // refused for before; sending it an id that AWS deleted is cdkd's own
  // doing (a reader reverted onto a copy an earlier run re-created).
  // Only where the producer is recorded under a live copy now: one a
  // best-effort run past the Bound deleted outright is not a moved id.
  const resources = world.state()?.resources ?? {};
  const live = new Set(world.aws.existing().map((l) => l.physicalId));
  const moved = world.aws.fired.missing.filter(({ pid, reader }) => {
    const now = resources[world.aws.owner.get(pid)!]?.physicalId;
    return (
      cmd.heal === true &&
      now !== undefined &&
      now !== pid &&
      live.has(now) &&
      strict &&
      !world.excused(reader, true)
    );
  });
  if (moved.length > 0) {
    world.violate(
      `${when}: the re-run sent AWS ${moved.map((m) => `${m.reader}->${m.pid}`).join(', ')}, which a rollback replaced by a live copy`
    );
  }
  // go-to-k/cdkd#7724: a reader whose revert was refused is left for the
  // re-run on the copy it uses; a create-first producer's rollback keeps
  // that copy (its re-adopt or split reversal defers the delete). Only a
  // delete-first producer's reversal must delete it first.
  if (cmd.staleOld === true) {
    const resources = world.state()?.resources ?? {};
    const live = new Set(world.aws.existing().map((l) => l.physicalId));
    for (const [logicalId, record] of Object.entries(resources)) {
      for (const pid of (record.properties?.['Refs'] as string[] | undefined) ?? []) {
        const owner = world.aws.owner.get(pid)!;
        const ownerId = resources[owner]?.physicalId;
        const kind = world.sc.kinds[Number(owner.slice(1))];
        if (!live.has(pid) && kind !== 'deleteFirst' && ownerId !== undefined && live.has(ownerId)) {
          world.violate(
            `KeptForFailedReader (${when}): ${logicalId} still references ${pid}, a copy of create-first ${owner} the rollback deleted`
          );
        }
      }
    }
  }
  // After a heal, nothing this run met was a LONG window: the readers are
  // read under the Bound. P3rb is not: an earlier run past it may have left
  // a dependent whose delete ran out of budget beside a deleted producer.
  world.aws.outage = false;
  if ((allShort(world.sc) && cmd.outage !== true) || cmd.heal === true) {
    world.checkNoDanglingRecord(
      when,
      !refusedPermanently(world.aws.fired),
      allShort(world.sc) && !world.pairOutage,
      'rollback',
      strict
    );
  }
}

const shortWindow = fc.integer({ min: 500, max: SHORT_MAX });
const windowArb = fc.oneof(
  { weight: 4, arbitrary: fc.constant(0) },
  { weight: 4, arbitrary: shortWindow },
  { weight: 1, arbitrary: fc.constant(LONG) }
);
const traitsArb: fc.Arbitrary<Traits> = fc.record({
  prop: windowArb,
  pend: windowArb,
  asyncDel: windowArb,
  inuse: fc.boolean(),
  conf: windowArb,
});
const ticksArb = fc.array(fc.integer({ min: 100, max: 4000 }), { maxLength: 3 });

const scenarioArb: fc.Arbitrary<Scenario> = fc.integer({ min: 2, max: 5 }).chain((n) => {
  const idx = Array.from({ length: n }, (_, i) => i);
  const deployArb: fc.Arbitrary<Cmd> = fc
    .record({
      kind: fc.constant('deploy' as const),
      replace: fc.array(fc.boolean(), { minLength: n, maxLength: n }),
      fail: fc.boolean(),
      failDeps: fc.subarray(idx),
      refuse: fc.option(
        fc.record({
          target: fc.integer({ min: 0, max: n - 1 }),
          copy: fc.constantFrom<'new' | 'old'>('new', 'old'),
          mode: fc.constantFrom<'sync' | 'read'>('sync', 'read'),
        }),
        { freq: 2 }
      ),
      envTicks: ticksArb,
      // One deploy in four leaves its failure for `cdkd rollback`.
      noRollback: fc.option(fc.constant(true as const), { freq: 3, nil: undefined }),
      // Half of those run over whatever segments an earlier failed automatic
      // rollback kept (go-to-k/cdkd#7726).
      overKeptSegments: fc.option(fc.constant(true as const), { freq: 2, nil: undefined }),
    })
    // The old copy is re-created only by a rollback: such a deploy fails.
    .map((cmd) => (cmd.refuse?.copy === 'old' ? { ...cmd, fail: true } : cmd));
  const destroyArb: fc.Arbitrary<Cmd> = fc.record({ kind: fc.constant('destroy' as const), envTicks: ticksArb });
  return fc.record({
    n: fc.constant(n),
    deps: fc.tuple(...idx.map((i) => fc.subarray(Array.from({ length: i }, (_, j) => j)))),
    kinds: fc.array(fc.constantFrom<Kind>('generic', 'deleteFirst', 'evaluator'), { minLength: n, maxLength: n }),
    // Under the model's Bound (no LONG window) 3 runs in 4.
    traits: fc
      .tuple(fc.array(traitsArb, { minLength: n, maxLength: n }), fc.boolean(), fc.boolean())
      .map(([traits, a, b]) =>
        a || b
          ? traits.map((t) => ({
              prop: Math.min(t.prop, SHORT_MAX),
              pend: Math.min(t.pend, SHORT_MAX),
              asyncDel: Math.min(t.asyncDel, SHORT_MAX),
              inuse: t.inuse,
              conf: Math.min(t.conf, SHORT_MAX),
            }))
          : traits
      ),
    cmds: fc.tuple(
      deployArb,
      fc.array(fc.oneof({ weight: 3, arbitrary: deployArb }, { weight: 2, arbitrary: destroyArb }), {
        maxLength: 3,
      }),
      fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
      fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
      fc.array(fc.boolean(), { minLength: 4, maxLength: 4 })
    ).map(([first, rest, reruns, outages, staleOlds]) =>
      // A `--no-rollback` deploy is followed by `cdkd rollback`, and maybe a
      // re-run after AWS stopped refusing what the first run was refused.
      [first, ...rest].flatMap((cmd, k): Cmd[] =>
        cmd.kind === 'deploy' && cmd.noRollback === true
          ? [
              cmd,
              {
                kind: 'rollback',
                ...(outages[k] === true && { outage: true }),
                ...(staleOlds[k] === true && { staleOld: true }),
              },
              ...(reruns[k] === true || outages[k] === true || staleOlds[k] === true
                ? [{ kind: 'rollback' as const, heal: true }]
                : []),
            ]
          : [cmd]
      )
    ),
    concurrency: fc.integer({ min: 1, max: 3 }),
  });
});

/**
 * The replacement chains the fixes guard, which the free generator reaches
 * rarely or never (measured: 0 in 2000 runs for three of them). R0 and R1 are
 * delete-first and R1 reads R0; up to two more readers hang off them. R1's
 * name is held past every budget (a failed delete-first op whose re-create
 * waits for R0's reversal, #7725); R0's too in the kept-segment chains, so its
 * automatic rollback keeps its segment (#7726, #7735). Traits, extra edges
 * and timing stay random, and every invariant is checked as for any run.
 */
const chainArb: fc.Arbitrary<Scenario> = fc
  .record({
    extra: fc.integer({ min: 0, max: 2 }),
    readsOf: fc.array(fc.constantFrom(0, 1), { minLength: 2, maxLength: 2 }),
    extraKinds: fc.array(fc.constantFrom<Kind>('generic', 'deleteFirst'), { minLength: 2, maxLength: 2 }),
    traits: fc.array(traitsArb, { minLength: 4, maxLength: 4 }),
    shape: fc.constantFrom('late', 'kept', 'superseded'),
    staleOld: fc.boolean(),
    concurrency: fc.integer({ min: 1, max: 3 }),
  })
  .map(({ extra, readsOf, extraKinds, traits, shape, staleOld, concurrency }) => {
    const n = 2 + extra;
    const none = { prop: 0, pend: 0, asyncDel: 0, inuse: false, conf: 0 };
    const bounded = (t: Traits): Traits => ({
      ...t,
      prop: Math.min(t.prop, SHORT_MAX),
      pend: Math.min(t.pend, SHORT_MAX),
      asyncDel: Math.min(t.asyncDel, SHORT_MAX),
      conf: Math.min(t.conf, SHORT_MAX),
      inuse: false,
    });
    const keep = Array.from({ length: n }, () => false);
    const both = keep.map((_, i) => i < 2);
    const plain = (replace: boolean[]): Extract<Cmd, { kind: 'deploy' }> => ({
      kind: 'deploy',
      replace,
      fail: false,
      failDeps: [],
      refuse: null,
      envTicks: [],
    });
    const cmds: Cmd[] =
      shape === 'late'
        ? [
            plain(keep),
            { ...plain(both), noRollback: true },
            { kind: 'rollback', ...(staleOld && { staleOld: true }) },
            { kind: 'rollback', heal: true },
          ]
        : shape === 'kept'
          ? [
              plain(keep),
              plain(keep.map((_, i) => i === 0)),
              { ...plain(keep), noRollback: true, overKeptSegments: true },
              { kind: 'rollback', heal: true },
            ]
          : [
              plain(keep),
              { ...plain(both), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
              { ...plain(keep), fail: true, noRollback: true, overKeptSegments: true },
              { kind: 'rollback' },
              { kind: 'rollback', heal: true },
            ];
    return {
      n,
      deps: [[], [0], ...Array.from({ length: extra }, (_, k) => [readsOf[k]!])],
      kinds: ['deleteFirst', 'deleteFirst', ...extraKinds.slice(0, extra)] as Kind[],
      traits: [
        shape === 'kept' ? { ...none, asyncDel: LONG } : bounded(traits[0]!),
        shape === 'late' ? { ...none, asyncDel: LONG } : bounded(traits[1]!),
        ...traits.slice(2, 2 + extra).map(bounded),
      ],
      cmds,
      concurrency,
    };
  });

let worlds = 0;

/**
 * How often the property reached each shape the fixes it found guard, read
 * from the replay's debug and warning lines of each run. The property asserts
 * a floor for each at the CI seed, so a generator change that stops reaching
 * one fails here rather than silently.
 */
const REACH: Record<string, RegExp> = {
  'older segment, old copy already re-created (#7726)': /deleted old copy was already re-created/,
  'reader of a superseded skip swept (#7735)': /readers are swept: a later attempt owns its record/,
  'late failed-op re-create (#7725)': /re-creating .* after the reversal of what/,
  're-created old copy moved its readers (#7725)': /readers move onto the copy re-created under a new id/,
  're-adopt kept for a failed reader (#7724)': /Not re-adopting the .* yet/,
  "a copy an earlier replay put back read as this op's (#7746, #7739)": /reads the copy an earlier replay put back/,
  'CREATE kept for a failed reader (#7736)': /Not deleting created .* yet/,
};
const reached = new Map<string, number>(Object.keys(REACH).map((k) => [k, 0]));
function countReach(): void {
  const lines = (['debug', 'info', 'warn'] as const)
    .flatMap((level) => (logger[level] as ReturnType<typeof vi.fn>).mock.calls)
    .map((c) => String(c[0]));
  for (const [shape, re] of Object.entries(REACH)) {
    if (lines.some((l) => re.test(l))) reached.set(shape, reached.get(shape)! + 1);
  }
}

/**
 * The retry waits cdkd takes outside `withRetry`, recorded on the clock, not
 * slept: `cdkd destroy`'s delete loop (`setTimeout(5000 * 2 ** attempt)`,
 * delete-resource.ts) and the superseded copy's in-use loop
 * (`supersededInUseRetry`, 10 s, superseded-resources.ts). Every other timer
 * (deadlines, polls) is real.
 */
const RETRY_WAITS_MS = new Set([5_000, 10_000, 20_000]);

async function runWorld(sc: Scenario, s: fc.Scheduler): Promise<World> {
  for (const level of ['debug', 'info', 'warn'] as const) {
    (logger[level] as ReturnType<typeof vi.fn>).mockClear();
  }
  const world = new World(++worlds, sc);
  world.aws.sched = s;
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms !== undefined && RETRY_WAITS_MS.has(ms)) {
      world.aws.sleep(ms);
      void Promise.resolve().then(fn);
      return realSetTimeout(() => undefined, 0);
    }
    return realSetTimeout(fn, ms);
  }) as typeof setTimeout);
  try {
    return await runCommands(world, sc, s);
  } finally {
    spy.mockRestore();
  }
}

async function runCommands(world: World, sc: Scenario, s: fc.Scheduler): Promise<World> {
  for (const [i, cmd] of sc.cmds.entries()) {
    world.aws.failedCreate = new Set();
    world.aws.firstEvaluatorDelete = undefined;
    if (cmd.kind === 'deploy') await deploy(world, cmd, s, i);
    else if (cmd.kind === 'rollback') await cliRollback(world, s, i, cmd);
    else await destroy(world, s, i, cmd);
    world.excuseLeftReaders(cmd.kind === 'rollback' ? 'rollback' : 'other');
  }
  return world;
}

describe('cdkd under AWS timing traits (specs/tla/traits/CdkdTraits.tla)', () => {
  it('the error shapes the fake AWS throws are classified as the traits need', () => {
    const transient = (e: Error) => isRetryableTransientError(e, retryClassificationText(e));
    expect(
      transient(
        awsSdkError('The role defined for R1 cannot be assumed by Lambda.', 'InvalidParameterValueException')
      )
    ).toBe(true);
    expect(
      transient(
        awsSdkError(
          'The operation cannot be performed at this time. The function is currently in the following state: Pending',
          'ResourceConflictException'
        )
      )
    ).toBe(true);
    expect(transient(awsSdkError('DependencyViolation: resource x has a dependent object', 'DependencyViolation'))).toBe(
      true
    );
    // Permanent: a missing producer, the injected sibling failure.
    expect(
      transient(awsSdkError('Invalid request: the referenced resource x was not found', 'InvalidRequestException'))
    ).toBe(false);
    expect(transient(awsSdkError('1 validation error detected: Value at injected failure', 'ValidationException'))).toBe(
      false
    );
    // No engine classifier matches the evaluator's refusal: only the provider retries it (#7653).
    const conflict = new ConflictException({
      $metadata: { httpStatusCode: 409 },
      message: 'Concurrent Modification of Evaluator, please wait and try again',
    });
    expect(transient(conflict)).toBe(false);
  });

  it(
    'creates, rollbacks, replacements and destroys keep P1, P2, P3rb, P3destroy and RefusedReplacementKeepsOld',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.oneof({ weight: 4, arbitrary: scenarioArb }, { weight: 1, arbitrary: chainArb }),
          fc.scheduler(),
          async (sc, s) => {
          const world = await runWorld(sc, s);
          countReach();
          expect(world.s3.unexpected).toEqual([]);
          expect(world.violations).toEqual([]);
          // go-to-k/cdkd#7723: no reader left on a deleted copy of a producer
          // the rollback re-created under a new physical id.
          expect(world.staleReaders).toEqual([]);
        }),
        { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
      );
      if (process.env['CDKD_PBT_REACH'] !== undefined) console.log('REACH', JSON.stringify([...reached]));
      // The floors, at the CI seed and run count (measured 16 / 10 / 18 / 34 /
      // 3). #7736's kept CREATE is reached only past 300 runs (3 in 2000 at
      // seed 1): its pinned cases below carry it.
      if (SEED === 7653 && NUM_RUNS >= 300) {
        for (const [shape, count] of reached) {
          // #7735's settled skip is no longer reached: the shapes that made it
          // now read the newer segment's copy (#7746); its case (C) is pinned.
          if (shape.includes('#7736') || shape.includes('#7735')) continue;
          expect(count, shape).toBeGreaterThan(0);
        }
      }
    },
    SHRINK_BUDGET_MS
  );

  // go-to-k/cdkd#7723, FOUND by this property (staleReaders) on main before
  // the fix, at every seed tried. A delete-first replacement (a
  // DELETE_FIRST_REPLACEMENT_TYPES type, or `--replace` after a name
  // collision) deletes the old copy and creates the new one; a later failure
  // rolls it back: the reversal deletes the new copy and re-creates the old
  // one, which AWS hands a NEW physical id wherever the id is AWS-generated
  // (an association id, `sg-`, `lt-`). Before the fix its readers were not
  // moved onto it: one the forward never reached kept the id the forward
  // deleted, and one the forward updated was reverted onto that deleted id
  // (AWS refused it). CdkdTraits.tla missed it: its `st` was per logical id;
  // it now carries the generation (`ReaderOnLiveCopy`, the `R-7723` configs).
  // Each case runs on both rollback drivers: the automatic one, and `cdkd
  // rollback` of a `--no-rollback` deploy's journal.
  const immediate = {
    schedule: <T>(p: Promise<T>) => p,
    waitFor: <T>(p: Promise<T>) => p,
  } as unknown as fc.Scheduler;
  const none: Traits = { prop: 0, pend: 0, asyncDel: 0, inuse: false, conf: 0 };
  /** R0 (delete-first) replaced, a new sibling failing; `deps` / `kinds` as given. */
  const reversalCase = (
    driver: 'auto' | 'cli',
    concurrency: number,
    failDeps: number[],
    deps: number[][] = [[], [0]],
    kinds: Kind[] = ['deleteFirst', 'generic']
  ): Scenario => {
    const n = deps.length;
    const keep = Array.from({ length: n }, () => false);
    return {
      n,
      deps,
      kinds,
      traits: Array.from({ length: n }, () => none),
      concurrency,
      cmds: [
        { kind: 'deploy', replace: keep, fail: false, failDeps: [], refuse: null, envTicks: [] },
        {
          kind: 'deploy',
          replace: keep.map((_, i) => i === 0),
          fail: true,
          failDeps,
          refuse: null,
          envTicks: [],
          ...(driver === 'cli' && { noRollback: true as const }),
        },
        ...(driver === 'cli' ? [{ kind: 'rollback' as const }] : []),
      ],
    };
  };
  /** The live copy a reader's AWS configuration names for each producer. */
  const liveRefs = (world: World, logicalId: string): string[] => {
    const id = world.recorded().get(logicalId)!;
    return world.aws.live.get(id)!.refs;
  };
  const updatesIn = (world: World, from: number, logicalId: string): number =>
    world.aws.updates.slice(from).filter((u) => u === logicalId).length;

  for (const driver of ['auto', 'cli'] as const) {
    it(`${driver}: an unreached reader is re-pointed from the deleted id onto the re-created one (a)`, async () => {
      // The sibling fails before R1's update runs.
      const world = await runWorld(reversalCase(driver, 2, []), immediate);
      expect(world.violations).toEqual([]);
      expect(world.staleReaders).toEqual([]);
      expect(world.trace.find((t) => t.startsWith('d1:'))).toMatch(/^d1:error/);
      if (driver === 'cli') expect(world.trace.at(-1)).toMatch(/^r2:ok/);
      expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
      expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
    });

    it(`${driver}: an updated reader is reverted onto the re-created id, not the deleted one (b)`, async () => {
      // The sibling fails after R1's update onto the new copy.
      const world = await runWorld(reversalCase(driver, 1, [0]), immediate);
      expect(world.violations).toEqual([]);
      // Its revert never sent AWS the deleted id (which AWS refuses).
      expect(world.trace.join('\n')).not.toMatch(/missingProducer/);
      expect(world.staleReaders).toEqual([]);
      expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
      expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
    });

    it(`${driver}: a re-point AWS refuses is reported, and the reader named as left`, async () => {
      // The re-created R0's principal never propagates: R1's update is refused.
      const sc = reversalCase(driver, 2, []);
      const warn = logger['warn'] as ReturnType<typeof vi.fn>;
      warn.mockClear();
      const world = new World(++worlds, sc);
      world.aws.sched = immediate;
      await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 1) }, immediate);
      // From now on R0's copies never finish propagating.
      sc.traits[0] = { ...none, prop: LONG };
      await runCommands(world, { ...sc, cmds: sc.cmds.slice(1) }, immediate);
      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toMatch(/R1 still reference the one it replaced/);
      if (driver === 'cli') expect(world.trace.at(-1)).toMatch(/^r1:error Rollback completed with 1 fa/);
      expect(world.trace.join('\n')).toMatch(/prop/);
    });

    it(`${driver}: a reader of a reader is left alone; only the direct reader moves`, async () => {
      // R2 reads R1, which reads R0: R1's physical id never changes.
      const sc = reversalCase(driver, 2, [], [[], [0], [1]], ['deleteFirst', 'generic', 'generic']);
      const world = new World(++worlds, sc);
      world.aws.sched = immediate;
      // Run the first deploy, then count the updates of the failing one and its rollback.
      await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 1) }, immediate);
      const from = world.aws.updates.length;
      await runCommands(world, { ...sc, cmds: sc.cmds.slice(1) }, immediate);
      expect(world.violations).toEqual([]);
      expect(world.staleReaders).toEqual([]);
      expect(updatesIn(world, from, 'R2')).toBe(0);
      expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    });
  }

  it('cli: Ctrl-C while the last sweep re-points readers keeps the journal for a re-run', async () => {
    // R1 and R2 read R0 and the failed deploy reached neither: both are
    // re-pointed after R0's reversal, its last op. Ctrl-C lands after R1's.
    const sc = reversalCase('cli', 2, [], [[], [0], [0]], ['deleteFirst', 'generic', 'generic']);
    const world = new World(++worlds, sc);
    world.aws.sched = immediate;
    await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 2) }, immediate);
    const sigint = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    world.aws.onUpdate = () => {
      world.aws.onUpdate = undefined;
      // `cdkd rollback`'s own SIGINT handler, the last one registered.
      (process.listeners('SIGINT').at(-1) as () => void)();
    };
    try {
      await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    } finally {
      sigint.mockRestore();
    }
    expect(world.trace.at(-1)).toMatch(/^r0:error .*interrupted/i);
    expect(world.json<{ segments: unknown[] }>(world.journalKey)?.segments.length).toBeGreaterThan(0);
    // The re-run finishes the move.
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(liveRefs(world, 'R2')).toEqual([world.recorded().get('R0')]);
  });

  it('cli: a re-run after a reader revert failed moves that reader onto the re-created id (b)', async () => {
    // The first `cdkd rollback` re-creates R0 under a new id, but R1's revert
    // is refused (R0's principal never propagates): R1 stays on the deleted
    // forward copy. The re-run reads R0 as done; it must still send R1 the
    // re-created id, never the one AWS deleted.
    const sc = reversalCase('cli', 1, [0]);
    const world = new World(++worlds, sc);
    world.aws.sched = immediate;
    await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 2) }, immediate);
    sc.traits[0] = { ...none, prop: LONG };
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error/);
    sc.traits[0] = none;
    world.aws.sleep(LONG);
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok refusals=\[\]$/);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });
});

/**
 * Shapes the property surfaced, each minimised to its smallest command
 * sequence and pinned on its correct outcome. The generator reaches them
 * through `chainArb` (floors asserted at the CI seed above); #7736's kept
 * CREATE only past 300 runs, so these cases carry it. #7735's two-segment
 * skip exists only under `cdkd rollback` (the automatic rollback replays its
 * own segment alone), so it has no automatic-rollback case.
 */
describe('traits property: minimised shapes', () => {
  const immediate = {
    schedule: <T>(p: Promise<T>) => p,
    waitFor: <T>(p: Promise<T>) => p,
  } as unknown as fc.Scheduler;
  const none: Traits = { prop: 0, pend: 0, asyncDel: 0, inuse: false, conf: 0 };
  const plain = (replace: boolean[]): Extract<Cmd, { kind: 'deploy' }> => ({
    kind: 'deploy',
    replace,
    fail: false,
    failDeps: [],
    refuse: null,
    envTicks: [],
  });
  const liveRefs = (world: World, logicalId: string): string[] | undefined =>
    world.aws.live.get(world.recorded().get(logicalId)!)?.refs;

  // (A) go-to-k/cdkd#7725, the failed-op replay's re-create of a failed
  // delete-first replacement's old copy. R0 and R1 are delete-first, R1 reads
  // R0; one deploy replaces both: R0's old copy is deleted and a new one made
  // (a completed op), R1's old copy is deleted and its new one's create is
  // refused (R1's name is held: a failed op flagged `oldDeletedBeforeCreate`).
  // Before the fix `cdkd rollback` re-created R1 before R0's reversal, sending
  // R0's deleted id as journaled, which AWS refused on every re-run. Now that
  // re-create runs after the completed ops (`failedOpsAfterCompleted`) and is
  // sent the id R0's reversal recorded (`withMovedDependencyValues`).
  it('(A) a re-created old copy names its producer as the rollback restored it, not the id the forward deleted', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'deleteFirst'],
      traits: [none, { ...none, asyncDel: LONG }],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, true]), noRollback: true },
        // Time has passed: R1's name is free again.
        { kind: 'rollback', heal: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r2:ok/);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
  });

  // (A, second half) Its re-created copy gets a new physical id. Before the
  // fix no reader moved onto it, and R1 was left on R0's deleted copy while
  // `cdkd rollback` reported success. The re-create now notes its move
  // (`noteRecreatedOldMove`) and the reader sweep re-points R1.
  it('(A) readers of a re-created old copy are moved onto its new id', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [{ ...none, asyncDel: LONG }, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), noRollback: true },
        { kind: 'rollback', heal: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r2:ok/);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });

  // (A) on a re-run: the first `cdkd rollback` re-creates R0's old copy, but
  // R1's re-point is refused (the re-created copy's principal never
  // propagates). The re-run finds R0 already re-created: the move lives only
  // in memory, so it is rebuilt there (the handled op is kept on the kept
  // segment), and R1 is moved.
  it('cli: (A) a re-run moves the reader a refused re-point left on the deleted copy', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [{ ...none, asyncDel: LONG }, none],
      concurrency: 1,
      cmds: [plain([false, false]), { ...plain([true, false]), noRollback: true }],
    };
    const world = new World(++worlds, sc);
    world.aws.sched = immediate;
    await runCommands(world, sc, immediate);
    sc.traits[0] = { ...none, prop: LONG };
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback', heal: true }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error/);
    expect(world.recorded().get('R0')).not.toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual(['R0-000001']);
    sc.traits[0] = none;
    world.aws.sleep(LONG);
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok refusals=\[\]$/);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });

  // (A) on the automatic rollback: a name held past the deploy's create
  // budget (`asyncDel` below), freed within the rollback re-create's retries,
  // so the deploy fails after the delete and its own rollback re-creates the
  // old copy.
  const PAST_FORWARD_BUDGET = 1_000_000;
  it('auto: (A) a re-created old copy names its producer as the rollback restored it', async () => {
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    warn.mockClear();
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'deleteFirst'],
      traits: [none, { ...none, asyncDel: PAST_FORWARD_BUDGET }],
      concurrency: 1,
      cmds: [plain([false, false]), plain([true, true])],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^d1:error/);
    expect(world.trace.join('\n')).not.toMatch(/missingProducer/);
    // R1's record still names its deleted old copy until its re-create runs:
    // the sweep after R0's reversal leaves it (`heldReaders`), never updating
    // a copy AWS no longer holds.
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/Rollback failed for R1/);
    expect(world.recorded().get('R0')).not.toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });

  it('auto: (A) readers of a re-created old copy are moved onto its new id', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [{ ...none, asyncDel: PAST_FORWARD_BUDGET }, none],
      concurrency: 1,
      cmds: [plain([false, false]), plain([true, false])],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^d1:error/);
    expect(world.recorded().get('R0')).not.toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });

  // (C) Found once the generator ran `--no-rollback` over kept segments
  // (go-to-k/cdkd#7726). R0 and R1 are delete-first, R1 reads R0. Deploy 1
  // replaces both and fails; its automatic rollback re-creates R1 but R0's
  // reversal is refused, so R1 stays on R0's forward copy and the segment is
  // kept. Deploy 2 (`--no-rollback`) replaces R1 again and fails. `cdkd
  // rollback` reverses R1 from the newer segment; the older segment's R1 op
  // then meets the copy that replay put back. #7735 found the sweep holding
  // R1 for a re-run that never comes (the op skipped as a later attempt's);
  // since #7746 the op reads that copy as its own (the replay moved an id to
  // it), so R1 moves with the reversal. The settled skip #7735 fixed is pinned
  // where no move explains the record (rollback-late-recreate-order-7725.test.ts).
  it('(C) a reader skipped as replaced by a later attempt is still moved by the sweep', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'deleteFirst'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, true]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([false, false]), fail: true, noRollback: true, overKeptSegments: true },
        { kind: 'rollback' },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r3:/);
    expect(world.staleReaders).toEqual([]);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });

  // go-to-k/cdkd#7724. R0's create-first replacement left its old copy A
  // live (its delete waits for the deploy to succeed); R1 was updated onto
  // the new copy B before a sibling failed. `cdkd rollback` re-adopts A, but
  // R1's revert onto A is refused (A re-propagates: `staleOld`). Before the
  // fix the re-adopt deleted B anyway, leaving R1 on a deleted copy. It now
  // leaves B and the record to the re-run, which reverts R1, then deletes B.
  it('cli: a re-adopt keeps the new copy a reader whose revert failed still uses', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['generic', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), fail: true, failDeps: [1], noRollback: true },
        { kind: 'rollback', staleOld: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r2:error/);
    expect(world.staleReaders).toEqual([]);
    const b = world.recorded().get('R0')!;
    expect(b).not.toBe('R0-000001');
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(b);
    expect(liveRefs(world, 'R1')).toEqual([b]);
    // The re-run, once A has propagated: R1 back on A, B deleted.
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback', heal: true }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok/);
    expect(world.recorded().get('R0')).toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual(['R0-000001']);
    expect(world.aws.existing().map((l) => l.physicalId)).not.toContain(b);
  });

  // go-to-k/cdkd#7724, with a delete-first producer under the kept copy: R1
  // (create-first) reads R0 (delete-first), R2 reads R1. R2's revert onto
  // R1's old copy is refused, so R1's re-adopt keeps its new copy, which
  // still names R0's new copy; R0's reversal deletes that one and re-creates
  // R0. The kept copy stays recorded and live, so the sweep moves it onto
  // the re-created R0 rather than leaving it on a deleted id until the re-run.
  it('cli: a re-adopt kept for a reader still has its own references moved', async () => {
    const sc: Scenario = {
      n: 3,
      deps: [[], [0], [1]],
      kinds: ['deleteFirst', 'generic', 'generic'],
      traits: [none, none, none],
      concurrency: 1,
      cmds: [
        plain([false, false, false]),
        { ...plain([true, true, false]), fail: true, failDeps: [2], noRollback: true },
        { kind: 'rollback', staleOld: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r2:error/);
    expect(world.violations).toEqual([]);
    expect(world.recorded().get('R1')).not.toBe('R1-000002');
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(liveRefs(world, 'R2')).toEqual([world.recorded().get('R1')]);
  });

  // go-to-k/cdkd#7747 on the automatic rollback (#7736's shape). A `cdkd
  // rollback` under an outage loses R3, so R4 stays on R3's deleted copy. A
  // later deploy creates R3 again, moves R4 onto it and fails. R4's old record
  // names the lost copy, so its revert is settled as unrecoverable and the
  // created R3 is kept for it, recorded, never deleted under R4.
  it('auto: a created resource a reader on a lost copy still uses is kept, and the reader settled', async () => {
    const sc: Scenario = {
      n: 5,
      deps: [[], [], [], [2], [3]],
      kinds: ['generic', 'generic', 'deleteFirst', 'deleteFirst', 'generic'],
      traits: [none, none, none, none, none],
      concurrency: 1,
      cmds: [
        plain([false, false, false, false, false]),
        { ...plain([false, false, true, true, false]), fail: true, noRollback: true },
        { kind: 'rollback', outage: true },
        { kind: 'rollback', heal: true },
        { ...plain([false, false, false, false, false]), fail: true },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^d4:error/);
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    // Tried, refused for good, settled: never the #7736 keep that waits for a
    // re-run.
    expect(warned).toMatch(/not reverting R4: .*cdkd deploy/);
    expect(warned).not.toMatch(/Not deleting created R3 yet/);
    const r3 = world.recorded().get('R3');
    expect(r3).toBeDefined();
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(r3);
    expect(liveRefs(world, 'R4')).toEqual([r3]);
    expect(world.violations).toEqual([]);
    // A `cdkd rollback` of the segments still kept (an earlier no-rollback
    // deploy's) ends once, with nothing left to re-run.
    world.pairActive = true;
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error Rollback completed with \d+ skipped\/unrecoverable/);
    expect(world.json(world.journalKey)).toBeUndefined();
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error Nothing to roll back/);
    expect(liveRefs(world, 'R4')).toEqual([world.recorded().get('R3')]);
  });

  // go-to-k/cdkd#7739. R0 and R1 are delete-first, R1 reads R0; R2
  // (create-first) reads R1 and R4 reads R2. The first `cdkd rollback`
  // re-creates R0 and R1 under new ids (R1 sent R0's new id) and keeps R2's
  // new copy for R4, whose revert is refused (`staleOld`). The re-run must
  // read R1 as already reversed, with the id its re-create was sent, and
  // rebuild its move: before the fix it read R1's record as a later
  // attempt's, rebuilt nothing, and R2 re-adopted onto R1's deleted copy.
  it('cli: a re-run reads a reversal whose re-create was sent moved ids as done', async () => {
    const sc: Scenario = {
      n: 5,
      deps: [[], [0], [1], [], [2]],
      kinds: ['deleteFirst', 'deleteFirst', 'generic', 'generic', 'generic'],
      traits: [none, none, none, none, none],
      concurrency: 1,
      cmds: [
        plain([false, false, false, false, false]),
        { ...plain([true, true, true, false, false]), fail: true, noRollback: true },
        { kind: 'rollback', staleOld: true },
        { kind: 'rollback', heal: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r3:ok/);
    expect(world.staleReaders).toEqual([]);
    expect(liveRefs(world, 'R2')).toEqual([world.recorded().get('R1')]);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
  });

  // go-to-k/cdkd#7724 on the automatic rollback: R0's old copy re-propagates
  // from before the failing deploy, so its rollback's revert of R1 onto it is
  // refused while R0 re-adopts it. The new copy R1 still uses is kept.
  it('auto: a re-adopt keeps the new copy a reader whose revert failed still uses', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['generic', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [plain([false, false]), { ...plain([true, false]), fail: true, failDeps: [1] }],
    };
    const world = new World(++worlds, sc);
    world.aws.sched = immediate;
    await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 1) }, immediate);
    const a = world.aws.live.get('R0-000001')!;
    a.propUntil = world.aws.clock + LONG;
    a.stale = true;
    await runCommands(world, { ...sc, cmds: sc.cmds.slice(1) }, immediate);
    expect(world.trace.at(-1)).toMatch(/^d0:error/);
    const b = world.recorded().get('R0')!;
    expect(b).not.toBe('R0-000001');
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(b);
    expect(liveRefs(world, 'R1')).toEqual([b]);
  });

  // The property's P3rb excuse (`danglingRefs`): an outage run loses R3 and
  // leaves R4 re-adopted onto R3's deleted copy. A later deploy fails and its
  // rollback restores exactly that state, which P3rb does not count against
  // it (found at seed 9 before the generator grew `chainArb`).
  it('a rollback that restores a reference already dangling before its deploy is not a P3rb violation', async () => {
    const t = (asyncDel: number, pend = 0, prop = 0): Traits => ({ prop, pend, asyncDel, inuse: false, conf: 0 });
    const sc: Scenario = {
      n: 5,
      deps: [[], [], [], [2], [3]],
      kinds: ['generic', 'generic', 'deleteFirst', 'deleteFirst', 'generic'],
      traits: [t(500, 0, 500), t(500, 500, 500), none, none, t(500, 500)],
      concurrency: 1,
      cmds: [
        plain([false, false, false, false, false]),
        { ...plain([false, false, true, true, true]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' }, noRollback: true },
        { kind: 'rollback', outage: true },
        { kind: 'rollback', heal: true },
        { ...plain([false, false, false, false, false]), fail: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^d4:error/);
    // R4 references R3's deleted copy before and after deploy 4.
    expect(world.danglingRefs().size).toBeGreaterThan(0);
    expect(world.violations).toEqual([]);
  });

  // (F) go-to-k/cdkd#7746. Two segments replace R0 (delete-first) while R1
  // reads it: deploy 1's automatic rollback refuses R0's old copy and keeps its
  // segment (R0 on the new copy B), then a `--no-rollback` deploy 2 replaces B
  // by D and fails. `cdkd rollback` reverses the newer segment first: R0 is
  // re-created from B's record under a new id B', and R1 moves to it. Before
  // the fix the older segment's R0 op (A -> B) read B' as a later attempt's
  // record and skipped it, so R1's revert was sent R0's deleted original id A
  // on every re-run. B' holds exactly B's recorded properties: it is that op's
  // new copy re-created, and is reversed (plan/classify.ts `recreatedNewCopy`),
  // so R1 reverts onto the re-created A in the same run.
  it('(F) an older segment reverses its replacement from the copy a newer segment re-created, and its reader converges', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([true, false]), fail: true, noRollback: true, overKeptSegments: true },
        { kind: 'rollback' },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r3:ok/);
    expect(world.violations).toEqual([]);
    expect(world.recorded().get('R0')).not.toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.json(world.journalKey)).toBeUndefined();
    // Never a settle in place of a reversal (#7747's arm must not hide a classify regression).
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|skipped\/unrecoverable/);
  });

  // (F) interrupted: Ctrl-C at `cdkd rollback`'s k-th update. The newer
  // segment may have popped with R0 on the copy B' it re-created; the moves
  // that tell the older segment B' is its own copy go onto the older segment
  // in the same write as the pop (`restoredMoves`), so the re-run still reads
  // B' as its new copy, reverses it, and R1 converges onto the re-created
  // original, exactly as an uninterrupted run (never settled as "lost").
  for (const k of [1, 2, 3]) {
    it(`(F) a Ctrl-C at the rollback's update ${k} still converges on the re-run`, async () => {
      const sc: Scenario = {
        n: 2,
        deps: [[], [0]],
        kinds: ['deleteFirst', 'generic'],
        traits: [none, none],
        concurrency: 1,
        cmds: [
          plain([false, false]),
          { ...plain([true, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
          { ...plain([true, false]), fail: true, noRollback: true, overKeptSegments: true },
        ],
      };
      const warn = logger['warn'] as ReturnType<typeof vi.fn>;
      const world = await runWorld(sc, immediate);
      let n = 0;
      const sigint = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      world.aws.onUpdate = () => {
        if (++n === k) {
          world.aws.onUpdate = undefined;
          (process.listeners('SIGINT').at(-1) as () => void)();
        }
      };
      try {
        await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
      } finally {
        sigint.mockRestore();
        world.aws.onUpdate = undefined;
      }
      warn.mockClear();
      if (world.json(world.journalKey) !== undefined) {
        await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
        expect(world.trace.at(-1)).toMatch(/^r0:ok/);
      }
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|lost before/);
      expect(world.json(world.journalKey)).toBeUndefined();
      expect(world.recorded().get('R0')).toBe('R0-000006');
      expect(liveRefs(world, 'R1')).toEqual(['R0-000006']);
      expect(world.violations).toEqual([]);
    });
  }

  // (F) with the newer segment's rollback the AUTOMATIC one: deploy 2 fails
  // and its own rollback re-creates R0 from B's record as B', then pops its
  // segment, carrying the move B -> B' onto deploy 1's kept segment in the same
  // write (settle.ts settleJournalAfterCleanRollback). `cdkd rollback` of that
  // segment then reads B' as its own new copy and converges, never #7746's
  // loop (and a second run has nothing left).
  it('(F) after the automatic rollback popped the newer segment, cdkd rollback converges', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([true, false]), fail: true },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    // Deploy 1's kept segment carries the move deploy 2's rollback made.
    const kept = world.json<{ segments: Array<{ restoredMoves?: Record<string, Record<string, string>> }> }>(
      world.journalKey
    )!.segments[0]!;
    expect(kept.restoredMoves?.['R0']?.['R0-000003']).toBe(world.recorded().get('R0'));
    warn.mockClear();
    world.pairActive = true;
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok/);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|physical id changed/);
    expect(world.json(world.journalKey)).toBeUndefined();
    const r0 = world.recorded().get('R0')!;
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(r0);
    expect(liveRefs(world, 'R1')).toEqual([r0]);
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error Nothing to roll back/);
  });

  // (F) killed after the newer segment's replay, before its pop (the pop's
  // write never lands). The re-run replays that segment again: R0's op finds
  // B' already put back (skip-already-done) and rebuilds B -> B' from the
  // record (reversedEarlier), so its pop then carries it onto the older
  // segment, which converges onto the re-created original.
  it('(F) a kill before the newer segment\'s pop still converges on the re-run', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([true, false]), fail: true, noRollback: true, overKeptSegments: true },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    const pop = vi
      .spyOn(S3StateBackend.prototype, 'popRollbackJournalSegment')
      .mockRejectedValueOnce(new Error('killed before the pop landed'));
    try {
      await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    } finally {
      pop.mockRestore();
    }
    expect(world.trace.at(-1)).toMatch(/^r0:error/);
    expect(world.json<{ segments: unknown[] }>(world.journalKey)?.segments.length).toBe(2);
    warn.mockClear();
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok/);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|lost before/);
    expect(world.json(world.journalKey)).toBeUndefined();
    expect(world.recorded().get('R0')).toBe('R0-000006');
    expect(liveRefs(world, 'R1')).toEqual(['R0-000006']);
  });

  // (F, second shape) go-to-k/cdkd#7746. R1 (delete-first) reads R0 and R3
  // reads R1. Deploy 1 replaces both and fails; its automatic rollback
  // re-creates R1's old copy but R0's reversal is refused (segment kept).
  // Deploy 2 (`--no-rollback`) replaces R1 again and fails. The newer
  // segment's replay re-creates R1 as the old copy deploy 2 started from: the
  // older segment's R1 op finds a record that differs from its old one only by
  // R0's moved id. It reads as already restored once the replay's moves are
  // applied to both sides (plan/classify.ts `moved`), and the plan orders R3
  // after that step (plan/replay-order.ts), so R1's move is rebuilt and R3
  // reverts onto the live copy, never R1's deleted original.
  it("(F) an older segment's op reads its old copy put back with moved ids as done, and its reader converges", async () => {
    const sc: Scenario = {
      n: 4,
      deps: [[], [0], [0], [1]],
      kinds: ['deleteFirst', 'deleteFirst', 'generic', 'generic'],
      traits: [none, none, none, none],
      concurrency: 1,
      cmds: [
        plain([false, false, false, false]),
        { ...plain([true, true, false, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([false, false, false, false]), fail: true, noRollback: true, overKeptSegments: true },
        { kind: 'rollback' },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r3:ok/);
    expect(world.violations).toEqual([]);
    expect(liveRefs(world, 'R3')).toEqual([world.recorded().get('R1')]);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    // Never a settle in place of a reversal (#7747's arm must not hide a classify regression).
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|skipped\/unrecoverable/);
  });

  // (G) go-to-k/cdkd#7747. #7736's keep waited for a reader whose revert can
  // never succeed: its old record names a copy an earlier outage run lost (R3's
  // original), so every `cdkd rollback` re-run printed the same two failures
  // and kept the journal, promising a re-run would finish it. The revert of a
  // record that depends on a resource the segment CREATED is now settled as
  // unrecoverable (that resource had no record before the deploy): R4 stays on
  // the created R3, which is kept for it, the run says `cdkd deploy`
  // re-converges them, and the journal pops.
  it('(G) a rollback whose reader can never revert ends, keeping what it uses and naming `cdkd deploy`', async () => {
    const sc: Scenario = {
      n: 5,
      deps: [[], [], [], [2], [3]],
      kinds: ['generic', 'generic', 'deleteFirst', 'deleteFirst', 'generic'],
      traits: [none, none, none, none, none],
      concurrency: 1,
      cmds: [
        plain([false, false, false, false, false]),
        { ...plain([false, false, true, true, false]), fail: true, noRollback: true },
        { kind: 'rollback', outage: true },
        { kind: 'rollback', heal: true },
        { ...plain([false, false, false, false, false]), fail: true, noRollback: true, overKeptSegments: true },
        { kind: 'rollback' },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r5:error Rollback completed with \d+ skipped\/unrecoverable/);
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/not reverting R4: its previous configuration names a copy of R3 lost before this deploy.*cdkd deploy/);
    expect(warned).toMatch(/keeping created R3/);
    expect(warned).not.toMatch(/Not deleting created R3 yet/);
    // Nothing is left to re-run, and nothing was dropped or deleted under R4.
    expect(world.json(world.journalKey)).toBeUndefined();
    const r3 = world.recorded().get('R3');
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(r3);
    expect(liveRefs(world, 'R4')).toEqual([r3]);
  });

  // (B) go-to-k/cdkd#7726. Two segments, each with the SAME failed delete-first replacement of
  // R0 (its name held past every budget): the automatic rollback of deploy 1
  // fails and keeps its segment, then a `--no-rollback` deploy 2 fails the
  // same way on top (CdkdJournal.tla DeployStart: the journal is advisory).
  // Once AWS frees the name, `cdkd rollback` replays the newest segment and
  // re-creates R0 under a new id. Before the fix the older segment's op fell
  // through to the `--revert-failed`-only force-revert, which recorded the
  // deleted id over the live copy (P1). It is now skipped as already
  // re-created (`classifyFailedOp`).
  it("(B) an older segment's failed replacement of a resource a newer segment re-created leaves it tracked", async () => {
    const sc: Scenario = {
      n: 1,
      deps: [[]],
      kinds: ['deleteFirst'],
      traits: [{ ...none, asyncDel: LONG }],
      concurrency: 1,
      cmds: [
        plain([false]),
        // Fails; its automatic rollback fails too (the name is still held).
        plain([true]),
        { ...plain([false]), noRollback: true, overKeptSegments: true },
        { kind: 'rollback', heal: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r3:ok/);
    expect(world.violations).toEqual([]);
    const recorded = world.recorded().get('R0')!;
    expect(world.aws.existing().map((l) => l.physicalId)).toEqual([recorded]);
  });
});
