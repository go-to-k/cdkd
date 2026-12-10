import {
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  type BedrockAgentCoreControlClient,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { CfnTagEntry } from '../../tag-list.js';
import { isUserTagKey } from './shared.js';

/**
 * What {@link reconcileCreateTags} reads and writes through: the provider's
 * client, its transient-retrying send (`sendCreateTagCall`) and its debug log.
 */
export interface CreateTagDeps {
  client: BedrockAgentCoreControlClient;
  send: <T>(call: () => Promise<T>) => Promise<T>;
  debug: (message: string) => void;
}

/**
 * The keys of every `Tags` member BELOW the top level of a Runtime's
 * properties (go-to-k/cdkd#7967): today the `ManagedVpcResource.Tags` of
 * `AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint` and of each
 * `PrivateEndpointOverrides[].PrivateEndpoint`. Walked rather than listed, so
 * a nested `Tags` a later schema adds is found too. A map's keys and a
 * `{Key, Value}` list's keys both count; a scalar named `Tags` (an
 * `EnvironmentVariables` entry) holds none.
 */
export function nestedTagKeys(properties: Record<string, unknown>): Set<string> {
  const keys = new Set<string>();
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
            const key = (t as { Key?: unknown } | null)?.Key;
            if (typeof key === 'string') keys.add(key);
          }
        } else if (member !== null && typeof member === 'object') {
          for (const key of Object.keys(member)) keys.add(key);
        }
        continue;
      }
      walk(member, depth + 1);
    }
  };
  walk(properties, 0);
  return keys;
}

/**
 * Leave a NEW runtime holding the template's top-level user tags and none of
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
 * untagged. Decided by provenance: a key no nested `Tags` declares was added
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
  const copied = nestedTagKeys(properties);
  if (desired.length === 0 && copied.size === 0) return;
  let live: Record<string, string> | undefined;
  try {
    live =
      (await deps.send(() => deps.client.send(new ListTagsForResourceCommand({ resourceArn }))))
        .tags ?? {};
  } catch (err) {
    if (copied.size > 0) {
      deps.debug(
        safeMsg`Could not read the tags of new runtime ${agentRuntimeId}, which may hold the nested ManagedVpcResource tags AWS copies onto it: ${describeAwsFailure(err).detail}`
      );
      throw err;
    }
    deps.debug(
      safeMsg`Could not read the tags of new runtime ${agentRuntimeId} (${describeAwsFailure(err).detail}); setting every declared tag`
    );
  }
  const missing = Object.fromEntries(
    desired.filter((t) => live?.[t.Key] !== t.Value).map((t) => [t.Key, t.Value])
  );
  const declared = new Set(desired.map((t) => t.Key));
  const mayUntag = (key: string): boolean =>
    isUserTagKey(key) && copied.has(key) && !declared.has(key);
  const extra = Object.keys(live ?? {}).filter(mayUntag);
  if (Object.keys(missing).length > 0) {
    if (live !== undefined) {
      deps.debug(
        safeMsg`New runtime ${agentRuntimeId} lacks ${Object.keys(missing).length} of the tag(s) CreateAgentRuntime was sent; setting them with TagResource`
      );
    }
    await deps.send(() => deps.client.send(new TagResourceCommand({ resourceArn, tags: missing })));
  }
  if (extra.length > 0) {
    deps.debug(
      safeMsg`New runtime ${agentRuntimeId} holds ${extra.length} tag(s) AWS copied from a nested ManagedVpcResource.Tags that its top-level Tags does not declare; removing them with UntagResource`
    );
    await deps.send(() =>
      deps.client.send(new UntagResourceCommand({ resourceArn, tagKeys: extra }))
    );
  }
}
