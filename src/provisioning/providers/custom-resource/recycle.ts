import type { CustomResourceProvider } from '../custom-resource-provider.js';
import {
  GetFunctionConfigurationCommand,
  UpdateFunctionConfigurationCommand,
  waitUntilFunctionUpdatedV2,
} from '@aws-sdk/client-lambda';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import {
  WaiterRejections,
  observingLambdaClient,
  carriesResponseBody,
  waiterRejectionDebugLines,
  withholdWaiterPayload,
} from './lambda-waiter.js';
import {
  CR_RECYCLE_DESCRIPTION_PREFIX,
  CR_RECYCLE_RESTORE_CONFLICT_RETRIES,
  CR_RECYCLE_RESTORE_CONFLICT_WAIT_SECONDS,
  CR_RECYCLE_BUDGET_SECONDS,
  CR_RECYCLE_MIN_WAIT_SECONDS,
  recycleFunctionKey,
} from './retry-policy.js';
import {
  continueAfterDeadline,
  deadlineWaiterConfig,
  enclosingDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

/**
 * A Description write forces a cold start; restore it or it is permanent drift. Recycles are
 * serialized per function.
 */
export async function recycleBackingFunctionExecEnv(
  this: CustomResourceProvider,
  serviceToken: string,
  logicalId: string,
  mask: MaskerFn | undefined
): Promise<void> {
  if (this.isSnsServiceToken(serviceToken)) return;
  const key = recycleFunctionKey(serviceToken);
  const previous = this.recycleChains.get(key) ?? Promise.resolve();
  const run = previous.then(() => this.recycleAndRestore(serviceToken, key, logicalId, mask));
  const tail = run.catch(() => undefined);
  this.recycleChains.set(key, tail);
  try {
    await run;
  } finally {
    if (this.recycleChains.get(key) === tail) this.recycleChains.delete(key);
  }
}

export async function recycleAndRestore(
  this: CustomResourceProvider,
  serviceToken: string,
  key: string,
  logicalId: string,
  mask: MaskerFn | undefined
): Promise<void> {
  if (enclosingDeadlineExpired()) return;
  await recycleAndRestoreWithinBudget.call(this, serviceToken, key, logicalId, mask);
}

async function recycleAndRestoreWithinBudget(
  this: CustomResourceProvider,
  serviceToken: string,
  key: string,
  logicalId: string,
  mask: MaskerFn | undefined
): Promise<void> {
  const deadline = Date.now() + CR_RECYCLE_BUDGET_SECONDS * 1000;
  const remaining = (cap: number): number =>
    Math.min(cap, Math.floor((deadline - Date.now()) / 1000));
  const original = await this.readOriginalDescription(serviceToken, key, logicalId, mask);
  if (enclosingDeadlineExpired()) return;
  const rejections = new WaiterRejections();
  try {
    await this.lambdaClient.send(
      new UpdateFunctionConfigurationCommand({
        FunctionName: serviceToken,
        Description: `${CR_RECYCLE_DESCRIPTION_PREFIX}${logicalId})`,
      })
    );
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not recycle backing function for ${logicalId} (${this.describeRecycleFailure(error, rejections, mask)}); retrying invoke without a forced cold start`
    );
    return;
  }
  try {
    await this.waitForBackingFunctionUpdated(serviceToken, rejections, remaining(120));
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not recycle backing function for ${logicalId} (${this.describeRecycleFailure(error, rejections, mask)}); retrying invoke without a forced cold start`
    );
    this.debugWaiterRejections(logicalId, rejections);
  }
  if (original === undefined) {
    this.logger.debug(
      safeMsg`Not restoring the backing function's Description for ${logicalId}: its prior value could not be read`
    );
    return;
  }
  // The restore runs past the deadline, or the marker would stay on the function.
  await continueAfterDeadline(() =>
    restoreDescription.call(this, serviceToken, logicalId, mask, original, remaining)
  );
}

async function restoreDescription(
  this: CustomResourceProvider,
  serviceToken: string,
  logicalId: string,
  mask: MaskerFn | undefined,
  original: string,
  remaining: (cap: number) => number
): Promise<void> {
  const restoreRejections = new WaiterRejections();
  for (let attempt = 0; ; attempt++) {
    try {
      await this.lambdaClient.send(
        new UpdateFunctionConfigurationCommand({
          FunctionName: serviceToken,
          Description: original,
        })
      );
      break;
    } catch (error) {
      // Lambda refuses a second update while the marker's is InProgress; giving up would leave the
      // marker for good.
      const conflictWait = remaining(CR_RECYCLE_RESTORE_CONFLICT_WAIT_SECONDS);
      if (
        error instanceof Error &&
        error.name === 'ResourceConflictException' &&
        attempt < CR_RECYCLE_RESTORE_CONFLICT_RETRIES &&
        conflictWait >= CR_RECYCLE_MIN_WAIT_SECONDS
      ) {
        const conflictRejections = new WaiterRejections();
        try {
          await this.waitForBackingFunctionUpdated(serviceToken, conflictRejections, conflictWait);
        } catch {
          // Retry regardless: the next send shows whether it settled.
        }
        continue;
      }
      this.logger.debug(
        safeMsg`Could not restore the backing function's Description after the recycle for ${logicalId} (${this.describeRecycleFailure(error, restoreRejections, mask)}); \`cdkd drift\` will report it until the function is next updated`
      );
      return;
    }
  }
  const settleWait = remaining(120);
  if (settleWait < CR_RECYCLE_MIN_WAIT_SECONDS) {
    this.logger.debug(
      safeMsg`Restored the backing function's Description after the recycle for ${logicalId}, but the recycle's time budget ran out before the update settled`
    );
    return;
  }
  try {
    await this.waitForBackingFunctionUpdated(serviceToken, restoreRejections, settleWait);
  } catch (error) {
    this.logger.debug(
      safeMsg`Restored the backing function's Description after the recycle for ${logicalId}, but the update did not settle (${this.describeRecycleFailure(error, restoreRejections, mask)})`
    );
    this.debugWaiterRejections(logicalId, restoreRejections);
  }
}

export async function readOriginalDescription(
  this: CustomResourceProvider,
  serviceToken: string,
  key: string,
  logicalId: string,
  mask: MaskerFn | undefined
): Promise<string | undefined> {
  let current: string | undefined;
  try {
    const config = await this.lambdaClient.send(
      new GetFunctionConfigurationCommand({ FunctionName: serviceToken })
    );
    if (config.FunctionName !== undefined) current = config.Description ?? '';
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not read the backing function's Description for ${logicalId} before recycling it (${this.describeRecycleFailure(error, new WaiterRejections(), mask)})`
    );
  }
  if (current !== undefined && !current.startsWith(CR_RECYCLE_DESCRIPTION_PREFIX)) {
    this.originalDescriptions.set(key, current);
    return current;
  }
  return this.originalDescriptions.get(key);
}

export async function waitForBackingFunctionUpdated(
  this: CustomResourceProvider,
  serviceToken: string,
  rejections: WaiterRejections,
  maxWaitTime = 120
): Promise<void> {
  await waitUntilFunctionUpdatedV2(
    deadlineWaiterConfig({
      client: observingLambdaClient(this.lambdaClient, rejections),
      maxWaitTime,
      minDelay: 1,
      maxDelay: 5,
    }),
    { FunctionName: serviceToken }
  );
}

export function describeRecycleFailure(
  this: CustomResourceProvider,
  error: unknown,
  rejections: WaiterRejections,
  mask: MaskerFn | undefined
): string {
  return (
    withholdWaiterPayload(error, rejections, (line) =>
      this.logger.debug(maskerOrIdentity(mask)(line))
    ) ??
    (error instanceof Error && carriesResponseBody(error)
      ? `${error.name} (response body withheld)`
      : describeAwsFailure(error).detail)
  );
}

export function debugWaiterRejections(
  this: CustomResourceProvider,
  logicalId: string,
  rejections: WaiterRejections
): void {
  for (const line of waiterRejectionDebugLines(rejections)) {
    this.logger.debug(safeMsg`Readiness waiter for ${logicalId} observed ${line}`);
  }
}
