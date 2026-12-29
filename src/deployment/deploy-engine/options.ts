import type { PassedHeldTexts } from '../held-noecho-references.js';
import type { PassedParameterClass } from '../masked-property-fingerprints.js';
import type { AssetRedirectMap } from '../../assets/asset-redirect.js';
import type { UsedAssetLedger } from '../../assets/used-assets.js';
import type { PreDeleteSnapshotClients } from '../../provisioning/final-snapshot.js';
import type { DeploymentEventRecorder } from '../../types/deployment-events.js';
import type { StackState } from '../../types/state.js';
import type { DestructiveChange } from '../../analyzer/destructive-changes.js';
import type { ChangeAllowance } from '../../analyzer/allow-change.js';
import type { ForeignHolding } from '../rollback-executor/journaled-orphans.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import type { ProducerRegionEvidence } from '../producer-regions-scope.js';
import type { NestedCleanupQueue } from '../nested-cleanup-scope.js';
import type { InRunConsumers } from '../in-run-consumers.js';
import type { LockRecoveryContext } from '../../state/lock-contention-message.js';
import type { ProducerLookup } from '../intrinsic-resolver/cdk-cross-account-ref.js';

export const DEFAULT_RESOURCE_WARN_AFTER_MS = 5 * 60 * 1000;

export const DEFAULT_RESOURCE_TIMEOUT_MS = 30 * 60 * 1000;

export const DEFAULT_UNSETTLED_REVERT_WAIT = {
  timeoutMs: DEFAULT_RESOURCE_TIMEOUT_MS,
  pollMs: 10_000,
} as const;

export interface DeployEngineOptions {
  concurrency?: number;
  dryRun?: boolean;
  lockTimeout?: number;
  parameters?: Record<string, string>;
  noRollback?: boolean;
  roleArn?: string;
  refusalRecovery?: LockRecoveryContext;
  resourceWarnAfterMs?: number;
  resourceTimeoutMs?: number;
  resourceWarnAfterByType?: Record<string, number>;
  resourceTimeoutByType?: Record<string, number>;
  unsettledRevertWait?: { timeoutMs: number; pollMs: number };
  captureObservedState?: boolean;

  /**
   * A nested create sets it: its parent's record must name this stack before it changes anything.
   */
  beforeFirstChange?: (() => Promise<void>) | undefined;

  /** `undefined` skips like false but also prints a hint: never default it in the constructor. */
  updatePolicy?: boolean;

  assetRedirect?: AssetRedirectMap;
  /** The cdkd-asset-storage assets the run uses; a nested child ignores it. */
  usedAssets?: UsedAssetLedger;

  terminationProtection?: boolean;
  /** Must be overwritten for each nested child, never inherited through the options spread. */
  stackTags?: Readonly<Record<string, string>>;
  inRunStacks?: ReadonlySet<string>;
  inRunConsumers?: InRunConsumers;
  consumerCleanupQueue?: NestedCleanupQueue;
  parentStackInfo?: {
    parentStack: string;
    parentLogicalId: string;
    parentRegion: string;
    /** The parent's `AWS::StackName`; read only after the parent's identity settled. */
    parentResolvedStackName?: () => string | undefined;
  };

  /**
   * Read-only; record pairs only when a `{Ref}` resolves (pre-seeding rewrites unrelated
   * literals). Never redact the condition context.
   */
  inheritedSecrets?: RecordedSecretValues;

  inheritedPhysicalNameCopies?: ReadonlySet<string> | undefined;

  inheritedReferenceProvenance?:
    | ReadonlyMap<string, import('../../types/state.js').ReferenceProvenance>
    | undefined;

  /** A parameter missing here, or an absent map, is treated as possibly secret-derived. */
  passedParameterClasses?: ReadonlyMap<string, PassedParameterClass>;

  /**
   * What the parent's template spells for each passed secret: references, never a value. Must always
   * be overwritten for a child.
   */
  passedParameterTexts?: ReadonlyMap<string, unknown> | undefined;

  /** Must always be overwritten for a child, so a grandchild never inherits it. */
  passedNoEchoParameters?: ReadonlySet<string> | undefined;

  /** The reference text behind parameters the parent resolved. Always overwritten for a child. */
  passedHeldTexts?: PassedHeldTexts | undefined;

  /** What an earlier cdkd would have handed this nested stack. Always overwritten for a child. */
  earlier?: import('./earlier-run.js').EarlierOptions | undefined;

  /** What an untrimmed parent would have handed this nested stack. Always overwritten for a child. */
  untrimmed?: import('./untrimmed-run.js').UntrimmedOptions | undefined;

  /** Comparison runs only: `Fn::Join` / `Fn::Sub` write a Number parameter's number, not its text. */
  numbersAsBound?: true | undefined;

  /** The parents' Number respellings in the texts they pass. Always overwritten for a child. */
  inheritedNumberRespellings?: ReadonlyMap<string, string> | undefined;

  inheritedProducerRegions?: (() => ProducerRegionEvidence) | undefined;

  onCurrentStateLoaded?: (stackName: string, state: StackState | undefined) => Promise<void>;

  /** Should not throw. */
  onFirstDeployLeftNoRecord?: (stackName: string) => Promise<void>;

  /** A nested stack may still name what a producer of this run replaced: it was not updated. */
  onNestedStackLeftBehind?: () => void;

  pinCcApi?: {
    /**
     * Options are spread into nested child engines and logical ids are unique only per template:
     * apply only to this stack.
     */
    stackName: string;
    logicalIds: ReadonlySet<string>;
  };
  replaceResources?: {
    /** The only stack these ids apply to: options are spread into nested child engines. */
    stackName: string;
    logicalIds: ReadonlySet<string>;
  };
  recreateTargets?: {
    /** The only stack these ids apply to: options are spread into nested child engines. */
    stackName: string;
    viaCcApi: ReadonlySet<string>;
    viaSdkProvider: ReadonlySet<string>;
  };

  /** Events must never carry resource properties: they may contain secrets. */
  eventRecorder?: DeploymentEventRecorder;

  replace?: boolean;

  /**
   * Exempt replacements: "Three exemptions apply to this trigger specifically" in
   * docs/cli-deploy-safety.md.
   */
  forceStatefulRecreation?: boolean;

  strictGetAtt?: boolean;

  cfnFallback?: boolean;

  producerLookup?: ProducerLookup;

  consumerAccount?: string;

  skipFinalSnapshot?: boolean;

  /**
   * Must be region-pinned: the global clients are repointed per stack, and a wrong-region 404
   * silently skips the snapshot.
   */
  finalSnapshotClients?: PreDeleteSnapshotClients;

  requireApproval?: RequireApprovalLevel;

  allowChange?: ChangeAllowance;

  /**
   * Set per nested row by NestedStackProvider, never inherited from the parent's options; call it
   * once, when all approval questions of this child are done.
   */
  onApprovalSettled?: (() => void) | undefined;

  approveDeployment?: DeploymentApprover;

  /**
   * Set only on the dry run that plans a nested stack for its parent: called with the outputs whose
   * published values the plan keeps, and those values. Always overwritten for a child.
   */
  onOutputsPlanned?: ((staying: ReadonlyMap<string, unknown>) => void) | undefined;

  /** Must not be inherited by nested children: the spread site sets it to `undefined`. */
  onDestructivePlan?:
    | ((
        stackName: string,
        destructive: readonly DestructiveChange[],
        stage?: 'late'
      ) => Promise<void>)
    | undefined;

  crossPrefixHolder?: ((stackName: string) => Promise<ForeignHolding>) | undefined;
}

export type RequireApprovalLevel = 'never' | 'any-change' | 'broadening' | 'destructive';

export type DeploymentApprover = ((request: DeploymentApprovalRequest) => Promise<boolean>) & {
  readonly autoApproves?: boolean;
};

export interface DeploymentApprovalRequest {
  stackName: string;
  level: Exclude<RequireApprovalLevel, 'never'>;
  /** `delete` excludes removals kept in AWS, which count as `orphan`. */
  counts: { create: number; update: number; delete: number; orphan?: number };
  destructiveChanges: DestructiveChange[];
  outputsOnly?: true;
  securityChanges?: string;
  allowedChanges?: string;
  outputsMayChange?: true;
  /** An `allowChange` rule can let at least one of these changes through. */
  allowChangeCanHelp?: true;
}

export interface DeployResult {
  stackName: string;
  created: number;
  updated: number;
  deleted: number;
  deleteSkipped: number;
  updatePartial: number;
  /** A subset of `updatePartial`, never added to it. */
  nestedUpdatePartial?: number;
  crossPrefixKept?: number;
  queuedRemovals?: number;
  unchanged: number;
  durationMs: number;
  outputs?: Record<string, unknown>;
  attributeFallbackCount: number;
}
