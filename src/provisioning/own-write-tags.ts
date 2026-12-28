/**
 * Keep read tags cdkd did not write, or `drift --revert` may later delete them as out-of-band
 * adds.
 */
import {
  peekOwnWriteRemovals,
  recordOwnWriteRemoval,
  type OwnWriteRemovals,
} from './own-write-removals.js';
import { holdsSecretDerivedEntry } from './iam-policy-targets.js';
import type { ReadCurrentStateContext } from '../types/resource.js';

export interface OwnWriteTagNote {
  removedKeys: ReadonlySet<string>;
  /** The declared tags the update did not send. */
  unsentKeys?: ReadonlySet<string>;
  /** What the baseline held before the update, if it held anything. */
  earlier?: unknown;
}

const TAGS_NOT_SENT = 'Tags:not-sent';

/** The id a type's tag calls name, which its notes are kept under. */
export function tagNoteId(resourceType: string, physicalId: string): string {
  // `<public ip>|<allocation id>`, or either alone.
  return resourceType === 'AWS::EC2::EIP' ? physicalId.split('|').at(-1)! : physicalId;
}

/**
 * An update must name each declared tag it does not send, or the capture takes the template's value
 * as written. Call it after the removals, which can throw.
 */
export function noteTagsNotSent(
  resourceType: string,
  id: string,
  declared: unknown,
  sent: ReadonlyMap<string, unknown>
): void {
  for (const tag of Array.isArray(declared) ? (declared as (TagEntry | null)[]) : []) {
    const key = tag?.['Key'];
    if (typeof key !== 'string' || sent.has(key)) continue;
    recordOwnWriteRemoval(resourceType, id, TAGS_NOT_SENT, key);
  }
}

/**
 * The declared tags the update just made did not send; undefined where its provider named none.
 * Call it before the capture, which takes the note.
 */
export function tagsNotSentBy(
  resourceType: string,
  physicalId: string
): ReadonlySet<string> | undefined {
  const id = tagNoteId(resourceType, physicalId);
  const unsent = peekOwnWriteRemovals(resourceType, id)?.get(TAGS_NOT_SENT);
  return unsent && new Set(unsent);
}

export function ownWriteTagNoteOf(
  removed: OwnWriteRemovals | undefined,
  context: ReadCurrentStateContext | undefined
): OwnWriteTagNote {
  return {
    removedKeys: removed?.get('Tags') ?? new Set(),
    unsentKeys: removed?.get(TAGS_NOT_SENT) ?? new Set(),
    ...(context?.previousBaseline !== undefined && {
      earlier: context.previousBaseline['Tags'] ?? [],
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

/**
 * A tag the update did not send: AWS's where that is accepted or the template's, else a change. A
 * baseline without the tag accepted its removal, so it stays without it.
 */
function unsentTag(own: TagEntry, read: readonly TagEntry[], since: unknown): TagEntry | undefined {
  const live = entryOf(read, own['Key']);
  const earlier = entryOf(since, own['Key']);
  if (sameValue(live, own)) return live;
  if (since === undefined) return own;
  // A masked or unresolved value could never equal what AWS holds.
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
    const own = (declaredList as (TagEntry | null)[]).flatMap((tag) =>
      tag !== null && ownWrite.unsentKeys?.has(String(tag['Key'])) === true
        ? (unsentTag(tag, read, ownWrite.earlier) ?? [])
        : [tag]
    );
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
