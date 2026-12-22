const READ_BACK = Symbol('cdkd.readBackAttributes');

type Marked = { [READ_BACK]?: ReadonlySet<string> };

export function markReadBackAttributes(before: object, after: object): void {
  if (before === after) return;
  const b = before as Record<string, { attributes?: Record<string, unknown> } | undefined>;
  for (const [logicalId, record] of Object.entries(
    after as Record<string, { attributes?: Record<string, unknown> } | undefined>
  )) {
    if (!record || record === b[logicalId]) continue;
    const prior = Object.hasOwn(b, logicalId) ? b[logicalId]?.attributes : undefined;
    const added = Object.keys(record.attributes ?? {}).filter(
      (a) => !(prior && Object.hasOwn(prior, a))
    );
    if (added.length === 0) continue;
    Object.defineProperty(record, READ_BACK, { value: new Set(added), enumerable: false });
  }
}

export function isReadBackAttribute(record: unknown, attribute: string): boolean {
  return (
    typeof record === 'object' &&
    record !== null &&
    ((record as Marked)[READ_BACK]?.has(attribute) ?? false)
  );
}
