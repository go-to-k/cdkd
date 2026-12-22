import {
  ListTagsForResourceCommand,
  ResourceNotFoundException,
  TagResourceCommand,
  UntagResourceCommand,
  type BedrockAgentCoreControlClient,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { isThrottlingError } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { CfnTagEntry } from '../../tag-list.js';
import { isUserTagKey } from './shared.js';
import {
  deadlineRetrySleep,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

/**
 * Backoff between attempts of a post-create tag call (go-to-k/cdkd#2762); its
 * length is the number of retries. Kept short: it runs inside one create.
 */
export const CREATE_TAG_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000];

/**
 * A post-create tag call's failure worth retrying in place: a throttle, or a
 * not-found from a resource the create just returned (read-after-create
 * lag). Retrying here matters because the alternative is worse: the failure
 * would reach the engine's retry, which replays the whole create, and a second
 * create collides with the resource this attempt made.
 */
function isTransientTagFailure(error: unknown): boolean {
  return (
    isThrottlingError(error) ||
    error instanceof ResourceNotFoundException ||
    (error instanceof Error && error.name === 'ResourceNotFoundException')
  );
}

/**
 * Send a post-create tag call, retrying only {@link isTransientTagFailure}
 * on {@link CREATE_TAG_RETRY_DELAYS_MS}; anything else, or the last
 * attempt's failure, is thrown as it is. Shared by the Runtime provider and
 * the Cloud Control route's create (go-to-k/cdkd#7969).
 */
export async function sendCreateTagCallWithRetry<T>(
  send: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  debug: (message: string) => void
): Promise<T> {
  let lastRefusal: unknown;
  for (let attempt = 0; ; attempt++) {
    // go-to-k/cdkd#8837: no re-send past --resource-timeout.
    throwIfDeadlineExpired(lastRefusal);
    try {
      return await send();
    } catch (error) {
      const delay = CREATE_TAG_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientTagFailure(error)) throw error;
      lastRefusal = error;
      debug(
        safeMsg`Post-create tag call failed transiently (${describeAwsFailure(error).summary}); retrying in ${delay}ms`
      );
      await deadlineRetrySleep(delay, error, (ms) => sleep(ms));
    }
  }
}

/**
 * What {@link reconcileCreateTags} reads and writes through: an AgentCore
 * control client, a transient-retrying send
 * ({@link sendCreateTagCallWithRetry}) and a debug log. `subject` names the
 * resource in those lines (`runtime` when absent; `gateway` on the Cloud
 * Control route, go-to-k/cdkd#7969).
 */
export interface CreateTagDeps {
  client: BedrockAgentCoreControlClient;
  send: <T>(call: () => Promise<T>) => Promise<T>;
  debug: (message: string) => void;
  subject?: string;
}

/**
 * The keys of every `Tags` member BELOW the top level of an AgentCore
 * resource's properties (go-to-k/cdkd#7967, #7969): today the
 * `ManagedVpcResource.Tags` of
 * `AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint` and of each
 * `PrivateEndpointOverrides[].PrivateEndpoint`. Walked rather than listed, so
 * a nested `Tags` a later schema adds is found too. A map's keys and a
 * `{Key, Value}` list's keys both count; a scalar named `Tags` (an
 * `EnvironmentVariables` entry) holds none.
 */
export function nestedTagKeys(properties: Record<string, unknown>): Set<string> {
  return new Set(nestedTagValues(properties).keys());
}

/**
 * {@link nestedTagKeys} with the values each key is declared with
 * (go-to-k/cdkd#7969 review): a live tag is a copy only when its value is one
 * of them, so a same-named tag another party set to another value is kept.
 */
export function nestedTagValues(properties: Record<string, unknown>): Map<string, Set<string>> {
  const values = new Map<string, Set<string>>();
  const add = (key: unknown, value: unknown): void => {
    if (typeof key !== 'string') return;
    const set = values.get(key) ?? new Set<string>();
    if (value !== null && value !== undefined && typeof value !== 'object') set.add(String(value));
    values.set(key, set);
  };
  const walk = (value: unknown, depth: number): void => {
    if (depth > 32 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [name, member] of Object.entries(value as Record<string, unknown>)) {
      if (name === 'Tags' && depth > 0) {
        if (Array.isArray(member)) {
          for (const t of member) {
            const entry = t as { Key?: unknown; Value?: unknown } | null;
            add(entry?.Key, entry?.Value);
          }
        } else if (member !== null && typeof member === 'object') {
          for (const [key, v] of Object.entries(member)) add(key, v);
        }
        continue;
      }
      walk(member, depth + 1);
    }
  };
  walk(properties, 0);
  return values;
}

/**
 * Leave a NEW runtime (or, on the Cloud Control route, gateway:
 * go-to-k/cdkd#7969) holding the template's top-level user tags and none of
 * the nested tags AWS copied onto it.
 *
 * Two AWS behaviours meet here. `CreateAgentRuntime` sent with `tags` has
 * answered with a runtime holding none of them (go-to-k/cdkd#2762 integ,
 * us-east-1, cause unknown), so a declared key missing or holding another
 * value is set again with `TagResource`. And `CreateAgentRuntime` sent with
 * NO `tags` copies the nested `ManagedVpcResource.Tags` onto the runtime
 * itself (go-to-k/cdkd#7967, measured us-east-1 on both the override and the
 * non-override `PrivateEndpoint`), which CloudFormation never meets: its
 * request always carries the `aws:cloudformation:*` tags. So a live user key
 * that a nested `Tags` declares and the top-level `Tags` does not is
 * untagged when it holds a value a nested `Tags` declares for it. Decided
 * by provenance: a key no nested `Tags` declares, or one holding another
 * value, was added
 * by someone else (an organization's auto-tagger during the READY wait, or
 * out of band on the EXISTING runtime a declared `ClientToken` can answer
 * with), and CloudFormation keeps those. Only here, at create:
 * `UpdateAgentRuntime` never copies.
 *
 * Calls: none when the template declares no top-level and no nested tags.
 * A failed read sets every declared tag when no nested `Tags` exists (no key
 * can have been copied), and throws otherwise: the runtime may hold a tag the
 * template does not declare and cdkd cannot see it. A failed `TagResource` /
 * `UntagResource` throws. `create()` marks either throw an auxiliary failure
 * and retires the runtime, as for a failed tag write before #7967.
 */
export async function reconcileCreateTags(
  deps: CreateTagDeps,
  agentRuntimeId: string,
  resourceArn: string,
  desired: CfnTagEntry[],
  properties: Record<string, unknown>
): Promise<void> {
  const subject = deps.subject ?? 'runtime';
  const copied = nestedTagValues(properties);
  if (desired.length === 0 && copied.size === 0) return;
  let live: Record<string, string> | undefined;
  try {
    live =
      (await deps.send(() => deps.client.send(new ListTagsForResourceCommand({ resourceArn }))))
        .tags ?? {};
  } catch (err) {
    if (copied.size > 0) {
      deps.debug(
        safeMsg`Could not read the tags of new ${subject} ${agentRuntimeId}, which may hold the nested ManagedVpcResource tags AWS copies onto it: ${describeAwsFailure(err).detail}`
      );
      throw err;
    }
    deps.debug(
      safeMsg`Could not read the tags of new ${subject} ${agentRuntimeId} (${describeAwsFailure(err).detail}); setting every declared tag`
    );
  }
  const missing = Object.fromEntries(
    desired.filter((t) => live?.[t.Key] !== t.Value).map((t) => [t.Key, t.Value])
  );
  const declared = new Set(desired.map((t) => t.Key));
  // A copy carries the nested value: a same-named key holding another value
  // was set by someone else (an auto-tagger), and CloudFormation keeps it.
  const mayUntag = (key: string): boolean =>
    isUserTagKey(key) && copied.get(key)?.has(live?.[key] ?? '') === true && !declared.has(key);
  const extra = Object.keys(live ?? {}).filter(mayUntag);
  if (Object.keys(missing).length > 0) {
    if (live !== undefined) {
      deps.debug(
        safeMsg`New ${subject} ${agentRuntimeId} lacks ${Object.keys(missing).length} of the tag(s) its create request was sent; setting them with TagResource`
      );
    }
    await deps.send(() => deps.client.send(new TagResourceCommand({ resourceArn, tags: missing })));
  }
  if (extra.length > 0) {
    deps.debug(
      safeMsg`New ${subject} ${agentRuntimeId} holds ${extra.length} tag(s) AWS copied from a nested ManagedVpcResource.Tags that its top-level Tags does not declare; removing them with UntagResource`
    );
    await deps.send(() =>
      deps.client.send(new UntagResourceCommand({ resourceArn, tagKeys: extra }))
    );
  }
}
