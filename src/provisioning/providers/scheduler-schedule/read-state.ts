import type { SchedulerScheduleProvider } from '../scheduler-schedule-provider.js';
import { GetScheduleCommand, ResourceNotFoundException } from '@aws-sdk/client-scheduler';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { RECORDED_CREATION_DATE_KEY } from './shared.js';

export async function getAttribute(
  this: SchedulerScheduleProvider,
  physicalId: string,
  resourceType: string,
  attributeName: string,
  logicalId: string
): Promise<unknown> {
  if (attributeName !== 'Arn') {
    throw new ProvisioningError(
      `Unknown attribute ${attributeName} for ${resourceType}`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  try {
    const response = await this.getClient().send(new GetScheduleCommand({ Name: physicalId }));
    return response.Arn;
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const customGroupHint =
      error instanceof ResourceNotFoundException
        ? ' Schedules in a custom group cannot be looked up by bare name; the Arn is normally served from cdkd state attributes.'
        : '';
    throw this.wrapCaughtError(
      undefined,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to resolve Arn for Schedule ${physicalId}: ${text}${text.endsWith('.') ? '' : '.'}${customGroupHint}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function readCurrentState(
  this: SchedulerScheduleProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const groupName = this.groupNameOf(properties);
  try {
    const response = await this.getClient().send(
      new GetScheduleCommand({
        Name: physicalId,
        ...(groupName && { GroupName: groupName }),
      })
    );
    const stateHasGroupName = properties?.['GroupName'] !== undefined;
    return {
      Name: response.Name,
      ...(response.GroupName !== undefined &&
        (stateHasGroupName || response.GroupName !== 'default') && {
          GroupName: response.GroupName,
        }),
      ...(response.Description !== undefined && { Description: response.Description }),
      ...(response.ScheduleExpression !== undefined && {
        ScheduleExpression: response.ScheduleExpression,
      }),
      ...(response.ScheduleExpressionTimezone !== undefined && {
        ScheduleExpressionTimezone: response.ScheduleExpressionTimezone,
      }),
      ...(response.StartDate !== undefined && {
        StartDate: response.StartDate.toISOString(),
      }),
      ...(response.EndDate !== undefined && { EndDate: response.EndDate.toISOString() }),
      ...(response.State !== undefined && { State: response.State }),
      ...(response.KmsKeyArn !== undefined && { KmsKeyArn: response.KmsKeyArn }),
      ...(response.FlexibleTimeWindow !== undefined && {
        FlexibleTimeWindow: response.FlexibleTimeWindow,
      }),
      ...(response.Target !== undefined && { Target: this.toCfnTarget(response.Target) }),
    };
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      return RESOURCE_NOT_FOUND;
    }
    throw error;
  }
}

export async function importImpl(
  this: SchedulerScheduleProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'Name');
  if (!explicit) return null;

  const groupName = this.groupNameOf(input.properties);
  try {
    const response = await this.getClient().send(
      new GetScheduleCommand({
        Name: explicit,
        ...(groupName && { GroupName: groupName }),
      })
    );
    return {
      physicalId: explicit,
      // Omit Arn rather than store ''; keep CreationDate too, since a re-import replaces the
      // recorded attributes.
      attributes: {
        ...(response.Arn && { Arn: response.Arn }),
        ...(response.CreationDate instanceof Date &&
          !Number.isNaN(response.CreationDate.getTime()) && {
            [RECORDED_CREATION_DATE_KEY]: response.CreationDate.toISOString(),
          }),
      },
    };
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return null;
    throw error;
  }
}
