import { GetTrailCommand } from '@aws-sdk/client-cloudtrail';
import type { CloudTrailProvider } from '../cloudtrail-provider.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { CreateContext, UpdateContext } from '../../../types/resource.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { trailBoolean } from './shared.js';

const KEY = 'IncludeGlobalServiceEvents';

function observedValue(
  context: Pick<CreateContext, 'restoredObservedProperties'> | undefined
): boolean | undefined {
  const observed = context?.restoredObservedProperties?.[KEY];
  return typeof observed === 'boolean' ? observed : undefined;
}

/**
 * CloudFormation sends false for an omitted member and so fails a multi-region trail; cdkd leaves
 * the member out there, which means true.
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

/** What a replay create did to recording for a member its template omits. */
export function replayCreateWarning(
  logicalId: string,
  properties: Record<string, unknown>,
  context: CreateContext | undefined
): string | undefined {
  if (context?.replayingState !== true || trailBoolean(properties[KEY]) !== undefined) {
    return undefined;
  }
  if (globalEventsForCreate(properties, context) === false) {
    return globalEventsTurnedOffWarning(logicalId);
  }
  const multiRegion = trailBoolean(properties['IsMultiRegionTrail']);
  const mustRecord = multiRegion !== undefined && multiRegion !== false;
  if (mustRecord || observedValue(context) !== undefined) return undefined;
  return safeMsg`${logicalId} (AWS::CloudTrail::Trail): the rollback re-created this trail, and cdkd has no record of whether the earlier one recorded global service events (IAM, STS, CloudFront). It sent no ${KEY}, so AWS's default turned recording on. Declare ${KEY} to choose.`;
}

/**
 * AWS refuses false on a multi-region trail. A drift revert can still ask for it: the template
 * declares false, and both flags were turned on outside cdkd. A recorded reading rules this out,
 * since it restores IsMultiRegionTrail: false as well.
 */
export function refuseGlobalEventsRevert(
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): void {
  if (
    context?.desiredFromAwsReadback !== true ||
    trailBoolean(properties[KEY]) !== false ||
    trailBoolean(properties['IsMultiRegionTrail']) !== true ||
    trailBoolean(previousProperties[KEY]) !== true
  ) {
    return;
  }
  // Not ResourceUpdateNotSupportedError: that one makes the revert summary advise a re-create.
  throw markNonRetryable(
    new ProvisioningError(
      `CloudTrail Trail ${logicalId}: drift --revert not sent: the template declares ${KEY}: false, but the live trail is multi-region, where AWS allows only true, and cdkd has no recorded IsMultiRegionTrail to restore. Declare IsMultiRegionTrail: false and deploy to turn both off, or declare both as true and deploy to keep the live values. Nothing on this trail was reverted, any other drifted property included`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

/** AWS refuses `IncludeGlobalServiceEvents: false` on a multi-region trail. */
async function readLive(
  this: CloudTrailProvider,
  physicalId: string
): Promise<{ singleRegion: boolean; recording?: boolean | undefined }> {
  try {
    const live = await this.getClient().send(new GetTrailCommand({ Name: physicalId }));
    return {
      singleRegion: live?.Trail?.IsMultiRegionTrail === false,
      recording: live?.Trail?.IncludeGlobalServiceEvents,
    };
  } catch (error) {
    this.logger.debug(
      safeMsg`CloudTrail GetTrail before resetting ${KEY} failed (${error instanceof Error ? error.name : 'Error'})`
    );
    return { singleRegion: false };
  }
}

/** `kept`: the live value stays; `turnedOff`: a rollback stops recording. The caller warns on both. */
export async function globalEventsForUpdate(
  this: CloudTrailProvider,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<{ send?: boolean | undefined; kept?: true; turnedOff?: true }> {
  const declared = trailBoolean(properties[KEY]);
  const multiRegion = trailBoolean(properties['IsMultiRegionTrail']);
  // A drift revert fills the bag from AWS, so its false is a live value, not a declared one.
  const fromReadback = context?.desiredFromAwsReadback && multiRegion === true;
  if (declared !== undefined && !fromReadback) return { send: declared };
  if (multiRegion === true) return { send: true };
  if (context?.desiredFromAwsReadback) return {};
  const previous = trailBoolean(previousProperties[KEY]);

  if (context?.replayingState) {
    const forwardMovedIt =
      previous !== undefined || trailBoolean(previousProperties['IsMultiRegionTrail']) === true;
    if (!forwardMovedIt) return {};
    const observed = observedValue(context);
    if (observed === undefined) return { kept: true };
    if (observed) return { send: true };
    // The failed deploy's record does not prove the live value, so only a live reading of false
    // keeps this silent.
    if (multiRegion === false) return { send: false, turnedOff: true };
    const live = await readLive.call(this, physicalId);
    if (!live.singleRegion) return { kept: true };
    return { send: false, ...(live.recording !== false && { turnedOff: true as const }) };
  }

  // Never declared: an older cdkd created the trail with true, so do not stop its recording.
  if (previous === undefined) return {};
  if (typeof previous !== 'boolean') return { kept: true };
  if (multiRegion === false) return { send: false };
  if (previous === false) return {};
  return (await readLive.call(this, physicalId)).singleRegion ? { send: false } : { kept: true };
}

export function globalEventsTurnedOffWarning(logicalId: string): string {
  return safeMsg`${logicalId} (AWS::CloudTrail::Trail): the rollback set global service event recording (IAM, STS, CloudFront) to off, the value cdkd recorded before the failed deploy. Declare ${KEY}: true to keep recording them.`;
}

export function globalEventsKeptWarning(logicalId: string, caller: 'deploy' | 'rollback'): string {
  return caller === 'rollback'
    ? safeMsg`${logicalId} (AWS::CloudTrail::Trail): property ${KEY} is absent from the state being restored, and cdkd has no earlier reading it can restore (none recorded, or the live trail is multi-region or could not be read with cloudtrail:GetTrail), so the rollback leaves the value the failed deploy applied in place.`
    : safeMsg`${logicalId} (AWS::CloudTrail::Trail): property ${KEY} was removed from the template, but its earlier value is unreadable, or the live trail is multi-region or could not be read with cloudtrail:GetTrail, so cdkd leaves its value in place (CloudFormation resets it to false on a single-region trail). Declare the intended value explicitly to change it.`;
}
