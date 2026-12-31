import type { LambdaFunctionProvider } from '../lambda-function-provider.js';
import {
  describeAwsFailure,
  safeStringify,
  type AwsFailureText,
} from '../../../utils/aws-failure-text.js';
import {
  CreateFunctionCommand,
  DeleteFunctionCommand,
  PutFunctionConcurrencyCommand,
  PutFunctionRecursionConfigCommand,
  PutRuntimeManagementConfigCommand,
  PutFunctionScalingConfigCommand,
  GetFunctionConfigurationCommand,
  type CapacityProviderConfig,
  type FunctionScalingConfig,
  waitUntilFunctionActiveV2,
  type CreateFunctionCommandInput,
  type Runtime,
  type Architecture,
  type TracingConfig,
  type EphemeralStorage,
  type DeadLetterConfig,
  type FileSystemConfig,
  type ImageConfig,
  type SnapStart,
  type LoggingConfig,
  type RecursiveLoop,
  type DurableConfig,
  type TenancyConfig,
  type UpdateRuntimeOn,
  type FunctionRuntimeConfig,
  type AcceleratorConfig,
} from '@aws-sdk/client-lambda';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markRedactedCause } from '../../../deployment/retryable-errors.js';
import {
  continueAfterDeadline,
  deadlineSleep,
  deadlineWaiterConfig,
  enclosingDeadlineRemainingMs,
} from '../../../deployment/resource-deadline.js';
import { generatedNameFor } from '../../resource-name.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { notePendingLambdaFunction } from '../../lambda-pending-functions.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { functionAttributes } from './attributes.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import {
  functionIdentityToken,
  lambdaOperationSinks,
  withholdWaiterPayload,
  LAMBDA_CLEANUP_DELETE_MAX_ATTEMPTS,
  LATEST_PUBLISHED,
  refuseManagedInstancesPropertiesWithoutCapacityProvider,
  refuseImageFunctionUnsupported,
} from './shared.js';
import { sdkWaitCapMs, sdkWaiterSeconds } from '../../resource-timeout-registry.js';
import { waitReads } from '../../status-read-again.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs this BEFORE deleting the old
 * function.
 */
export function createPreflight(
  this: LambdaFunctionProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): {
  functionName: string;
  log: MaskedLogSinks;
  desiredTags: ReturnType<typeof refuseMalformedDesiredTags>;
  code: Record<string, unknown>;
  role: string;
} {
  const functionName =
    (properties['FunctionName'] as string | undefined) ||
    generatedNameFor('AWS::Lambda::Function', logicalId);
  const log = lambdaOperationSinks(
    this.logger,
    context?.maskSecrets,
    [[properties['FunctionName'], functionName]],
    properties
  );

  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const code = properties['Code'] as Record<string, unknown> | undefined;
  const role = properties['Role'] as string | undefined;

  if (!code) {
    throw new ProvisioningError(
      `Code is required for Lambda function ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  if (!role) {
    throw new ProvisioningError(
      `Role is required for Lambda function ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  refuseImageFunctionUnsupported(logicalId, resourceType, properties);
  refuseManagedInstancesPropertiesWithoutCapacityProvider(
    logicalId,
    resourceType,
    properties,
    { replayingState: context?.replayingState },
    log.warn
  );
  return { functionName, log, desiredTags, code, role };
}

export async function create(
  this: LambdaFunctionProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const { functionName, log, desiredTags, code, role } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  log.debug(`Creating Lambda function ${logicalId}`);

  // Set once CreateFunction returns: later failures must not classify as this function's name
  // collision.
  let functionCreated = false;
  let createdFunctionName: string | undefined;
  let createdFunctionIdentity: string | undefined;
  const postCreateCleanup = { deleted: false };
  try {
    const tags: Record<string, string> | undefined = properties['Tags']
      ? Object.fromEntries(desiredTags.map((tag) => [tag.Key, tag.Value]))
      : undefined;

    const capacityProviderConfig = properties['CapacityProviderConfig'] as
      | CapacityProviderConfig
      | undefined;
    const createParams: CreateFunctionCommandInput = {
      FunctionName: functionName,
      Role: role,
      Code: this.buildCode(code, properties['Runtime'] as string | undefined),
      Handler: properties['Handler'] as string | undefined,
      Runtime: properties['Runtime'] as Runtime | undefined,
      Timeout: properties['Timeout'] as number | undefined,
      MemorySize: properties['MemorySize'] as number | undefined,
      Description: properties['Description'] as string | undefined,
      Environment: properties['Environment'] as { Variables?: Record<string, string> } | undefined,
      Layers: properties['Layers'] as string[] | undefined,
      Architectures: properties['Architectures'] as Architecture[] | undefined,
      PackageType: properties['PackageType'] as 'Zip' | 'Image' | undefined,
      TracingConfig: properties['TracingConfig'] as TracingConfig | undefined,
      EphemeralStorage: properties['EphemeralStorage'] as EphemeralStorage | undefined,
      VpcConfig: this.buildVpcConfig(properties['VpcConfig']),
      DeadLetterConfig: properties['DeadLetterConfig'] as DeadLetterConfig | undefined,
      KMSKeyArn: properties['KmsKeyArn'] as string | undefined,
      FileSystemConfigs: properties['FileSystemConfigs'] as FileSystemConfig[] | undefined,
      ImageConfig: properties['ImageConfig'] as ImageConfig | undefined,
      SnapStart: properties['SnapStart'] as SnapStart | undefined,
      LoggingConfig: properties['LoggingConfig'] as LoggingConfig | undefined,
      DurableConfig: properties['DurableConfig'] as DurableConfig | undefined,
      TenancyConfig: properties['TenancyConfig'] as TenancyConfig | undefined,
      CodeSigningConfigArn: properties['CodeSigningConfigArn'] as string | undefined,
      RuntimeConfig: properties['RuntimeConfig'] as FunctionRuntimeConfig | undefined,
      AcceleratorConfig: properties['AcceleratorConfig'] as AcceleratorConfig | undefined,
      Tags: tags,
      ...(capacityProviderConfig !== undefined && {
        CapacityProviderConfig: capacityProviderConfig,
        // Managed Instances runs only from a published version: always publish (`PublishTo` alone
        // publishes nothing).
        Publish: true,
        PublishTo: 'LATEST_PUBLISHED' as const,
      }),
    };

    const createClient = await this.createClient.get();
    const response = await createClient.send(new CreateFunctionCommand(createParams));
    functionCreated = true;
    createdFunctionName = response.FunctionName || functionName;
    createdFunctionIdentity = functionIdentityToken(response.FunctionArn, response.LastModified);
    reportCreatedResource(logicalId, resourceType, createdFunctionName, createdFunctionIdentity);

    // Wait in every mode: PutFunctionScalingConfig is refused until the published version settles.
    // LastModified may move, so drop the token.
    if (capacityProviderConfig !== undefined) {
      createdFunctionIdentity = undefined;
      reportCreatedResource(logicalId, resourceType, createdFunctionName);
      const target = { logicalId, resourceType, functionName };
      await this.applyPostCreateConfig(
        () => this.waitForLatestPublishedSettled(target, log, 'after'),
        {
          apiName: 'GetFunctionConfiguration',
          propertyName: 'CapacityProviderConfig',
          logicalId,
          resourceType,
          functionName,
          log,
          cleanup: postCreateCleanup,
          awaitGone: capacityProviderConfig !== undefined,
        }
      );
      const functionScalingConfig = properties['FunctionScalingConfig'] as
        | FunctionScalingConfig
        | undefined;
      if (functionScalingConfig !== undefined) {
        await this.applyPostCreateConfig(
          () => this.putFunctionScalingConfig(target, log, functionScalingConfig),
          {
            apiName: 'PutFunctionScalingConfig',
            propertyName: 'FunctionScalingConfig',
            logicalId,
            resourceType,
            functionName,
            log,
            cleanup: postCreateCleanup,
            awaitGone: capacityProviderConfig !== undefined,
          }
        );
      }
    }

    const recursiveLoop = properties['RecursiveLoop'] as RecursiveLoop | undefined;
    if (recursiveLoop !== undefined) {
      await this.applyPostCreateConfig(
        () =>
          this.lambdaClient.send(
            new PutFunctionRecursionConfigCommand({
              FunctionName: functionName,
              RecursiveLoop: recursiveLoop,
            })
          ),
        {
          apiName: 'PutFunctionRecursionConfig',
          propertyName: 'RecursiveLoop',
          logicalId,
          resourceType,
          functionName,
          log,
          cleanup: postCreateCleanup,
          awaitGone: capacityProviderConfig !== undefined,
        }
      );
    }

    // `0` throttles the function to zero, so test `!== undefined`.
    const reservedConcurrentExecutions = properties['ReservedConcurrentExecutions'] as
      | number
      | undefined;
    if (reservedConcurrentExecutions !== undefined) {
      await this.applyPostCreateConfig(
        () =>
          this.lambdaClient.send(
            new PutFunctionConcurrencyCommand({
              FunctionName: functionName,
              ReservedConcurrentExecutions: reservedConcurrentExecutions,
            })
          ),
        {
          apiName: 'PutFunctionConcurrency',
          propertyName: 'ReservedConcurrentExecutions',
          logicalId,
          resourceType,
          functionName,
          log,
          cleanup: postCreateCleanup,
          awaitGone: capacityProviderConfig !== undefined,
        }
      );
    }

    const runtimeManagementConfig = properties['RuntimeManagementConfig'] as
      | Record<string, unknown>
      | undefined;
    if (runtimeManagementConfig !== undefined) {
      await this.applyPostCreateConfig(
        async () => {
          // PutRuntimeManagementConfig rejects a Pending function. Skip Managed Instances: this
          // waiter never succeeds on it.
          if (capacityProviderConfig === undefined) {
            await waitUntilFunctionActiveV2(
              deadlineWaiterConfig({
                client: this.lambdaClient,
                maxWaitTime: sdkWaiterSeconds(
                  'AWS::Lambda::Function',
                  this.functionUpdateMaxWaitSeconds * 1000,
                  1
                ),
                minDelay: 1,
                maxDelay: 5,
              }),
              { FunctionName: functionName }
            );
          }
          // Re-report by name BEFORE the call: a deadline can drop its outcome after it has moved
          // LastModified.
          reportCreatedResource(logicalId, resourceType, createdFunctionName!);
          await this.putRuntimeManagementConfig(functionName, runtimeManagementConfig);
          createdFunctionIdentity = undefined;
        },
        {
          apiName: 'PutRuntimeManagementConfig',
          propertyName: 'RuntimeManagementConfig',
          logicalId,
          resourceType,
          functionName,
          log,
          cleanup: postCreateCleanup,
          awaitGone: capacityProviderConfig !== undefined,
        }
      );
    }

    // Do not wait for State=Active here (slows deploys badly): consumers that reject a Pending
    // function wait themselves, some via this note.
    if (response.State === 'Pending') {
      notePendingLambdaFunction(
        this.lambdaClient,
        logicalId,
        createdFunctionName,
        response.FunctionArn
      );
    }
    log.debug(`Successfully created Lambda function ${logicalId}: ${log.value(functionName)}`);

    return {
      physicalId: response.FunctionName || functionName,
      attributes: functionAttributes(response),
    };
  } catch (error) {
    if (functionCreated) markAuxiliaryFailure(error, logicalId);
    // The cause stays unmasked so the retry classifiers can read the chain.
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create Lambda function ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          functionName,
          cause ?? new Error(safeStringify(error))
        )
    );
    if (createdFunctionName !== undefined && !postCreateCleanup.deleted) {
      markCreatedBeforeFailure(
        thrown,
        logicalId,
        resourceType,
        createdFunctionName,
        createdFunctionIdentity
      );
    } else if (createdFunctionName !== undefined) {
      retractCreatedResource(logicalId, resourceType, createdFunctionName);
    }
    throw thrown;
  }
}

export async function applyPostCreateConfig(
  this: LambdaFunctionProvider,
  send: () => Promise<unknown>,
  ctx: {
    apiName: string;
    propertyName: string;
    logicalId: string;
    resourceType: string;
    functionName: string;
    log: MaskedLogSinks;
    cleanup: { deleted: boolean };
    awaitGone: boolean;
  }
): Promise<void> {
  const { log } = ctx;
  try {
    await send();
  } catch (error) {
    // AWS error text can name the caller's role ARN: warn and throw with its class only; the full
    // text goes to debug.
    const failure = describeAwsFailure(error);
    const rawMessage = failure.detail;
    const withheld = failure.redacted
      ? undefined
      : withholdWaiterPayload(error, log.mask, (line) => this.logger.debug(line));
    const message = failure.redacted
      ? log.mask(failure.summary)
      : (withheld?.masked ?? log.mask(rawMessage));
    const warnHead = `${ctx.apiName} failed for ${ctx.logicalId}: `;
    if (failure.redacted) this.logger.debug(log.mask(`${warnHead}${rawMessage}`));
    this.logger.warn(
      log.mask(
        `${warnHead}${failure.redacted ? failure.summary : (withheld?.masked ?? rawMessage)} — deleting partially-created function to maintain atomicity`
      )
    );
    // Retry the delete: a still-Pending function answers ResourceConflictException and would be
    // orphaned.
    let cleanupFailure: AwsFailureText | undefined;
    // No deadline check: this cleanup must run past --resource-timeout, or the function is
    // orphaned.
    for (let attempt = 0; attempt < LAMBDA_CLEANUP_DELETE_MAX_ATTEMPTS; attempt++) {
      try {
        await continueAfterDeadline(() =>
          this.lambdaClient.send(new DeleteFunctionCommand({ FunctionName: ctx.functionName }))
        );
        cleanupFailure = undefined;
        break;
      } catch (deleteError) {
        // Use `.detail`, never `.summary`: the classifier below matches AWS's own wording.
        cleanupFailure = describeAwsFailure(deleteError);
        const deleteMessage = cleanupFailure.detail;
        if (!/currently in the following state|ResourceConflict/i.test(deleteMessage)) break;
        if (attempt < LAMBDA_CLEANUP_DELETE_MAX_ATTEMPTS - 1) {
          await continueAfterDeadline(() =>
            deadlineSleep(this.cleanupDeleteRetryDelayMs * (attempt + 1))
          );
        }
      }
    }
    if (cleanupFailure === undefined) {
      ctx.cleanup.deleted = true;
      if (ctx.awaitGone) {
        await this.waitForFunctionGone(ctx, log).catch((goneError: unknown) => {
          log.warn(describeAwsFailure(goneError).summary);
        });
      }
    }
    if (cleanupFailure !== undefined) {
      const cleanupHead = `Cleanup DeleteFunction failed for ${ctx.logicalId} after ${ctx.apiName} failure — function may be orphaned: `;
      if (cleanupFailure.redacted) {
        this.logger.debug(log.mask(`${cleanupHead}${cleanupFailure.detail}`));
      }
      this.logger.error(
        log.mask(
          `${cleanupHead}${cleanupFailure.redacted ? cleanupFailure.summary : cleanupFailure.detail}`
        )
      );
    }
    const cause = error instanceof Error ? error : undefined;
    const refusal = new ProvisioningError(
      `Failed to set ${ctx.propertyName} on Lambda function ${ctx.logicalId} (function was deleted to maintain atomicity): ${message}`,
      ctx.resourceType,
      ctx.logicalId,
      ctx.functionName,
      cause ?? new Error(rawMessage)
    );
    // If masking or withholding cut the retry wording, mark the cause so the classifiers read the
    // chain.
    throw failure.redacted || message !== rawMessage ? markRedactedCause(refusal) : refusal;
  }
}

export async function putRuntimeManagementConfig(
  this: LambdaFunctionProvider,
  functionName: string,
  config: Record<string, unknown>
): Promise<void> {
  await this.lambdaClient.send(
    new PutRuntimeManagementConfigCommand({
      FunctionName: functionName,
      UpdateRuntimeOn: config['UpdateRuntimeOn'] as UpdateRuntimeOn,
      RuntimeVersionArn: config['RuntimeVersionArn'] as string | undefined,
    })
  );
}

/**
 * Not waitUntilFunctionActiveV2: a Managed Instances $LATEST stays ActiveNonInvocable. `Failed`
 * only fails the wait after cdkd's own call.
 */
export async function waitForLatestPublishedSettled(
  this: LambdaFunctionProvider,
  target: { logicalId: string; resourceType: string; functionName: string },
  log: MaskedLogSinks,
  phase: 'before' | 'after'
): Promise<void> {
  const { logicalId, resourceType, functionName } = target;
  const budgetMs = Math.min(
    sdkWaitCapMs('AWS::Lambda::Function', this.functionUpdateMaxWaitSeconds * 1000),
    enclosingDeadlineRemainingMs() - this.latestPublishedDeadlineMarginMs
  );
  const deadline = Date.now() + budgetMs;
  const reads = waitReads(log, `Lambda function ${logicalId}`, 'ends-on-interrupt');
  for (;;) {
    const cfg = await reads.next(() =>
      this.lambdaClient.send(
        new GetFunctionConfigurationCommand({
          FunctionName: functionName,
          Qualifier: LATEST_PUBLISHED,
        })
      )
    );
    if (cfg && phase === 'after' && (cfg.State === 'Failed' || cfg.LastUpdateStatus === 'Failed')) {
      throw this.wrapStatusReasonError(target, log, cfg);
    }
    const inProgress =
      cfg === undefined ||
      cfg.State === 'Pending' ||
      cfg.State === 'Deactivating' ||
      cfg.LastUpdateStatus === 'InProgress';
    if (!inProgress) return;
    if (Date.now() >= deadline) {
      throw new ProvisioningError(
        `Lambda function ${logicalId}: ${LATEST_PUBLISHED} did not settle within ` +
          `${Math.max(0, Math.round(budgetMs / 1000))}s (State ${cfg?.State}, ` +
          `LastUpdateStatus ${cfg?.LastUpdateStatus})${reads.note()}`,
        resourceType,
        logicalId,
        functionName
      );
    }
    await deadlineSleep(this.latestPublishedPollMs);
  }
}

export async function putFunctionScalingConfig(
  this: LambdaFunctionProvider,
  target: { logicalId: string; resourceType: string; functionName: string },
  log: MaskedLogSinks,
  config: FunctionScalingConfig | undefined
): Promise<void> {
  await this.waitForLatestPublishedSettled(target, log, 'before');
  await this.lambdaClient.send(
    new PutFunctionScalingConfigCommand({
      FunctionName: target.functionName,
      Qualifier: LATEST_PUBLISHED,
      FunctionScalingConfig: config ?? {},
    })
  );
  await this.waitForLatestPublishedSettled(target, log, 'after');
}
