/**
 * go-to-k/cdkd#9794, the class: a re-send of an unsettled property must not take a member only AWS
 * filled in for one the template dropped, and must still take every member cdkd itself named.
 * Generated over nested objects and lists of named entries.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  droppedMembers,
  sameEntryOf,
  withoutAwsFilledMembers,
} from '../../../src/deployment/aws-filled-members.js';
import { DROPPED_WHOLE, withUnsettledItems } from '../../../src/state/unsettled-properties.js';
import type { ResourceState } from '../../../src/types/state.js';
import { withKeptMembers } from '../../../src/deployment/kept-members.js';

type Bag = Record<string, unknown>;
type Path = readonly string[];

/** Who names a leaf, whether AWS still holds it, and what the baseline shows for it. */
interface Leaf {
  sides: { desired: boolean; previous: boolean; sent: boolean; earlier: boolean };
  held: boolean;
  baseline: 'same' | 'other' | 'absent';
}
/** Leaves by member; `box` is a nested object and `list` holds entries by `Id`. */
interface Node {
  leaves: Record<string, Leaf>;
  box?: Node | undefined;
  list?: Record<string, Node> | undefined;
}

const leaf = fc.record<Leaf>({
  sides: fc.record({ desired: fc.boolean(), previous: fc.boolean(), sent: fc.boolean(), earlier: fc.boolean() }),
  held: fc.boolean(),
  baseline: fc.constantFrom('same', 'other', 'absent'),
});
const leaves = fc.dictionary(fc.constantFrom('A', 'B', 'C', 'D/x', 'E~y'), leaf, { maxKeys: 4 });
const node: fc.Arbitrary<Node> = fc.letrec<{ node: Node }>((tie) => ({
  node: fc.oneof(
    { maxDepth: 3 },
    fc.record({ leaves }),
    fc.record({
      leaves,
      box: fc.option(tie('node'), { nil: undefined }),
      list: fc.option(fc.dictionary(fc.constantFrom('o1', 'o2'), tie('node'), { maxKeys: 2 }), { nil: undefined }),
    })
  ),
})).node;

/** One side of the tree. Every side has the containers, so only leaves differ. */
function side(tree: Node, pick: (l: Leaf, name: string) => unknown): Bag {
  const out: Bag = {};
  for (const [name, l] of Object.entries(tree.leaves)) {
    const value = pick(l, name);
    if (value !== undefined) out[name] = value;
  }
  if (tree.box) out['box'] = side(tree.box, pick);
  if (tree.list) {
    out['list'] = Object.entries(tree.list).map(([Id, entry]) => ({ Id, ...side(entry, pick) }));
  }
  return out;
}

function* leavesOf(tree: Node, at: Path = []): Generator<{ path: Path; leaf: Leaf }> {
  for (const [name, l] of Object.entries(tree.leaves)) yield { path: [...at, name], leaf: l };
  if (tree.box) yield* leavesOf(tree.box, [...at, 'box']);
  for (const [Id, entry] of Object.entries(tree.list ?? {})) yield* leavesOf(entry, [...at, 'list', `#${Id}`]);
}

function at(bag: unknown, path: Path): unknown {
  return path.reduce<unknown>(
    (held, step) =>
      step.startsWith('#')
        ? (held as Bag[]).find((entry) => entry['Id'] === step.slice(1))
        : (held as Bag)[step],
    bag
  );
}

describe('the members a provider kept', () => {
  it('fill only what the template does not declare, with the value sent or the one read', () => {
    let filled = 0;
    fc.assert(
      fc.property(node, fc.boolean(), (tree, withValue) => {
        const desired = side(tree, (l) => (l.sides.desired ? 'desired' : undefined));
        const read = side(tree, (l) => (l.held ? 'live' : undefined));
        // Every leaf is claimed as kept, declared ones too.
        const steps = (path: Path): (string | number)[] => {
          let bag: unknown = desired;
          return path.map((step) => {
            const index = step.startsWith('#')
              ? (bag as Bag[]).findIndex((entry) => entry['Id'] === step.slice(1))
              : step;
            bag = (bag as Record<string | number, unknown>)[index];
            return index;
          });
        };
        const kept = [...leavesOf(tree)].map(({ path }) => ({
          path: ['P', ...steps(path)],
          ...(withValue && { value: 'sent' }),
        }));
        // The read lists the entries in another order.
        const shown = structuredClone(read);
        if (Array.isArray(shown['list'])) shown['list'].reverse();
        const out = withKeptMembers({ P: desired }, kept, { P: shown });
        for (const { path, leaf: l } of leavesOf(tree)) {
          const want = l.sides.desired ? 'desired' : withValue ? 'sent' : l.held ? 'live' : undefined;
          expect(at(out['P'], path)).toBe(want);
          if (!l.sides.desired && want !== undefined) filled++;
        }
      }),
      { seed: 9794, numRuns: 1000 }
    );
    expect(filled).toBeGreaterThan(200);
  });
});

describe('the previous side of a re-send', () => {
  it('keeps what cdkd named and leaves out what only AWS filled in', () => {
    const seen = { filled: 0, dropped: 0, unknown: 0 };
    fc.assert(
      fc.property(node, (tree) => {
        const named = (who: keyof Leaf['sides']) => (l: Leaf) => (l.sides[who] ? who : undefined);
        const live = side(tree, (l) => (l.held ? 'live' : undefined));
        const desired = side(tree, named('desired'));
        const earlier = side(tree, named('earlier'));
        const out = withoutAwsFilledMembers({
          live,
          desired,
          previous: side(tree, named('previous')),
          known: [side(tree, named('sent'))],
          observed: side(tree, (l) => (l.baseline === 'absent' ? undefined : l.baseline === 'same' ? 'live' : 'x')),
          dropped: new Set(droppedMembers([earlier], desired)),
        });
        // A dropped path names a member of every entry of its list.
        const anyEarlier = new Set(
          [...leavesOf(tree)]
            .filter(({ leaf: l }) => l.sides.earlier && !l.sides.desired)
            .map(({ path }) => path.map((s) => (s.startsWith('#') ? '-' : s)).join('/'))
        );
        for (const { path, leaf: l } of leavesOf(tree)) {
          const got = at(out, path);
          if (!l.held) {
            // Only a member the record had may come back, as the recorded value.
            expect([undefined, 'previous']).toContain(got);
            continue;
          }
          const own =
            l.sides.desired || l.sides.previous || l.sides.sent ||
            anyEarlier.has(path.map((s) => (s.startsWith('#') ? '-' : s)).join('/'));
          if (own) {
            expect(got).toBe('live');
            if (!l.sides.desired) seen.dropped++;
          } else if (l.baseline === 'same') {
            expect(got).toBeUndefined();
            seen.filled++;
          } else {
            // It may be what a failed update added.
            expect(got).toBe('live');
            seen.unknown++;
          }
        }
      }),
      { seed: 9794, numRuns: 3000 }
    );
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(50);
  });

  it('holds for sides of any shape: a named path stays, and only a baseline value goes', () => {
    const { bag } = fc.letrec<{ bag: Bag }>((tie) => ({
      bag: fc.dictionary(
        fc.constantFrom('A', 'B', 'C'),
        fc.oneof({ maxDepth: 3 }, fc.constantFrom('1', '2'), tie('bag'), fc.array(fc.record({ Id: fc.constantFrom('x', 'y'), V: tie('bag') }), { maxLength: 2 })),
        { maxKeys: 3 }
      ),
    }));
    let removed = 0;
    fc.assert(
      fc.property(bag, bag, bag, bag, bag, (live, desired, previous, sent, other) => {
        // Half the runs, the baseline shows what AWS holds.
        const observed = 'A' in other ? other : live;
        const args = { live, desired, previous, known: [sent], dropped: new Set<string>() };
        expect(withoutAwsFilledMembers({ ...args, observed: undefined })).toEqual(live);
        const check = (held: unknown, got: unknown, sides: unknown[], base: unknown): void => {
          if (typeof held !== 'object' || held === null || Array.isArray(held)) return;
          for (const [key, value] of Object.entries(held as Bag)) {
            const of = (from: unknown): unknown =>
              typeof from === 'object' && from !== null ? (from as Bag)[key] : undefined;
            const own = sides.map(of).filter((v) => v !== undefined);
            if (own.length > 0) {
              expect(of(got)).toBeDefined();
              check(value, of(got), own, of(base));
            } else if (JSON.stringify(of(got)) !== JSON.stringify(value)) {
              expect(of(base)).toEqual(value);
              removed++;
            }
          }
        };
        check(live, withoutAwsFilledMembers({ ...args, observed }), [desired, previous, sent], observed);
      }),
      { seed: 9794, numRuns: 3000 }
    );
    expect(removed).toBeGreaterThan(50);
  });

  const base = { previous: undefined, known: [], observed: undefined, dropped: new Set<string>() };

  it('a member AWS shows under another name comes with the recorded one', () => {
    const live = { Aliases: ['a'], Enabled: true };
    const out = withoutAwsFilledMembers({
      ...base, live, desired: { Enabled: true }, previous: { Enabled: true, CNAMEs: ['a'] }, observed: live,
    });
    expect(out).toEqual({ Enabled: true, CNAMEs: ['a'] });
  });

  it('a side kept as a mask or a reference leaves the live value whole', () => {
    const live = { A: 1, B: 2 };
    for (const previous of ['***', '{{resolve:ssm:x}}']) {
      expect(withoutAwsFilledMembers({ ...base, live, desired: { A: 1 }, previous, observed: live })).toEqual(live);
    }
  });

  it('entries no single member names stay whole', () => {
    const live = [{ Id: 'a', X: 1 }, { Id: 'a', X: 2 }, { Y: 1 }];
    expect(withoutAwsFilledMembers({ ...base, live, desired: [{ Id: 'a' }, { Y: 1 }], observed: live })).toEqual(live);
    expect(sameEntryOf(live[0], live, [{ Id: 'a' }])).toBeUndefined();
  });

  it('a dropped member declared again with fewer members of its own counts all of them as dropped', () => {
    const live = { Max: 200, Breaker: { Enable: true, Reset: false } };
    const out = withoutAwsFilledMembers({
      ...base,
      live,
      desired: { Max: 300, Breaker: { Enable: true } },
      previous: { Max: 300 },
      observed: live,
      dropped: new Set(['/Breaker']),
    });
    expect(out).toEqual(live);
  });

  it('a property dropped whole counts every member as dropped when it is declared again', () => {
    const live = { Index: 'i', Error: 'e' };
    const dropped = droppedMembers([live], undefined);
    expect(dropped).toEqual([DROPPED_WHOLE]);
    const out = withoutAwsFilledMembers({
      ...base, live, desired: { Index: 'i' }, observed: live, dropped: new Set(dropped),
    });
    expect(out).toEqual(live);
    expect(droppedMembers([undefined, 'text'], undefined)).toEqual([]);
  });

  it('dropped members the record cannot hold leave the live value whole', () => {
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`route${i}`, {}]));
    const cases = [many, { ['k'.repeat(300)]: 1 }, { '{{resolve:ssm:p}}': 1 }];
    for (const side of cases) {
      const dropped = droppedMembers([{ Kept: 1, ...side }], { Kept: 1 });
      expect(dropped).toEqual([DROPPED_WHOLE]);
      const live = { Kept: 1, ...side, Filled: 1 };
      expect(
        withoutAwsFilledMembers({ ...base, live, desired: { Kept: 1 }, observed: live, dropped: new Set(dropped) })
      ).toEqual(live);
    }
    // Two updates that each fit, and do not together.
    const names = (from: number): string[] => Array.from({ length: 60 }, (_, i) => `/r${from + i}`);
    const record = { unsettledProperties: ['P'], unsettledItems: { 'P.dropped': names(0) } } as unknown as ResourceState;
    expect(withUnsettledItems(record, new Map([['P.dropped', names(60)]])).unsettledItems).toEqual({
      'P.dropped': [DROPPED_WHOLE],
    });
  });

  it('a member named __proto__ stays an own member', () => {
    const live = JSON.parse('{"__proto__":{"A":1},"Filled":1}') as Bag;
    const out = withoutAwsFilledMembers({
      ...base, live, desired: {}, observed: live, dropped: new Set(['/__proto__']),
    }) as Bag;
    expect(Object.keys(out)).toEqual(['__proto__']);
  });

  it('dropped paths hold member names, never an entry identity', () => {
    expect(
      droppedMembers(
        [{ L: [{ Id: 'secret-id', X: 1, K: { 'a/b': 1 } }], G: 1 }],
        { L: [{ Id: 'secret-id', K: {} }] }
      )
    ).toEqual(['/G', '/L/-/K/a~1b', '/L/-/X']);
  });
});
