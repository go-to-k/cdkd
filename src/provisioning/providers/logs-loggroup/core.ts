import type { LogsLogGroupProvider } from '../logs-loggroup-provider.js';
import {
  DescribeLogGroupsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import { chunks, isAccessDeniedError, lookupEachName, withApiLimit } from '../../name-lookup.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';

/**
 * `build` must thread `error` as `cause` and runs twice, so it must stay a side-effect-free
 * constructor call.
 */
export function wrapCaughtError(
  this: LogsLogGroupProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  const wrapped = build(`${mask(failure.summary)}${relay}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

export function generatedCreateName(
  this: LogsLogGroupProvider,
  _resourceType: string,
  logicalId: string,
  properties: Record<string, unknown>
): string | undefined {
  if (properties['LogGroupName']) return undefined;
  return generatedNameFor('AWS::Logs::LogGroup', logicalId);
}

export async function holderCreatedAt(
  this: LogsLogGroupProvider,
  _resourceType: string,
  physicalId: string
): Promise<number | undefined> {
  const resp = await this.logsClient.send(
    new DescribeLogGroupsCommand({ logGroupNamePrefix: physicalId })
  );
  const group = resp.logGroups?.find((g) => g.logGroupName === physicalId);
  return typeof group?.creationTime === 'number' ? group.creationTime : undefined;
}

/**
 * logGroupIdentifiers is refused on cross-account monitoring accounts (which take ARNs) or may not
 * be granted; fall back to per-name lookups.
 */
export async function lookupNames(
  this: LogsLogGroupProvider,
  _resourceType: string,
  names: readonly string[]
): Promise<Map<string, string>> {
  try {
    const found = new Map<string, string>();
    const wanted = new Set(names);
    await Promise.all(
      chunks(names, 50).map((chunk) =>
        withApiLimit('logs:DescribeLogGroups', 3, async () => {
          const resp = await this.logsClient.send(
            new DescribeLogGroupsCommand({ logGroupIdentifiers: chunk })
          );
          for (const group of resp.logGroups ?? []) {
            const name = group.logGroupName;
            if (name !== undefined && wanted.has(name)) found.set(name, name);
          }
        })
      )
    );
    return found;
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name;
    if (
      !isAccessDeniedError(err) &&
      name !== 'InvalidParameterException' &&
      name !== 'ValidationException'
    ) {
      throw err;
    }
  }
  return lookupEachName(names, 'logs:DescribeLogGroups', 3, async (logGroupName) => {
    try {
      const resp = await this.logsClient.send(
        new DescribeLogGroupsCommand({ logGroupNamePrefix: logGroupName })
      );
      // The response is ASCII-sorted, so an exact name sorts first among the names it prefixes:
      // one page answers.
      return resp.logGroups?.some((g) => g.logGroupName === logGroupName)
        ? logGroupName
        : undefined;
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return undefined;
      throw err;
    }
  });
}
