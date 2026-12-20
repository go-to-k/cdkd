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

/**
 * Execution context carried by `NestedStackProvider` across a parent stack's
 * deploy / destroy. Propagated through the call chain via
 * {@link AsyncLocalStorage} so the provider registry can stay state-less
 * (one instance per process) while each `create / update / delete` invocation
 * still sees the parent-specific parent stack name, region, asset paths, and
 * shared infra handles.
 *
 * The context is mutated only via `withNestedStackContext` — `getCurrentNestedStackContext`
 * returns whatever the outermost (or innermost) `withNestedStackContext` set,
 * with inner scopes shadowing the outer. The recursive nested-stack case
 * (parent -> child -> grandchild) re-runs `withNestedStackContext` inside the
 * provider's `create` so the grandchild's parent is the child, not the
 * top-level stack.
 */
export interface NestedStackProviderContext {
  /** Shared state backend — child state keys derive as `<parentStackName>~<NestedStackLogicalId>`. */
  stateBackend: S3StateBackend;

  /** Shared lock manager — child locks are acquired against the derived stack name. */
  lockManager: LockManager;

  /**
   * Shared provider registry. Used by the child `DeployEngine` (during create / update)
   * AND by `runDestroyForStack` (during delete) so children re-use the parent's full
   * SDK + Cloud-Control provider set, including `NestedStackProvider` itself for
   * grand-nested cases.
   */
  providerRegistry: ProviderRegistry;

  /** Physical name of the parent stack — embedded in the child's derived state key. */
  parentStackName: string;

  /** Region of the parent stack — children inherit (AWS forbids cross-region nested stacks). */
  parentRegion: string;

  /** Caller AWS account id — used to synthesize the child's fake `Ref` ARN. */
  accountId: string;

  /** Caller AWS clients — borrowed by the child `DeployEngine` for AWS calls. */
  awsClients: AwsClients;

  /** State bucket name — needed when the child resolves Custom-Resource ResponseURLs. */
  stateBucket: string;

  /** Persistent exports index — children share with the parent. */
  exportIndexStore?: ExportIndexStore;

  /**
   * Deploy-only: per-logical-id absolute file paths of nested templates one
   * level below the current parent. Populated by `AssemblyReader` when synth
   * runs. `NestedStackProvider.create / update` reads the matching path and
   * the child template — itself sourced from `cdk.out/<file>.nested.template.json`.
   * Undefined on the destroy path where synth has not run.
   *
   * `| undefined` is explicit (vs bare `?:`) so the recursive nested call
   * site can spread `{ ...ctx, nestedTemplates: undefined }` to drop the
   * field under `exactOptionalPropertyTypes: true`.
   */
  nestedTemplates?: Record<string, string> | undefined;

  /** Deploy-only: shared dependency-graph builder (re-used for the child DAG). */
  dagBuilder?: DagBuilder;

  /** Deploy-only: shared diff calculator (re-used for the child diff). */
  diffCalculator?: DiffCalculator;

  /**
   * Deploy-only: caller's `DeployEngineOptions`. Forwarded to the child
   * `DeployEngine` so flags like `--concurrency`, `--dry-run`,
   * `--resource-timeout` propagate into the recursive deploy. The child engine
   * overlays `parameters` (from `Properties.Parameters`) and `parentStackInfo`
   * on top of these on its own.
   */
  options?: DeployEngineOptions;

  /**
   * Deploy-only: §6 asset-location mapping table (issue #1002 PR 2), present
   * when the deploy region is in cdkd-assets mode. `NestedStackProvider`
   * applies the §7 template rewrite to every child template it loads via
   * `readChildTemplate` — nested templates bypass the top-level analyzer
   * entry, so a child Lambda/ECS asset reference would otherwise split-brain
   * (assets in cdkd storage, child property pointing at the CDK bucket).
   * Grandchildren inherit it through the context spread.
   */
  assetRedirect?: AssetRedirectMap;

  /**
   * Destroy-only: caller's `--resource-warn-after` / `--resource-timeout`
   * mirrored from `DestroyRunnerContext` so the child's recursive
   * `runDestroyForStack` sees the same per-resource deadlines.
   */
  destroyOptions?: {
    /**
     * The run's `--state-prefix`, carried purely so a CHILD's contention
     * message and force-quit hint name the same lock object the parent was
     * working on (issue #2170). Without it a nested child's hint resolves the
     * DEFAULT prefix — the wrong-lock-object class #2170 exists to close, on
     * the population (`Parent~Child`) that has no state record to fall back on.
     */
    statePrefix?: string;
    resourceWarnAfterMs?: number;
    resourceTimeoutMs?: number;
    resourceWarnAfterByType?: Record<string, number>;
    resourceTimeoutByType?: Record<string, number>;
    removeProtection?: boolean;
    skipFinalSnapshot?: boolean;
    profile?: string;
    /**
     * go-to-k/cdkd#2346: `cdkd state destroy` only — a cascading child's
     * record delete purges its earlier `state.json` versions too, as the
     * parent's does (`DestroyRunnerContext.purgeStateHistory`).
     */
    purgeStateHistory?: boolean;
  };

  /**
   * Where a nested child reports what it left unaddressed, so the parent's
   * counters see it (issue
   * [#1989](https://github.com/go-to-k/cdkd/issues/1989)). Bound per
   * resource by the parent engine, and by the destroy runner, through
   * {@link collectNestedChildUnaddressed}; `NestedStackProvider` writes it
   * after its child `DeployEngine` returns, and, on a stack destroy
   * (`DeleteContext.stackDestroy`), after a child destroy whose only skips
   * were resources a failed deploy created, left in AWS with no record
   * (go-to-k/cdkd#4738), as `deleteSkipped`.
   *
   * Carried here rather than on `ResourceCreateResult` /
   * `ResourceUpdateResult`, a type every provider implements. Recursion holds
   * because a child engine binds its OWN slot around each of its rows, so a
   * grandchild's counts reach the child's `DeployResult` first and the parent
   * through it. `| undefined` lets the provider drop the parent's slot from
   * the child's context under `exactOptionalPropertyTypes`.
   */
  childUnaddressed?: NestedChildUnaddressedSlot | undefined;
}

/** What a nested child left unaddressed: `DeployResult`'s two counters. */
export interface NestedChildUnaddressed {
  deleteSkipped: number;
  updatePartial: number;
  /** go-to-k/cdkd#7209: `DeployResult.queuedRemovals`. Absent means 0. */
  queuedRemovals?: number;
  /**
   * go-to-k/cdkd#8756: on a stack destroy, the child's run KEPT records for a
   * failed or retried delete (blocked, or held in a grandchild), so the
   * parent's summary never offers dropping the child's whole record. Written
   * before the row's skip or throw.
   */
  holdsBlocked?: boolean;
}

/**
 * One resource's report slot, written by `NestedStackProvider.runChildDeploy`.
 * Should a row run its child twice, `deleteSkipped` is the last report's (a
 * kept record is counted again) and `updatePartial` accumulates (an untracked
 * survivor is not).
 */
export interface NestedChildUnaddressedSlot {
  last?: NestedChildUnaddressed;
}

const storage = new AsyncLocalStorage<NestedStackProviderContext>();

/**
 * Run `fn` inside a NestedStackProvider context scope. Calls to
 * `getCurrentNestedStackContext()` from inside `fn` (and any awaited callees)
 * return `ctx`. Nested scopes shadow outer ones — the recursive provider
 * uses this to switch the "current parent" to the child before kicking off
 * the child's deploy / destroy, so grand-nested handling resolves against
 * the right parent.
 */
export function withNestedStackContext<T>(ctx: NestedStackProviderContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/**
 * Returns the current `NestedStackProviderContext`, or `undefined` when called
 * outside any `withNestedStackContext` scope (= cdkd is operating on a
 * top-level stack with no nested-stack work in flight).
 *
 * `NestedStackProvider.create / update / delete` MUST find a context here —
 * absence means a caller forgot to wrap the deploy / destroy entry point.
 */
export function getCurrentNestedStackContext(): NestedStackProviderContext | undefined {
  return storage.getStore();
}

/**
 * Run one resource's provisioning `fn` with a fresh
 * {@link NestedStackProviderContext.childUnaddressed} slot bound, and return
 * what a nested child reported into it (issue #1989). Outside any
 * nested-stack context `fn` runs as-is: `NestedStackProvider` refuses to run
 * there, so nothing could report.
 *
 * `unaddressed` is `undefined` when no child reported, i.e. for every
 * resource that is not an `AWS::CloudFormation::Stack` row.
 */
export async function collectNestedChildUnaddressed<T>(
  fn: () => Promise<T>,
  /** The caller's own slot, readable after `fn` THROWS (go-to-k/cdkd#8756). */
  slot: NestedChildUnaddressedSlot = {}
): Promise<{ value: T; unaddressed: NestedChildUnaddressed | undefined }> {
  const ctx = storage.getStore();
  if (!ctx) return { value: await fn(), unaddressed: undefined };
  const value = await storage.run({ ...ctx, childUnaddressed: slot }, fn);
  return { value, unaddressed: slot.last };
}
