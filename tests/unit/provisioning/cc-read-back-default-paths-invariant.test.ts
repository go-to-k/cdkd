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
 * its domains), is covered without a hand-written case. A `*` segment (every
 * array element, go-to-k/cdkd#8165) is modelled as a TWO-element array, so an
 * index past the first is decided too.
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

const WILDCARD_ELEMENTS = 2;

function setAt(bag: Bag, path: readonly string[], value: unknown): void {
  const [seg, ...rest] = path as [string, ...string[]];
  if (rest.length === 0) {
    bag[seg] = clone(value);
    return;
  }
  if (rest[0] === '*') {
    if (!Array.isArray(bag[seg])) {
      bag[seg] = Array.from({ length: WILDCARD_ELEMENTS }, () => ({}));
    }
    for (const element of bag[seg] as Bag[]) {
      if (rest.length === 1) throw new Error('a `*` must not end a path');
      setAt(element, rest.slice(1), value);
    }
    return;
  }
  if (!isObject(bag[seg])) bag[seg] = {};
  setAt(bag[seg] as Bag, rest, value);
}

/** Every value at `path` (`*` = each array element); none where it is missing. */
function valuesAt(bag: unknown, path: readonly string[]): unknown[] {
  if (path.length === 0) return [bag];
  const [seg, ...rest] = path as [string, ...string[]];
  if (seg === '*') return Array.isArray(bag) ? bag.flatMap((e) => valuesAt(e, rest)) : [];
  if (!isObject(bag) || !Object.prototype.hasOwnProperty.call(bag, seg)) return [];
  return valuesAt(bag[seg], rest);
}

function hasPath(bag: unknown, path: readonly string[]): boolean {
  return valuesAt(bag, path).length > 0;
}

function isPrefix(a: readonly string[], b: readonly string[]): boolean {
  return a.length < b.length && a.every((s, i) => s === b[i]);
}

/** The read model a type's entries describe: each listed value in place. */
function liveModelOf(entries: readonly CcReadBackDefault[]): Bag {
  const live: Bag = { [OTHER]: 'live' };
  const sorted = [...entries].sort((x, y) => x.path.length - y.path.length);
  for (const e of sorted) {
    if (e.onlyWhen) setAt(live, e.onlyWhen.path, e.onlyWhen.value);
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
      if (Array.isArray(parent) && /^\d+$/.test(s) && Number(s) < parent.length) {
        parent = parent[Number(s)];
        continue;
      }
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
  const drop = (node: unknown, rest: readonly string[]): void => {
    const [seg, ...tail] = rest as [string, ...string[]];
    if (seg === '*') {
      if (Array.isArray(node)) for (const e of node) drop(e, tail);
      return;
    }
    if (!isObject(node)) return;
    if (tail.length === 0) delete node[seg];
    else drop(node[seg], tail);
  };
  drop(out, path);
  return out;
}

const TYPES = Object.keys(CC_READ_BACK_DEFAULT_PATHS);

describe('CC_READ_BACK_DEFAULT_PATHS generated invariants (go-to-k/cdkd#8055)', () => {
  it('reads a table, not an empty one', () => {
    // A literal floor the walk below cannot lower: an emptied table would
    // pass every case vacuously.
    expect(TYPES.length).toBeGreaterThanOrEqual(8);
    // The `*` arm is exercised (go-to-k/cdkd#8165).
    const wildcards = TYPES.flatMap((t) =>
      CC_READ_BACK_DEFAULT_PATHS[t]!.filter((e) => e.path.includes('*'))
    );
    expect(wildcards.length).toBeGreaterThanOrEqual(2);
    // Never compare old and new arrays by position. Either the ancestor
    // decides the value or the placeholder is invalid at every index.
    for (const e of wildcards) {
      expect(e.anyValueWhenUndeclared || e.pruneWhateverLive, e.path.join('.')).toBe(true);
      expect(e.revertRefusedUnless, e.path.join('.')).toBeUndefined();
      expect(e.path[e.path.length - 1], e.path.join('.')).not.toBe('*');
    }
  });

  describe('Image Builder distribution AMI tags (#8219)', () => {
    const type = 'AWS::ImageBuilder::DistributionConfiguration';
    const distribution = (Region: string, AmiTags?: Record<string, string>) => ({
      Region,
      AmiDistributionConfiguration: { Name: 'build', ...(AmiTags && { AmiTags }) },
    });
    const populated = distribution('us-west-2', { Project: 'keep' });
    const empty = distribution('us-east-1', {});
    const omitted = distribution('us-east-1');
    const readBack = {
      ...empty,
      AmiDistributionConfiguration: { ...empty.AmiDistributionConfiguration, TargetAccountIds: [] },
      FastLaunchConfigurations: [],
      LaunchTemplateConfigurations: [],
    };
    const configured = {
      ...populated,
      AmiDistributionConfiguration: { ...populated.AmiDistributionConfiguration, TargetAccountIds: ['123456789012'] },
      FastLaunchConfigurations: [{ Enabled: true }],
      LaunchTemplateConfigurations: [{ LaunchTemplateId: 'lt-1234567890abcdef0' }],
    };

    it('matches the live indices when the template lists regions in a different order', () => {
      const live = { Description: 'old', Distributions: [empty, populated] };
      const desired = { Distributions: [populated, omitted] };
      const patch: JsonPatchOp[] = [{ op: 'remove', path: '/Description' }];
      const out = withCcReadBackDefaultRemovals(type, patch, desired, live);
      expect(applyPatch(live, out)).toEqual({ Distributions: [omitted, populated] });
    });

    it.each(['add', 'replace'] as const)('leaves explicit template %s for the service to validate', (op) => {
      const live = { Distributions: [populated] };
      const desired = { Distributions: [readBack] };
      const before = clone(desired);
      const patch: JsonPatchOp[] = [{ op, path: '/Distributions', value: desired.Distributions }];
      expect(withCcReadBackDefaultRemovals(type, patch, desired, live)).toBe(patch);
      expect(desired).toEqual(before);
    });

    it.each([false, true])('drops only empty placeholders on a sibling update (revert=%s)', (revert) => {
      const live = { Description: 'old', Distributions: [configured, readBack] };
      const patch: JsonPatchOp[] = [{ op: 'remove', path: '/Description' }];
      const desired = { Distributions: [configured, revert ? readBack : omitted] };
      const out = withCcReadBackDefaultRemovals(type, patch, desired, live, revert);
      expect(applyPatch(live, out)).toEqual({ Distributions: [configured, omitted] });
    });

    it.each(['add', 'replace'] as const)('prunes a longer %s without modifying its snapshot or populated maps', (op) => {
      const live = { Distributions: [populated] };
      const desired = { Distributions: [readBack, configured, distribution('us-east-2', {})] };
      const before = clone(desired);
      const patch: JsonPatchOp[] = [{ op, path: '/Distributions', value: desired.Distributions }];
      const out = withCcReadBackDefaultRemovals(type, patch, desired, live, true);
      expect(applyPatch(live, out)).toEqual({
        Distributions: [omitted, configured, distribution('us-east-2')],
      });
      expect(desired).toEqual(before);
    });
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
      ...[...new Set(entries.flatMap((e) => e.onlyWhenPatched ?? []))].map(
        (k): [string, JsonPatchOp[]] => [
          `an add of ${k}, which gates an entry`,
          [{ op: 'add', path: `/${k}`, value: {} }],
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

    if (entries.some((e) => e.onlyWhenPatched !== undefined)) {
      it(`${type}: an update that does not touch the gating key keeps the gated values`, () => {
        const patch: JsonPatchOp[] = [{ op: 'replace', path: `/${OTHER}`, value: 'new' }];
        const sent = applyPatch(
          live,
          withCcReadBackDefaultRemovals(type, patch, { [OTHER]: 'new' }, live)
        );
        for (const e of entries.filter((x) => x.onlyWhenPatched !== undefined)) {
          expect(hasPath(sent, e.path), e.path.join('.')).toBe(true);
        }
      });
    }

    it(`${type}: a deploy declaring none of them re-sends no listed read-back value`, () => {
      const patch: JsonPatchOp[] = [
        { op: 'replace', path: `/${OTHER}`, value: 'new' },
        ...[...new Set(entries.flatMap((e) => e.onlyWhenPatched ?? []))].map(
          (key): JsonPatchOp => ({ op: 'add', path: `/${key}`, value: {} })
        ),
      ];
      const sent = applyPatch(
        live,
        withCcReadBackDefaultRemovals(type, patch, { [OTHER]: 'new' }, live)
      );
      for (const e of entries) {
        if (e.revertOnly === true) continue;
        // A revert-only entry (no value, no anyValueWhenUndeclared) is sent on
        // a deploy by design: the template's replace decides it.
        if (e.value === undefined && !e.anyValueWhenUndeclared) continue;
        const reached = valuesAt(sent, e.path).some(
          (v) => e.anyValueWhenUndeclared === true || isDeepStrictEqual(v, e.value)
        );
        expect(reached, `${e.path.join('.')} still sent`).toBe(false);
      }
    });
  }
});
