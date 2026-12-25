import type { LambdaFunctionProvider } from '../lambda-function-provider.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  UpdateFunctionConfigurationCommand,
  DeleteFunctionCommand,
  GetFunctionCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-lambda';
import {
  DescribeNetworkInterfacesCommand,
  DeleteNetworkInterfaceCommand,
} from '@aws-sdk/client-ec2';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { isRefusedByName, markDeleteAccepted, markDeleteStarted } from '../../delete-started.js';
import { markNotGone } from '../../not-gone.js';
import {
  deadlineSleep,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../../deployment/resource-deadline.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import {
  lambdaLogGroupName,
  wasInvoked,
  noteLambdaFunctionDeleted,
} from '../../lambda-late-log-delivery.js';
import { getAccountInfo } from '../../../deployment/intrinsic-function-resolver.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { readsStatusAgain } from '../../status-read-again.js';
import { sendDeleteOrJoin } from '../../final-snapshot/in-flight-delete.js';

export async function deleteImpl(
  this: LambdaFunctionProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting Lambda function ${logicalId}: ${physicalId}`);

  const hasVpcConfig = this.hasVpcConfig(properties?.['VpcConfig']);
  // Set only once the VPC detach may have landed: a refused DeleteFunction must not be read as a
  // whole survivor.
  let stripped = false;

  // DeleteFunction does not release hyperplane ENIs promptly: detach VPC (empty subnets/SGs) first
  // so Subnet/SG deletes can proceed. Lambda refuses the detach while an EFS mount remains, so the
  // same call clears FileSystemConfigs.
  if (hasVpcConfig) {
    try {
      stripped = true;
      await this.lambdaClient.send(
        new UpdateFunctionConfigurationCommand({
          FunctionName: physicalId,
          VpcConfig: { SubnetIds: [], SecurityGroupIds: [] },
          FileSystemConfigs: [],
        })
      );
      this.logger.debug(`Detached VPC config from Lambda ${physicalId} before deletion`);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.lambdaClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logFunctionGone(logicalId, physicalId, context);
        return;
      }
      if (isRefusedByName(error)) stripped = false;
      this.logger.warn(
        `Pre-delete VPC detach failed for ${physicalId}: ${
          describeAwsFailure(error).detail
        } — continuing with delete`
      );
    }

    // Wait for the detach: DeleteFunction while LastUpdateStatus is InProgress aborts it and
    // leaves ENIs attached.
    await this.waitForLambdaUpdateCompleted(physicalId);
  }

  let joined = false;
  try {
    const outcome = await sendDeleteOrJoin(
      () => this.lambdaClient.send(new DeleteFunctionCommand({ FunctionName: physicalId })),
      {
        faults: 'any',
        isNotFound: (error) => error instanceof ResourceNotFoundException,
        deletingStatuses: ['Deleting'],
        readStatus: async () =>
          (await this.lambdaClient.send(new GetFunctionCommand({ FunctionName: physicalId })))
            .Configuration?.State ?? 'unknown',
        assertRegion: async () =>
          assertRegionMatch(
            await this.lambdaClient.config.region(),
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          ),
        sleep: deadlineSleep,
        logger: this.logger,
        what: `Lambda function ${logicalId}`,
      }
    );
    joined = outcome === 'joined';
    this.logger.debug(`Successfully deleted Lambda function ${logicalId}`);
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      const clientRegion = await this.lambdaClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logFunctionGone(logicalId, physicalId, context);
      await carryLateLogWindow(this, physicalId, properties);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const wrapped = this.wrapMaskedError(
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Lambda function ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed not-found above means gone: delete classifiers read `NotFoundException` in a
    // wrapped message as already deleted.
    const failure =
      error instanceof Error && error.name.includes('NotFound') ? markNotGone(wrapped) : wrapped;
    throw stripped ? markDeleteStarted(failure) : failure;
  }

  await carryLateLogWindow(this, physicalId, properties);

  if (hasVpcConfig) {
    await this.cleanupLambdaEnis(
      physicalId,
      Date.now() + enclosingDeadlineRemainingMs() - this.eniDeadlineMarginMs
    );
  }

  if (joined || properties?.['CapacityProviderConfig'] !== undefined) {
    await this.waitForFunctionGone(
      { logicalId, resourceType, functionName: physicalId },
      createMaskedLogSinks(this.logger, context?.maskSecrets)
    );
  }
}

async function carryLateLogWindow(
  provider: LambdaFunctionProvider,
  functionName: string,
  properties: Record<string, unknown> | undefined
): Promise<void> {
  try {
    const region = await provider.lambdaClient.config.region();
    if (!wasInvoked(region, functionName)) return;
    const { accountId } = await getAccountInfo(region);
    const environment = properties?.['Environment'];
    const variables =
      environment !== null && typeof environment === 'object' && !Array.isArray(environment)
        ? (environment as Record<string, unknown>)['Variables']
        : undefined;
    noteLambdaFunctionDeleted(
      accountId,
      region,
      functionName,
      lambdaLogGroupName(functionName, properties),
      variables !== null && typeof variables === 'object' && !Array.isArray(variables)
        ? (variables as Record<string, unknown>)
        : undefined
    );
  } catch {
    // no window
  }
}

/**
 * Managed Instances functions stay `Deleting` after DeleteFunction. Expiry must markDeleteAccepted,
 * never report it gone.
 */
export async function waitForFunctionGone(
  this: LambdaFunctionProvider,
  target: { logicalId: string; resourceType: string; functionName: string },
  log: MaskedLogSinks
): Promise<void> {
  const { logicalId, resourceType, functionName } = target;
  const deadline =
    Date.now() +
    Math.min(
      sdkWaitCapMs('AWS::Lambda::Function', this.functionUpdateMaxWaitSeconds * 1000),
      enclosingDeadlineRemainingMs() - this.latestPublishedDeadlineMarginMs
    );
  let unread: unknown;
  for (;;) {
    try {
      await this.lambdaClient.send(new GetFunctionCommand({ FunctionName: functionName }));
      unread = undefined;
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return;
      if (!readsStatusAgain(error, log, `Lambda function ${logicalId}`)) {
        const failure = describeAwsFailure(error);
        log.debug(log.mask(`Waiting for Lambda function ${logicalId} to go: ${failure.detail}`));
        log.warn(`Waiting for Lambda function ${logicalId} to go failed: ${failure.summary}`);
        return;
      }
      unread = error;
    }
    if (Date.now() >= deadline) {
      const stillDeleting = new ProvisioningError(
        unread === undefined
          ? `Lambda function ${logicalId} is still being deleted`
          : `Lambda function ${logicalId} was deleted, but its status could not be read to confirm it is gone`,
        resourceType,
        logicalId,
        functionName,
        unread instanceof Error ? unread : undefined
      );
      markDeleteAccepted(stillDeleting);
      throw stillDeleting;
    }
    await deadlineSleep(this.latestPublishedPollMs);
  }
}

/** `deadline` is where the ENI phase must END, ahead of the engine's per-resource deadline. */
export async function cleanupLambdaEnis(
  this: LambdaFunctionProvider,
  functionName: string,
  deadline: number
): Promise<void> {
  this.logger.debug(`Cleaning up Lambda VPC ENIs for function ${functionName}`);

  // DescribeNetworkInterfaces can transiently return empty right after the VPC detach, so sleep
  // first.
  await this.sleep(this.eniInitialSleepMs);

  let enis: { id: string; status: string }[] = [];
  try {
    enis = await this.listLambdaEnis(functionName);
  } catch (error) {
    this.logger.warn(
      `DescribeNetworkInterfaces failed for ${functionName}: ${
        describeAwsFailure(error).detail
      } — downstream Subnet/SG deletion will fall back to its own ENI cleanup`
    );
    return;
  }

  if (enis.length === 0) {
    this.logger.debug(`No Lambda ENIs found for ${functionName} after initial sleep`);
    return;
  }

  await Promise.all(enis.map((eni) => this.deleteEniWithRetry(eni.id, functionName, deadline)));
}

export async function deleteEniWithRetry(
  this: LambdaFunctionProvider,
  eniId: string,
  functionName: string,
  deadline: number
): Promise<void> {
  const start = Date.now();
  const giveUpAt = Math.min(
    start + sdkWaitCapMs('AWS::Lambda::Function', this.eniDeleteRetryBudgetMs),
    deadline
  );
  for (;;) {
    throwIfDeadlineExpired();
    try {
      await this.ec2Client.send(new DeleteNetworkInterfaceCommand({ NetworkInterfaceId: eniId }));
      this.logger.debug(`Deleted Lambda ENI ${eniId} for ${functionName}`);
      return;
    } catch (error) {
      const msg = describeAwsFailure(error).detail;
      if (msg.includes('InvalidNetworkInterfaceID.NotFound') || msg.includes('does not exist')) {
        return;
      }
      const now = Date.now();
      if (now >= giveUpAt) {
        this.logger.warn(
          `Gave up deleting ENI ${eniId} for ${functionName} after ${now - start}ms: ${msg} — ` +
            `downstream Subnet/SG deletion will retry`
        );
        return;
      }
      await deadlineRetrySleep(
        Math.min(this.eniDeleteRetryIntervalMs, giveUpAt - now),
        error,
        (ms) => this.sleep(ms)
      );
    }
  }
}

/**
 * Filter on description, not requester-id: hyperplane ENI RequesterId (`AROA...:<account>`) has no
 * "awslambda" substring.
 */
export async function listLambdaEnis(
  this: LambdaFunctionProvider,
  functionName: string
): Promise<{ id: string; status: string }[]> {
  const enis: { id: string; status: string }[] = [];
  const descriptionPrefix = 'AWS Lambda VPC ENI-';
  let nextToken: string | undefined;
  do {
    const resp = await this.ec2Client.send(
      new DescribeNetworkInterfacesCommand({
        Filters: [{ Name: 'description', Values: [`${descriptionPrefix}*`] }],
        NextToken: nextToken,
      })
    );

    for (const ni of resp.NetworkInterfaces ?? []) {
      const desc = ni.Description ?? '';
      if (!ni.NetworkInterfaceId || !desc.startsWith(descriptionPrefix)) {
        continue;
      }
      // The ENI description usually omits the name's 8-char suffix; the match is hyphen-bounded so
      // `fn` never matches `myfn`.
      const token = desc.slice(descriptionPrefix.length);
      if (functionName === token || functionName.startsWith(`${token}-`)) {
        enis.push({ id: ni.NetworkInterfaceId, status: ni.Status ?? 'unknown' });
      }
    }
    nextToken = resp.NextToken;
  } while (nextToken);
  return enis;
}

export function logFunctionGone(
  this: LambdaFunctionProvider,
  logicalId: string,
  physicalId: string,
  context: DeleteContext | undefined
): void {
  if (context?.failedCreateOrphan === true) {
    this.logger.info(
      safeMsg`  Lambda function ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
    );
  } else {
    this.logger.debug(`Lambda function ${physicalId} does not exist, skipping deletion`);
  }
}
