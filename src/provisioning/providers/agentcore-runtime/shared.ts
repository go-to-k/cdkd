import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags, tagMapAsList, type CfnTagEntry } from '../../tag-list.js';

/**
 * Values shared by `agentcore-runtime-provider.ts` and its companion files
 * (go-to-k/cdkd#5835).
 */

/**
 * The members whose VALUE is a user-keyed string map, so the case flip must
 * stop at the member name: its keys are tag keys / scope names, not shape
 * fields (issue #5433 — a `ManagedVpcResource.Tags` key `Env` went out as
 * `env`). Listed by name rather than derived from the schema: the cdkd
 * schema digest does not tell a map apart from an unexpanded struct, and the
 * names below are maps wherever they occur in the Runtime shapes.
 * `Tags`: `AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint` and
 * `.PrivateEndpointOverrides[].PrivateEndpoint` `ManagedVpcResource.Tags`.
 * `AdvertisedScopeMapping`: `CustomJWTAuthorizer` in the SDK shape (not yet
 * in the CFn schema, but `GetAgentRuntime` returns it). `EnvironmentVariables`
 * is a top-level map passed through verbatim, never converted.
 */
export const CFN_MAP_KEYS: ReadonlySet<string> = new Set(['Tags', 'AdvertisedScopeMapping']);
export const SDK_MAP_KEYS: ReadonlySet<string> = new Set(['tags', 'advertisedScopeMapping']);

/** `aws:`-prefixed keys are reserved: AWS refuses a user's attempt to set or remove them. */
export function isUserTagKey(key: string): boolean {
  return !key.startsWith('aws:');
}

/** The accepted shape of the Runtime's top-level `Tags`, named by a refusal. */
const RUNTIME_TAGS_WHAT =
  'a map of tag keys to scalar values or a list of tags with a non-empty string Key and a scalar Value';

/**
 * Refuse a malformed desired top-level `Tags` before any call
 * (go-to-k/cdkd#3994). `AWS::BedrockAgentCore::Runtime.Tags` is a key -> value
 * MAP (what CDK synthesizes); a hand-written `{Key, Value}[]` list is read
 * too. A reserved `aws:` key is refused as well: AWS rejects setting one, so
 * dropping it would deploy a template CloudFormation refuses.
 */
export function desiredRuntimeTags(
  raw: unknown,
  resourceType: string,
  logicalId: string,
  physicalId?: string
): CfnTagEntry[] {
  const tags = refuseMalformedDesiredTags(
    tagMapAsList(raw),
    resourceType,
    logicalId,
    physicalId,
    'Tags',
    RUNTIME_TAGS_WHAT
  );
  if (!tags.every((t) => isUserTagKey(t.Key))) {
    throw markNonRetryable(
      new ProvisioningError(
        `${physicalId !== undefined ? 'desired ' : ''}Tags of ${resourceType} ${logicalId} ` +
          `holds a reserved aws: key, which AWS does not let a user set — the resource was not ` +
          `${physicalId !== undefined ? 'updated' : 'created'}`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  return tags;
}
