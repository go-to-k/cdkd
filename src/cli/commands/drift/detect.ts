import { AsyncLocalStorage } from 'node:async_hooks';
import { withOneModeRecorded } from '../../../provisioning/exclusive-modes.js';
import { defineOwnKey } from '../../../utils/own-keys.js';
import { boundedReadRetry, type BoundedReadRetry } from '../../../deployment/guard-read-retry.js';
import {
  loadJournalRetryingThrottles,
  withJournaledBaselines,
} from '../../../deployment/journaled-baseline-scope.js';
import { isUnfinishedCreateRow } from '../../../state/nested-child-record.js';
import { getLogger } from '../../../utils/logger.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import {
  refuseMalformedState,
  refuseMalformedResourceEntries,
  refuseMalformedResourcePropertiesForDrift,
  repairMalformedResourcesForReadOnly,
  malformedResourcesWarning,
  UNREADABLE_RESOURCES_MAP_ROW,
  repairMalformedResourceEntriesForReadOnly,
  malformedResourceEntriesWarning,
  repairMalformedResourcePropertiesForReadOnly,
  malformedDriftResourcePropertiesWarning,
} from '../../../state/malformed-resources-bag.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import type { PrincipalUniqueIdResolver } from '../../../analyzer/drift-principal-normalize.js';
import { CC_API_FALLBACK_DENY_LIST } from '../../../analyzer/drift-cc-api-deny-list.js';
import { stripCcApiAwsManagedFields } from '../../../analyzer/cc-api-strip.js';
import { CloudControlProvider } from '../../../provisioning/cloud-control-provider.js';
import { withStackScope } from '../../../provisioning/resource-name.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { stackInstanceIdOf } from '../../../state/stack-instance-id.js';
import {
  type RecordedSecretValues,
  maskSecretsInText,
  maskSecretsInError,
} from '../../../deployment/secret-redaction.js';
import {
  type ReadCurrentStateContext,
  type ResourceNotFound,
  type ResourceProvider,
  DriftReadRefusedError,
  IncompleteReadError,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import { nameScopeOf } from '../../../state/name-generation.js';
import {
  secretNamePrintingBags,
  secretNamedRecordNeedles,
} from '../../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import { getReadOnlyPropertyPaths } from '../../../provisioning/read-only-properties.js';
import { writeOnlyDriftPaths } from './baseline-keys.js';
import { createReadAhead } from './read-ahead.js';
import type { StackDriftReport, DriftOutcome } from './outcome.js';
import { type NestedChildRecord, nestedChildStackName } from './command.js';
import { DriftSecretResolvers, driftProducerRegionEvidence } from './secret-resolution.js';
import {
  type DriftReadPath,
  isNoReadHandlerError,
  DRIFT_READ_FAILURE_BREAKER_THRESHOLD,
  DRIFT_READ_PATH_LABELS,
} from './read-failure.js';
import {
  buildReadCurrentStateContext,
  compareDriftReadback,
  warnIfPreV10BaselineGap,
} from './compare.js';
import {
  MANAGED_POLICY_TYPE,
  managedPoliciesFirst,
  notComparedManagedPolicyArns,
  restoreEntryOrder,
} from './not-compared-policies.js';
import { withoutRecordedOidcSecrets } from '../../../provisioning/providers/elbv2/oidc-secret.js';
import { withCfnShapedMethodBaselines } from '../../../provisioning/providers/apigateway/method-cfn-shape.js';
import {
  type CrossStackWriterLoader,
  readableStateHint,
  unreadableStacksFor,
} from '../../../deployment/cross-stack-writers.js';

interface ResourceRead {
  aws: Record<string, unknown> | ResourceNotFound | undefined;
  readContext: ReadCurrentStateContext;
}

const isCustomResourceType = (resourceType: string): boolean =>
  resourceType.startsWith('Custom::') || resourceType === 'AWS::CloudFormation::CustomResource';

export async function runDriftForStack(
  stackName: string,
  region: string,
  stateBackend: S3StateBackend,
  providerRegistry: ProviderRegistry,
  ccApiFallback: CloudControlProvider,
  resolvePrincipalUniqueId: PrincipalUniqueIdResolver,
  malformedRecordMode: 'repair' | 'refuse',
  nestedChildRecord: (childStackName: string, region: string) => NestedChildRecord,
  refusalRecovery: LockRecoveryContext,
  crossStackWriters: CrossStackWriterLoader
): Promise<StackDriftReport> {
  const result = await stateBackend.getState(stackName, region);
  if (!result) {
    throw new Error(
      `No state found for stack '${stackName}' (${region}). Run ${proseQuoted(cdkdRemedy('cdkd state list'))} to see available stacks.`
    );
  }
  // Strip before --accept or --revert use the record, so a captured OIDC client secret is never
  // written or resent.
  result.state = withoutRecordedOidcSecrets(result.state);
  result.state = withCfnShapedMethodBaselines(result.state);

  const namingScope = nameScopeOf(
    stackName,
    stackInstanceIdOf(result.state, displayStackName(stackName)),
    result.state
  );
  const outsideAnyRead = AsyncLocalStorage.snapshot();
  const inScope = (run: () => Promise<StackDriftReport>): Promise<StackDriftReport> =>
    withStackScope(namingScope, () =>
      withJournaledBaselines(
        result.state,
        async () => {
          try {
            return await loadJournalRetryingThrottles(stateBackend, stackName, region);
          } catch (err) {
            // --accept and --revert write what this finds.
            if (malformedRecordMode === 'refuse') throw err;
            // Loaded once, by the first read that needs it: an early read keeps its warnings back.
            outsideAnyRead(() =>
              getLogger().warn(
                safeMsg`${displayStackName(stackName)}: the rollback journal could not be read (${describeAwsFailure(err).summary}), so a resource without a recorded baseline is compared with its template values alone.`
              )
            );
            return null;
          }
        },
        run
      )
    );
  return await inScope(async () => {
    const outcomes: DriftOutcome[] = [];
    const unfinishedCreates: string[] = [];
    const state: StackState = result.state;
    const logger = getLogger();

    // --accept/--revert must refuse: the `{ ...resources }` spread would persist a list-shaped bag
    // as phantom rows.
    let unreadablePropertyBags: ReadonlySet<string> = new Set();
    if (malformedRecordMode === 'refuse') {
      refuseMalformedState(state, stackName, region, refusalRecovery);
      refuseMalformedResourceEntries(state, stackName, region, refusalRecovery);
      refuseMalformedResourcePropertiesForDrift(state, stackName, region, refusalRecovery);
    } else {
      if (repairMalformedResourcesForReadOnly(state)) {
        logger.warn(malformedResourcesWarning(stackName, region, refusalRecovery));
        // Push an outcome too: a stderr warning alone leaves `--json` empty and exits 0.
        outcomes.push({
          kind: 'notCompared',
          logicalId: UNREADABLE_RESOURCES_MAP_ROW,
          resourceType: 'unreadable record',
          notComparedCause: 'unreadableMap',
        });
      }
      const dropped = repairMalformedResourceEntriesForReadOnly(state);
      if (dropped.length > 0) {
        logger.warn(malformedResourceEntriesWarning(stackName, region, dropped, refusalRecovery));
        for (const logicalId of dropped) {
          outcomes.push({
            kind: 'notCompared',
            logicalId,
            resourceType: 'unreadable record',
            notComparedCause: 'unreadableRecord',
          });
        }
      }
      // Run after the entry drop, so a typeless row with a torn map is reported only once.
      const repaired = repairMalformedResourcePropertiesForReadOnly(state);
      if (repaired.length > 0) {
        logger.warn(
          malformedDriftResourcePropertiesWarning(stackName, region, repaired, refusalRecovery)
        );
        unreadablePropertyBags = new Set(repaired);
      }
    }
    for (const [id, record] of Object.entries(state.resources)) {
      const healed = withOneModeRecorded(record);
      if (healed !== record) defineOwnKey(state.resources, id, healed);
    }
    // The resolver scopes lookups to its constructor region; do not swap clients with
    // setAwsClients to compensate.
    const secretResolvers = new DriftSecretResolvers(region);
    const producerRegions = await driftProducerRegionEvidence(
      state,
      stackName,
      region,
      stateBackend
    );
    const crossStack = await crossStackWriters(stackName, region, state);
    const crossStackWarnings: string[] = [];
    const unreadable = [
      ...crossStack.unreadableWriterStacks,
      ...(crossStack.unreadableElsewhere ?? []),
    ];
    if (unreadable.length > 0) {
      const line = safeMsg`Could not read the state of ${unreadable.length} other stack(s) (${unreadable.join(', ')}): a member one of them writes onto a resource of ${displayStackName(stackName)} is reported as drift here with its value withheld, --accept does not record it, and --revert refuses each resource it may write. ${readableStateHint()}, then run the command again.`;
      logger.warn(line);
      crossStackWarnings.push(line);
    }
    const customOnly = (crossStack.customResourceWritersUnreadable ?? []).filter(
      (s) => !unreadable.includes(s)
    );
    if (customOnly.length > 0) {
      const line = safeMsg`Could not read the custom resources of ${customOnly.length} other stack(s) (${customOnly.join(', ')}): --revert refuses a property of ${displayStackName(stackName)} the template does not declare and cdkd recorded unset, since one of them may write it. ${readableStateHint()}, then run the command again.`;
      logger.warn(line);
      crossStackWarnings.push(line);
    }
    const entries = Object.entries(state.resources ?? {}).sort(([a], [b]) => a.localeCompare(b));
    const printingBagOf = secretNamePrintingBags(state.resources ?? {}, undefined);
    const stackSecretNames = secretNamedRecordNeedles(state.resources ?? {}, undefined);
    const consecutiveReadFailures: Record<DriftReadPath, number> = { provider: 0, ccApi: 0 };
    const trippedReadPaths = new Set<DriftReadPath>();
    // The breaker counts failures in template order: policy read results are replayed at their
    // template position.
    const resetReadFailures = (): void => {
      consecutiveReadFailures.provider = 0;
      consecutiveReadFailures.ccApi = 0;
    };
    const warnBreakerTripped = (path: DriftReadPath): void => {
      logger.warn(
        safeMsg`${DRIFT_READ_FAILURE_BREAKER_THRESHOLD} reads in a row in this stack failed ` +
          safeMsg`${DRIFT_READ_PATH_LABELS[path]} — expired credentials, a revoked ` +
          `role, a permission all of them need, or a burst of throttling — so cdkd stops ` +
          `reading this stack's resources that way, and reports each one left as not ` +
          `compared. Fix the cause, or re-run if it was throttling.`
      );
    };
    const countReadFailure = (path: DriftReadPath): boolean => {
      if (trippedReadPaths.has(path)) return false;
      consecutiveReadFailures[path]++;
      if (consecutiveReadFailures[path] !== DRIFT_READ_FAILURE_BREAKER_THRESHOLD) return false;
      trippedReadPaths.add(path);
      return true;
    };
    // The breaker cannot trip inside the policy block, so the retries need their own bound.
    const readRetryingThrottles: Record<DriftReadPath, BoundedReadRetry> = {
      provider: boundedReadRetry(DRIFT_READ_FAILURE_BREAKER_THRESHOLD),
      ccApi: boundedReadRetry(DRIFT_READ_FAILURE_BREAKER_THRESHOLD),
    };
    const templateRank = new Map(entries.map(([id], i) => [id, i] as const));
    let inPolicyBlock = true;
    let currentRank = 0;
    const deferredPolicyReads: Array<{ rank: number; failed?: DriftReadPath }> = [];
    const flushPolicyReads = (beforeRank: number): void => {
      while (deferredPolicyReads.length > 0 && deferredPolicyReads[0]!.rank < beforeRank) {
        const { failed } = deferredPolicyReads.shift()!;
        if (failed === undefined) resetReadFailures();
        else if (countReadFailure(failed)) warnBreakerTripped(failed);
      }
    };
    const noteReadReturned = (): void => {
      if (inPolicyBlock) deferredPolicyReads.push({ rank: currentRank });
      else resetReadFailures();
    };
    const routeOf = (resource: ResourceState) => {
      const routing = providerRegistry.getProviderFor({
        resourceType: resource.resourceType,
        provisionedBy: resource.provisionedBy,
      });
      const routedToCloudControl = routing.provisionedBy === 'cc-api';
      const readPath: DriftReadPath =
        routedToCloudControl || !routing.provider.readCurrentState ? 'ccApi' : 'provider';
      const readable =
        routing.provider.readCurrentState !== undefined ||
        !CC_API_FALLBACK_DENY_LIST[resource.resourceType];
      return { provider: routing.provider, readPath, readable };
    };
    const readResource = async (
      logicalId: string,
      resource: ResourceState,
      provider: ResourceProvider
    ): Promise<ResourceRead> => {
      // Built per read: a read notes in it what it could not read.
      const readContext = buildReadCurrentStateContext(state, logicalId, crossStack.siblings);
      const aws = provider.readCurrentState
        ? await provider.readCurrentState(
            resource.physicalId,
            logicalId,
            resource.resourceType,
            resource.properties ?? {},
            readContext
          )
        : await ccApiFallback.readCurrentState(
            resource.physicalId,
            logicalId,
            resource.resourceType,
            resource.properties ?? {},
            { ...(readContext.driftBaseline && { driftBaseline: readContext.driftBaseline }) }
          );
      return { aws, readContext };
    };
    const neverRead = (logicalId: string, resource: ResourceState): boolean =>
      unreadablePropertyBags.has(logicalId) ||
      providerRegistry.shouldSkipResource(resource.resourceType) ||
      isCustomResourceType(resource.resourceType) ||
      isUnfinishedCreateRow(resource) ||
      resource.resourceType === NESTED_STACK_RESOURCE_TYPE ||
      resource.observedBaselineRefused === true;
    const walk = managedPoliciesFirst(entries);
    const readAhead = createReadAhead<ResourceRead>(walk, (logicalId, resource) => {
      if (neverRead(logicalId, resource)) return undefined;
      let route;
      try {
        route = routeOf(resource);
      } catch {
        return undefined;
      }
      if (!route.readable || trippedReadPaths.has(route.readPath)) return undefined;
      const { provider } = route;
      return () =>
        withPrintingSecrets(printingBagOf(logicalId), () =>
          readResource(logicalId, resource, provider)
        );
    });
    const walkStart = outcomes.length;
    let notComparedPolicyArns: ReadonlySet<string> | undefined;
    for (const [logicalId, resource] of walk) {
      currentRank = templateRank.get(logicalId) ?? 0;
      if (resource.resourceType !== MANAGED_POLICY_TYPE) {
        inPolicyBlock = false;
        flushPolicyReads(currentRank);
      }
      // Keep above the skip rules: every repaired id is reported not compared, whatever its type.
      if (unreadablePropertyBags.has(logicalId)) {
        outcomes.push({
          kind: 'notCompared',
          logicalId,
          resourceType: resource.resourceType,
          notComparedCause: 'unreadableRecord',
        });
        continue;
      }
      if (providerRegistry.shouldSkipResource(resource.resourceType)) {
        continue;
      }

      // Skip Custom Resources before the provider lookup, which would report them as
      // `unsupported`.
      if (isCustomResourceType(resource.resourceType)) {
        outcomes.push({
          kind: 'skipped',
          logicalId,
          resourceType: resource.resourceType,
        });
        continue;
      }

      if (isUnfinishedCreateRow(resource)) {
        const childName = nestedChildStackName(stackName, logicalId);
        const unfinished =
          safeMsg`${logicalId}: the create of this nested stack never finished, ` +
          (nestedChildRecord(childName, region) === 'missing'
            ? 'and it has no state record, so nothing in it is checked. '
            : 'so the resources its state records, checked under its own name, may not be all it holds. ') +
          `A deploy has to finish it first.`;
        logger.warn(unfinished);
        unfinishedCreates.push(unfinished);
        outcomes.push({ kind: 'unsupported', logicalId, resourceType: resource.resourceType });
        continue;
      }
      if (resource.resourceType === NESTED_STACK_RESOURCE_TYPE) {
        const child = nestedChildRecord(nestedChildStackName(stackName, logicalId), region);
        if (child === 'selected') {
          outcomes.push({ kind: 'skipped', logicalId, resourceType: resource.resourceType });
          continue;
        }
        if (child === 'missing') {
          outcomes.push({
            kind: 'deleted',
            logicalId,
            resourceType: resource.resourceType,
            nestedStackRecordMissing: true,
          });
          continue;
        }
      }

      let route;
      // Resolve for comparison only; changes must be redacted back to `{{resolve:...}}` before any
      // outcome is built.
      const secrets: RecordedSecretValues = new Map();
      try {
        route = routeOf(resource);
      } catch {
        outcomes.push({
          kind: 'unsupported',
          logicalId,
          resourceType: resource.resourceType,
        });
        continue;
      }

      // Never compare a refused baseline: with no `{{resolve:` to redact on, a live decrypted
      // secret would print.
      if (resource.observedBaselineRefused === true) {
        outcomes.push({
          kind: 'notCompared',
          logicalId,
          resourceType: resource.resourceType,
          notComparedCause: 'baselineRefused',
        });
        continue;
      }

      const { provider, readPath, readable } = route;
      // Once a read path trips, report resources that would use it as not compared.
      if (trippedReadPaths.has(readPath) && readable) {
        outcomes.push({
          kind: 'notCompared',
          logicalId,
          resourceType: resource.resourceType,
          notComparedCause: 'readAborted',
        });
        continue;
      }
      let readReturned = false;
      const printing = printingBagOf(logicalId);
      const readOnlyPathsLookup =
        readPath === 'ccApi' && readable
          ? getReadOnlyPropertyPaths(resource.resourceType)
          : undefined;
      const writeOnlyPathsLookup =
        readOnlyPathsLookup !== undefined && resource.observedProperties === undefined
          ? writeOnlyDriftPaths(resource.resourceType)
          : undefined;
      await withPrintingSecrets(printing, async () => {
        try {
          if (!readable) {
            outcomes.push({
              kind: 'unsupported',
              logicalId,
              resourceType: resource.resourceType,
            });
            return;
          }
          const readNow = (): Promise<ResourceRead> => readResource(logicalId, resource, provider);
          let attempts = 0;
          const answer = await readRetryingThrottles[readPath](
            () =>
              attempts++ === 0
                ? readAhead.read(logicalId, resource.resourceType, readNow)
                : readNow(),
            logicalId
          );
          readReturned = true;
          noteReadReturned();
          const { readContext } = answer;
          const aws =
            provider.readCurrentState ||
            answer.aws === undefined ||
            answer.aws === RESOURCE_NOT_FOUND
              ? answer.aws
              : stripCcApiAwsManagedFields(resource.resourceType, answer.aws);

          if (aws === RESOURCE_NOT_FOUND) {
            outcomes.push({
              kind: 'deleted',
              logicalId,
              resourceType: resource.resourceType,
            });
            return;
          }

          if (aws === undefined) {
            outcomes.push({
              kind: 'unsupported',
              logicalId,
              resourceType: resource.resourceType,
            });
            return;
          }

          if (resource.resourceType !== MANAGED_POLICY_TYPE) {
            notComparedPolicyArns ??= notComparedManagedPolicyArns(state.resources, outcomes);
          }
          const compared = await readAhead.compare(async () => {
            const own: DriftOutcome[] = [];
            await compareDriftReadback({
              unreadableWriterStacks: unreadableStacksFor(crossStack, resource.resourceType),
              region,
              stackName,
              resolvePrincipalUniqueId,
              outcomes: own,
              logger,
              secretResolvers,
              producerRegions,
              stackSecretNames,
              resource,
              logicalId,
              provider,
              secrets,
              printing,
              aws,
              readContext,
              ...(readOnlyPathsLookup && { readOnlyPathsLookup }),
              ...(writeOnlyPathsLookup && { writeOnlyPathsLookup }),
              ...(notComparedPolicyArns && { notComparedPolicyArns }),
              ownStackResources: state.resources,
            });
            return own;
          });
          outcomes.push(...compared);
        } catch (err) {
          // Cloud Control can signal a missing READ handler by throwing instead of returning
          // undefined.
          if (isNoReadHandlerError(err)) {
            logger.debug(
              `${logicalId} (${resource.resourceType}): read threw with a no-READ-handler ` +
                `signature, reported as drift unknown — ` +
                `${maskSecretsInText(describeAwsFailure(err).detail, secrets)}`
            );
            noteReadReturned();
            outcomes.push({
              kind: 'unsupported',
              logicalId,
              resourceType: resource.resourceType,
            });
            return;
          }
          if (err instanceof IncompleteReadError) {
            noteReadReturned();
            outcomes.push({
              kind: 'notCompared',
              logicalId,
              resourceType: resource.resourceType,
              notComparedCause: 'incompleteRead',
              unreadKeys: err.missingKeys,
            });
            return;
          }
          outcomes.push({
            kind: 'notCompared',
            logicalId,
            resourceType: resource.resourceType,
            notComparedCause: 'readFailed',
          });
          let breakerTripped = false;
          if (err instanceof DriftReadRefusedError) {
            noteReadReturned();
          } else if (!readReturned) {
            if (inPolicyBlock) deferredPolicyReads.push({ rank: currentRank, failed: readPath });
            else breakerTripped = countReadFailure(readPath);
          }
          logger.warn(
            `${logicalId} (${resource.resourceType}): could not be compared — the read or ` +
              `comparison failed, so NONE of its properties were checked. ` +
              (trippedReadPaths.size > 0 || inPolicyBlock
                ? ''
                : `cdkd goes on with the rest of this stack. `) +
              `${maskSecretsInText(describeAwsFailure(err).detail, secrets)}`
          );
          if (breakerTripped) warnBreakerTripped(readPath);
          // Log `.stack`, not the Error: JSON.stringify renders an Error as `{}` and throws on a
          // circular one.
          if (err instanceof Error && err.stack) {
            logger.debug(
              `${logicalId} (${resource.resourceType}): comparison failure detail`,
              maskSecretsInError(err, secrets).stack
            );
          }
          return;
        }
      });
    }
    flushPolicyReads(Number.POSITIVE_INFINITY);
    await readAhead.idle();
    restoreEntryOrder(outcomes, walkStart, entries);

    const warnings = [
      ...crossStackWarnings,
      ...unfinishedCreates,
      ...warnIfPreV10BaselineGap(state, outcomes, logger),
    ];

    return {
      stackName,
      region,
      outcomes,
      state,
      etag: result.etag,
      migrationPending: result.migrationPending ?? false,
      warnings,
      producerRegions,
      crossStackWriters: crossStack,
    };
  });
}
