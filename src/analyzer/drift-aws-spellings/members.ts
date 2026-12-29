import { hasPlainPrototype } from '../../utils/own-keys.js';

export function mapChanged(
  list: readonly unknown[],
  map: (item: unknown, index: number) => unknown
): readonly unknown[] {
  const next = list.map(map);
  return next.some((item, i) => item !== list[i]) ? next : list;
}

export function holds(value: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(value, key) && value[key] !== undefined && value[key] !== null;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}

export function withOmitted(
  baseline: unknown,
  aws: unknown,
  path: readonly string[],
  omitted: (value: unknown) => boolean,
  by?: string
): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) return aws;
  if (segment === '*') {
    if (!Array.isArray(baseline) || !Array.isArray(aws)) return aws;
    if (by === undefined || (baseline.length === 1 && aws.length === 1)) {
      return mapChanged(aws, (item, i) => withOmitted(baseline[i], item, rest, omitted));
    }
    const sent = new Map<string, unknown>();
    for (const item of baseline) {
      if (!isPlainObject(item) || typeof item[by] !== 'string') continue;
      sent.set(item[by], sent.has(item[by]) ? undefined : item);
    }
    return mapChanged(aws, (item) =>
      isPlainObject(item) && typeof item[by] === 'string'
        ? withOmitted(sent.get(item[by]), item, rest, omitted)
        : item
    );
  }
  if (!isPlainObject(baseline) || !isPlainObject(aws) || !holds(baseline, segment)) return aws;
  if (rest.length > 0) {
    if (!holds(aws, segment)) return aws;
    const next = withOmitted(baseline[segment], aws[segment], rest, omitted, by);
    return next === aws[segment] ? aws : { ...aws, [segment]: next };
  }
  return omitted(baseline[segment]) && !holds(aws, segment)
    ? { ...aws, [segment]: baseline[segment] }
    : aws;
}
