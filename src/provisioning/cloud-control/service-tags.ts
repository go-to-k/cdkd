/** Tag changes through a service's own API, for a resource Cloud Control cannot update. */
import {
  enclosingDeadlineSignal,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import type { UpdateContext } from '../../types/resource.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  planTagDiff,
  readTagList,
  refuseMalformedDesiredTags,
  tagPlanWarning,
} from '../tag-list.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { neverReachedAws } from '../never-reached-aws.js';
import { serviceTagBaseline } from './rollback-tag-ownership.js';
import type { UpdateLiveModel } from './update-live-read.js';

type Model = Record<string, unknown>;

export interface ServiceTagClient {
  tag(tags: Record<string, string>): Promise<unknown>;
  untag(keys: string[]): Promise<unknown>;
  /** Whether a `tag` call that failed or still runs can have set tags. */
  maySet(): boolean;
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
  /** Reads the result back where Cloud Control's model does not show the tags. */
  readonly confirm?: () => Promise<Model>;
}

export interface ServiceTagsResult {
  model: Model;
  sent: boolean;
  unsettled?: readonly string[];
}

/** For one attempt: whether its failure proves that AWS changed nothing. */
function setNothing(error: unknown): boolean {
  const status = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
    ?.httpStatusCode;
  return neverReachedAws(error) || (status !== undefined && status >= 400 && status < 500);
}

type Next = (args: object) => Promise<object>;
export interface SdkClient {
  readonly middlewareStack: unknown;
  destroy(): void;
}
interface RelativeStack {
  addRelativeTo(
    middleware: (next: Next) => Next,
    options: { name: string; relation: 'after'; toMiddleware: string }
  ): void;
}

/**
 * Judges every attempt: the SDK's retry reports only the last one, and an earlier one can have
 * applied. Tells whether a call that failed or still runs can have changed something.
 */
export function watchAttempts(client: SdkClient): () => boolean {
  let maySet = false;
  let sending = false;
  // Inside the retry, so that it runs once per attempt, and never for a call that made none.
  (client.middlewareStack as RelativeStack).addRelativeTo(
    (next) => async (args) => {
      // A read or an earlier attempt may have crossed --resource-timeout; nothing is sent after it.
      throwIfDeadlineExpired();
      sending = true;
      try {
        return await next(args);
      } catch (error) {
        maySet ||= !setNothing(error);
        throw error;
      } finally {
        sending = false;
      }
    },
    { name: 'cdkdAttempts', relation: 'after', toMiddleware: 'retryMiddleware' }
  );
  return () => maySet || sending;
}

/** Before a write: a Ctrl-C during the read before it must stop the update. */
export function throwIfInterrupted(what: string): void {
  const watch = startInterruptWatch(what);
  try {
    if (watch.isInterrupted()) throw watch.onInterrupted();
  } finally {
    watch.dispose();
  }
}

/**
 * Sends one write through its own client, never after a Ctrl-C or `--resource-timeout`. `applied`
 * runs once AWS can have applied it: a call it refused changed nothing.
 */
export async function sendMarked<T>(
  client: SdkClient,
  what: string,
  send: () => Promise<T>,
  applied: () => void
): Promise<T> {
  const maySet = watchAttempts(client);
  const mark = (): void => {
    if (maySet()) applied();
  };
  throwIfInterrupted(what);
  throwIfDeadlineExpired();
  // At --resource-timeout the engine saves the marks at once, not when this call ends.
  const deadline = enclosingDeadlineSignal();
  deadline?.addEventListener('abort', mark);
  try {
    const response = await send();
    applied();
    return response;
  } catch (error) {
    mark();
    throw error;
  } finally {
    deadline?.removeEventListener('abort', mark);
  }
}

export function serviceTagClient(
  client: SdkClient,
  calls: Pick<ServiceTagClient, 'tag' | 'untag'>
): ServiceTagClient {
  return { ...calls, maySet: watchAttempts(client), destroy: () => client.destroy() };
}

/** The template's tags, or a refusal of a list the service cannot take. */
export function desiredServiceTags(
  input: Pick<
    ServiceTagsInput,
    'logicalId' | 'physicalId' | 'resourceType' | 'noun' | 'desired' | 'previous' | 'context'
  >
): ReturnType<typeof refuseMalformedDesiredTags> {
  const { logicalId, physicalId, resourceType } = input;
  const tags = refuseMalformedDesiredTags(
    input.desired['Tags'],
    resourceType,
    logicalId,
    physicalId
  );
  if (new Set(tags.map((t) => t.Key)).size !== tags.length) {
    throw new ProvisioningError(
      `Duplicate ${input.noun} tag keys. Declare each Tags key only once.`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  const recorded = readTagList(input.previous['Tags'], 'recorded');
  const same = (Key: string, Value: string): boolean =>
    recorded.kind === 'tags' && recorded.tags.some((t) => t.Key === Key && t.Value === Value);
  const resent = input.context?.unsettledProperties?.has('Tags') === true;
  if (
    tags.some(
      ({ Key, Value }) =>
        (resent || !same(Key, Value)) &&
        (mentionsMask(Value) || valueMentionsDynamicReference(Value))
    )
  ) {
    throw new ProvisioningError(
      `Refusing to tag the ${input.noun}: cdkd holds only a masked or unresolved value for one of its Tags, so nothing was changed. Deploy again with the real value in the template.`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  return tags;
}

/** AWS's limit for one resource; `aws:` tags do not count. */
const MAX_TAGS = 50;

export async function applyServiceTags(input: ServiceTagsInput): Promise<ServiceTagsResult> {
  const { logicalId, physicalId, resourceType, noun, service } = input;
  const { before, live, context } = input;
  const previous = serviceTagBaseline(input.previous, input.desired, before, context);
  const fail = (message: string): never => {
    throw new ProvisioningError(message, resourceType, logicalId, physicalId);
  };
  const tags = desiredServiceTags(input);
  // Never diff against all live tags: the resource can have other owners.
  const plan = planTagDiff(previous['Tags'], tags);
  if (context?.unsettledProperties?.has('Tags'))
    for (const tag of tags) plan.set.set(tag.Key, tag.Value);
  // After a half-applied update, send only what the service's own read lacks. A rollback sends all.
  if (input.confirm && context?.unsettledProperties?.has('Tags') && !context.replayingState) {
    const live = new Map(
      (before['Tags'] as Array<{ Key: string; Value?: string }>).map((t) => [t.Key, t.Value])
    );
    for (const [key, value] of plan.set) if (live.get(key) === value) plan.set.delete(key);
    plan.remove = plan.remove.filter((key) => live.has(key));
  }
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

  const keys = new Set(held.kind === 'tags' ? held.tags.map((t) => t.Key) : []);
  for (const key of plan.set.keys()) keys.add(key);
  const own = [...keys].filter((key) => !key.startsWith('aws:'));
  // Not when the removal makes too little room: the resource would lose a tag for a refused call.
  const untagFirst =
    own.length > MAX_TAGS && own.filter((key) => !plan.remove.includes(key)).length <= MAX_TAGS;
  const interruptible = `the ${noun} tag update`;
  if (untagFirst) {
    throwIfInterrupted(interruptible);
    // Its own client: `maySet` must judge the tag call alone.
    const first = await input.open();
    try {
      context?.markUnsettled?.('Tags');
      await first.untag(plan.remove);
    } finally {
      live.invalidate();
      first.destroy();
    }
  }
  throwIfInterrupted(interruptible);
  const client = await input.open();
  try {
    context?.markUnsettled?.('Tags');
    if (plan.set.size) {
      const attempted = (): void => {
        if (added.length) context?.markAttempted?.('Tags', added);
      };
      // At --resource-timeout the engine saves the marks at once, not when this call ends.
      const deadline = enclosingDeadlineSignal();
      const timedOut = (): void => {
        if (client.maySet()) attempted();
      };
      deadline?.addEventListener('abort', timedOut);
      try {
        await client.tag(Object.fromEntries(plan.set));
      } catch (error) {
        // A key AWS never set is not cdkd's to remove later; any other key it added is.
        if (client.maySet()) attempted();
        throw error;
      } finally {
        deadline?.removeEventListener('abort', timedOut);
      }
      attempted();
    }
    if (plan.remove.length && !untagFirst) {
      if (plan.set.size) throwIfInterrupted(interruptible);
      await client.untag(plan.remove);
    }
  } finally {
    live.invalidate();
    client.destroy();
  }

  const after = await (input.confirm?.() ?? live.readRequired(`confirm the ${noun} tag update`));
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
  return { model: after, sent: true, unsettled: ['Tags'] };
}
