import { isDeepStrictEqual } from 'node:util';
import { mentionsMask } from '../../deployment/secret-redaction/recorded-secrecy.js';
import { isUsableAttemptedName } from '../../state/unsettled-properties.js';
import type { UpdateContext } from '../../types/resource.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { planTagDiff, readTagList } from '../tag-list.js';
import { applyServiceTags, serviceTagClient, type ServiceTagsResult } from './service-tags.js';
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
 * A failed update's accepted tag additions can appear after settleUnsettledPrevious reads, so
 * resend just those live keys.
 */
export function segmentTagBaseline(
  previous: Model,
  desired: Model,
  live: Model,
  context?: UpdateContext
): Model {
  const attempted = context?.unsettledItems?.get('Tags');
  const recorded = readTagList(previous['Tags'], 'recorded');
  const held = readTagList(live['Tags'], 'recorded');
  if (recorded.kind !== 'tags' || held.kind !== 'tags') return previous;
  if (context?.previousIsAttempted === true) {
    // AWS shows the key with a value the failed update never meant to send, and the record does not
    // claim it: it is another owner's. A key AWS does not show may be an addition that lags.
    const live = new Map(held.tags.map((t) => [t.Key, t.Value]));
    const wanted = readTagList(desired['Tags'], 'desired');
    const desiredKeys = new Set(wanted.kind === 'tags' ? wanted.tags.map((t) => t.Key) : []);
    // The record can hold a masked key; the journal masks that tag's value too.
    const maskedKey = [...(attempted ?? [])].some((name) => !isUsableAttemptedName(name));
    const kept = new Set(recorded.tags.map((t) => t.Key));
    for (const { Key, Value } of recorded.tags) {
      const claimed = attempted?.has(Key) || (maskedKey && mentionsMask(Value));
      if (!claimed && live.has(Key) && live.get(Key) !== Value && !desiredKeys.has(Key))
        kept.delete(Key);
    }
    if (kept.size < recorded.tags.length) {
      const Tags = (previous['Tags'] as Array<{ Key: string }>).filter(({ Key }) => kept.has(Key));
      previous = { ...previous, Tags };
    }
  }
  if (!attempted?.size) return previous;
  const additions = held.tags.filter(
    ({ Key }) =>
      attempted.has(Key) && isUsableAttemptedName(Key) && !recorded.tags.some((t) => t.Key === Key)
  );
  return additions.length
    ? { ...previous, Tags: [...((previous['Tags'] as unknown[]) ?? []), ...additions] }
    : previous;
}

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
 * Use the service only if the live model holds both exclusive Dimension members: even a tag-only
 * patch then fails, and SegmentGroups is create-only.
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
}): Promise<ServiceTagsResult | undefined> {
  const { logicalId, physicalId, desired, live, patch, context } = input;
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

  // On rollback these adds restore settings AWS never removed; on a real change CloudFormation
  // applies only the tags.
  for (const op of patch) {
    const key = op.path.slice(1);
    if (key === 'Tags' || isDeepStrictEqual(op.value, before[key])) continue;
    const message = `Customer Profiles keeps ${key} on this segment. Restore the previous setting or create a new segment to change it.`;
    if (context?.desiredFromAwsReadback || context?.replayingState) return fail(message);
    input.warn(message);
    input.unapplied.push([key]);
  }
  if (!patch.some((op) => op.path === '/Tags')) return { model: before, sent: false };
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
  return applyServiceTags({
    ...input,
    resourceType: SEGMENT_TYPE,
    noun: 'segment',
    service: 'Customer Profiles',
    previous: segmentTagBaseline(input.previous, desired, before, context),
    before,
    open: async () => {
      const { CustomerProfilesClient, TagResourceCommand, UntagResourceCommand } =
        await import('@aws-sdk/client-customer-profiles');
      const client = new CustomerProfilesClient({ ...ambientClientDefaults(), region });
      return serviceTagClient(client, {
        tag: (tags) => client.send(new TagResourceCommand({ resourceArn, tags })),
        untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
      });
    },
  });
}
