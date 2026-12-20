/**
 * go-to-k/cdkd#8085 (a recurrence of the #6788 class): a Cloud Control update
 * that leaves one write-only key out of its patch (a row of
 * `WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED`) while re-sending ANOTHER write-only key
 * of the same type sends a combination no one measured. A MemoryDB user's
 * `AccessString` re-sent without `AuthenticationMode` failed every update
 * ("Unknown error", the handler's InternalFailure with no message).
 *
 * The subject is the population: every type with a row, crossed with every
 * top-level write-only key the committed registry snapshot gives it. Each key
 * outside the row is either measured beside the row's omitted keys, or held as
 * an unreadable create-only value (never re-sent unchanged), or it makes the
 * update omit nothing. A NEW write-only key in a refreshed snapshot falls in
 * the last class without anyone listing it; the exact class counts below are
 * literals, so it also shows here.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  getTopLevelKeysHoldingUnreadableCreateOnly,
  getWriteOnlyKeysKeptWhenOmitted,
  getWriteOnlyKeysKeptWhenOmittedOnRevert,
  writeOnlyKeysKeptWhenOmittedTable,
} from '../../../src/provisioning/write-only-properties.js';
import {
  UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT,
  WRITE_ONLY_PATHS_SNAPSHOT,
} from '../../../src/provisioning/write-only-snapshot.generated.js';
import { isNeverAppliedOnUpdate } from '../../../src/provisioning/write-only-kept-immutable.js';

/** A value holding something at `path` (`*` = an array element). */
function valueAt(path: readonly string[]): unknown {
  if (path.length === 0) return 'v';
  const [segment, ...rest] = path;
  if (segment === '*') return [valueAt(rest)];
  return { [segment!]: valueAt(rest) };
}

/** A declared value for `key`, holding every unreadable create-only path under it. */
function declaredValue(type: string, key: string): unknown {
  const paths = (UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).filter(
    (path) => path[0] === key
  );
  if (paths.length === 0) return 'v';
  const merged: Record<string, unknown> = {};
  for (const path of paths) Object.assign(merged, valueAt(path) as Record<string, unknown>);
  return merged[key];
}

type Pair = { type: string; key: string; kind: 'measured' | 'held' | 'unmeasured' };

const TABLE = writeOnlyKeysKeptWhenOmittedTable();

const PAIRS: Pair[] = [...TABLE].flatMap(([type, { row, measuredBeside }]) => {
  const writeOnly = new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((path) => path[0]!));
  return [...writeOnly]
    .filter((key) => !row.has(key))
    .map((key): Pair => {
      if (measuredBeside.has(key)) return { type, key, kind: 'measured' };
      const held = getTopLevelKeysHoldingUnreadableCreateOnly(type, {
        [key]: declaredValue(type, key),
      });
      return { type, key, kind: held.has(key) ? 'held' : 'unmeasured' };
    });
});

function writeOnlyOf(type: string): ReadonlySet<string> {
  return new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((path) => path[0]!));
}

/** Every row key declared, unchanged on both sides. */
function rowOnly(type: string): Record<string, unknown> {
  return Object.fromEntries([...TABLE.get(type)!.row].map((key) => [key, 'same']));
}

describe('write-only keys re-sent beside an omitted one (go-to-k/cdkd#8085)', () => {
  it('every row and measured key is a top-level write-only key of its type in the snapshot', () => {
    const stray: string[] = [];
    for (const [type, { row, measuredBeside }] of TABLE) {
      const writeOnly = writeOnlyOf(type);
      for (const key of [...row, ...measuredBeside]) {
        if (!writeOnly.has(key)) stray.push(`${type}:${key}`);
      }
      for (const key of measuredBeside) {
        if (row.has(key)) stray.push(`${type}:${key} (measured beside its own row)`);
      }
    }
    expect(stray).toEqual([]);
  });

  it('counts each class exactly', () => {
    const count = (kind: Pair['kind']): number => PAIRS.filter((p) => p.kind === kind).length;
    // Literals: a snapshot refresh or a row change that moves one shows here.
    expect({ measured: count('measured'), held: count('held'), unmeasured: count('unmeasured') }).toEqual({
      measured: 22,
      held: 24,
      unmeasured: 36,
    });
  });

  it.each(PAIRS.map((p) => [p.type, p.key, p.kind] as const))(
    '%s: an unchanged row beside a declared %s (%s)',
    (type, key, kind) => {
      const writeOnly = writeOnlyOf(type);
      const baseline = [...getWriteOnlyKeysKeptWhenOmitted(type, rowOnly(type), rowOnly(type), writeOnly)];
      // The pair under test changes nothing when the type omits nothing anyway
      // (e.g. a Fargate-only row, or a row whose sibling is declared).
      const properties = { ...rowOnly(type), [key]: declaredValue(type, key) };
      const deploy = [...getWriteOnlyKeysKeptWhenOmitted(type, properties, properties, writeOnly)];
      const revert = [
        ...getWriteOnlyKeysKeptWhenOmittedOnRevert(type, properties, {}, new Set(), writeOnly),
      ];
      if (kind === 'unmeasured') {
        // Omits nothing but the keys no update applies (#8749).
        const never = [...TABLE.get(type)!.row].filter((k) => isNeverAppliedOnUpdate(type, k));
        expect(deploy.sort()).toEqual(never.sort());
        expect(revert.sort()).toEqual(never.sort());
      } else {
        expect(baseline.length).toBeGreaterThan(0);
        // The row keeps exactly what it kept without the pair's key, but for a
        // key travelling with every sibling (#8485): a re-sent one re-adds it,
        // and a re-added one re-adds every other key of the row (never measured
        // beside it).
        const { row, travelsWithEveryKey, everyKeyExcept } = TABLE.get(type)!;
        const dropped = [...travelsWithEveryKey].filter((k) => everyKeyExcept.get(k)?.has(key) !== true);
        const listKeys = [...row].filter((k) => !travelsWithEveryKey.has(k));
        const expected =
          kind === 'measured' && dropped.length > 0
            ? baseline.filter((k) => !dropped.includes(k) && !listKeys.includes(k))
            : baseline;
        expect(deploy.sort()).toEqual([...expected].sort());
        expect(revert.sort()).toEqual([...expected].sort());
      }
    }
  );

  // Every ordered pair of keys of one row: the first changes, the second does
  // not. The unchanged one stays out only where measured apart.
  // A key measured apart AND travelling with every sibling is kept only beside
  // the siblings its rule excepts: cloud-control-nested-write-only-rows-8485
  // pins those pairs (#8485).
  const ROW_PAIRS = [...TABLE].flatMap(([type, { row, measuredApart, travelsWithEveryKey }]) =>
    [...row].flatMap((changed) =>
      [...row]
        .filter((kept) => kept !== changed)
        .filter((kept) => !(measuredApart.has(kept) && travelsWithEveryKey.has(kept)))
        .map((kept) => [type, changed, kept, measuredApart.has(kept)] as const)
    )
  );

  it('counts the row pairs measured apart exactly', () => {
    expect([ROW_PAIRS.length, ROW_PAIRS.filter((p) => p[3]).length]).toEqual([193, 53]);
  });

  it.each(ROW_PAIRS)(
    '%s: a changed %s re-adds the unchanged %s unless measured apart (%s)',
    (type, changed, kept, apart) => {
      const writeOnly = writeOnlyOf(type);
      const previous = rowOnly(type);
      const properties = { ...previous, [changed]: 'next' };
      const deploy = getWriteOnlyKeysKeptWhenOmitted(type, properties, previous, writeOnly);
      const revert = getWriteOnlyKeysKeptWhenOmittedOnRevert(
        type,
        properties,
        {},
        new Set([changed]),
        writeOnly
      );
      expect(deploy.has(kept)).toBe(apart);
      expect(revert.has(kept)).toBe(apart);
    }
  );

  it('omits both unchanged MemoryDB user keys, and re-adds AuthenticationMode beside a changed AccessString', () => {
    const type = 'AWS::MemoryDB::User';
    const writeOnly = writeOnlyOf(type);
    const auth = { Type: 'password', Passwords: ['p'] };
    const same = { AccessString: 'on ~app::* -@all +@read', AuthenticationMode: auth };
    expect([...getWriteOnlyKeysKeptWhenOmitted(type, same, same, writeOnly)].sort()).toEqual([
      'AccessString',
      'AuthenticationMode',
    ]);
    const changed = { ...same, AccessString: 'on ~app::* -@all +@read +@hash' };
    expect([...getWriteOnlyKeysKeptWhenOmitted(type, changed, same, writeOnly)]).toEqual([
      'AccessString',
    ]);
  });
});
