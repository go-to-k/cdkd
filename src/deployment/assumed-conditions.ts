/**
 * A side table, since a marker key would read as a condition. Keep this module import-free so
 * mocking the resolver spares it.
 */

const assumedConditionNames = new WeakMap<object, ReadonlySet<string>>();

export function recordAssumedConditions(
  conditions: Record<string, boolean>,
  assumed: ReadonlySet<string>
): void {
  assumedConditionNames.set(conditions, assumed);
}

export function conditionsAssumedFalse(conditions: Record<string, boolean>): ReadonlySet<string> {
  return assumedConditionNames.get(conditions) ?? new Set<string>();
}
