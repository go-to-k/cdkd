/**
 * Which attributes of a state record the `--from-cfn-stack` read-back supplied
 * (go-to-k/cdkd#8431), so a consumer can tell them from attributes a cdkd
 * deploy recorded. cdkd's state carries provenance for its own records (the
 * secret mask, a nested stack's `secretNamedAttributes`); a read-back value has
 * none, so the ECS resolver judges it by cdk-local's secret-capable rule
 * instead (`isSecretCapableGetAtt`).
 *
 * The mark is a non-enumerable symbol on the record COPY the read-back
 * returns: it never reaches a serialized record, and the loaded record is
 * untouched.
 */
const READ_BACK = Symbol('cdkd.readBackAttributes');

type Marked = { [READ_BACK]?: ReadonlySet<string> };

/**
 * Mark on each record of `after` the attributes it carries that the same
 * record of `before` did not: the ones the read-back supplied.
 */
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

/** Whether `attribute` of `record` came from the read-back. */
export function isReadBackAttribute(record: unknown, attribute: string): boolean {
  return (
    typeof record === 'object' &&
    record !== null &&
    ((record as Marked)[READ_BACK]?.has(attribute) ?? false)
  );
}
