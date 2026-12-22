import { getLogger } from '../../../utils/logger.js';
import type { TemplateNoEchoReresolver } from '../../../deployment/noecho-delete-reresolution.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import type { S3StateBackend, StackStateRef } from '../../../state/s3-state-backend.js';
import type { LockManager } from '../../../state/lock-manager.js';
import type { CrossPrefixSource } from '../cross-prefix-gate.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import type { DeploymentEventRecorder } from '../../../types/deployment-events.js';
import type { ExportIndexStore } from '../../../state/export-index-store.js';
import type { StackLockOptions } from '../stack-lock-guard.js';

export const NOECHO_PRINTING_BIND_CAP_MS = 10_000;

export interface DestroyRunnerContext {
  stateBackend: S3StateBackend;
  lockManager: LockManager;

  providerRegistry: ProviderRegistry;

  baseAwsClients: AwsClients;

  baseRegion: string;

  /**
   * The record body's `region` when it differs from its key's; unset otherwise. Cannot be
   * re-derived from the loaded state.
   */
  divergentBodyRegion?: unknown;

  preflightStateRefs?: readonly StackStateRef[];

  profile?: string;

  statePrefix?: string;

  stateBucket: string;

  skipConfirmation: boolean;

  confirmationNote?: string;

  removeProtection?: boolean;
  stateDestroy?: boolean;

  skipFinalSnapshot?: boolean;

  /**
   * Set only by destroy commands and their nested cascade, never by a deploy's nested-stack
   * removal.
   */
  resolveSecretDerivedPrincipals?: {
    inheritedProducerRegions?: readonly string[];
    producerRegionsIncomplete?: boolean;
  };

  crossPrefixCheck?: { cache: CrossPrefixSource };

  /** The caller MUST await every promise handed here before the command ends. */
  deferRegistryTail?: (released: Promise<void>) => void;

  /** Whole-stack teardown only: a deploy's nested-stack removal must never carry it. */
  stackDestroy?: boolean;

  /**
   * Set by `cdkd state destroy` (and its nested children) only; `cdkd destroy` keeps state
   * history.
   */
  purgeStateHistory?: boolean;

  resourceWarnAfterMs?: number;

  resourceTimeoutMs?: number;

  resourceWarnAfterByType?: Record<string, number>;

  resourceTimeoutByType?: Record<string, number>;

  exportIndexStore?: ExportIndexStore;

  allowUnsupportedTypes?: string[];

  /** Events carry error and metadata only, never resource properties. */
  eventRecorder?: DeploymentEventRecorder;

  noEchoReresolver?: TemplateNoEchoReresolver;
}

export interface DestroyRunnerResult {
  stackName: string;
  cancelled: boolean;
  skippedEmpty: boolean;
  deletedCount: number;
  retainedCount: number;
  /**
   * Resources that may still be alive; `> 0` exits non-zero. All but the `journaledOrphanSkips`
   * share keep their records and preserve state.
   */
  skippedCount: number;
  guardIndeterminateCount: number;
  /**
   * The share of `skippedCount` that keeps no state record: still exits 2, but never preserves
   * state.
   */
  journaledOrphanSkips: number;
  /**
   * A parent must not drop a child's row while the child's state survives: read this, don't
   * re-derive it from counters.
   */
  stateDeleted: boolean;
  blockedCount: number;
  retrySkippedCount: number;
  heldChildTargets?: string[];
  errorCount: number;
  interrupted: boolean;
}

export interface StackRegionScope {
  clients: AwsClients;
  registry: ProviderRegistry;
}

export type DestroyLogger = ReturnType<typeof getLogger>;

export type StackLockBase = Omit<
  StackLockOptions,
  'onFirstSignal' | 'beforeAcquire' | 'onAcquireFailure'
>;
