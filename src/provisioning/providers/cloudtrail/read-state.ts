import { type LateReadListMember, withLateReadListMember } from '../../late-read-list-members.js';
import type { CloudTrailProvider } from '../cloudtrail-provider.js';
import {
  GetTrailCommand,
  GetTrailStatusCommand,
  GetEventSelectorsCommand,
  GetInsightSelectorsCommand,
  GetEventConfigurationCommand,
  ListTagsCommand,
  TrailNotFoundException,
  InsightNotEnabledException,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudtrail';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../../import-helpers.js';
import {
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import { advancedSelectorsToCfn, trailAttributes } from './shared.js';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';
import { arnInRegion } from '../orphan-absence-ids.js';

export async function readCurrentState(
  this: CloudTrailProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let trail;
  try {
    const resp = await this.getClient().send(new GetTrailCommand({ Name: physicalId }));
    trail = resp.Trail;
  } catch (err) {
    if (err instanceof TrailNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!trail) return undefined;

  // Always emit user-controllable keys: drift never compares a key absent from the baseline.
  const result: Record<string, unknown> = {};
  if (trail.Name !== undefined) result['TrailName'] = trail.Name;
  if (trail.S3BucketName !== undefined) result['S3BucketName'] = trail.S3BucketName;
  result['S3KeyPrefix'] = trail.S3KeyPrefix ?? '';
  result['IsMultiRegionTrail'] = trail.IsMultiRegionTrail ?? false;
  result['IncludeGlobalServiceEvents'] = trail.IncludeGlobalServiceEvents ?? true;
  result['EnableLogFileValidation'] = trail.LogFileValidationEnabled ?? false;

  // Always emit the CloudWatch Logs pair, together, so a console-side enable is visible to drift.
  result['CloudWatchLogsLogGroupArn'] = trail.CloudWatchLogsLogGroupArn ?? '';
  result['CloudWatchLogsRoleArn'] = trail.CloudWatchLogsRoleArn ?? '';

  result['KMSKeyId'] = trail.KmsKeyId ?? '';
  result['SnsTopicName'] = trail.SnsTopicName ?? '';
  result['IsOrganizationTrail'] = trail.IsOrganizationTrail ?? false;
  result['RecursiveLogging'] = trail.RecursiveLogging ?? true;

  try {
    const status = await this.getClient().send(new GetTrailStatusCommand({ Name: physicalId }));
    result['IsLogging'] = status.IsLogging ?? false;
  } catch (err) {
    if (!(err instanceof TrailNotFoundException)) throw err;
  }

  // Omit EventSelectors on an advanced-selector trail: PutEventSelectors would reject the
  // round-trip.
  await readSelectorBlocks.call(this, physicalId, result);

  let insightSelectors: Array<Record<string, unknown>> = [];
  try {
    const insight = await this.getClient().send(
      new GetInsightSelectorsCommand({ TrailName: physicalId })
    );
    insightSelectors = (insight.InsightSelectors ?? []).map((s) => ({
      ...(s.InsightType !== undefined && { InsightType: s.InsightType }),
      EventCategories: s.EventCategories ?? INSIGHT_CATEGORIES.unset,
    }));
  } catch (err) {
    if (!(err instanceof InsightNotEnabledException || err instanceof TrailNotFoundException)) {
      throw err;
    }
  }
  result['InsightSelectors'] = insightSelectors;

  let tags: Array<{ Key: string; Value: string }> = [];
  if (trail.TrailARN) {
    try {
      const tagsResp = await this.getClient().send(
        new ListTagsCommand({ ResourceIdList: [trail.TrailARN] })
      );
      tags = normalizeAwsTagsToCfn(tagsResp.ResourceTagList?.[0]?.TagsList);
    } catch (err) {
      if (!(err instanceof ResourceNotFoundException)) throw err;
    }
  }
  result['Tags'] = tags;

  await readAggregationBlock.call(this, physicalId, result);

  return result;
}

async function readSelectorBlocks(
  this: CloudTrailProvider,
  physicalId: string,
  result: Record<string, unknown>
): Promise<void> {
  try {
    const sel = await this.getClient().send(
      new GetEventSelectorsCommand({ TrailName: physicalId })
    );
    const hasAdvanced =
      Array.isArray(sel.AdvancedEventSelectors) && sel.AdvancedEventSelectors.length > 0;
    if (!hasAdvanced) {
      result['EventSelectors'] = (sel.EventSelectors ?? []).map(
        (es) => es as unknown as Record<string, unknown>
      );
    }
    result['AdvancedEventSelectors'] = hasAdvanced
      ? advancedSelectorsToCfn(sel.AdvancedEventSelectors ?? [])
      : [];
  } catch (err) {
    if (!(err instanceof TrailNotFoundException)) throw err;
  }
}

async function readAggregationBlock(
  this: CloudTrailProvider,
  physicalId: string,
  result: Record<string, unknown>
): Promise<void> {
  try {
    const config = await this.getClient().send(
      new GetEventConfigurationCommand({ TrailName: physicalId })
    );
    result['AggregationConfigurations'] = (config.AggregationConfigurations ?? []).map((a) => ({
      ...(a.EventCategory !== undefined && { EventCategory: a.EventCategory }),
      ...(a.Templates !== undefined && { Templates: a.Templates }),
    }));
  } catch (err) {
    if (!(err instanceof TrailNotFoundException)) throw err;
  }
}

/** Best-effort per call: a failed read must not fail an update AWS already applied. */
export async function readLiveForRecord(
  this: CloudTrailProvider,
  physicalId: string,
  _resourceType: string
): Promise<Record<string, unknown> | undefined> {
  const live: Record<string, unknown> = {};
  const reads: Array<[string, () => Promise<void>]> = [
    [
      'EventSelectors / AdvancedEventSelectors',
      () => readSelectorBlocks.call(this, physicalId, live),
    ],
    ['AggregationConfigurations', () => readAggregationBlock.call(this, physicalId, live)],
  ];
  for (const [keys, read] of reads) {
    try {
      await read();
    } catch (error) {
      // Only the error class at warn: AccessDenied text names the caller's role.
      const name = (error as { name?: unknown } | null)?.name;
      const errorClass =
        typeof name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : 'Error';
      this.logger.warn(
        safeMsg`CloudTrail read-back of ${keys} for the record failed (${errorClass}); a skipped block among them is left out of the record.`
      );
      this.logger.debug(
        safeMsg`CloudTrail read-back of ${keys} failed: ${describeAwsFailure(error).detail}`
      );
    }
  }
  return live;
}

export async function importImpl(
  this: CloudTrailProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'TrailName');
  if (explicit) {
    try {
      const resp = await this.getClient().send(new GetTrailCommand({ Name: explicit }));
      return {
        physicalId: explicit,
        attributes: trailAttributes(resp.Trail?.TrailARN, resp.Trail?.SnsTopicARN),
      };
    } catch (err) {
      if (err instanceof TrailNotFoundException) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag lookup: AWS rejects `aws:`-prefixed tag writes, so the tag never exists.
  return null;
}

export function readResourceAbsence(
  this: CloudTrailProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<boolean | undefined> {
  if (
    resourceType !== 'AWS::CloudTrail::Trail' ||
    !arnInRegion(physicalId, 'cloudtrail', context.expectedRegion, /^trail\/[^/]+$/)
  ) {
    return Promise.resolve(undefined);
  }
  const client = this.getClient();
  return readAbsenceInRegion(
    client,
    context.expectedRegion,
    async () => {
      const resp = await client.send(new GetTrailCommand({ Name: physicalId }));
      return resp.Trail?.TrailARN === physicalId ? false : undefined;
    },
    (error) => errorNamed(error, 'TrailNotFoundException')
  );
}

const INSIGHT_CATEGORIES = {
  list: 'InsightSelectors',
  id: 'InsightType',
  member: 'EventCategories',
  unset: ['Management'],
} as const satisfies LateReadListMember;

export function canonicalizeDriftPair(
  this: CloudTrailProvider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> = {}
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType !== 'AWS::CloudTrail::Trail') return Promise.resolve({ baseline, aws });
  const completed = withLateReadListMember(baseline, aws, properties, INSIGHT_CATEGORIES);
  return Promise.resolve({ baseline: completed, aws });
}
