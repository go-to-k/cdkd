import type { ECSProvider } from '../ecs-provider.js';
import { DeleteServiceCommand, DescribeServicesCommand, type Service } from '@aws-sdk/client-ecs';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { isAmbiguousOutcomeError } from '../../../deployment/retryable-errors.js';
import { isPlainImportValue, VALUE_NOT_SHOWN } from '../../import-helpers.js';
import { logicalIdShown } from '../../composite-id.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { CREATION_DATE_SKEW_MARGIN_MS, isInsideWindow } from '../ambiguous-create.js';
import { orphanCommandRegionArg } from '../orphan-report.js';
import type { NameHeldBefore } from '../create-ownership.js';

/** A 2xx whose body the SDK cannot parse: the call succeeded and only its answer is lost. */
export function answeredSuccess(error: unknown): boolean {
  const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null | undefined)
    ?.$metadata?.httpStatusCode;
  return typeof status === 'number' && status >= 200 && status < 300;
}

export function createServiceOutcomeUnknown(error: unknown): boolean {
  return answeredSuccess(error) || isAmbiguousOutcomeError(error);
}

export interface AmbiguousCreateServiceAttempt {
  readonly logicalId: string;
  readonly cluster: string | undefined;
  readonly serviceName: string;
  readonly createError: unknown;
  readonly attemptStartMs: number;
  readonly heldBefore: NameHeldBefore;
  readonly heldBeforeMeasured: boolean;
  /** An earlier attempt's service, which this deploy deleted, may still hold the name. */
  readonly ownDraining: boolean;
}

/**
 * Mark, not delete, as an engine retry gets it back; only if the name was measured free. Delete by
 * name only after a 2xx whose ARN lookup fails.
 */
export async function settleAmbiguousCreateService(
  this: ECSProvider,
  attempt: AmbiguousCreateServiceAttempt,
  log: MaskedLogSinks
): Promise<string | undefined> {
  try {
    return await settle.call(this, attempt, log);
  } catch (error) {
    log.debug(
      `Looking for ECS service ${attempt.logicalId} after its ambiguous CreateService failure failed: ${describeAwsFailure(error).detail}`
    );
    return undefined;
  }
}

async function settle(
  this: ECSProvider,
  attempt: AmbiguousCreateServiceAttempt,
  log: MaskedLogSinks
): Promise<string | undefined> {
  const { logicalId, cluster, serviceName, createError } = attempt;
  if (!createServiceOutcomeUnknown(createError)) return undefined;
  if (attempt.heldBefore === 'held') {
    log.debug(
      `CreateService for ECS service ${logicalId} failed without a definite answer, but a service already held the name before it: not this create's`
    );
    return undefined;
  }
  const window = {
    floorMs: attempt.attemptStartMs - CREATION_DATE_SKEW_MARGIN_MS,
    ceilingMs: Date.now() + CREATION_DATE_SKEW_MARGIN_MS,
  };
  const measuredFree = attempt.heldBeforeMeasured && attempt.heldBefore === 'free';
  const aws = pasteableAwsCommand(log.mask);
  // Keep the truthiness test: a non-string cluster withholds the command, while dropping
  // `--cluster` would target the default cluster.
  const clusterArg = cluster ? aws` --cluster ${cluster}` : aws``;
  const regionArg = await orphanCommandRegionArg(this.getClient(), aws);
  const describeCommand = aws`aws ecs describe-services${regionArg}${clusterArg} --services ${serviceName}`;
  const deleteCommand = aws`aws ecs delete-service${regionArg}${clusterArg} --service ${serviceName} --force`;
  const shown = (value: string): string =>
    isPlainImportValue(value) ? `(${value})` : VALUE_NOT_SHOWN;
  const subject = `ECS service ${logicalIdShown(logicalId)} ${shown(serviceName)}`;

  let found: Service | undefined;
  let lookupFailure: string | undefined;
  try {
    const response = await this.getClient().send(
      new DescribeServicesCommand({ cluster, services: [serviceName] })
    );
    const services = response?.services ?? [];
    const failures = response?.failures ?? [];
    if (services.length === 0 && failures.length === 1 && failures[0]?.reason === 'MISSING') {
      if (answeredSuccess(createError)) {
        log.debug(`No ECS service ${logicalId} exists after its ambiguous CreateService failure`);
      } else {
        log.warn(
          `CreateService for ${subject} failed without a definite answer, and no service holds the name yet; ECS may still create it. Check later: ${describeCommand.render()}. Only after confirming it is this deploy's and not another's, delete it: ${deleteCommand.render()}.`
        );
      }
      return undefined;
    }
    if (failures.length > 0 || services.length !== 1 || !services[0]!.serviceArn) {
      lookupFailure = 'DescribeServices gave no readable answer for the service name';
    } else {
      found = services[0];
    }
  } catch (lookupError) {
    const failure = describeAwsFailure(lookupError);
    log.debug(`DescribeServices for ECS service ${logicalId} failed with: ${failure.detail}`);
    lookupFailure = `DescribeServices: ${failure.summary.replace(/\.$/, '')}`;
  }

  if (found !== undefined) {
    if (found.status === 'INACTIVE' || (attempt.ownDraining && found.status === 'DRAINING')) {
      log.debug(
        `ECS service ${logicalId} is ${found.status} after its ambiguous CreateService failure`
      );
      return undefined;
    }
    const arn = found.serviceArn!;
    if (!measuredFree) {
      if (isInsideWindow(found.createdAt, window)) {
        log.warn(
          `CreateService for ${subject} failed without a definite answer, and the service ${shown(arn)} under that name was created during the attempt, which may make it this deploy's; cdkd did not check the name before creating, so it neither records nor deletes it. Inspect it: ${describeCommand.render()}. Only after confirming it is this deploy's and not another's, delete it: ${deleteCommand.render()}.`
        );
      } else {
        log.debug(
          `ECS service ${logicalId} exists after its ambiguous CreateService failure, but was not created during the attempt (${found.createdAt?.toISOString() ?? 'no creation time'}): left alone`
        );
      }
      return undefined;
    }
    log.warn(
      `CreateService for ${subject} failed without a definite answer, but ECS created the service ${shown(arn)}. It is recorded on the failed create, so the automatic rollback, or a later rollback or destroy of the stack, deletes it.`
    );
    return arn;
  }

  if (!(answeredSuccess(createError) && measuredFree)) {
    log.warn(
      `CreateService for ${subject} failed without a definite answer, so ECS may have created the service, which no cdkd state records, and cdkd could not look for it (${lookupFailure}). Inspect it: ${describeCommand.render()}. Only after confirming it is this deploy's and not another's, delete it: ${deleteCommand.render()}.`
    );
    return undefined;
  }
  // Log the delete command before deleting: nothing else records this service if the run is
  // interrupted.
  log.warn(
    `CreateService for ${subject} created the service, but its answer could not be read (${lookupFailure}). Deleting it by name so no unrecorded service is left; if this run is interrupted, delete it with: ${deleteCommand.render()}`
  );
  try {
    await this.getClient().send(
      new DeleteServiceCommand({ cluster, service: serviceName, force: true })
    );
  } catch (deleteError) {
    if (this.isServiceNotFoundException(deleteError)) {
      log.debug(`ECS service ${logicalId} was already gone when its cleanup ran`);
      return undefined;
    }
    if (!answeredSuccess(deleteError)) {
      const failure = describeAwsFailure(deleteError);
      const head = `Failed to clean up ${subject}, which CreateService created before its answer could not be read: `;
      if (failure.redacted) log.debug(`${head}${failure.detail}`);
      log.warn(
        `${head}${failure.redacted ? `${failure.summary} ` : `${failure.detail}. `}Manual deletion may be required before the next deploy: ${deleteCommand.render()}`
      );
      return undefined;
    }
  }
  log.warn(`Deleted ${subject}; it stays DRAINING for a while before the name is free again.`);
  return undefined;
}
