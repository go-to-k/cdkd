/** Tag changes through a service's own API, for a resource Cloud Control cannot update. */
import type { UpdateContext } from '../../types/resource.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  planTagDiff,
  readTagList,
  refuseMalformedDesiredTags,
  tagPlanWarning,
} from '../tag-list.js';
import { neverReachedAws } from '../never-reached-aws.js';
import type { UpdateLiveModel } from './update-live-read.js';

type Model = Record<string, unknown>;

export interface ServiceTagClient {
  tag(tags: Record<string, string>): Promise<unknown>;
  untag(keys: string[]): Promise<unknown>;
  destroy(): void;
}

export interface ServiceTagsInput {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly resourceType: string;
  /** Names the resource in messages, such as "segment". */
  readonly noun: string;
  readonly service: string;
  readonly previous: Model;
  readonly desired: Model;
  readonly before: Model;
  readonly context: UpdateContext | undefined;
  readonly unapplied: string[][];
  readonly live: UpdateLiveModel;
  readonly warn: (message: string) => void;
  /** Called only when a tag has to change. */
  readonly open: () => Promise<ServiceTagClient>;
}

export interface ServiceTagsResult {
  model: Model;
  sent: boolean;
  unsettled?: boolean;
}

function notApplied(error: unknown): boolean {
  if (neverReachedAws(error)) return true;
  const { httpStatusCode: status, attempts = 1 } =
    (error as { $metadata?: { httpStatusCode?: number; attempts?: number } } | undefined)
      ?.$metadata ?? {};
  // After an SDK retry, an earlier attempt can have been applied.
  return status !== undefined && status >= 400 && status < 500 && attempts === 1;
}

export async function applyServiceTags(input: ServiceTagsInput): Promise<ServiceTagsResult> {
  const { logicalId, physicalId, resourceType, noun, service } = input;
  const { previous, desired, before, live, context } = input;
  const fail = (message: string): never => {
    throw new ProvisioningError(message, resourceType, logicalId, physicalId);
  };
  const tags = refuseMalformedDesiredTags(desired['Tags'], resourceType, logicalId, physicalId);
  if (new Set(tags.map((t) => t.Key)).size !== tags.length) {
    return fail(`Duplicate ${noun} tag keys. Declare each Tags key only once.`);
  }
  // Never diff against all live tags: the resource can have other owners.
  const plan = planTagDiff(previous['Tags'], tags);
  if (context?.unsettledProperties?.has('Tags'))
    for (const tag of tags) plan.set.set(tag.Key, tag.Value);
  const warning = tagPlanWarning(plan, resourceType, logicalId);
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

  const client = await input.open();
  try {
    context?.markUnsettled?.('Tags');
    if (plan.set.size) {
      const attempted = (): void => {
        if (added.length) context?.markAttempted?.('Tags', added);
      };
      try {
        await client.tag(Object.fromEntries(plan.set));
      } catch (error) {
        // A key AWS never set is not cdkd's to remove later; any other failure may have set it.
        if (!notApplied(error)) attempted();
        throw error;
      }
      attempted();
    }
    if (plan.remove.length) await client.untag(plan.remove);
  } finally {
    live.invalidate();
    client.destroy();
  }

  const after = await live.readRequired(`confirm the ${noun} tag update`);
  const actual = readTagList(after?.['Tags'], 'recorded');
  if (after && actual.kind === 'tags') {
    const values = new Map(actual.tags.map((t) => [t.Key, t.Value]));
    if (
      [...plan.set].every(([key, value]) => values.get(key) === value) &&
      plan.remove.every((key) => !values.has(key))
    )
      return { model: after, sent: true };
  }
  const message = `${service} did not confirm the ${noun} tag changes. Check the current tags and retry the deploy.`;
  // Only the failure path saves attempted tag keys; passing on a stale read would strand them if
  // the next template omits them.
  if (!after || added.length || context?.desiredFromAwsReadback || context?.replayingState)
    return fail(message);
  input.warn(message);
  input.unapplied.push(['Tags']);
  return { model: after, sent: true, unsettled: true };
}
