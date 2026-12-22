import type { SchedulerScheduleProvider } from '../scheduler-schedule-provider.js';
import {
  GetScheduleCommand,
  ResourceNotFoundException,
  type CreateScheduleCommandInput,
  type Target,
  type FlexibleTimeWindow,
} from '@aws-sdk/client-scheduler';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  isSecretDerivedValue,
  maskerOrIdentity,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import { SECRET_MASK } from '../../../deployment/secret-redaction.js';
import {
  isThrottlingError,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { plainOrDescribed } from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { parseCfnTimestamp } from '../../../utils/cfn-timestamp.js';
import { deadlineRetrySleep } from '../../../deployment/resource-deadline.js';

/**
 * Creation date is a schedule's only non-secret identity (the ARN embeds the group); `:` keeps the
 * key from colliding with CFn attribute names.
 */
export const RECORDED_CREATION_DATE_KEY = 'cdkd:CreationDate';

export function recordedCreationDate(
  attributes: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  const value = attributes?.[RECORDED_CREATION_DATE_KEY];
  if (typeof value !== 'string' || value === '') return undefined;
  // Accept only an exact ISO date: state redaction can rewrite substrings, and a rewritten date
  // would read the schedule as already gone.
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value ? value : undefined;
}

/**
 * Masks nothing, so secret-derivation is judged by spelling; relies on MASK_WALK_DEPTH_CAP_MARKER
 * equalling SECRET_MASK.
 */
export const RECORDED_ONLY = maskerOrIdentity(undefined);

export interface ScheduleIdentity {
  creation: string | undefined;
  targetArn: string | undefined;
  roleArn: string | undefined;
}

function usableRecorded(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' && !isSecretDerivedValue(value, RECORDED_ONLY)
    ? value
    : undefined;
}

export function recordedTarget(
  properties: Record<string, unknown> | undefined
): Pick<ScheduleIdentity, 'targetArn' | 'roleArn'> {
  const target = properties?.['Target'];
  const fields =
    typeof target === 'object' && target !== null && !Array.isArray(target)
      ? (target as Record<string, unknown>)
      : {};
  return { targetArn: usableRecorded(fields['Arn']), roleArn: usableRecorded(fields['RoleArn']) };
}

export function sameRecordedDate(live: ScheduleIdentity, recorded: ScheduleIdentity): boolean {
  return live.creation !== undefined && live.creation === recorded.creation;
}

export function sameRecordedIdentity(live: ScheduleIdentity, recorded: ScheduleIdentity): boolean {
  return (
    sameRecordedDate(live, recorded) &&
    (recorded.targetArn === undefined || live.targetArn === recorded.targetArn) &&
    (recorded.roleArn === undefined || live.roleArn === recorded.roleArn)
  );
}

/** Skip reasons are classified by substring; keep the wording fixed. */
export const NO_REGION_FOR_SCHEDULE_SEARCH_SKIP_REASON =
  'secret-derived group and no recorded region — no delete issued';

export const AMBIGUOUS_SCHEDULE_SKIP_REASON =
  'schedule matches the recorded date but not its target — no delete issued';

export function groupShown(group: string): string {
  return group === SECRET_MASK ? group : plainOrDescribed(group, 'group name');
}

/**
 * AWS error text is persisted and can name role ARNs: keep it out of messages. `build` runs twice
 * (no side effects) and must pass `error` as cause.
 */
export function wrapCaughtError(
  this: SchedulerScheduleProvider,
  mask: MaskerFn | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const m = maskerOrIdentity(mask);
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
  this.logger.debug(m(build(m(failure.detail)).message));
  const wrapped = build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

export function toSdkFields(
  this: SchedulerScheduleProvider,
  properties: Record<string, unknown>
): Omit<CreateScheduleCommandInput, 'Name' | 'GroupName' | 'ClientToken'> {
  return {
    ScheduleExpression: properties['ScheduleExpression'] as string,
    FlexibleTimeWindow: properties['FlexibleTimeWindow'] as FlexibleTimeWindow,
    Target: this.toSdkTarget(properties['Target'] as Record<string, unknown>),
    ...(properties['Description'] !== undefined && {
      Description: properties['Description'] as string,
    }),
    ...(properties['ScheduleExpressionTimezone'] !== undefined && {
      ScheduleExpressionTimezone: properties['ScheduleExpressionTimezone'] as string,
    }),
    ...(properties['StartDate'] !== undefined && {
      StartDate: parseCfnTimestamp(properties['StartDate'] as string),
    }),
    ...(properties['EndDate'] !== undefined && {
      EndDate: parseCfnTimestamp(properties['EndDate'] as string),
    }),
    ...(properties['State'] !== undefined && {
      State: properties['State'] as CreateScheduleCommandInput['State'],
    }),
    ...(properties['KmsKeyArn'] !== undefined && {
      KmsKeyArn: properties['KmsKeyArn'] as string,
    }),
  };
}

/**
 * The SDK silently drops unknown keys, and a few Target ECS members are camelCase there though
 * PascalCase in CFn.
 */
export function toSdkTarget(
  this: SchedulerScheduleProvider,
  target: Record<string, unknown>
): Target {
  const ecs = target['EcsParameters'] as Record<string, unknown> | undefined;
  if (!ecs) return target as unknown as Target;
  const result: Record<string, unknown> = { ...ecs };
  const network = result['NetworkConfiguration'] as Record<string, unknown> | undefined;
  if (network && network['AwsvpcConfiguration'] !== undefined) {
    const { AwsvpcConfiguration, ...restNetwork } = network;
    result['NetworkConfiguration'] = {
      ...restNetwork,
      awsvpcConfiguration: AwsvpcConfiguration,
    };
  }
  if (Array.isArray(result['PlacementStrategy'])) {
    result['PlacementStrategy'] = (result['PlacementStrategy'] as Record<string, unknown>[]).map(
      (item) => this.renameItemKeys(item, ['Type', 'Field'], 'lower')
    );
  }
  if (Array.isArray(result['PlacementConstraints'])) {
    result['PlacementConstraints'] = (
      result['PlacementConstraints'] as Record<string, unknown>[]
    ).map((item) => this.renameItemKeys(item, ['Type', 'Expression'], 'lower'));
  }
  if (Array.isArray(result['CapacityProviderStrategy'])) {
    result['CapacityProviderStrategy'] = (
      result['CapacityProviderStrategy'] as Record<string, unknown>[]
    ).map((item) => this.renameItemKeys(item, ['CapacityProvider', 'Weight', 'Base'], 'lower'));
  }
  return { ...target, EcsParameters: result } as unknown as Target;
}

export function toCfnTarget(
  this: SchedulerScheduleProvider,
  target: Target
): Record<string, unknown> {
  const raw = target as unknown as Record<string, unknown>;
  const ecs = raw['EcsParameters'] as Record<string, unknown> | undefined;
  if (!ecs) return raw;
  const result: Record<string, unknown> = { ...ecs };
  const network = result['NetworkConfiguration'] as Record<string, unknown> | undefined;
  if (network && network['awsvpcConfiguration'] !== undefined) {
    const { awsvpcConfiguration, ...restNetwork } = network;
    result['NetworkConfiguration'] = {
      ...restNetwork,
      AwsvpcConfiguration: awsvpcConfiguration,
    };
  }
  if (Array.isArray(result['PlacementStrategy'])) {
    result['PlacementStrategy'] = (result['PlacementStrategy'] as Record<string, unknown>[]).map(
      (item) => this.renameItemKeys(item, ['type', 'field'], 'upper')
    );
  }
  if (Array.isArray(result['PlacementConstraints'])) {
    result['PlacementConstraints'] = (
      result['PlacementConstraints'] as Record<string, unknown>[]
    ).map((item) => this.renameItemKeys(item, ['type', 'expression'], 'upper'));
  }
  if (Array.isArray(result['CapacityProviderStrategy'])) {
    result['CapacityProviderStrategy'] = (
      result['CapacityProviderStrategy'] as Record<string, unknown>[]
    ).map((item) => this.renameItemKeys(item, ['capacityProvider', 'weight', 'base'], 'upper'));
  }
  return { ...raw, EcsParameters: result };
}

export function renameItemKeys(
  this: SchedulerScheduleProvider,
  item: Record<string, unknown>,
  keys: string[],
  direction: 'lower' | 'upper'
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...item };
  for (const key of keys) {
    if (result[key] !== undefined) {
      const flipped =
        direction === 'lower'
          ? key.charAt(0).toLowerCase() + key.slice(1)
          : key.charAt(0).toUpperCase() + key.slice(1);
      result[flipped] = result[key];
      delete result[key];
    }
  }
  return result;
}

export async function readIdentity(
  this: SchedulerScheduleProvider,
  name: string,
  groupName: string | undefined
): Promise<ScheduleIdentity> {
  const response = await this.getClient().send(
    new GetScheduleCommand({ Name: name, ...(groupName && { GroupName: groupName }) })
  );
  const date = response.CreationDate;
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' ? value : undefined;
  return {
    creation:
      date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined,
    targetArn: text(response.Target?.Arn),
    roleArn: text(response.Target?.RoleArn),
  };
}

/** Do not log the AWS text: it can quote a secret-derived group. */
export async function creationDateBestEffort(
  this: SchedulerScheduleProvider,
  logicalId: string,
  name: string,
  groupName: string | undefined
): Promise<string | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await this.readIdentity(name, groupName)).creation;
    } catch (error) {
      const transient = error instanceof ResourceNotFoundException || isThrottlingError(error);
      const delay = this.readBackDelaysMs[attempt];
      if (transient && delay !== undefined) {
        await deadlineRetrySleep(delay, error, (ms) => this.sleep(ms));
        continue;
      }
      const failureClass =
        error instanceof Error && error.name !== '' ? error.name : 'an unreadable failure';
      this.logger.debug(
        safeMsg`Could not read the creation date of Schedule ${logicalId} (${failureClass}); none is recorded`
      );
      return undefined;
    }
  }
}
