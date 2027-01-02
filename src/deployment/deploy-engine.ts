import type { RequestRun } from './cc-pending-requests.js';
import { JournalCheckpoint } from './deploy-engine/execute/journal-checkpoint.js';
import { getLogger } from '../utils/logger.js';
import { bucketKeyRecords, withStackAccessKeys } from './stack-access-keys.js';
import type { GeneratedNameGuard } from './generated-name-guard.js';
import type { SignalReceiver } from './deploy-engine/signal-receiver.js';
import { IntrinsicFunctionResolver } from './intrinsic-function-resolver.js';
import { type RecordedSecretValues } from './secret-redaction.js';
import { KEEP_REFERENCE_PROVENANCE } from './reference-provenance-record.js';
import { ProvenanceCapture } from './deploy-engine/provenance-capture.js';
import { ReplacementRunState, type ReplacementDeps } from './deploy-engine/replacement.js';
import {
  isInlinePolicyClaimedByCompletedWriter,
  isInlinePolicyPrincipalType,
  isStandaloneInlinePolicyType,
  type InlinePolicyWrite,
} from './inline-policy-claims.js';
import type { StackRecordsView } from './stack-records-scope.js';
import type {
  CloudFormationTemplate,
  InlinePolicyClaimed,
  ResourceProvider,
} from '../types/resource.js';
import {
  type ReferenceProvenance,
  type StackState,
  type StateImportEntry,
  type StateOutputReadEntry,
  type ResourceState,
  type ResourceChange,
} from '../types/state.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import type { LockManager } from '../state/lock-manager.js';
import type { ExportIndexStore } from '../state/export-index-store.js';
import type { DagBuilder } from '../analyzer/dag-builder.js';
import type { DiffCalculator } from '../analyzer/diff-calculator.js';
import { ProviderRegistry } from '../provisioning/provider-registry.js';
import { TemplateParser } from '../analyzer/template-parser.js';
import { withRetry, type RetryLogger } from './retry.js';
import { endingReleaseWaits } from './dependent-release-wait.js';
import { replaysAmbiguousCreate, replaysCreatedResource } from './idempotent-create.js';
import { maskingRetryLogger } from './masking-retry-logger.js';
import {
  DEFAULT_RESOURCE_TIMEOUT_MS,
  DEFAULT_RESOURCE_WARN_AFTER_MS,
  type DeployEngineOptions,
  type DeployResult,
} from './deploy-engine/options.js';
import { OutputsRunState, type OutputsDeps } from './deploy-engine/outputs.js';
import type { RollbackDeps } from './deploy-engine/rollback.js';
import { LeftoverRun } from './deploy-engine/create-over-leftover.js';
import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import { ObservedCapture } from './deploy-engine/observed-capture.js';
import {
  SecretsRunState,
  maskForResource,
  maskedRecordRemedyFor,
  type MaskingDeps,
} from './deploy-engine/masking.js';
import { AttributeHealer } from './deploy-engine/attribute-healer.js';
import type { DeferredReadinessRun } from './deferred-readiness-run.js';
import { unreadyUpstreamOf } from '../provisioning/deferred-readiness.js';
import type { DeleteDeps } from './deploy-engine/delete.js';
import type { EarlierRun } from './deploy-engine/earlier-run.js';
import type { UntrimmedRun } from './deploy-engine/untrimmed-run.js';
import { type ResolverContextDeps } from './deploy-engine/resolver-context.js';
import { NoEchoRunState, type NoEchoDeps } from './deploy-engine/noecho.js';
import type { ProducerRegionEvidence } from './producer-regions-scope.js';
import {
  crossStackReadKeyNormalizer,
  outputReferenceProvenanceFor,
  redactCrossStackReads,
  redactStateForPersist,
  referenceProvenanceToPersist,
  withParentInfo,
} from './deploy-engine/state-persist.js';
import {
  deleteDeps,
  freshObservedCapture,
  freshProvenanceCapture,
  maskingDeps,
  noEchoDeps,
  outputsDeps,
  rebaseline,
  replacementDeps,
  resolverContextDeps,
  rollbackDeps,
} from './deploy-engine/engine-deps.js';
import { deploy, doDeploy } from './deploy-engine/deploy-run.js';
import { withReadOnceStateScan } from '../cli/commands/diff-recursive/read-once-backend.js';
import { FreshPrincipalWrites } from './retryable-errors/fresh-principal-provenance.js';
import { maskSecretsInEvent } from './deploy-engine/event-masking.js';
export {
  DEFAULT_RESOURCE_TIMEOUT_MS,
  DEFAULT_RESOURCE_WARN_AFTER_MS,
  type DeployEngineOptions,
  type DeployResult,
} from './deploy-engine/options.js';
export { deriveLabelRouting, type LabelRoutingState } from './label-routing.js';
export {
  crossStackReadsAdded,
  crossStackReadsForPartialSave,
} from './deploy-engine/state-persist.js';
import { enclosingDeadlineExpired } from './resource-deadline.js';
import { markNotGone } from '../provisioning/not-gone.js';
import { safeMsg } from '../utils/display-safe.js';
import { keptAccessKeyWriter } from './retained-readoption.js';
import { ImportProducerRecheck } from './deploy-engine/import-producer-recheck.js';

export const EMPTY_SECRETS: RecordedSecretValues = new Map();

interface DeleteSkipSignal {
  deleteSkipped: string;
}

interface UpdatePartialSignal {
  updatePartial: string;
}

export type ResourceOutcomeSignal = Partial<DeleteSkipSignal> & Partial<UpdatePartialSignal>;

/**
 * `skipped` = UPDATEs with no actual change; `deleteSkipped` = DELETEs a provider refused,
 * resource still live. Never merge.
 */
export interface ProvisionCounts {
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  deleteSkipped: number;
  updatePartial: number;
  /** Already included in `updatePartial`. */
  nestedUpdatePartial: number;
  crossPrefixKept?: number;
  queuedRemovals?: number;
}

type InterruptCause = 'user' | 'sibling-failure';

export class InterruptedError extends Error {
  constructor(reason: InterruptCause = 'user') {
    super(
      reason === 'user'
        ? 'Deployment interrupted by user (Ctrl+C)'
        : 'Deployment aborted after another resource failed'
    );
    this.name = 'InterruptedError';
  }
}

export class DeployEngine {
  /** @internal */
  logger = getLogger().child('DeployEngine');
  /** @internal */
  resolver: IntrinsicFunctionResolver;
  /** @internal */
  interrupted = false;
  /** @internal */
  interruptCause: InterruptCause | null = null;
  /**
   * Set on SIGINT even if a sibling failure claimed `interruptCause` first; some work only the
   * user may stop.
   */
  /** @internal */
  userInterrupted = false;

  /**
   * The journal-key version purge a deploy starts when it finds no rollback
   * journal (`deploy-flow.ts` step 1b); the success settle awaits it in place
   * of its own delete and purge. Never rejects.
   * @internal
   */
  absentJournalVersionPurge: Promise<void> | undefined;
  /** @internal */
  noEchoCeilingReadbackTimeoutMs = 30_000;
  /** @internal */
  observedCapture: ObservedCapture;
  /** @internal */
  stateBackend: S3StateBackend;
  /** @internal */
  lockManager: LockManager;
  /** @internal */
  dagBuilder: DagBuilder;
  /** @internal */
  diffCalculator: DiffCalculator;
  /** @internal */
  templateParser = new TemplateParser();
  /** @internal */
  providerRegistry: ProviderRegistry;
  /** @internal */
  options: DeployEngineOptions;
  /** @internal */
  exportIndexStore: ExportIndexStore | undefined;
  /** @internal */
  recordedImports: StateImportEntry[] = [];
  /** @internal */
  recordedOutputReads: StateOutputReadEntry[] = [];
  /** @internal */
  importRecheck: ImportProducerRecheck = new ImportProducerRecheck(this);
  /** @internal */
  secretsRun: SecretsRunState = new SecretsRunState();
  /** @internal */
  noEchoRun: NoEchoRunState = new NoEchoRunState();
  /** @internal */
  replacementRun: ReplacementRunState = new ReplacementRunState();
  /** @internal */
  outputsRun: OutputsRunState = new OutputsRunState();

  /** @internal */
  earlier: EarlierRun | undefined = undefined;
  /**
   * Leaves the references a parameter or a mapping holds as text, as an earlier cdkd did.
   * @internal
   */
  asEarlier: { printing: () => RecordedSecretValues } | undefined = undefined;
  /** @internal */
  untrimmed: UntrimmedRun | undefined = undefined;
  /**
   * Only compares: heals nothing, reads nothing live.
   * @internal
   */
  comparesOnly: true | undefined = undefined;

  /** @internal */
  attemptedResolvedProps = new Map<string, Record<string, unknown>>();

  /** @internal */
  resolvedUpdatePolicies = new Map<string, Record<string, unknown>>();

  /** @internal */
  unsettledMarks = new Map<string, Set<string>>();

  /** @internal */
  unsettledItemMarks = new Map<string, Map<string, Set<string>>>();

  /**
   * Includes bodies the deadline abandoned, which keep running; rollback waits for them. Never
   * rejects.
   */
  /** @internal */
  inFlightBodies = new Map<string, Promise<boolean>>();

  /** @internal */
  resumedCreates = new Map<
    string,
    {
      requestToken: string;
      identifier: string;
      /** Set for a name, which another owner can hold later; absent for an id AWS generated. */
      createdWithin?: RequestRun;
      resourceType: string;
      attemptedProperties: Record<string, unknown>;
      taken?: boolean;
      gone?: boolean;
    }
  >();

  /** @internal */
  generatedNameGuard: GeneratedNameGuard | undefined;

  /** @internal */
  signalReceiver: SignalReceiver | undefined;
  /**
   * go-to-k/cdkd#6705: the stack's signal receiver StackId (recorded, or
   * created this deploy): `AWS::StackId` resolves to it. Reset per deploy.
   * @internal
   */
  signalReceiverStackId: string | undefined;

  /** @internal */
  liveTaskLabels = new Map<string, { label: string; replacing: boolean; warnSuffix?: string }>();

  /** @internal */
  provenanceBaseline:
    | (Pick<StackState, 'outputs' | 'outputReferenceProvenance'> & { tokenFree: boolean })
    | undefined = undefined;

  /** @internal */
  provenanceCapture: ProvenanceCapture;

  /**
   * The pre-deploy state records, as loaded — the #1852 heal's eligibility
   * baseline. A record is healed only while it is still the one this deploy
   * LOADED (same physical id, same `attributes` object): once a provider has
   * (re)written it this run, a missing attribute is the provider's answer, not
   * staleness, and re-reading would cost an AWS call to learn nothing. A Cloud
   * Control record is the exception: its attributes come from a read that can fail. See
   * {@link AttributeHealer.isEligible}. Held by {@link attributeHealer}, so
   * the two cannot disagree; set through {@link rebaseline}.
   * @internal
   */
  get healBaseline(): Readonly<Record<string, ResourceState>> {
    return this.attributeHealer.baseline;
  }
  /**
   * This deploy's producer-region evidence (`producerRegionEvidence` over the
   * state it loaded and the reads it has made), for the resolver's
   * recorded-reference re-resolution (go-to-k/cdkd#4805). Per-deploy, like
   * `healBaseline`; `undefined` before the state loads.
   * @internal
   */
  runProducerRegionEvidence: (() => ProducerRegionEvidence) | undefined = undefined;
  /**
   * This deploy's `AWS::StackId` tail reader (`stackIdTailOf` over the record
   * it loaded, go-to-k/cdkd#6170), read live so the contexts built before the
   * first write marks the record see the mark once it lands. Per-deploy, like
   * `runProducerRegionEvidence`; `undefined` before the state loads.
   * @internal
   */
  runStackIdTail: (() => string | undefined) | undefined = undefined;
  /** This deploy's `AWS::StackName`, set beside `runStackIdTail`; a grandchild reads it. */
  runResolvedStackName: (() => string | undefined | Promise<string | undefined>) | undefined =
    undefined;
  /** @internal */
  deployChanges: ReadonlyMap<string, ResourceChange> = new Map();
  /** @internal */
  deployStateResources: Record<string, ResourceState> = {};
  /** @internal */
  writeOnlySecretSkipAllowed = false;
  /** @internal */
  journalSegmentsAtStart: readonly RollbackJournalSegment[] | undefined = undefined;
  /** @internal */
  journalCheckpoint = new JournalCheckpoint();
  /** @internal */
  writeAheadRecord: ((logicalId: string, record: ResourceState) => Promise<void>) | undefined =
    undefined;
  /**
   * Saves the live records, once more if that save fails; rejects when neither landed.
   * @internal
   */
  saveRecordNow: ((logicalId: string) => Promise<void>) | undefined = undefined;
  /** @internal */
  stackRecordsView: StackRecordsView | undefined = undefined;
  /** @internal */
  leftoverRun = new LeftoverRun();
  /** @internal */
  inlinePolicyWriters = new Map<string, InlinePolicyWrite>();
  /** @internal */
  freshPrincipalWrites = new FreshPrincipalWrites((value) =>
    this.templateParser.extractReferences(value)
  );

  /**
   * This deploy's #1852 heal, holding {@link healBaseline}; replaced by
   * {@link rebaseline}, so a reused engine never serves last deploy's read
   * nor persists it against today's records.
   * @internal
   */
  attributeHealer: AttributeHealer;

  /**
   * go-to-k/cdkd#6940: the readiness waits this deploy's `--no-wait`
   * operations skipped, run only where the deploy needs one. Replaced with
   * {@link attributeHealer} by {@link rebaseline}.
   * @internal
   */
  deferredReadiness!: DeferredReadinessRun;

  /** @internal */
  stackRegion: string;

  constructor(
    stateBackend: S3StateBackend,
    lockManager: LockManager,
    dagBuilder: DagBuilder,
    diffCalculator: DiffCalculator,
    providerRegistry: ProviderRegistry,
    options: DeployEngineOptions = {},
    stackRegion: string,
    exportIndexStore?: ExportIndexStore
  ) {
    this.stateBackend = stateBackend;
    this.lockManager = lockManager;
    this.dagBuilder = dagBuilder;
    this.diffCalculator = diffCalculator;
    this.providerRegistry = providerRegistry;
    this.options = options;
    this.stackRegion = stackRegion;
    this.exportIndexStore = exportIndexStore;
    this.resolver = new IntrinsicFunctionResolver(stackRegion, {
      strictGetAtt: options.strictGetAtt ?? false,
      cfnFallback: options.cfnFallback ?? true,
      ...(options.producerLookup && { producerLookup: options.producerLookup }),
      ...(options.consumerAccount && { consumerAccount: options.consumerAccount }),
    });
    this.options.concurrency = options.concurrency ?? 20;
    this.options.dryRun = options.dryRun ?? false;
    this.options.lockTimeout = options.lockTimeout ?? 5 * 60 * 1000;
    this.options.noRollback = options.noRollback ?? false;
    this.options.resourceWarnAfterMs =
      options.resourceWarnAfterMs ?? DEFAULT_RESOURCE_WARN_AFTER_MS;
    this.options.resourceTimeoutMs = options.resourceTimeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS;
    this.options.captureObservedState = options.captureObservedState ?? true;
    this.attributeHealer = this.rebaseline({});
    this.provenanceCapture = this.freshProvenanceCapture();
    this.observedCapture = this.freshObservedCapture();
  }

  /** @internal */
  freshObservedCapture(stackName?: string): ObservedCapture {
    return freshObservedCapture.call(this, stackName);
  }

  /** @internal */
  rebaseline(resources: Readonly<Record<string, ResourceState>>): AttributeHealer {
    return rebaseline.call(this, resources);
  }

  /** @internal */
  freshProvenanceCapture(): ProvenanceCapture {
    return freshProvenanceCapture.call(this);
  }

  /** @internal */
  outputsDeps(): OutputsDeps {
    return outputsDeps.call(this);
  }

  /** @internal */
  noEchoDeps(): NoEchoDeps {
    return noEchoDeps.call(this);
  }

  /** @internal */
  maskingDeps(): MaskingDeps {
    return maskingDeps.call(this);
  }

  /** @internal */
  replacementDeps(): ReplacementDeps {
    return replacementDeps.call(this);
  }

  /** @internal */
  resolverContextDeps(): ResolverContextDeps {
    return resolverContextDeps.call(this);
  }

  /** @internal */
  deleteDeps(): DeleteDeps {
    return deleteDeps.call(this);
  }

  /** @internal */
  rollbackDeps(): RollbackDeps {
    return rollbackDeps.call(this);
  }

  deploy(stackName: string, template: CloudFormationTemplate): Promise<DeployResult> {
    return withStackAccessKeys(
      false,
      () =>
        this.options.dryRun && this.options.onOutputsPlanned === undefined
          ? this.previewDeploy(stackName, template)
          : deploy.call(this, stackName, template),
      bucketKeyRecords(this.stateBackend),
      this.options.dryRun
        ? undefined
        : keptAccessKeyWriter(this.stateBackend, stackName, this.stackRegion)
    );
  }

  // Even a lookup can rebuild or patch the index. Share one read-only scan for this run.
  private async previewDeploy(
    stackName: string,
    template: CloudFormationTemplate
  ): Promise<DeployResult> {
    const { stateBackend, exportIndexStore } = this;
    this.stateBackend = withReadOnceStateScan(stateBackend);
    this.exportIndexStore = undefined;
    try {
      return await deploy.call(this, stackName, template);
    } finally {
      this.stateBackend = stateBackend;
      this.exportIndexStore = exportIndexStore;
    }
  }

  /** @internal Body in `deploy-engine/masking.ts` (#4200). */
  static maskedRecordRemedyFor = maskedRecordRemedyFor;

  /** @internal */
  redactStateForPersist(state: StackState): StackState {
    return redactStateForPersist.call(this, state);
  }

  /** @internal */
  outputReferenceProvenanceFor(
    outputs: Record<string, unknown>,
    redacted: Record<string, unknown>
  ): Record<string, Record<string, ReferenceProvenance>> | undefined {
    return outputReferenceProvenanceFor.call(this, outputs, redacted);
  }

  /** @internal */
  referenceProvenanceToPersist(
    logicalId: string,
    record: ResourceState,
    scrubbed: ResourceState,
    secrets: RecordedSecretValues | undefined
  ): Record<string, ReferenceProvenance> | undefined | typeof KEEP_REFERENCE_PROVENANCE {
    return referenceProvenanceToPersist.call(this, logicalId, record, scrubbed, secrets);
  }

  /** @internal */
  redactCrossStackReads(state: StackState): Pick<StackState, 'imports' | 'outputReads'> {
    return redactCrossStackReads.call(this, state);
  }

  /** @internal */
  crossStackReadKeyNormalizer(): (name: string) => string {
    return crossStackReadKeyNormalizer.call(this);
  }

  /** @internal */
  withParentInfo(state: StackState): StackState {
    return withParentInfo.call(this, state);
  }

  /** @internal */
  inlinePolicyClaimedFor(
    resourceType: string,
    logicalId: string,
    stateResources: Record<string, ResourceState>
  ): InlinePolicyClaimed | undefined {
    if (
      resourceType !== 'AWS::IAM::Policy' &&
      !isInlinePolicyPrincipalType(resourceType) &&
      !isStandaloneInlinePolicyType(resourceType)
    ) {
      return undefined;
    }
    const args = {
      selfLogicalId: logicalId,
      writers: this.inlinePolicyWriters,
      changes: this.deployChanges,
      stateResources,
    };
    return (kind, principal, policyName) =>
      isInlinePolicyClaimedByCompletedWriter(args, kind, principal, policyName);
  }

  /** @internal */
  recordInlinePolicyWrite(
    logicalId: string,
    write: InlinePolicyWrite,
    provenance: InlinePolicyWrite = write
  ): void {
    this.inlinePolicyWriters.set(logicalId, write);
    this.freshPrincipalWrites.noteWrite(this.deployChanges, logicalId, provenance);
  }

  /** @internal */
  noteFreshPrincipalCreate(logicalId: string): void {
    this.freshPrincipalWrites.noteWrite(this.deployChanges, logicalId, 'create');
  }

  /** @internal */
  doDeploy(stackName: string, template: CloudFormationTemplate): Promise<DeployResult> {
    return doDeploy.call(this, stackName, template);
  }

  /** @internal */
  recordEvent(
    event: Omit<import('../types/deployment-events.js').DeploymentEvent, 'timestamp'>
  ): void {
    if (!this.options.eventRecorder) return;
    try {
      this.options.eventRecorder.record(this.maskSecretsInEvent(event));
    } catch {
      // best-effort: event recording must never fail the deploy
    }
  }

  /** @internal */
  maskSecretsInEvent<
    T extends {
      logicalId?: string;
      error?: { message?: string; ownLines?: boolean };
      reason?: string;
    },
  >(event: T): T {
    return (maskSecretsInEvent<T>).call(this, event);
  }

  /** @internal */
  async withRetry<T>(
    operation: () => Promise<T>,
    logicalId: string,
    maxRetries?: number,
    initialDelayMs?: number,
    provider?: ResourceProvider,
    interruptOnlyByUser?: boolean,
    createOfType?: string,
    updateOfType?: string
  ): Promise<T> {
    // An attempt past the deadline would mutate AWS after its outcome is decided; the refusal must
    // not read as resource gone.
    if (enclosingDeadlineExpired()) {
      throw markNotGone(
        new Error(safeMsg`${logicalId}: not started - its --resource-timeout has passed`)
      );
    }
    if (provider?.disableOuterRetry) {
      return operation();
    }
    const isInterrupted = (): boolean =>
      interruptOnlyByUser === true ? this.userInterrupted : this.interrupted;
    return withRetry(() => endingReleaseWaits(isInterrupted, operation), logicalId, {
      stopAtResourceDeadline: true,
      ...(maxRetries !== undefined && { maxRetries }),
      freshPrincipalAtMs: (options) =>
        this.freshPrincipalWrites.writtenAtReferencedBy(this.deployChanges, logicalId, options),
      freshRoleAtMs: (role) =>
        this.freshPrincipalWrites.roleWrittenAt(
          this.deployChanges,
          role,
          this.deployStateResources
        ),
      ...(initialDelayMs !== undefined && { initialDelayMs }),
      unreadyUpstream: () => unreadyUpstreamOf(logicalId),
      ...(replaysAmbiguousCreate(provider, createOfType) && { replayAmbiguousSocketError: true }),
      // An update() that re-creates marks its error too; only a resuming type may replay it.
      ...(replaysCreatedResource(provider, createOfType ?? updateOfType) && {
        replayCreatedResource: true,
      }),
      logger: this.maskingRetryLogger(logicalId),
      isInterrupted,
      onInterrupted: () =>
        new InterruptedError(
          interruptOnlyByUser === true ? 'user' : (this.interruptCause ?? 'user')
        ),
    });
  }

  /**
   * Looks the bag up per line because callers such as DELETE hold none; use
   * `maskingRetryLoggerFor` when the caller has the bag.
   */
  private maskingRetryLogger(logicalId: string): RetryLogger {
    return {
      debug: (msg) => this.logger.debug(maskForResource(this.secretsRun, logicalId, msg)),
      warn: (msg) => this.logger.warn(maskForResource(this.secretsRun, logicalId, msg)),
    };
  }

  /** @internal */
  maskingRetryLoggerFor(secrets: RecordedSecretValues): RetryLogger {
    return maskingRetryLogger(this.logger, secrets);
  }
}
