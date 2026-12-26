import { AsyncLocalStorage } from 'node:async_hooks';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import type { LockManager } from '../state/lock-manager.js';
import type { ExportIndexStore } from '../state/export-index-store.js';
import type { DagBuilder } from '../analyzer/dag-builder.js';
import type { DiffCalculator } from '../analyzer/diff-calculator.js';
import type { ProviderRegistry } from './provider-registry.js';
import type { DeployEngineOptions } from '../deployment/deploy-engine.js';
import type { AssetRedirectMap } from '../assets/asset-redirect.js';
import type { AwsClients } from '../utils/aws-clients.js';

export interface NestedStackProviderContext {
  stateBackend: S3StateBackend;

  lockManager: LockManager;

  providerRegistry: ProviderRegistry;

  parentStackName: string;

  /** `parentStackName`'s `AWS::StackName`; required once `parentStackName` is a nested record. */
  parentResolvedStackName?: () => string | undefined;

  parentRegion: string;

  accountId: string;

  awsClients: AwsClients;

  stateBucket: string;

  exportIndexStore?: ExportIndexStore;

  nestedTemplates?: Record<string, string> | undefined;

  dagBuilder?: DagBuilder;

  diffCalculator?: DiffCalculator;

  options?: DeployEngineOptions;

  /**
   * Nested templates bypass the top-level asset rewrite, so apply this to every child template
   * loaded.
   */
  assetRedirect?: AssetRedirectMap;

  destroyOptions?: {
    statePrefix?: string;
    resourceWarnAfterMs?: number;
    resourceTimeoutMs?: number;
    resourceWarnAfterByType?: Record<string, number>;
    resourceTimeoutByType?: Record<string, number>;
    removeProtection?: boolean;
    skipFinalSnapshot?: boolean;
    profile?: string;
    purgeStateHistory?: boolean;
  };

  childUnaddressed?: NestedChildUnaddressedSlot | undefined;
}

export interface NestedChildUnaddressed {
  deleteSkipped: number;
  updatePartial: number;
  queuedRemovals?: number;
  /** Must be written before the row's skip or throw. */
  holdsBlocked?: boolean;
  /** The child's deploy changed no resource. */
  changedNothing?: true;
  /** One of its resources is still owed a secret, so the next deploy runs it again. */
  owing?: true;
  /** The child's `StackState.outputGenerations` once its run ended. */
  outputGenerations?: Readonly<Record<string, string>>;
  /** Outputs that read a resource it left unsent without proof that the value is unchanged. */
  outputsInDoubt?: readonly string[];
  /** Outputs that read no resource: only what the parent passes can move them. */
  outputsOfParameters?: readonly string[];
}

/**
 * If a row runs its child twice, `deleteSkipped` takes the last report and `updatePartial`
 * accumulates.
 */
export interface NestedChildUnaddressedSlot {
  last?: NestedChildUnaddressed;
}

const storage = new AsyncLocalStorage<NestedStackProviderContext>();

export function withNestedStackContext<T>(ctx: NestedStackProviderContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function getCurrentNestedStackContext(): NestedStackProviderContext | undefined {
  return storage.getStore();
}

export async function collectNestedChildUnaddressed<T>(
  fn: () => Promise<T>,
  /** Caller-owned so it stays readable after `fn` throws. */
  slot: NestedChildUnaddressedSlot = {}
): Promise<{ value: T; unaddressed: NestedChildUnaddressed | undefined }> {
  const ctx = storage.getStore();
  if (!ctx) return { value: await fn(), unaddressed: undefined };
  const value = await storage.run({ ...ctx, childUnaddressed: slot }, fn);
  return { value, unaddressed: slot.last };
}
