/**
 * Keep read tags cdkd did not write, or `drift --revert` may later delete them as out-of-band
 * adds.
 */

export interface OwnWriteTagNote {
  removedKeys: ReadonlySet<string>;
}

export function ownWriteTagCapture(
  read: readonly Record<string, unknown>[],
  declared: unknown,
  ownWrite: OwnWriteTagNote | undefined
): unknown[] | undefined {
  let bag: readonly unknown[] = read;
  const declaredList = declared == null ? [] : declared;
  if (ownWrite !== undefined && Array.isArray(declaredList) && !sameTagPairs(read, declaredList)) {
    const declaredKeys = new Set(
      declaredList.map((tag) => (tag as Record<string, unknown> | null)?.['Key'])
    );
    bag = [
      ...declaredList,
      ...read.filter(
        (tag) =>
          !declaredKeys.has(tag['Key']) &&
          !(typeof tag['Key'] === 'string' && ownWrite.removedKeys.has(tag['Key']))
      ),
    ];
  }
  return bag.length > 0 ? [...bag] : undefined;
}

function sameTagPairs(a: readonly unknown[], b: readonly unknown[]): boolean {
  const pairs = (list: readonly unknown[]): string =>
    JSON.stringify(
      list
        .map((entry) => {
          const tag = (entry ?? {}) as Record<string, unknown>;
          return JSON.stringify([tag['Key'], tag['Value'] ?? '']);
        })
        .sort()
    );
  return pairs(a) === pairs(b);
}
