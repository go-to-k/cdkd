import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { policyAssumedRetain } from '../../../state/recorded-policies.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import {
  getCurrentNestedStackContext,
  withNestedStackContext,
} from '../../../provisioning/nested-stack-context.js';
import { setAwsClients, AwsClients } from '../../../utils/aws-clients.js';
import { runInStackAwsScope } from '../../../utils/stack-aws-scope.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { applyCrossPrefixScan } from '../../../state/cross-prefix-stack-scan.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../provisioning/register-providers.js';
import { shouldRetainResource, type StackState } from '../../../types/state.js';
import { refuseMalformedOutputsForDestroy } from '../../../state/malformed-resources-bag.js';
import {
  holdsSupersededResources,
  supersededResourcesOf,
} from '../../../deployment/superseded-resources.js';
import type { RecordedSecretValues } from '../../../deployment/secret-redaction.js';
import type { DestroyRunnerContext, DestroyRunnerResult, StackRegionScope } from './types.js';
import { retireUnaddressedChildRecords } from './child-records.js';
import { NOECHO_PRINTING_BIND_CAP_MS } from './types.js';
import {
  countProtectedResources,
  countProtectedJournaledOrphans,
  mayPublishImportedExports,
  refuseDestroyOfImportedProducer,
  type scanActiveConsumers,
} from './helpers.js';
import {
  refuseMalformedRecordAndLoadJournaledOrphans,
  destroyEmptyStack,
  announceOrphansAndConfirm,
} from './preflight.js';
import { destroyStackUnderLock } from './under-lock.js';
import { withCustomResourceStack } from '../../../local/custom-resource-runtime-gate.js';
import {
  bucketKeyRecords,
  recordStackAccessKeys,
  withStackAccessKeys,
} from '../../../deployment/stack-access-keys.js';
import { keptAccessKeyWriter } from '../../../deployment/retained-readoption.js';

/**
 * A key delete takes a key the stack keeps for readers only on an explicit destroy
 * (`stackDestroy`, nested children included), never when a parent deploy removes this child.
 */
export function runDestroyForStack(
  stackName: string,
  state: StackState,
  ctx: DestroyRunnerContext
): Promise<DestroyRunnerResult> {
  return withStackAccessKeys(
    ctx.stackDestroy === true,
    () => {
      recordStackAccessKeys(state);
      return destroyRegionScoped(stackName, state, ctx);
    },
    bucketKeyRecords(ctx.stateBackend),
    keptAccessKeyWriter(ctx.stateBackend, stackName, state.region ?? ctx.baseRegion)
  );
}

async function destroyRegionScoped(
  stackName: string,
  state: StackState,
  ctx: DestroyRunnerContext
): Promise<DestroyRunnerResult> {
  const stackRegion = state.region;
  if (!stackRegion || stackRegion === ctx.baseRegion) {
    return destroyStackInRegion(stackName, state, ctx, undefined);
  }
  const scopeClients = new AwsClients({
    region: stackRegion,
    ...(ctx.profile && { profile: ctx.profile }),
  });
  try {
    const awsScope = { region: stackRegion, clients: scopeClients };
    const nestedContext = getCurrentNestedStackContext();
    return await runInStackAwsScope(awsScope, () => {
      // Construct inside the scope: the registry's constructor builds fallbacks that capture
      // `getAwsClients()`.
      const registry = new ProviderRegistry();
      const destroyInScope = (): Promise<DestroyRunnerResult> =>
        destroyStackInRegion(stackName, state, ctx, { clients: scopeClients, registry });
      return nestedContext === undefined
        ? destroyInScope()
        : withNestedStackContext(
            { ...nestedContext, providerRegistry: registry, awsClients: scopeClients },
            destroyInScope
          );
    });
  } finally {
    // Destroy only after `destroyStackInRegion` restored the global clients, so nothing reaches a
    // destroyed client.
    try {
      scopeClients.destroy();
    } catch (destroyError) {
      getLogger().debug(
        `Failed to destroy region-scoped AWS clients: ${describeAwsFailure(destroyError).detail}`
      );
    }
  }
}

async function destroyStackInRegion(
  stackName: string,
  state: StackState,
  ctx: DestroyRunnerContext,
  stackScope: StackRegionScope | undefined
): Promise<DestroyRunnerResult> {
  // Await first, so provider construction stays synchronous once the stack client scope and
  // globals are set.
  const providerClasses = await loadProviderClasses();
  const logger = getLogger();
  const result: DestroyRunnerResult = {
    stackName,
    cancelled: false,
    skippedEmpty: false,
    deletedCount: 0,
    retainedCount: 0,
    skippedCount: 0,
    guardIndeterminateCount: 0,
    journaledOrphanSkips: 0,
    stateDeleted: false,
    blockedCount: 0,
    retrySkippedCount: 0,
    errorCount: 0,
    interrupted: false,
  };

  const regionForState = state.region ?? ctx.baseRegion;
  const crossPrefixScan = ctx.crossPrefixCheck?.cache.full(stackName, regionForState);
  const refusalRecovery: LockRecoveryContext = {
    profile: ctx.profile,
    stateBucket: ctx.stateBucket,
    statePrefix: ctx.statePrefix,
  };
  const stackLockBase = {
    lockManager: ctx.lockManager,
    stackName,
    region: regionForState,
    operation: 'destroy',
    recovery: refusalRecovery,
  };
  const journaledOrphans = await refuseMalformedRecordAndLoadJournaledOrphans({
    state,
    stackName,
    regionForState,
    refusalRecovery,
    ctx,
    logger,
    stackLockBase,
  });
  const resourceCount = Object.keys(state.resources).length;
  const orphanCount = (state.orphans ?? []).length;
  const oldCopies = [...supersededResourcesOf(state), ...(journaledOrphans.lostKeys ?? [])];
  refuseMalformedOutputsForDestroy(state, stackName, regionForState, refusalRecovery);
  if (crossPrefixScan) {
    applyCrossPrefixScan(
      await crossPrefixScan,
      {
        stackName,
        region: regionForState,
        bucket: ctx.stateBucket,
        recovery: { profile: ctx.profile, stateBucket: ctx.stateBucket },
      },
      'destroy',
      (message) => logger.warn(message),
      (message) => logger.info(message)
    );
  }
  if (
    resourceCount === 0 &&
    orphanCount === 0 &&
    !holdsSupersededResources(state) &&
    journaledOrphans.count === 0
  ) {
    return destroyEmptyStack({
      stackName,
      ctx,
      logger,
      stackLockBase,
      regionForState,
      refusalRecovery,
      journaledOrphans,
      result,
      afterStateDeleted: () =>
        retireUnaddressedChildRecords(
          stackName,
          regionForState,
          ctx,
          logger,
          refusalRecovery,
          new Set()
        ),
    });
  }

  // Scan state.json, never the exports index: a stale index can miss a consumer.
  if (mayPublishImportedExports(state)) {
    await refuseDestroyOfImportedProducer(stackName, regionForState, preflightScanContext(ctx));
  }

  const entries = Object.entries(state.resources);
  const toDelete = entries.filter(([, r]) => !shouldRetainResource(r.deletionPolicy));
  const toKeep = entries.filter(([, r]) => shouldRetainResource(r.deletionPolicy));
  logger.info(`\nResources to be deleted (${toDelete.length}):`);
  for (const [logicalId, resource] of toDelete) {
    logger.info(`  - ${displaySafe(logicalId)} (${displaySafe(resource.resourceType)})`);
  }
  if (toKeep.length > 0) {
    logger.info(safeMsg`\nResources kept in AWS by their DeletionPolicy (${toKeep.length}):`);
    for (const [logicalId, resource] of toKeep) {
      logger.info(
        safeMsg`  - ${logicalId} (${resource.resourceType}), DeletionPolicy: ${resource.deletionPolicy}`
      );
    }
    const assumed = toKeep.filter(([, resource]) =>
      policyAssumedRetain(resource, 'deletionPolicy')
    );
    if (assumed.length > 0) {
      logger.warn(
        safeMsg`An older cdkd recorded the policy of ${assumed.map(([id]) => displaySafe(id)).join(', ')} without resolving it, so cdkd cannot tell whether to delete ${assumed.length === 1 ? 'it' : 'them'} and keeps ${assumed.length === 1 ? 'it' : 'them'}. If the template says Delete, run ${proseQuoted(cdkdRemedy('cdkd deploy'))} to record that, then destroy.`
      );
    }
  }
  if (oldCopies.length > 0) {
    logger.info(safeMsg`\nOld resources a replacement left to delete (${oldCopies.length}):`);
    for (const entry of oldCopies) {
      const held = entry.heldForCredentialReaders !== undefined;
      logger.info(
        safeMsg`  - ${entry.logicalId} (${entry.state.resourceType}), ${held ? 'resources may still read it' : 'superseded'}`
      );
    }
  }

  const protectedCount = ctx.removeProtection
    ? countProtectedResources(state) +
      countProtectedJournaledOrphans(journaledOrphans, state.region)
    : 0;

  let binding:
    | { bound: Promise<RecordedSecretValues | undefined>; capped: Promise<undefined> }
    | undefined;
  const stackNoEchoValues = (): Promise<RecordedSecretValues | undefined> => {
    if (binding === undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const capped = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          logger.warn(
            safeMsg`The stack's NoEcho values were not bound within ${NOECHO_PRINTING_BIND_CAP_MS / 1000}s, ` +
              `so a resource name taken from one may print unmasked where state holds it in plaintext ` +
              `(state written before schema v11).`
          );
          resolve(undefined);
        }, NOECHO_PRINTING_BIND_CAP_MS);
      });
      const bound = Promise.resolve()
        .then(() => ctx.noEchoReresolver?.printingNoEchoValues())
        .catch(() => undefined)
        .finally(() => clearTimeout(timer));
      binding = { bound, capped };
    }
    // `binding.bound` must stay first: once both settle, `Promise.race` takes it, even after an
    // earlier call's cap.
    return Promise.race([binding.bound, binding.capped]);
  };
  const cancelled = await announceOrphansAndConfirm({
    state,
    logger,
    stackNoEchoValues,
    journaledOrphans,
    ctx,
    stackName,
    resourceCount: toDelete.length,
    keptCount: toKeep.length,
    protectedCount,
    result,
  });
  if (cancelled !== undefined) return cancelled;

  const stackRegion = state.region;
  let destroyProviderRegistry = ctx.providerRegistry;
  let destroyAwsClients: AwsClients | undefined;
  // Set as soon as `AWS_REGION` is switched, so even a partial switch is restored.
  let regionSwitched = false;
  // Call on every exit, including those before the main `try`, or the region leaks into the next
  // `--all` stack. Idempotent.
  const restoreBaseRegionAndClients = (): void => {
    if (!regionSwitched) return;
    regionSwitched = false;
    destroyAwsClients = undefined;
    process.env['AWS_REGION'] = ctx.baseRegion;
    process.env['AWS_DEFAULT_REGION'] = ctx.baseRegion;
    setAwsClients(ctx.baseAwsClients);
  };
  if (stackScope !== undefined && stackRegion) {
    logger.info(`Stack region: ${displaySafe(stackRegion, { asciiOnly: true })}`);
    process.env['AWS_REGION'] = stackRegion;
    process.env['AWS_DEFAULT_REGION'] = stackRegion;
    regionSwitched = true;

    try {
      destroyAwsClients = stackScope.clients;
      setAwsClients(destroyAwsClients);

      // Register inside the stack AWS scope, so every provider captures the stack's region.
      destroyProviderRegistry = stackScope.registry;
      registerAllProviders(destroyProviderRegistry, providerClasses);
      destroyProviderRegistry.setCustomResourceResponseBucket(ctx.stateBucket);
      if (ctx.allowUnsupportedTypes?.length) {
        destroyProviderRegistry.allowUnsupportedTypes(ctx.allowUnsupportedTypes);
      }
    } catch (setupError) {
      restoreBaseRegionAndClients();
      throw setupError;
    }
  }

  return withCustomResourceStack(stackName, () =>
    destroyStackUnderLock({
      stackName,
      state,
      ctx,
      logger,
      result,
      regionForState,
      refusalRecovery,
      stackLockBase,
      journaledOrphans,
      stackNoEchoValues,
      destroyProviderRegistry,
      destroyAwsClients,
      restoreBaseRegionAndClients,
    })
  );
}

/** Only the pre-flight scan may reuse the earlier listing; the lock-protected scan must list again. */
function preflightScanContext(
  ctx: DestroyRunnerContext
): Parameters<typeof scanActiveConsumers>[2] {
  const listed = ctx.preflightStateRefs;
  if (listed === undefined) return ctx;
  const backend = ctx.stateBackend;
  return {
    baseRegion: ctx.baseRegion,
    stateBackend: {
      listStacks: () => Promise.resolve([...listed]),
      getState: (stackName, region, options) => backend.getState(stackName, region, options),
      listNestedStackNames: (stackName, region) => backend.listNestedStackNames(stackName, region),
      loadRollbackJournal: (stackName, region) => backend.loadRollbackJournal(stackName, region),
      loadCreateTokenLedger: (stackName, region) =>
        backend.loadCreateTokenLedger(stackName, region),
      lockUnderPrefix: (prefix, stackName, region) =>
        backend.lockUnderPrefix(prefix, stackName, region),
      prefix: backend.prefix,
    },
  };
}
