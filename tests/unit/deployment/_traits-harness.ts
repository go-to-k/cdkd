/**
 * The traits property-test harness (specs/tla/traits/CdkdTraits.tla): a fake
 * AWS with the measured timing traits (`FakeAws`), the `World` that checks the
 * model's invariants, and the real `DeployEngine.deploy`, `cdkd rollback` and
 * `runDestroyForStack` runners over the in-memory S3. Shared by the property
 * test (`deploy-traits-pbt.test.ts`, which documents the traits and
 * invariants) and the model-based tests (`traits-mbt.test.ts`,
 * `segments-mbt.test.ts`). The importing test file mocks the modules it drives
 * (see the property test's `vi.mock` calls); they read `_traits-hooks.ts`.
 */
import { vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  ConflictException,
  DeleteEvaluatorCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { DeleteConnectionCommand, EntityNotFoundException } from '@aws-sdk/client-glue';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import { markUnnamedReplayCollides } from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { AgentCoreEvaluatorProvider } from '../../../src/provisioning/providers/agentcore-evaluator-provider.js';
import { GlueConnectionProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { RESOURCE_NOT_FOUND, type CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { JournalS3, type Proc } from '../state/_journal-s3.js';
import { awsSdkError } from '../_aws-sdk-error.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { TemplateNoEchoReresolver } from '../../../src/deployment/noecho-delete-reresolution.js';
import { cli, fakeRef, logger } from './_traits-hooks.js';

export const STACK = 'TraitsStack';
export const REGION = 'us-east-1';

/** A type no code path special-cases: replaced create-first. */
export const GENERIC = 'AWS::AppSync::Resolver';
/** A `DELETE_FIRST_REPLACEMENT_TYPES` type: replaced destroy-then-create. */
export const DELETE_FIRST = 'AWS::EC2::SubnetRouteTableAssociation';
/** Deleted through the REAL provider: the concurrent-delete refusal (#7653). */
export const EVALUATOR = 'AWS::BedrockAgentCore::Evaluator';
/** Deleted through the REAL provider: refused while AWS tests it after its create (#9121). */
export const CONNECTION = 'AWS::Glue::Connection';
/** A principal: only its writes carry provenance (#8106, #8803, #9025). */
export const ROLE = 'AWS::IAM::Role';
export type Kind = 'generic' | 'deleteFirst' | 'evaluator' | 'connection' | 'role';
export const TYPE_OF: Record<Kind, string> = {
  generic: GENERIC,
  deleteFirst: DELETE_FIRST,
  evaluator: EVALUATOR,
  connection: CONNECTION,
  role: ROLE,
};

/** A window that never clears in a run: a retry budget runs out. */
export const LONG = 1_000_000_000;
/** The longest SHORT window: under every retry budget (the smallest, the rollback delete's, sleeps 21 s). */
export const SHORT_MAX = 12_000;

export interface Traits {
  /** Consumers refused for this long after this producer's create (trait 1). */
  prop: number;
  /** Pending for this long after create (trait 3); a connection refuses its delete until then. */
  pend: number;
  /** DELETING for this long after its delete returns (trait 2). */
  asyncDel: number;
  /** Its delete is refused while a consumer references it (trait 4). */
  inuse: boolean;
  /** An evaluator's delete is refused this long after the command's first accepted sibling delete (trait 7). */
  conf: number;
}

export interface Scenario {
  n: number;
  /** deps[i]: indices j < i that resource i references (`Ref`). */
  deps: number[][];
  kinds: Kind[];
  traits: Traits[];
  cmds: Cmd[];
  concurrency: number;
  /**
   * go-to-k/cdkd#9025: the resource (a gateway) that names a principal for its
   * readers. It is made without using the principal; a reader's create is
   * refused while the principal propagates, in Cloud Control's words that name
   * neither the principal nor what the create left.
   */
  via?: number;
  /** go-to-k/cdkd#9946: that refusal is the framework's "did not stabilize", and names its remnant. */
  viaNotStabilized?: boolean;
}

export type Cmd =
  | {
      kind: 'deploy';
      /** Resources whose replacement key changes (replaced when recorded). */
      replace: boolean[];
      /** A new sibling whose create fails, so the deploy rolls back. */
      fail: boolean;
      /** Its dependencies (indices), so it can fail at any point. */
      failDeps: number[];
      /** A refusal armed for this command (trait 5 / 6). */
      /**
       * `create` (MBT): the create itself fails for an AWS reason after the
       * destroy-then-create delete (a wrapped ValidationException), no refusal.
       */
      refuse: { target: number; copy: 'new' | 'old'; mode: 'sync' | 'read' | 'create' } | null;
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
      /** Each replaced resource's key steps down instead of up, so its new copy can match an earlier copy's properties. */
      back?: true;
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

export const lid = (i: number): string => `R${i}`;
export const FAIL = 'Failing';

export interface Live {
  physicalId: string;
  logicalId: string;
  type: string;
  key: string;
  refs: string[];
  pendingUntil: number;
  deletingUntil: number | undefined;
  propUntil: number;
  /** When its propagation window opened: the window's second half is its policy stage (#8534). */
  propFrom: number;
  /** Re-propagating for a `staleOld` rollback run (go-to-k/cdkd#7724). */
  stale?: true;
}

/** What Cloud Control reports for a merged API's association refused over the API's role (measured). */
const notStabilizedRefusal = (logicalId: string): Error =>
  new CloudControlOperationFailedError(
    `CREATE failed for ${logicalId}: Resource of type '${GENERIC}' with identifier 'null' did not stabilize.`,
    GENERIC,
    logicalId,
    `${logicalId}-remnant`,
    'NotStabilized',
    'CREATE'
  );

/** What Cloud Control reports for a gateway target refused over its gateway's role (measured). */
const hiddenRefusal = (logicalId: string): Error =>
  markUnnamedReplayCollides(
    new CloudControlOperationFailedError(
      `CREATE failed for ${logicalId}: Resource Handler Internal Failure`,
      GENERIC,
      logicalId,
      undefined,
      'InternalFailure',
      'CREATE'
    )
  );

/** What the fake AWS refused during one command. */
export interface Fired {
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
export class FakeAws {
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
  readonly connection = new GlueConnectionProvider();
  /** Connections whose refused delete the provider is waiting on. */
  readonly testing = new Set<string>();
  readonly evaluatorClient = { send: (command: unknown) => this.sendEvaluator(command) };

  constructor(readonly sc: Scenario) {
    fakeRef.aws = this;
    this.evaluator = new AgentCoreEvaluatorProvider();
    this.connection.client = {
      send: (command: unknown) => this.sendConnection(command),
      config: { region: () => Promise.resolve(REGION) },
    } as never;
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

  /** Every refusal fired, across commands (the MBT tests' code-side coverage). */
  everRefused: string[] = [];
  /** Producer windows whose first refusal was already sent in a wording naming no role (#8803). */
  private readonly unnamedSent = new Set<string>();
  /** Copies whose first refusal while a user is being deleted was already sent (#9106). */
  private readonly releaseSent = new Set<string>();

  /** Every provider call's outcome, by logical id, in order: `ok` or the refusal (MBT). */
  opLog: Array<{ res: string; op: string; out: string }> = [];
  private cur: { res: string; op: string } | undefined;
  private effect(op: string, logicalId: string): void {
    this.opLog.push({ res: logicalId, op, out: 'ok' });
    this.onEffect?.(`${op} ${logicalId}`);
  }

  private refuse(trait: string, error: Error): never {
    this.fired.refusals.push(trait);
    this.everRefused.push(trait);
    this.opLog.push({ res: this.cur?.res ?? '?', op: this.cur?.op ?? '?', out: trait });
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
      const via = this.sc.via === undefined ? undefined : lid(this.sc.via);
      if (producer!.logicalId === via) {
        const hidden = producer!.refs.some((up) => this.clock < (this.live.get(up)?.propUntil ?? 0));
        if (hidden) {
          const refusal = this.sc.viaNotStabilized === true ? notStabilizedRefusal : hiddenRefusal;
          this.refuse('prop', refusal(logicalId));
        }
      }
      if (this.clock < producer!.propUntil && logicalId !== via) {
        // The window's second half: the role is assumable, a policy on it is
        // not yet (#8534, CodeBuild's VPC-permission check), in its own wording.
        if (producer!.stale !== true && this.clock >= (producer!.propFrom + producer!.propUntil) / 2) {
          this.refuse('propPolicy', awsSdkError('Not authorized to perform DescribeSecurityGroups', 'InvalidInputException'));
        }
        // The window's FIRST refusal names no role (#8803, Ground Station's
        // Kinesis telemetry sink); later ones Lambda's own wording. A window
        // that reaches its policy stage sends both, so the R-8534 and R-8803
        // witnesses each fail when EITHER row is deleted, not only their own.
        const window = `${producer!.physicalId}@${producer!.propFrom}`;
        if (producer!.stale !== true && !this.unnamedSent.has(window)) {
          this.unnamedSent.add(window);
          this.refuse('prop', awsSdkError('Unable to validate provided Kinesis Data Stream.', 'InvalidRequestException'));
        }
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

  private refusalFor(logicalId: string, props: Record<string, unknown>, mode: 'sync' | 'read' | 'create'): void {
    if (this.armed === null || this.armed.mode !== mode) return;
    if (logicalId !== lid(this.armed.target) || props['Key'] !== this.armedKey) return;
    if (mode === 'create') {
      this.refuse(
        'createFail',
        new ProvisioningError(
          `Failed to create ${logicalId}`,
          this.typeOf(logicalId),
          logicalId,
          undefined,
          awsSdkError('1 validation error detected: Value at injected create failure', 'ValidationException')
        )
      );
    }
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
    this.cur = { res: logicalId, op: 'pre' };
    this.refusalFor(logicalId, props, 'sync');
  }

  async refuseCreateAfterReads(logicalId: string, _type: string, props: Record<string, unknown>): Promise<void> {
    await this.step(`read ${logicalId}`);
    this.cur = { res: logicalId, op: 'preR' };
    this.refusalFor(logicalId, props, 'read');
  }

  async create(logicalId: string, type: string, props: Record<string, unknown>) {
    await this.step(`create ${logicalId}`);
    this.cur = { res: logicalId, op: 'create' };
    try {
      const made = this.createNow(logicalId, type, props);
      this.failedCreate.delete(logicalId);
      this.effect('create', logicalId);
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
  /** Called after each applied create, update and delete call (`create R0`; the MBT tests' Ctrl-C). */
  onEffect: ((what: string) => void) | undefined;

  /** Creates that failed for an AWS reason in this command, by logical id. */
  failedCreate = new Set<string>();

  private createNow(logicalId: string, type: string, props: Record<string, unknown>) {
    // The provider mirrors its refusals inside create (provider.ts contract).
    this.refusalFor(logicalId, props, 'sync');
    this.refusalFor(logicalId, props, 'read');
    this.refusalFor(logicalId, props, 'create');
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
      propFrom: this.clock,
    });
    this.owner.set(physicalId, logicalId);
    return { physicalId, attributes: {} };
  }

  async update(logicalId: string, physicalId: string, _type: string, props: Record<string, unknown>) {
    await this.step(`update ${logicalId}`);
    this.cur = { res: logicalId, op: 'update' };
    const l = this.live.get(physicalId);
    if (l === undefined || !['pending', 'active'].includes(this.status(l))) {
      throw awsSdkError(`Resource ${physicalId} was not found`, 'ResourceNotFoundException');
    }
    const refs = (props['Refs'] as string[] | undefined) ?? [];
    this.checkRefs(logicalId, refs, 'update');
    l.refs = refs;
    this.updates.push(logicalId);
    this.onUpdate?.(logicalId);
    this.effect('update', logicalId);
    return { physicalId, wasReplaced: false, attributes: {} };
  }

  async delete(logicalId: string, physicalId: string): Promise<void> {
    await this.step(`delete ${logicalId}`);
    this.cur = { res: logicalId, op: 'delete' };
    this.deleteNow(logicalId, physicalId);
    this.effect('delete', logicalId);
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
        // The first refusal of a release names no dependency (#9106, Resilience Hub's system).
        if (!liveUser && !this.releaseSent.has(physicalId)) {
          this.releaseSent.add(physicalId);
          this.refuse(
            'inuse',
            awsSdkError(`Cannot delete system with associated services: ${physicalId}`, 'ConflictException')
          );
        }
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
    this.cur = { res: logicalId, op: 'delete' };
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
    this.effect('delete', logicalId);
    // An accepted delete is in flight for the window; a refused one is not.
    this.firstEvaluatorDelete ??= { logicalId, at: this.clock };
    return {};
  }

  /**
   * The connection's SDK client: `DeleteConnection` against this AWS (#9121).
   * The test is bounded, as measured: a LONG `pend` holds only its consumers.
   */
  private async sendConnection(command: unknown): Promise<unknown> {
    if (!(command instanceof DeleteConnectionCommand)) {
      throw new Error(`fake AWS: unexpected Glue call ${String((command as object)?.constructor?.name)}`);
    }
    const id = command.input.ConnectionName!;
    const l = this.live.get(id);
    const logicalId = id.replace(/-\d+$/, '');
    await this.step(`DeleteConnection ${logicalId}`);
    this.cur = { res: logicalId, op: 'delete' };
    this.testing.delete(id);
    if (l === undefined || ['gone', 'deleting'].includes(this.status(l))) {
      throw new EntityNotFoundException({ $metadata: { httpStatusCode: 400 }, message: 'Connection not found' });
    }
    if (this.clock < Math.min(l.pendingUntil, l.propFrom + SHORT_MAX)) {
      this.testing.add(id);
      this.refuse(
        'testing',
        awsSdkError(`Connection ${id} is in progress and cannot be deleted.`, 'InvalidInputException')
      );
    }
    this.deleteNow(logicalId, id);
    this.effect('delete', logicalId);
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
          : type === CONNECTION
            ? (...args: Parameters<GlueConnectionProvider['delete']>) => this.connection.delete(...args)
            : this.delete.bind(this),
    };
  }
}

/** Every `physicalId` string anywhere inside `value`. */
export function physicalIds(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) physicalIds(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'physicalId' && typeof v === 'string') out.add(v);
      else physicalIds(v, out);
    }
  }
  return out;
}

export class World {
  /** Where each command's provider calls start in `aws.opLog` (MBT). */
  cmdLogStarts: number[] = [];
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
  listRetiringExports: vi.fn(async () => undefined),
  releaseLock: vi.fn(() => Promise.resolve()),
  acquireLock: vi.fn(() => Promise.resolve(true)),
});

export function procFor(world: World, kind: string): Proc {
  return { id: `${kind[0]}${world.nextProc++}`, dead: false, deletesFailed: 0 };
}

export function backendFor(world: World, proc: Proc): S3StateBackend {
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
    // The existence read a deploy's reconcile falls back to: a copy still deleting reads present.
    getCloudControlProvider: vi.fn(() => ({
      ...providerOf(GENERIC),
      readCurrentState: async (physicalId: string) => {
        const held = world.aws.live.get(physicalId);
        return held !== undefined && world.aws.status(held) !== 'gone' ? {} : RESOURCE_NOT_FOUND;
      },
    })),
    validateResourceTypes: vi.fn(),
    validateResourceProperties: vi.fn(),
    ccRouteUnavailableReason: vi.fn(() => undefined),
    setCustomResourceResponseBucket: vi.fn(),
  };
}

export function diffFor(world: World, template: CloudFormationTemplate) {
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
export function refusedPermanently(fired: Fired): boolean {
  return fired.refusals.some((r) => ['refuse', 'refuseRead', 'inuseLive', 'staleOld', 'createFail'].includes(r));
}

/** Whether every window in the scenario is SHORT (the model's Bound). */
export function allShort(sc: Scenario): boolean {
  return sc.traits.every((t) => t.prop < LONG && t.pend < LONG && t.asyncDel < LONG && t.conf < LONG);
}

export async function deploy(world: World, cmd: Extract<Cmd, { kind: 'deploy' }>, s: fc.Scheduler, index: number) {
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
  const replaced = (i: number): boolean => cmd.replace[i]! && before.has(lid(i));
  for (let i = 0; i < world.sc.n; i++) if (replaced(i)) world.keys[i] += cmd.back === true ? -1 : 1;
  const template = world.template(cmd);
  const replacedNow = new Set(
    Array.from({ length: world.sc.n }, (_, i) => i).filter(replaced)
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
      : `k${world.keys[world.aws.armed.target] - (world.aws.armed.copy === 'old' ? (cmd.back === true ? -1 : 1) : 0)}`;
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

export async function destroy(world: World, s: fc.Scheduler, index: number, cmd: Extract<Cmd, { kind: 'destroy' }>) {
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
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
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
export async function cliRollback(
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
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  };
  const warnsBefore = (logger.warn as ReturnType<typeof vi.fn>).mock.calls.length;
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
  // A copy the run held for a lasting reader is left as the deploy made it: no older segment's op deletes it.
  for (const call of (logger.warn as ReturnType<typeof vi.fn>).mock.calls.slice(warnsBefore)) {
    const line = String(call[0]);
    const held = /not reversing the replacement of (\S+): .*\(([^()]+)\), which this reversal cannot keep, so it is left/.exec(line);
    if (held === null) {
      if (line.includes('not reversing the replacement of')) world.violate(`HeldCopyStays: unparsed held line (wording drift?): ${line}`);
      continue;
    }
    const [, logicalId, pid] = held;
    const copy = world.aws.live.get(pid!);
    const live = copy !== undefined && ['pending', 'active'].includes(world.aws.status(copy));
    if (!live || world.recorded().get(logicalId!) !== pid) {
      world.violate(
        `HeldCopyStays (${when}): ${logicalId}'s copy ${pid}, which the run held for a reader, is ${live ? `no longer recorded (record: ${world.recorded().get(logicalId!) ?? 'none'})` : 'deleted'}`
      );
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

export const shortWindow = fc.integer({ min: 500, max: SHORT_MAX });
export const windowArb = fc.oneof(
  { weight: 4, arbitrary: fc.constant(0) },
  { weight: 4, arbitrary: shortWindow },
  { weight: 1, arbitrary: fc.constant(LONG) }
);
export const traitsArb: fc.Arbitrary<Traits> = fc.record({
  prop: windowArb,
  pend: windowArb,
  asyncDel: windowArb,
  inuse: fc.boolean(),
  conf: windowArb,
});
export const ticksArb = fc.array(fc.integer({ min: 100, max: 4000 }), { maxLength: 3 });

export const scenarioArb: fc.Arbitrary<Scenario> = fc.integer({ min: 2, max: 5 }).chain((n) => {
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
    kinds: fc.array(fc.constantFrom<Kind>('generic', 'deleteFirst', 'evaluator', 'connection'), { minLength: n, maxLength: n }),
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
 * automatic rollback keeps its segment (#7726, #7735). In the held chain R1 is
 * an evaluator whose listed old copy holds R0's newest reversal while older
 * segments replay R0's CREATE or replacement (#9446). Traits, extra edges
 * and timing stay random, and every invariant is checked as for any run.
 */
export const chainArb: fc.Arbitrary<Scenario> = fc
  .record({
    extra: fc.integer({ min: 0, max: 2 }),
    readsOf: fc.array(fc.constantFrom(0, 1), { minLength: 2, maxLength: 2 }),
    extraKinds: fc.array(fc.constantFrom<Kind>('generic', 'deleteFirst'), { minLength: 2, maxLength: 2 }),
    traits: fc.array(traitsArb, { minLength: 4, maxLength: 4 }),
    shape: fc.constantFrom('late', 'kept', 'superseded', 'held'),
    staleOld: fc.boolean(),
    fromCreate: fc.boolean(),
    concurrency: fc.integer({ min: 1, max: 3 }),
  })
  .map(({ extra, readsOf, extraKinds, traits, shape, staleOld, fromCreate, concurrency }) => {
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
    const failing = (replace: boolean[]): Extract<Cmd, { kind: 'deploy' }> => ({
      ...plain(replace),
      fail: true,
      failDeps: [0, 1],
      noRollback: true,
      overKeptSegments: true,
    });
    const r0 = keep.map((_, i) => i === 0);
    const cmds: Cmd[] =
      shape === 'held'
        ? [
            ...(fromCreate ? [failing(keep)] : [plain(keep), failing(r0)]),
            failing(both),
            { ...failing(r0), back: true },
            { kind: 'rollback', ...(staleOld && { staleOld: true }) },
            { kind: 'rollback', heal: true },
          ]
        : shape === 'late'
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
      kinds: ['deleteFirst', shape === 'held' ? 'evaluator' : 'deleteFirst', ...extraKinds.slice(0, extra)] as Kind[],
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
/** A fresh world for `sc` (numbered: each gets its own bucket names). */
export function newWorld(sc: Scenario): World {
  return new World(++worlds, sc);
}

/**
 * How often the property reached each shape the fixes it found guard, read
 * from the replay's debug and warning lines of each run. The property asserts
 * a floor for each at the CI seed, so a generator change that stops reaching
 * one fails here rather than silently.
 */
export const REACH: Record<string, RegExp> = {
  'older segment, old copy already re-created (#7726)': /deleted old copy was already re-created/,
  'reader of a superseded skip swept (#7735)': /readers are swept: a later attempt owns its record/,
  'late failed-op re-create (#7725)': /replaying .* after the reversal of what/,
  're-created old copy moved its readers (#7725)': /readers move onto the copy re-created under a new id/,
  're-adopt kept for a failed reader (#7724)': /Not re-adopting the .* yet/,
  "a copy an earlier replay put back read as this op's (#7746, #7739)": /reads the copy an earlier replay put back/,
  'CREATE kept for a failed reader (#7736)': /Not deleting created .* yet/,
  'reversal held for a kept copy reading its new one (#9446)': /not reversing the replacement of .* which this reversal cannot keep/i,
};
export const reached = new Map<string, number>(Object.keys(REACH).map((k) => [k, 0]));
export function countReach(): void {
  const lines = (['debug', 'info', 'warn'] as const)
    .flatMap((level) => (logger[level] as ReturnType<typeof vi.fn>).mock.calls)
    .map((c) => String(c[0]));
  for (const [shape, re] of Object.entries(REACH)) {
    if (lines.some((l) => re.test(l))) reached.set(shape, reached.get(shape)! + 1);
  }
}

/**
 * The retry waits cdkd takes outside `withRetry`, recorded on the clock, not
 * slept: `cdkd destroy`'s delete loop (5000 * 2 ** attempt, delete-resource.ts)
 * and the superseded copy's in-use loop (`supersededInUseRetry`, 10 s,
 * superseded-resources.ts). Every other timer (deadlines, polls) is real.
 * The destroy loop sleeps to an end fixed when it decided to retry
 * (`sleepUntil`, #8836), so its timer is the wait minus the time since then:
 * on a loaded host a few ms short of it.
 */
export const RETRY_WAITS_MS = new Set([5_000, 10_000, 20_000]);
const RETRY_WAIT_SLACK_MS = 1_000;
export function isRetryWait(ms: number): boolean {
  for (const wait of RETRY_WAITS_MS) if (ms <= wait && ms > wait - RETRY_WAIT_SLACK_MS) return true;
  return false;
}

export async function runWorld(sc: Scenario, s: fc.Scheduler, onWorld?: (world: World) => void): Promise<World> {
  for (const level of ['debug', 'info', 'warn'] as const) {
    (logger[level] as ReturnType<typeof vi.fn>).mockClear();
  }
  const world = newWorld(sc);
  world.aws.sched = s;
  onWorld?.(world);
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    // A connection's wait sleeps in one-second slices (`sleepUnlessInterrupted`).
    if (ms !== undefined && (isRetryWait(ms) || (ms === 1_000 && world.aws.testing.size > 0))) {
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

export async function runCommands(world: World, sc: Scenario, s: fc.Scheduler): Promise<World> {
  for (const [i, cmd] of sc.cmds.entries()) {
    world.cmdLogStarts.push(world.aws.opLog.length);
    world.aws.failedCreate = new Set();
    world.aws.firstEvaluatorDelete = undefined;
    if (cmd.kind === 'deploy') await deploy(world, cmd, s, i);
    else if (cmd.kind === 'rollback') await cliRollback(world, s, i, cmd);
    else await destroy(world, s, i, cmd);
    world.excuseLeftReaders(cmd.kind === 'rollback' ? 'rollback' : 'other');
  }
  return world;
}
