import { GetTrailCommand } from '@aws-sdk/client-cloudtrail';
import type { CloudTrailProvider } from '../cloudtrail-provider.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { CreateContext, UpdateContext } from '../../../types/resource.js';
import { trailBoolean } from './shared.js';

const KEY = 'IncludeGlobalServiceEvents';

function observedValue(
  context: Pick<CreateContext, 'restoredObservedProperties'> | undefined
): boolean | undefined {
  const observed = context?.restoredObservedProperties?.[KEY];
  return typeof observed === 'boolean' ? observed : undefined;
}

/**
 * CloudFormation sends false for an omitted member, but the API's own default is true and it
 * refuses false on a multi-region trail. CloudFormation fails that template; cdkd leaves the
 * member out instead.
 * cfn-verdict: cloudtrail-multi-region-global-events-omitted (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function globalEventsForCreate(
  properties: Record<string, unknown>,
  context: CreateContext | undefined
): boolean | undefined {
  const declared = trailBoolean(properties[KEY]);
  if (declared !== undefined) return declared;
  const multiRegion = trailBoolean(properties['IsMultiRegionTrail']);
  if (multiRegion !== undefined && multiRegion !== false) return undefined;
  return context?.replayingState ? observedValue(context) : false;
}

/** `kept`: the member was dropped, but its live value stays, so the caller warns. */
export async function globalEventsForUpdate(
  this: CloudTrailProvider,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<{ send?: boolean | undefined; kept?: true }> {
  const declared = trailBoolean(properties[KEY]);
  if (declared !== undefined) return { send: declared };
  const multiRegion = trailBoolean(properties['IsMultiRegionTrail']);
  if (multiRegion === true) return { send: true };
  if (context?.desiredFromAwsReadback) return {};
  const previous = trailBoolean(previousProperties[KEY]);

  if (context?.replayingState) {
    const forwardMovedIt =
      previous !== undefined || trailBoolean(previousProperties['IsMultiRegionTrail']) === true;
    if (!forwardMovedIt) return {};
    const observed = observedValue(context);
    return observed === undefined ? { kept: true } : { send: observed };
  }

  // Never declared: an older cdkd created the trail with true, so do not stop its recording.
  if (previous === undefined) return {};
  if (multiRegion === false) return { send: false };
  if (previous === false) return {};
  // IsMultiRegionTrail is undeclared, and AWS refuses false on a multi-region trail.
  try {
    const live = await this.getClient().send(new GetTrailCommand({ Name: physicalId }));
    if (live?.Trail?.IsMultiRegionTrail === false) return { send: false };
  } catch (error) {
    this.logger.debug(
      safeMsg`CloudTrail GetTrail before resetting ${KEY} failed (${error instanceof Error ? error.name : 'Error'})`
    );
  }
  return { kept: true };
}

export function globalEventsKeptWarning(logicalId: string, caller: 'deploy' | 'rollback'): string {
  return caller === 'rollback'
    ? safeMsg`${logicalId} (AWS::CloudTrail::Trail): property ${KEY} is absent from the state being restored, which holds no earlier reading of it, so the rollback leaves the value the failed deploy applied in place.`
    : safeMsg`${logicalId} (AWS::CloudTrail::Trail): property ${KEY} was removed from the template, but the live trail is multi-region or could not be read, so cdkd leaves its value in place (CloudFormation resets it to false on a single-region trail). Declare the intended value explicitly to change it.`;
}
