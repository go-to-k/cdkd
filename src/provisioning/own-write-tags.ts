/**
 * The `Tags` a post-write drift capture (`ReadCurrentStateContext.afterOwnWrite`)
 * records for a reader whose tag writes are `CreateTags` / `DeleteTags`-style
 * calls separate from the resource's own (an IAM user's `TagUser` /
 * `UntagUser`, an EC2 network resource's `CreateTags` / `DeleteTags`).
 *
 * The read may lag the write, so the capture keeps what the write just did:
 * every declared tag at its declared value, and none of the keys the write
 * itself REMOVED (`own-write-removals.ts`, member key `Tags`). Every other tag
 * the read shows is recorded as read: cdkd did not write it, so it is the
 * resource's real state, and dropping it would make a later read of the same
 * tag look like an out-of-band add and let `drift --revert` delete it
 * (go-to-k/cdkd#8283).
 *
 * The key is omitted when no tag is left, so `Tags` reads as unset at capture
 * and a tag added out of band later is reported (go-to-k/cdkd#8224).
 */

/** What the capture needs from the own write: the tag keys it removed. */
export interface OwnWriteTagNote {
  removedKeys: ReadonlySet<string>;
}

/**
 * The tag list to record: `read` (already stripped of `aws:` tags) as is off
 * the post-write capture (`ownWrite` undefined) or when it already equals the
 * declared list; otherwise the declared tags followed by each read tag whose
 * key neither the template declares nor the write removed. A declared value
 * that is not a tag list (an unresolved intrinsic) keeps the read.
 */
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

/** Whether two tag lists hold the same `Key` / `Value` pairs, in any order. */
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
