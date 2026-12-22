/** The SDK sends a string for a DOCUMENT member as a JSON string; CloudFormation parses it first. */
export function documentFromJsonString(value: unknown): unknown {
  if (typeof value !== 'string' || value.trimStart()[0] !== '{') return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

/** An object sent as-is for a string member is rejected; CloudFormation sends its JSON text. */
export function jsonStringFromDocument(value: unknown): unknown {
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
}
