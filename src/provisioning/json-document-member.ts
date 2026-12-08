/**
 * A CloudFormation property declared `type: [string, object]` ("a JSON object,
 * or a JSON object as a string") may reach a provider in either spelling. When
 * the AWS SDK member it fills is a Smithy DOCUMENT (`__DocumentType`), the SDK
 * serializes a string as a JSON string, so the service stores the text where
 * CloudFormation, which parses it, stores the object (go-to-k/cdkd#7878:
 * ECS `LifecycleHooks[].HookDetails` reached the hook target as a string).
 *
 * Returns the parsed object for a string holding a JSON object, and any other
 * value unchanged: an object passes through, and a string that is not a JSON
 * object is left for AWS to judge, as before.
 *
 * The opposite direction is {@link jsonStringFromDocument}; the population of
 * both directions is pinned in `tests/unit/provisioning/json-document-members.test.ts`.
 */
export function documentFromJsonString(value: unknown): unknown {
  if (typeof value !== 'string' || value.trimStart()[0] !== '{') return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

/**
 * The STRING-member direction of the same `[string, object]` spelling: the
 * SDK member is a string (EMR `AdditionalInfo`), so an object spelling is sent
 * as its JSON text, as CloudFormation does; a string passes through unchanged.
 * Without it the JSON protocol serializes the object as-is and the service
 * rejects the call.
 */
export function jsonStringFromDocument(value: unknown): unknown {
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
}
