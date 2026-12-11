/**
 * Generated invariant over EVERY entry of `CC_READ_BACK_DEFAULT_PATHS`
 * (go-to-k/cdkd#8055): whatever the type, the patch shape, the desired bag and
 * the route (deploy or `drift --revert`), the patch the helper returns must
 * APPLY to the read model Cloud Control applies it to (RFC 6902: a `remove`
 * of a missing path, or under a path an earlier op removed, fails the whole
 * update), and a deploy whose template declares none of the listed paths must
 * leave none of their read-back values in the model the handler receives.
 *
 * The read model is derived from the table itself, so a new entry, or two
 * entries on an ancestor and its descendant (an undeclared `DnsOptions` and
 * its domains), is covered without a hand-written case.
 */
import { describe, it, expect } from 'vite-plus/test';
import { isDeepStrictEqual } from 'node:util';
import {
  CC_READ_BACK_DEFAULT_PATHS,
  withCcReadBackDefaultRemovals,
  type CcReadBackDefault,
} from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

type Bag = Record<string, unknown>;

const OTHER = 'UnlistedProperty';
const SAMPLE = 'computed-by-aws';

function clone<T>(v: T): T {
  return structuredClone(v);
}

function isObject(v: unknown): v is Bag {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function setAt(bag: Bag, path: readonly string[], value: unknown): void {
  let cur = bag;
  for (const seg of path.slice(0, -1)) {
    if (!isObject(cur[seg])) cur[seg] = {};
    cur = cur[seg] as Bag;
  }
  cur[path[path.length - 1]!] = value;
}

function hasPath(bag: unknown, path: readonly string[]): boolean {
  let cur = bag;
  for (const seg of path) {
    if (!isObject(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) return false;
    cur = cur[seg];
  }
  return true;
}

function isPrefix(a: readonly string[], b: readonly string[]): boolean {
  return a.length < b.length && a.every((s, i) => s === b[i]);
}

/** The read model a type's entries describe: each listed value in place. */
function liveModelOf(entries: readonly CcReadBackDefault[]): Bag {
  const live: Bag = { [OTHER]: 'live' };
  const sorted = [...entries].sort((x, y) => x.path.length - y.path.length);
  for (const e of sorted) {
    const parent = entries.some((o) => isPrefix(e.path, o.path));
    const value =
      e.value !== undefined ? clone(e.value) : parent ? {} : SAMPLE;
    setAt(live, e.path, parent && !isObject(value) ? {} : value);
  }
  return live;
}

function segments(pointer: string): string[] {
  return pointer
    .slice(1)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** RFC 6902 over plain objects: throws where Cloud Control would fail the patch. */
function applyPatch(model: Bag, patch: readonly JsonPatchOp[]): Bag {
  const doc = clone(model);
  for (const op of patch) {
    const segs = segments(op.path);
    const last = segs.pop()!;
    let parent: unknown = doc;
    for (const s of segs) {
      if (!isObject(parent) || !Object.prototype.hasOwnProperty.call(parent, s)) {
        throw new Error(`${op.op} ${op.path}: missing parent`);
      }
      parent = parent[s];
    }
    if (!isObject(parent)) throw new Error(`${op.op} ${op.path}: parent is not an object`);
    const exists = Object.prototype.hasOwnProperty.call(parent, last);
    if (op.op === 'remove') {
      if (!exists) throw new Error(`remove ${op.path}: no such path`);
      delete parent[last];
    } else if (op.op === 'replace') {
      if (!exists) throw new Error(`replace ${op.path}: no such path`);
      parent[last] = clone(op.value);
    } else if (op.op === 'add') {
      parent[last] = clone(op.value);
    } else {
      throw new Error(`unmodelled op ${op.op}`);
    }
  }
  return doc;
}

/** The desired bag minus `path` (a template not declaring that member). */
function without(bag: Bag, path: readonly string[]): Bag {
  const out = clone(bag);
  let cur: unknown = out;
  for (const seg of path.slice(0, -1)) {
    if (!isObject(cur)) return out;
    cur = cur[seg];
  }
  if (isObject(cur)) delete cur[path[path.length - 1]!];
  return out;
}

const TYPES = Object.keys(CC_READ_BACK_DEFAULT_PATHS);

describe('CC_READ_BACK_DEFAULT_PATHS generated invariants (go-to-k/cdkd#8055)', () => {
  it('reads a table, not an empty one', () => {
    // A literal floor the walk below cannot lower: an emptied table would
    // pass every case vacuously.
    expect(TYPES.length).toBeGreaterThanOrEqual(7);
  });

  for (const type of TYPES) {
    const entries = CC_READ_BACK_DEFAULT_PATHS[type]!;
    const live = liveModelOf(entries);
    const topKeys = [...new Set(entries.map((e) => e.path[0]!))];
    const patches: [string, JsonPatchOp[]][] = [
      ['an unlisted replace', [{ op: 'replace', path: `/${OTHER}`, value: 'new' }]],
      ['an unlisted remove', [{ op: 'remove', path: `/${OTHER}` }]],
      ...topKeys.map(
        (k): [string, JsonPatchOp[]] => [
          `a replace of ${k} with its read-back`,
          [{ op: 'replace', path: `/${k}`, value: clone(live[k]) }],
        ]
      ),
      ...topKeys.map(
        (k): [string, JsonPatchOp[]] => [
          `a remove of ${k} beside an unlisted change`,
          [
            { op: 'replace', path: `/${OTHER}`, value: 'new' },
            { op: 'remove', path: `/${k}` },
          ],
        ]
      ),
    ];
    const desireds: [string, Bag][] = [
      ['a template declaring none of them', { [OTHER]: 'new' }],
      ['the read-back snapshot', clone(live)],
      ...entries.map((e): [string, Bag] => [
        `the snapshot without ${e.path.join('.')}`,
        without(live, e.path),
      ]),
      // Each `revertRefusedUnless` sibling at every supporting value, so the
      // revert walk reaches the kept-path branch and not only the `absent` one.
      ...entries.flatMap((e): [string, Bag][] =>
        (e.revertRefusedUnless?.supporting ?? []).map((s): [string, Bag] => {
          const d = clone(live);
          setAt(d, e.revertRefusedUnless!.path, s);
          return [`the snapshot with ${e.revertRefusedUnless!.path.join('.')} = ${String(s)}`, d];
        })
      ),
    ];
    // The read model with each listed path missing too (a private-DNS-off
    // association's `DnsOptions: {}`), so the helper's absent-live branch runs.
    const lives: [string, Bag][] = [
      ['every listed path', live],
      ...entries.map((e): [string, Bag] => [`no ${e.path.join('.')}`, without(live, e.path)]),
    ];

    for (const [patchName, patch] of patches) {
      for (const [desiredName, desired] of desireds) {
        for (const revert of [false, true]) {
          it(`${type}: ${patchName}, ${desiredName}${revert ? ', drift --revert' : ''} applies to the read model`, () => {
            let walked = 0;
            for (const [liveName, model] of lives) {
              // Only a patch the generator could emit against this model.
              try {
                applyPatch(model, patch);
              } catch {
                continue;
              }
              walked++;
              const out = withCcReadBackDefaultRemovals(type, patch, desired, model, revert);
              expect(() => applyPatch(model, out), liveName).not.toThrow();
            }
            expect(walked).toBeGreaterThan(0);
          });
        }
      }
    }

    for (const e of entries.filter((x) => x.revertRefusedUnless !== undefined)) {
      for (const s of e.revertRefusedUnless!.supporting) {
        it(`${type}: drift --revert keeps ${e.path.join('.')} beside ${e.revertRefusedUnless!.path.join('.')} = ${String(s)}`, () => {
          const desired = clone(live);
          setAt(desired, e.revertRefusedUnless!.path, s);
          const patch: JsonPatchOp[] = [{ op: 'replace', path: `/${OTHER}`, value: 'new' }];
          const sent = applyPatch(
            live,
            withCcReadBackDefaultRemovals(type, patch, desired, live, true)
          );
          expect(hasPath(sent, e.path)).toBe(true);
        });
      }
    }

    it(`${type}: a deploy declaring none of them re-sends no listed read-back value`, () => {
      const patch: JsonPatchOp[] = [{ op: 'replace', path: `/${OTHER}`, value: 'new' }];
      const sent = applyPatch(
        live,
        withCcReadBackDefaultRemovals(type, patch, { [OTHER]: 'new' }, live)
      );
      for (const e of entries) {
        // A revert-only entry (no value, no anyValueWhenUndeclared) is sent on
        // a deploy by design: the template's replace decides it.
        if (e.value === undefined && !e.anyValueWhenUndeclared) continue;
        const reached =
          hasPath(sent, e.path) &&
          (e.anyValueWhenUndeclared || isDeepStrictEqual(sentAt(sent, e.path), e.value));
        expect(reached, `${e.path.join('.')} still sent`).toBe(false);
      }
    });
  }
});

function sentAt(bag: Bag, path: readonly string[]): unknown {
  let cur: unknown = bag;
  for (const s of path) cur = (cur as Bag)[s];
  return cur;
}
