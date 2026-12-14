import { isDeepStrictEqual } from 'node:util';
import { isUsableAttemptedName } from '../../state/unsettled-properties.js';
import type { UpdateContext } from '../../types/resource.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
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

/** A failed update's accepted additions can appear after the engine's
 * settleUnsettledPrevious read. Include just those live keys in a resend. */
export function segmentTagBaseline(previous: Model, live: Model, context?: UpdateContext): Model {
  const attempted = context?.unsettledItems?.get('Tags');
  if (!attempted?.size) return previous;
  const recorded = readTagList(previous['Tags'], 'recorded');
  const held = readTagList(live['Tags'], 'recorded');
  if (recorded.kind !== 'tags' || held.kind !== 'tags') return previous;
  const additions = held.tags.filter(
    ({ Key }) =>
      attempted.has(Key) && isUsableAttemptedName(Key) && !recorded.tags.some((t) => t.Key === Key)
  );
  return additions.length
    ? { ...previous, Tags: [...((previous['Tags'] as unknown[]) ?? []), ...additions] }
    : previous;
}

/** Include removed keys in the confirmation, but never compare unrelated tags. */
export function segmentTagsHeld(previous: unknown, desired: unknown, live: unknown): boolean {
  const wanted = readTagList(desired, 'desired');
  const actual = readTagList(live, 'recorded');
  if (wanted.kind !== 'tags' || actual.kind !== 'tags') return false;
  const values = new Map(actual.tags.map((t) => [t.Key, t.Value]));
  return (
    wanted.tags.every(({ Key, Value }) => values.get(Key) === Value) &&
    planTagDiff(previous, wanted.tags).remove.every((key) => !values.has(key))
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
  patch: readonly JsonPatchOp[];
  context: UpdateContext | undefined;
  unapplied: string[][];
  live: UpdateLiveModel;
  region: () => Promise<string | undefined>;
  warn: (message: string) => void;
}): Promise<{ model: Model; sent: boolean; unsettled?: boolean } | undefined> {
  const { logicalId, physicalId, previous, desired, live, patch, context } = input;
  if (!dimensionsMatch(desired, () => true)) return undefined;
  if (
    patch.some(
      (op) =>
        op.path !== '/Tags' &&
        !(
          (op.path === '/Description' || op.path === '/SegmentSort') &&
          (op.op === 'add' || op.op === 'replace')
        )
    )
  )
    return undefined;
  const fail = (message: string): never => {
    throw new ProvisioningError(message, SEGMENT_TYPE, logicalId, physicalId);
  };
  const before = await live.readRequired('check the segment dimensions before updating tags');
  if (
    !before ||
    !dimensionsMatch(
      before,
      (d) => Object.hasOwn(d, 'ProfileAttributes') && Object.hasOwn(d, 'CalculatedAttributes')
    )
  )
    return undefined;

  // On rollback these adds restore settings that AWS never removed. On a
  // genuine change CloudFormation applies only the tags, even for an add.
  for (const op of patch) {
    const key = op.path.slice(1);
    if (key === 'Tags' || isDeepStrictEqual(op.value, before[key])) continue;
    const message = `Customer Profiles keeps ${key} on this segment. Restore the previous setting or create a new segment to change it.`;
    if (context?.desiredFromAwsReadback || context?.replayingState) return fail(message);
    input.warn(message);
    input.unapplied.push([key]);
  }
  if (!patch.some((op) => op.path === '/Tags')) return { model: before, sent: false };
  const tags = refuseMalformedDesiredTags(desired['Tags'], SEGMENT_TYPE, logicalId, physicalId);
  if (new Set(tags.map((t) => t.Key)).size !== tags.length) {
    return fail('Duplicate segment tag keys. Declare each Tags key only once.');
  }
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
  // Never diff against all live tags: the segment can have other owners.
  const plan = planTagDiff(previous['Tags'], tags);
  // Honor #8098 even if a prior read and the desired value agree.
  if (context?.unsettledProperties?.has('Tags'))
    for (const tag of tags) plan.set.set(tag.Key, tag.Value);
  const warning = tagPlanWarning(plan, SEGMENT_TYPE, logicalId);
  if (warning) input.warn(warning);
  if (!plan.set.size && !plan.remove.length) return { model: before, sent: false };
  const recorded = readTagList(previous['Tags'], 'recorded');
  const held = readTagList(before['Tags'], 'recorded');
  const added =
    recorded.kind === 'tags' && held.kind === 'tags'
      ? [...plan.set.keys()].filter(
          (key) =>
            !recorded.tags.some((t) => t.Key === key) && !held.tags.some((t) => t.Key === key)
        )
      : [];

  const { CustomerProfilesClient, TagResourceCommand, UntagResourceCommand } =
    await import('@aws-sdk/client-customer-profiles');
  const client = new CustomerProfilesClient({ ...ambientClientDefaults(), region });
  try {
    context?.markUnsettled?.('Tags');
    if (plan.set.size) {
      await client.send(
        new TagResourceCommand({ resourceArn, tags: Object.fromEntries(plan.set) })
      );
      if (added.length) context?.markAttempted?.('Tags', added);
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
      return { model: after, sent: true };
  }
  const message =
    'Customer Profiles did not confirm the segment tag changes. Check the current tags and retry the deploy.';
  // Only the failure path saves newly attempted keys (#5498). Losing those
  // names on a stale read would strand them if the next template omits them.
  if (!after || added.length || context?.desiredFromAwsReadback || context?.replayingState)
    return fail(message);
  input.warn(message);
  input.unapplied.push(['Tags']);
  return { model: after, sent: true, unsettled: true };
}
