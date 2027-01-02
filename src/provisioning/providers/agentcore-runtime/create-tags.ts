import {
  ListTagsForResourceCommand,
  ResourceNotFoundException,
  TagResourceCommand,
  UntagResourceCommand,
  type BedrockAgentCoreControlClient,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { isTransientReadFailure } from '../../status-read-again.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { CfnTagEntry } from '../../tag-list.js';
import { isUserTagKey } from './shared.js';
import {
  deadlineRetrySleep,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

export const CREATE_TAG_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000];

/**
 * Retry in place: the engine's retry would replay the whole create, which collides with the
 * resource just made. A tag call may repeat, so one AWS did not answer is sent again too.
 */
function isTransientTagFailure(error: unknown): boolean {
  return (
    isTransientReadFailure(error) ||
    error instanceof ResourceNotFoundException ||
    (error instanceof Error && error.name === 'ResourceNotFoundException')
  );
}

export async function sendCreateTagCallWithRetry<T>(
  send: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  debug: (message: string) => void
): Promise<T> {
  let lastRefusal: unknown;
  for (let attempt = 0; ; attempt++) {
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

export interface CreateTagDeps {
  client: BedrockAgentCoreControlClient;
  send: <T>(call: () => Promise<T>) => Promise<T>;
  debug: (message: string) => void;
  subject?: string;
}

export function nestedTagKeys(properties: Record<string, unknown>): Set<string> {
  return new Set(nestedTagValues(properties).keys());
}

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
 * CreateAgentRuntime can drop `tags`; sent without them it copies nested `ManagedVpcResource.Tags`
 * onto the runtime.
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
  // Untag only a key holding the nested value: any other was set by someone else, and
  // CloudFormation keeps it.
  const mayUntag = (key: string): boolean =>
    isUserTagKey(key) && copied.get(key)?.has(live?.[key] ?? '') === true && !declared.has(key);
  const extra = Object.keys(live ?? {}).filter(mayUntag);
  if (extra.length > 0) {
    deps.debug(
      safeMsg`New ${subject} ${agentRuntimeId} holds ${extra.length} tag(s) AWS copied from a nested ManagedVpcResource.Tags that its top-level Tags does not declare; removing them with UntagResource`
    );
    await deps.send(() =>
      deps.client.send(new UntagResourceCommand({ resourceArn, tagKeys: extra }))
    );
  }
  if (Object.keys(missing).length > 0) {
    if (live !== undefined) {
      deps.debug(
        safeMsg`New ${subject} ${agentRuntimeId} lacks ${Object.keys(missing).length} of the tag(s) its create request was sent; setting them with TagResource`
      );
    }
    await deps.send(() => deps.client.send(new TagResourceCommand({ resourceArn, tags: missing })));
  }
}
