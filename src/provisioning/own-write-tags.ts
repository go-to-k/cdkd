/**
 * Keep read tags cdkd did not write, or `drift --revert` may later delete them as out-of-band
 * adds.
 */
import { recordOwnWriteRemoval, type OwnWriteRemovals } from './own-write-removals.js';
import { holdsSecretDerivedEntry } from './iam-policy-targets.js';
import type { ReadCurrentStateContext } from '../types/resource.js';

export interface OwnWriteTagNote {
  removedKeys: ReadonlySet<string>;
  /** Set when the update sent no tag: what the baseline held before it. */
  unsentSince?: unknown;
}

const TAGS_NOT_SENT = 'Tags:not-sent';

/**
 * An update that sets no tag must say so, or the capture takes the template's tags as written. Call
 * it after the removals, which can throw.
 */
export function noteTagsNotSent(resourceType: string, id: string, declared: unknown): void {
  if (!Array.isArray(declared) || declared.length === 0) return;
  recordOwnWriteRemoval(resourceType, id, TAGS_NOT_SENT, '');
}

export function ownWriteTagNoteOf(
  removed: OwnWriteRemovals | undefined,
  context: ReadCurrentStateContext | undefined
): OwnWriteTagNote {
  return {
    removedKeys: removed?.get('Tags') ?? new Set(),
    ...(removed?.has(TAGS_NOT_SENT) === true &&
      context?.previousBaseline !== undefined && {
        unsentSince: context.previousBaseline['Tags'] ?? [],
      }),
  };
}

type TagEntry = Record<string, unknown>;

const entryOf = (list: unknown, key: unknown): TagEntry | undefined =>
  Array.isArray(list)
    ? ((list as (TagEntry | null)[]).find((tag) => tag?.['Key'] === key) ?? undefined)
    : undefined;

const sameValue = (a: TagEntry | undefined, b: TagEntry | undefined): boolean =>
  a === undefined || b === undefined
    ? a === b
    : String(a['Value'] ?? '') === String(b['Value'] ?? '');

/** A declared tag nobody sent: AWS's where that is accepted or the template's, else a change. */
function unsentTag(own: TagEntry, read: readonly TagEntry[], since: unknown): TagEntry | undefined {
  const live = entryOf(read, own['Key']);
  const earlier = entryOf(since, own['Key']);
  if (sameValue(live, own) || sameValue(live, earlier)) return live;
  return holdsSecretDerivedEntry(earlier?.['Value']) ? own : earlier;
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
    const { unsentSince } = ownWrite;
    const own: unknown[] =
      unsentSince === undefined
        ? declaredList
        : (declaredList as TagEntry[]).flatMap((tag) => unsentTag(tag, read, unsentSince) ?? []);
    bag = [
      ...own,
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
