export function pascalToCamelCaseKeys(
  value: unknown,
  preserveKeys?: ReadonlySet<string>,
  preservedValue: (value: unknown) => unknown = (v) => v
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => pascalToCamelCaseKeys(item, preserveKeys, preservedValue));
  }
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const camelKey = key.charAt(0).toLowerCase() + key.slice(1);
      result[camelKey] = preserveKeys?.has(key)
        ? preservedValue(val)
        : pascalToCamelCaseKeys(val, preserveKeys, preservedValue);
    }
    return result;
  }
  return value;
}

export function camelToPascalCaseKeys(value: unknown, preserveKeys?: ReadonlySet<string>): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => camelToPascalCaseKeys(item, preserveKeys));
  }
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const pascalKey = key.charAt(0).toUpperCase() + key.slice(1);
      result[pascalKey] = preserveKeys?.has(key) ? val : camelToPascalCaseKeys(val, preserveKeys);
    }
    return result;
  }
  return value;
}
