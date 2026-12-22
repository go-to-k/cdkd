import type { LambdaFunctionProvider } from '../lambda-function-provider.js';
import { describeAwsFailure, safeStringify } from '../../../utils/aws-failure-text.js';
import {
  UpdateFunctionConfigurationCommand,
  UpdateFunctionCodeCommand,
  GetFunctionCommand,
  DeleteFunctionConcurrencyCommand,
  PutFunctionConcurrencyCommand,
  PutFunctionRecursionConfigCommand,
  PutFunctionCodeSigningConfigCommand,
  PublishVersionCommand,
  type CapacityProviderConfig,
  type FunctionScalingConfig,
  DeleteFunctionCodeSigningConfigCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ResourceNotFoundException,
  waitUntilFunctionUpdatedV2,
  waitUntilFunctionActiveV2,
  type UpdateFunctionConfigurationCommandInput,
  type UpdateFunctionCodeCommandInput,
  type Runtime,
  type TracingConfig,
  type EphemeralStorage,
  type DeadLetterConfig,
  type FileSystemConfig,
  type ImageConfig,
  type SnapStart,
  type LoggingConfig,
  type RecursiveLoop,
  type DurableConfig,
  type FunctionRuntimeConfig,
  type AcceleratorConfig,
} from '@aws-sdk/client-lambda';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  enclosingDeadlineExpired,
  enclosingDeadlineRemainingMs,
} from '../../../deployment/resource-deadline.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { functionAttributes } from './attributes.js';
import { handlerToSend } from './handler-restore.js';
import { runtimeConfigToRestore } from './runtime-config-restore.js';
import { refuseInlineCodeRuntimeRemoval } from './runtime-removal.js';
import {
  normalizeArchitectures,
  planCodeUpdate,
  refuseCodeUpdateWithoutSource,
} from './code-source.js';
import { maskDeep, type MaskedLogSinks, type MaskerFn } from '../../masked-retry-logger.js';
import { withRemovalDefaults } from '../../update-removal.js';
import { UPDATE_CONFIGURATION_FIELDS, withMemberResets } from './member-resets.js';
import {
  lambdaOperationSinks,
  LATEST_PUBLISHED,
  capacityProviderConfigForUpdate,
  refuseManagedInstancesPropertiesWithoutCapacityProvider,
  refuseImageFunctionUnsupported,
} from './shared.js';
import { sdkWaitCapMs, sdkWaiterSeconds } from '../../resource-timeout-registry.js';
import { attachSentValues } from '../../sent-whole-values.js';

export async function update(
  this: LambdaFunctionProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const markUnsettled = (key: string): void => context?.markUnsettled?.(key);
  properties = withRemovalDefaults(
    this.removalDefaults,
    resourceType,
    properties,
    previousProperties,
    context
  );
  // The previous FunctionName may have been a secret whose old plaintext is in no bag, so pair it
  // too.
  const log = lambdaOperationSinks(
    this.logger,
    context?.maskSecrets,
    [
      [physicalId, physicalId],
      [previousProperties['FunctionName'], physicalId],
    ],
    properties
  );

  // Typed as MaskerFn so `audit:provider-secret-mask` accepts the `maskDeep` use.
  const operationMask: MaskerFn = log.mask;

  log.debug(`Updating Lambda function ${logicalId}: ${log.value(physicalId)}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  refuseImageFunctionUnsupported(logicalId, resourceType, properties, physicalId);
  refuseManagedInstancesPropertiesWithoutCapacityProvider(
    logicalId,
    resourceType,
    properties,
    { replayingState: context?.replayingState, physicalId },
    log.warn
  );
  let restoredRuntimeConfig: FunctionRuntimeConfig | undefined;
  if (
    properties['Runtime'] === 'custom' &&
    properties['RuntimeConfig'] == null &&
    previousProperties['RuntimeConfig'] != null
  ) {
    const head = `Lambda function ${logicalId} keeps Runtime 'custom' without RuntimeConfig`;
    if (context?.replayingState === true) {
      restoredRuntimeConfig = runtimeConfigToRestore(context.restoredObservedProperties);
      if (restoredRuntimeConfig === undefined) {
        log.warn(
          `${head}: cdkd recorded no usable pre-deploy reading of it, so this replay leaves the ` +
            `live RuntimeConfig in place; the next deploy or drift check shows it.`
        );
      }
    } else {
      log.warn(
        `${head}: the live RuntimeConfig stays on AWS, as CloudFormation keeps it on the ` +
          `same removal. Change Runtime away from 'custom' to remove it.`
      );
    }
  }
  // AcceleratorConfig has no reset payload, so omitting it silently changes nothing: refuse the
  // removal.
  if (properties['AcceleratorConfig'] == null && previousProperties['AcceleratorConfig'] != null) {
    const head = `Lambda function ${logicalId} cannot lose its AcceleratorConfig`;
    if (context?.replayingState === true) {
      log.warn(
        `${head}: the live AcceleratorConfig stays on AWS, so this replay leaves it in place; ` +
          `the next deploy or drift check shows it.`
      );
    } else {
      throw markNonRetryable(
        new ProvisioningError(
          `${head}: UpdateFunctionConfiguration has no value that removes it. Keep the ` +
            `property, or replace the function under a new logical id.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
  }
  refuseInlineCodeRuntimeRemoval(
    logicalId,
    physicalId,
    resourceType,
    properties,
    previousProperties,
    context
  );
  const sendCodeUpdate = refuseCodeUpdateWithoutSource(
    logicalId,
    physicalId,
    resourceType,
    properties,
    previousProperties,
    context,
    log.warn
  );
  try {
    // Ask AWS whether it is Managed Instances: imported or older records can hold a block that was
    // never sent.
    const desiredCapacity = properties['CapacityProviderConfig'] as
      | CapacityProviderConfig
      | undefined;
    const recordedCapacity = previousProperties['CapacityProviderConfig'];
    const liveManaged =
      desiredCapacity !== undefined || recordedCapacity !== undefined
        ? (await this.lambdaClient.send(new GetFunctionCommand({ FunctionName: physicalId })))
            .Configuration?.CapacityProviderConfig !== undefined
        : false;
    // cfn-verdict: lambda-capacity-provider-config-removal (dated in scripts/cfn-verdicts.ts, #8006)
    if (liveManaged && desiredCapacity === undefined) {
      throw markNonRetryable(
        new ProvisioningError(
          `Lambda function ${logicalId} cannot lose its CapacityProviderConfig: AWS does not ` +
            `support removing it from a function. Keep the property, or replace the function ` +
            `under a new logical id.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    const capacityNeverApplied =
      !liveManaged && desiredCapacity !== undefined && recordedCapacity !== undefined;

    // AWS refuses changes while `Pending` after create: wait for Active once and resend. Managed
    // Instances $LATEST never reads Active.
    let waitedForActive = false;
    const sendOnceActive = async <T>(send: () => Promise<T>): Promise<T> => {
      try {
        return await send();
      } catch (error) {
        if (waitedForActive || liveManaged || !isLambdaPendingRefusal(error)) throw error;
        waitedForActive = true;
        // The deadline does not stop this update, so end the wait before it: a late change would
        // disagree with state.
        const budgetMs = Math.min(
          sdkWaitCapMs('AWS::Lambda::Function', this.functionUpdateMaxWaitSeconds * 1000),
          enclosingDeadlineRemainingMs() - this.latestPublishedDeadlineMarginMs
        );
        if (budgetMs < 1000) throw error;
        log.debug(
          `Lambda function ${log.value(physicalId)} is still Pending; waiting for it to be Active`
        );
        await this.waitForFunctionActive(
          logicalId,
          resourceType,
          physicalId,
          log,
          Math.floor(budgetMs / 1000)
        );
        if (enclosingDeadlineExpired()) throw error;
        return await send();
      }
    };
    if (capacityNeverApplied) {
      log.warn(
        `Lambda function ${logicalId} is not a Managed Instances function on AWS, so its ` +
          `CapacityProviderConfig and FunctionScalingConfig are not applied. Replace the ` +
          `function to apply them.`
      );
    }

    const handler = handlerToSend({
      desired: properties['Handler'],
      previous: previousProperties['Handler'],
      replayingState: context?.replayingState === true,
      restoredObservedProperties: context?.restoredObservedProperties,
      logicalId,
      warn: log.warn,
    });
    const changedConfigFields: string[] = handler === undefined ? [] : ['Handler'];
    for (const field of UPDATE_CONFIGURATION_FIELDS) {
      if (field === 'Handler') continue;
      if (field === 'CapacityProviderConfig' && capacityNeverApplied) continue;
      // A removed DurableConfig is handled by replacement; an absent block changes nothing.
      if (field === 'DurableConfig' && properties[field] == null) continue;
      if (JSON.stringify(properties[field]) !== JSON.stringify(previousProperties[field])) {
        changedConfigFields.push(field);
      }
    }
    const hasConfigChanges = changedConfigFields.length > 0;
    let wroteEnvironment = false;
    let sentEnvironment: unknown;

    if (hasConfigChanges) {
      const readbackPrevious = (field: string): { previous: unknown } | undefined =>
        context?.desiredFromAwsReadback === true
          ? { previous: previousProperties[field] }
          : undefined;
      const configParams: UpdateFunctionConfigurationCommandInput = {
        FunctionName: physicalId,
        Role: properties['Role'] as string | undefined,
        Handler: handler ?? (properties['Handler'] as string | undefined),
        Runtime: properties['Runtime'] as Runtime | undefined,
        Timeout: properties['Timeout'] as number | undefined,
        MemorySize: properties['MemorySize'] as number | undefined,
        Description: properties['Description'] as string | undefined,
        // `Environment: {}` must become `{Variables: {}}`, or the API keeps the old env vars.
        Environment: this.normalizeEnvironmentForUpdate(
          properties['Environment'] as { Variables?: Record<string, string> } | undefined
        ),
        Layers: properties['Layers'] as string[] | undefined,
        TracingConfig: properties['TracingConfig'] as TracingConfig | undefined,
        EphemeralStorage: properties['EphemeralStorage'] as EphemeralStorage | undefined,
        VpcConfig: this.buildVpcConfigForUpdate(
          properties['VpcConfig'],
          previousProperties['VpcConfig']
        ),
        DeadLetterConfig: properties['DeadLetterConfig'] as DeadLetterConfig | undefined,
        KMSKeyArn: properties['KmsKeyArn'] as string | undefined,
        FileSystemConfigs: properties['FileSystemConfigs'] as FileSystemConfig[] | undefined,
        // ImageConfig is replaced whole, so pass it through without sub-field normalization.
        ImageConfig: properties['ImageConfig'] as ImageConfig | undefined,
        SnapStart: properties['SnapStart'] as SnapStart | undefined,
        LoggingConfig: properties['LoggingConfig'] as LoggingConfig | undefined,
        // DurableConfig cannot be added or removed in place (routed to replacement); Lambda merges
        // it, so apply member resets.
        DurableConfig: withMemberResets(
          'DurableConfig',
          properties['DurableConfig'],
          readbackPrevious('DurableConfig')
        ) as DurableConfig | undefined,
        CapacityProviderConfig: capacityProviderConfigForUpdate(
          capacityNeverApplied ? undefined : desiredCapacity,
          readbackPrevious('CapacityProviderConfig')
        ),
        RuntimeConfig:
          (properties['RuntimeConfig'] as FunctionRuntimeConfig | undefined) ??
          restoredRuntimeConfig,
        AcceleratorConfig: properties['AcceleratorConfig'] as AcceleratorConfig | undefined,
      };

      for (const field of changedConfigFields) markUnsettled(field);
      await sendOnceActive(() =>
        this.lambdaClient.send(new UpdateFunctionConfigurationCommand(configParams))
      );
      log.debug(`Updated configuration for Lambda function ${log.value(physicalId)}`);
      // UpdateFunctionConfiguration is async: an immediate UpdateFunctionCode fails while it is in
      // progress.
      await this.waitForFunctionUpdated(logicalId, resourceType, physicalId, log);
      wroteEnvironment = configParams.Environment !== undefined;
      sentEnvironment = configParams.Environment;
    }

    // Detach code signing BEFORE the code update (it is validated against the attached config);
    // attach AFTER it.
    const newCodeSigningConfigArn = properties['CodeSigningConfigArn'] as string | undefined;
    const prevCodeSigningConfigArn = previousProperties['CodeSigningConfigArn'] as
      | string
      | undefined;
    const codeSigningChanged = newCodeSigningConfigArn !== prevCodeSigningConfigArn;
    if (codeSigningChanged && newCodeSigningConfigArn === undefined) {
      markUnsettled('CodeSigningConfigArn');
      await sendOnceActive(() =>
        this.lambdaClient.send(
          new DeleteFunctionCodeSigningConfigCommand({ FunctionName: physicalId })
        )
      );
      log.debug(
        `Detached CodeSigningConfigArn from Lambda function ${log.value(physicalId)} (template removed the property)`
      );
    }

    // Architectures goes via UpdateFunctionCode, so an arch-only change must update code too;
    // absent means x86_64.
    const newCode = properties['Code'] as Record<string, unknown> | undefined;
    const { needed: codeUpdateNeeded, architecturesChanged } = planCodeUpdate(
      properties,
      previousProperties
    );

    if (newCode && codeUpdateNeeded && sendCodeUpdate) {
      const builtCode = this.buildCode(newCode, properties['Runtime'] as string | undefined);
      const codeParams: UpdateFunctionCodeCommandInput = {
        FunctionName: physicalId,
        S3Bucket: builtCode.S3Bucket,
        S3Key: builtCode.S3Key,
        S3ObjectVersion: builtCode.S3ObjectVersion,
        S3ObjectStorageMode: builtCode.S3ObjectStorageMode,
        SourceKMSKeyArn: builtCode.SourceKMSKeyArn,
        ZipFile: builtCode.ZipFile,
        ImageUri: builtCode.ImageUri,
        Architectures: architecturesChanged
          ? normalizeArchitectures(properties['Architectures'])
          : undefined,
      };

      markUnsettled('Code');
      if (architecturesChanged) markUnsettled('Architectures');
      await sendOnceActive(() => this.lambdaClient.send(new UpdateFunctionCodeCommand(codeParams)));
      log.debug(`Updated code for Lambda function ${log.value(physicalId)}`);
      await this.waitForFunctionUpdated(logicalId, resourceType, physicalId, log);
    }

    const newRecursiveLoop = properties['RecursiveLoop'] as RecursiveLoop | undefined;
    const prevRecursiveLoop = previousProperties['RecursiveLoop'] as RecursiveLoop | undefined;
    if (newRecursiveLoop !== undefined && newRecursiveLoop !== prevRecursiveLoop) {
      markUnsettled('RecursiveLoop');
      await sendOnceActive(() =>
        this.lambdaClient.send(
          new PutFunctionRecursionConfigCommand({
            FunctionName: physicalId,
            RecursiveLoop: newRecursiveLoop,
          })
        )
      );
      log.debug(
        `Updated RecursiveLoop for Lambda function ${log.value(physicalId)} to '${log.value(newRecursiveLoop)}'`
      );
    }

    const newReservedConcurrentExecutions = properties['ReservedConcurrentExecutions'] as
      | number
      | undefined;
    const prevReservedConcurrentExecutions = previousProperties['ReservedConcurrentExecutions'] as
      | number
      | undefined;
    if (newReservedConcurrentExecutions !== prevReservedConcurrentExecutions) {
      markUnsettled('ReservedConcurrentExecutions');
      if (newReservedConcurrentExecutions === undefined) {
        await sendOnceActive(() =>
          this.lambdaClient.send(new DeleteFunctionConcurrencyCommand({ FunctionName: physicalId }))
        );
        log.debug(
          `Cleared ReservedConcurrentExecutions for Lambda function ${log.value(physicalId)} (template removed the property)`
        );
      } else {
        await sendOnceActive(() =>
          this.lambdaClient.send(
            new PutFunctionConcurrencyCommand({
              FunctionName: physicalId,
              ReservedConcurrentExecutions: newReservedConcurrentExecutions,
            })
          )
        );
        log.debug(
          `Updated ReservedConcurrentExecutions for Lambda function ${log.value(physicalId)} to ${log.value(newReservedConcurrentExecutions)}`
        );
      }
    }

    if (codeSigningChanged && newCodeSigningConfigArn !== undefined) {
      markUnsettled('CodeSigningConfigArn');
      await sendOnceActive(() =>
        this.lambdaClient.send(
          new PutFunctionCodeSigningConfigCommand({
            FunctionName: physicalId,
            CodeSigningConfigArn: newCodeSigningConfigArn,
          })
        )
      );
      log.debug(
        `Updated CodeSigningConfigArn for Lambda function ${log.value(physicalId)} to ${log.value(newCodeSigningConfigArn)}`
      );
    }

    // No delete API: removal re-sends `UpdateRuntimeOn: 'Auto'`.
    const newRuntimeManagementConfig = properties['RuntimeManagementConfig'] as
      | Record<string, unknown>
      | undefined;
    const prevRuntimeManagementConfig = previousProperties['RuntimeManagementConfig'] as
      | Record<string, unknown>
      | undefined;
    const runtimeManagementChanged =
      newRuntimeManagementConfig?.['UpdateRuntimeOn'] !==
        prevRuntimeManagementConfig?.['UpdateRuntimeOn'] ||
      newRuntimeManagementConfig?.['RuntimeVersionArn'] !==
        prevRuntimeManagementConfig?.['RuntimeVersionArn'];
    if (runtimeManagementChanged) {
      markUnsettled('RuntimeManagementConfig');
      await sendOnceActive(() =>
        this.putRuntimeManagementConfig(
          physicalId,
          newRuntimeManagementConfig ?? { UpdateRuntimeOn: 'Auto' }
        )
      );
      log.debug(
        `Updated RuntimeManagementConfig for Lambda function ${log.value(physicalId)} to ${JSON.stringify(
          maskDeep(newRuntimeManagementConfig ?? { UpdateRuntimeOn: 'Auto' }, operationMask)
        )}`
      );
    }

    // Publish last so it captures every change above.
    if (liveManaged && desiredCapacity !== undefined) {
      const target = { logicalId, resourceType, functionName: physicalId };
      const newScaling = properties['FunctionScalingConfig'] as FunctionScalingConfig | undefined;
      const prevScaling = previousProperties['FunctionScalingConfig'] as
        | FunctionScalingConfig
        | undefined;
      const applyScaling =
        newScaling?.MinExecutionEnvironments !== prevScaling?.MinExecutionEnvironments ||
        newScaling?.MaxExecutionEnvironments !== prevScaling?.MaxExecutionEnvironments ||
        context?.unsettledProperties?.has('FunctionScalingConfig') === true;
      if (properties['PublishToLatestPublished'] !== false) {
        await this.waitForLatestPublishedSettled(target, log, 'before');
        await this.lambdaClient.send(
          new PublishVersionCommand({
            FunctionName: physicalId,
            Description: properties['Description'] as string | undefined,
            PublishTo: 'LATEST_PUBLISHED',
          })
        );
        // A `Failed` version refuses the scaling call below.
        await this.waitForLatestPublishedSettled(target, log, 'after');
        log.debug(`Published ${LATEST_PUBLISHED} of ${log.value(physicalId)}`);
      }
      if (applyScaling) {
        markUnsettled('FunctionScalingConfig');
        await this.putFunctionScalingConfig(target, log, newScaling);
        log.debug(`Updated FunctionScalingConfig of ${log.value(physicalId)}`);
      }
    }

    const getResponse = await this.lambdaClient.send(
      new GetFunctionCommand({ FunctionName: physicalId })
    );
    const functionArn = getResponse.Configuration?.FunctionArn;

    await this.applyTagDiff(
      functionArn,
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      log,
      {
        forceUpsert: context?.unsettledProperties?.has('Tags') === true,
        beforeWrite: () => markUnsettled('Tags'),
        send: sendOnceActive,
      }
    );

    const result: ResourceUpdateResult = {
      physicalId,
      wasReplaced: false,
      ...(wroteEnvironment && { wroteWholeValuesAt: [['Environment']] }),
      attributes: functionAttributes(getResponse.Configuration),
    };
    // The environment as normalized for the send is what a held credential is checked against.
    return wroteEnvironment ? attachSentValues(result, { Environment: sentEnvironment }) : result;
  } catch (error) {
    if (error instanceof ProvisioningError) {
      throw error;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Lambda function ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause ?? new Error(safeStringify(error))
        )
    );
  }
}

export async function applyTagDiff(
  this: LambdaFunctionProvider,
  functionArn: string | undefined,
  functionName: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  log: MaskedLogSinks,
  unsettled: {
    forceUpsert: boolean;
    beforeWrite: () => void;
    send?: <T>(call: () => Promise<T>) => Promise<T>;
  } = {
    forceUpsert: false,
    beforeWrite: () => undefined,
  }
): Promise<void> {
  if (!functionArn) return;
  const send = unsettled.send ?? (<T>(call: () => Promise<T>): Promise<T> => call());

  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    log.warn(tagWarning);
  }
  const tagsToAdd = Object.fromEntries(
    unsettled.forceUpsert ? planTagDiff(undefined, newTagsRaw).set : plan.set
  );
  const tagsToRemove = plan.remove;
  if (tagsToRemove.length > 0 || Object.keys(tagsToAdd).length > 0) unsettled.beforeWrite();

  if (tagsToRemove.length > 0) {
    await send(() =>
      this.lambdaClient.send(
        new UntagResourceCommand({ Resource: functionArn, TagKeys: tagsToRemove })
      )
    );
    log.debug(
      `Removed ${tagsToRemove.length} tag(s) from Lambda function ${log.value(functionName)}`
    );
  }
  if (Object.keys(tagsToAdd).length > 0) {
    await send(() =>
      this.lambdaClient.send(new TagResourceCommand({ Resource: functionArn, Tags: tagsToAdd }))
    );
    log.debug(
      `Added/updated ${Object.keys(tagsToAdd).length} tag(s) on Lambda function ${log.value(functionName)}`
    );
  }
}

export async function waitForFunctionUpdated(
  this: LambdaFunctionProvider,
  logicalId: string,
  resourceType: string,
  functionName: string,
  log: MaskedLogSinks
): Promise<void> {
  try {
    await waitUntilFunctionUpdatedV2(
      {
        client: this.lambdaClient,
        maxWaitTime: sdkWaiterSeconds(
          'AWS::Lambda::Function',
          this.functionUpdateMaxWaitSeconds * 1000,
          1
        ),
        minDelay: 1,
        maxDelay: 5,
      },
      { FunctionName: functionName }
    );
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Lambda function ${logicalId} update did not complete: ${text}`,
          resourceType,
          logicalId,
          functionName,
          cause ?? new Error(safeStringify(error))
        )
    );
  }
}

const LAMBDA_PENDING_REFUSAL = /currently in the following state: '?Pending\b/;

export function isLambdaPendingRefusal(error: unknown): boolean {
  return LAMBDA_PENDING_REFUSAL.test(describeAwsFailure(error).detail);
}

export async function waitForFunctionActive(
  this: LambdaFunctionProvider,
  logicalId: string,
  resourceType: string,
  functionName: string,
  log: MaskedLogSinks,
  maxWaitSeconds: number
): Promise<void> {
  try {
    await waitUntilFunctionActiveV2(
      {
        client: this.lambdaClient,
        maxWaitTime: maxWaitSeconds,
        minDelay: 1,
        maxDelay: 5,
      },
      { FunctionName: functionName }
    );
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Lambda function ${logicalId} did not become Active: ${text}`,
          resourceType,
          logicalId,
          functionName,
          cause ?? new Error(safeStringify(error))
        )
    );
  }
}

/** Unlike waitForFunctionUpdated, a Failed update must not abort here: the delete still proceeds. */
export async function waitForLambdaUpdateCompleted(
  this: LambdaFunctionProvider,
  functionName: string
): Promise<void> {
  const start = Date.now();
  let delay = this.eniWaitInitialDelayMs;

  for (;;) {
    let status: string | undefined;
    try {
      const resp = await this.lambdaClient.send(
        new GetFunctionCommand({ FunctionName: functionName })
      );
      status = resp.Configuration?.LastUpdateStatus;
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        return;
      }
      this.logger.debug(
        `GetFunction failed while waiting for ${functionName} update: ${
          describeAwsFailure(error).detail
        }`
      );
    }

    if (status && status !== 'InProgress') {
      this.logger.debug(
        `Lambda ${functionName} update completed (LastUpdateStatus=${status}) after ${
          Date.now() - start
        }ms`
      );
      return;
    }

    // Not raised by --resource-timeout: the deadline would then fire before the delete.
    const eniWaitMs = this.eniWaitTimeoutMs;
    const elapsed = Date.now() - start;
    if (elapsed >= eniWaitMs) {
      this.logger.warn(
        `Timeout (${eniWaitMs}ms) waiting for Lambda ${functionName} update to complete; proceeding with delete`
      );
      return;
    }

    const remaining = eniWaitMs - elapsed;
    const sleepMs = Math.min(delay, remaining);
    await this.sleep(sleepMs);
    delay = Math.min(delay * 2, this.eniWaitMaxDelayMs);
  }
}
