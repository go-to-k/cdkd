import type { RemovalType } from '../../scripts/gen-property-removals.js';

export type Removal = ReturnType<typeof removalRows>[number];

export function removalRows(types: RemovalType[]) {
  return types.flatMap(({ type, sdk, properties }) =>
    Object.entries(properties).map(([property, measurement]) => ({
      type,
      sdk,
      property,
      measurement,
      key: `${type}.${property}`,
      conditional: Boolean(
        measurement?.onlyWhileDeclared ||
        measurement?.onlyWhileUndeclared ||
        measurement?.onlyWhileSetUnchanged ||
        measurement?.onlyWhileSiblingValue ||
        measurement?.unlessSiblingChanges ||
        measurement?.onlyWhileMemberDeclared ||
        measurement?.onlyWhileRecordedMember,
      ),
      outcome: measurement ? outcomes[measurement.verdict] : ('Unmeasured' as const),
    })),
  );
}

const outcomes = {
  reset: 'Reset',
  'kept-cfn-parity': 'Keep',
  'refuse-cfn-fails': 'Refuse',
  'refuse-cc-cannot': 'Refuse',
} as const;

export function filterRemovals(rows: Removal[], query: string, outcome: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return rows.filter(
    (row) =>
      (!outcome || row.outcome === outcome) &&
      words.every((word) => row.key.toLowerCase().includes(word)),
  );
}
