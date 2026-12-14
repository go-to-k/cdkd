import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  planTagDiff,
  readTagList,
  refuseMalformedDesiredTags,
  tagPlanWarning,
} from '../tag-list.js';
import type { UpdateLiveModel } from './update-live-read.js';

export const SEGMENT_TYPE = 'AWS::CustomerProfiles::SegmentDefinition';
type Model = Record<string, unknown>;

function dimensionsMatch(model: Model, matches: (dimension: object) => boolean): boolean {
  const groups = (model['SegmentGroups'] as Model | undefined)?.['Groups'];
  return (
    Array.isArray(groups) &&
    groups.some((group: Model | null) => {
      const dimensions = group?.['Dimensions'];
      return (
        Array.isArray(dimensions) &&
        dimensions.some((d: unknown) => d !== null && typeof d === 'object' && matches(d))
      );
    })
  );
}

/**
 * #8242: GetResource fills in both mutually exclusive Dimension members.
 * Even a tag-only patch then fails validation. SegmentGroups is create-only,
 * so the patch cannot repair it. Use the service for just this update, only
 * when the live model has that conflict. A source-only segment needs no read.
 */
export async function applySegmentTags(input: {
  logicalId: string;
  physicalId: string;
  previous: Model;
  desired: Model;
  resend: boolean;
  live: UpdateLiveModel;
  region: () => Promise<string | undefined>;
  warn: (message: string) => void;
}): Promise<Model | undefined> {
  const { logicalId, physicalId, previous, desired, live } = input;
  if (!dimensionsMatch(desired, () => true)) return undefined;
  const tags = refuseMalformedDesiredTags(desired['Tags'], SEGMENT_TYPE, logicalId, physicalId);
  const before = await live.readRequired('check the segment dimensions before updating tags');
  if (
    !before ||
    !dimensionsMatch(
      before,
      (d) => Object.hasOwn(d, 'ProfileAttributes') && Object.hasOwn(d, 'CalculatedAttributes')
    )
  )
    return undefined;

  const fail = (message: string): never => {
    throw new ProvisioningError(message, SEGMENT_TYPE, logicalId, physicalId);
  };
  const resourceArn = before['SegmentDefinitionArn'];
  const region = canonicalizeRegion((await input.region())?.trim());
  const domain = before['DomainName'];
  const segment = before['SegmentDefinitionName'];
  if (
    !region ||
    typeof resourceArn !== 'string' ||
    !resourceArn ||
    typeof domain !== 'string' ||
    typeof segment !== 'string' ||
    `${domain}|${segment}` !== physicalId
  ) {
    return fail(
      'Cannot identify the segment for tagging. Check its Cloud Control identifier, ARN and stack region before retrying.'
    );
  }
  if (new Set(tags.map((t) => t.Key)).size !== tags.length) {
    return fail('Duplicate segment tag keys. Declare each Tags key only once.');
  }
  // Never diff against all live tags: the segment can have other owners.
  const plan = planTagDiff(previous['Tags'], tags);
  // Honor #8098 even if a prior read and the desired value agree.
  if (input.resend) for (const tag of tags) plan.set.set(tag.Key, tag.Value);
  const warning = tagPlanWarning(plan, SEGMENT_TYPE, logicalId);
  if (warning) input.warn(warning);
  if (!plan.set.size && !plan.remove.length) return before;

  const { CustomerProfilesClient, TagResourceCommand, UntagResourceCommand } =
    await import('@aws-sdk/client-customer-profiles');
  const client = new CustomerProfilesClient({ ...ambientClientDefaults(), region });
  try {
    if (plan.set.size) {
      await client.send(
        new TagResourceCommand({ resourceArn, tags: Object.fromEntries(plan.set) })
      );
    }
    if (plan.remove.length) {
      await client.send(new UntagResourceCommand({ resourceArn, tagKeys: plan.remove }));
    }
  } finally {
    live.invalidate();
    client.destroy();
  }

  const after = await live.readRequired('confirm the segment tag update');
  const actual = readTagList(after?.['Tags'], 'recorded');
  if (after && actual.kind === 'tags') {
    const values = new Map(actual.tags.map((t) => [t.Key, t.Value]));
    if (
      [...plan.set].every(([key, value]) => values.get(key) === value) &&
      plan.remove.every((key) => !values.has(key))
    )
      return after;
  }
  return fail(
    'Customer Profiles did not confirm the segment tag changes. Check the current tags and retry the deploy.'
  );
}
