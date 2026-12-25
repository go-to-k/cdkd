import { describe, it, expect, vi } from 'vite-plus/test';
import { previousHeldByAws, undoSent } from '../../../src/deployment/refused-undo.js';
import { planResentUpdates,
  previousAsSent,
  updatesToResend,
} from '../../../src/deployment/resent-updates.js';

const bagOf = (value: unknown): Record<string, unknown> => (value === undefined ? {} : { P: value });
const noMask = (key: string): void => {
  throw new Error(`${key} reported as masked`);
};
const previous = (
  recorded: unknown,
  attempts: unknown[],
  desired: unknown,
  onMasked = noMask
): unknown =>
  previousAsSent(
    bagOf(recorded),
    bagOf(desired),
    { attempts: attempts.map(bagOf), keys: new Set(['P']) },
    onMasked
  )['P'];

type Entry = Record<string, unknown> | string;
type Update = (live: unknown, before: unknown, desired: unknown) => unknown;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const sorted = (list: unknown[]): unknown[] =>
  [...list].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

/** How providers send a change: only what differs between the two sides they are given. */
const scalar: Update = (live, before, desired) => (same(before, desired) ? live : desired);
const set: Update = (live, before, desired) => {
  const [l, b, d] = [live, before, desired].map((v) => (v ?? []) as Entry[]) as [
    Entry[],
    Entry[],
    Entry[],
  ];
  const has = (list: Entry[], e: Entry): boolean => list.some((x) => same(x, e));
  const kept = l.filter((e) => !(has(b, e) && !has(d, e)));
  return sorted([...kept, ...d.filter((e) => !has(b, e) && !has(kept, e))]);
};
const keyed: Update = (live, before, desired) => {
  const map = (v: unknown): Map<unknown, unknown> =>
    new Map(((v ?? []) as Array<{ Key: string; Value: string }>).map((t) => [t.Key, t.Value]));
  const [l, b, d] = [map(live), map(before), map(desired)];
  for (const key of b.keys()) if (!d.has(key)) l.delete(key);
  for (const [key, value] of d) if (b.get(key) !== value) l.set(key, value);
  return sorted([...l].map(([Key, Value]) => ({ Key, Value })));
};
const members: Update = (live, before, desired) => {
  const [l, b, d] = [live, before, desired].map((v) => ({ ...(v as object) })) as [
    Record<string, unknown>,
    Record<string, unknown>,
    Record<string, unknown>,
  ];
  for (const key of Object.keys(b)) if (!(key in d)) delete l[key];
  for (const key of Object.keys(d)) if (!same(b[key], d[key])) l[key] = d[key];
  return Object.fromEntries(Object.entries(l).sort());
};

const tag = (Key: string, Value: string): Entry => ({ Key, Value });
const KINDS: Array<[string, Update, unknown[]]> = [
  ['a scalar', scalar, [1, 2, 3, undefined]],
  ['a set', set, [undefined, ['a'], ['b'], ['a', 'b'], ['b', 'c'], ['a', 'b', 'c']]],
  [
    'rules with no key',
    set,
    [[{ Cidr: '1' }], [{ Cidr: '2' }], [{ Cidr: '1' }, { Cidr: '2' }], [{ Cidr: '1', To: 2 }]],
  ],
  [
    'keyed entries',
    keyed,
    [
      undefined,
      [tag('k', '1')],
      [tag('k', '2')],
      [tag('j', '1')],
      [tag('j', '1'), tag('k', '1')],
      [tag('j', '2'), tag('k', '2')],
    ],
  ],
  ['a map', members, [{ a: 1 }, { a: 2 }, { b: 1 }, { a: 1, b: 1 }, { a: 1, b: 2 }]],
];

describe('the previous side after failed updates (go-to-k/cdkd#9326)', () => {
  // Whichever of the record and the attempts AWS holds, the provider must end at the template.
  it.each(KINDS)('reaches the template from every value AWS may hold: %s', (_kind, update, domain) => {
    let cases = 0;
    for (const recorded of domain) {
      for (const first of domain) {
        for (const second of domain) {
          for (const desired of domain) {
            const before = previous(recorded, [first, second], desired);
            for (const live of [recorded, first, second]) {
              expect(
                update(live, before, desired),
                JSON.stringify({ recorded, first, second, desired, live, before })
              ).toEqual(update(undefined, undefined, desired));
              cases++;
            }
          }
        }
      }
    }
    expect(cases).toBe(domain.length ** 4 * 3);
  });

  it('sends nothing for what every one of them already holds', () => {
    expect(previous(['a'], [['a', 'b']], ['a'])).toEqual(['a', 'b']);
    expect(previous(['a'], [['a', 'b']], ['a', 'c'])).toEqual(['a', 'b']);
  });

  it('never sends a masked entry to remove, and names its key', () => {
    const masked = vi.fn();
    expect(previous([{ Cidr: '1' }], [[{ Cidr: '1' }, { Cidr: '***' }]], [{ Cidr: '1' }], masked)) //
      .not.toEqual(expect.arrayContaining([{ Cidr: '***' }]));
    expect(masked).toHaveBeenCalledWith('P');
    expect(previous([], [[{ PolicyName: 'x', Document: '***' }]], [])).toEqual([
      { PolicyName: 'x', Document: '***' },
    ]);
  });

  it('changes nothing without a failed update', () => {
    const bag = { P: 1 };
    expect(previousAsSent(bag, { P: 1 }, undefined, noMask)).toBe(bag);
  });
});

describe('which failed updates the next deploy sends again (go-to-k/cdkd#9326)', () => {
  const record = { physicalId: 'r', resourceType: 'T', properties: { P: 1, Q: 1 } };
  type Op = Record<string, unknown>;
  const failed = (P: number, over: Op = {}): Op => ({
    logicalId: 'R',
    changeType: 'UPDATE',
    previousState: record,
    attemptedProperties: { P, Q: 1 },
    acceptedWrite: true,
    ...over,
  });
  const attempts = (segments: Array<{ failed?: Op[]; done?: Op[] }>, over: Op = {}): unknown =>
    updatesToResend(
      { resources: { R: { ...record, ...over } } } as never,
      segments.map(({ failed: f, done }) => ({
        failedOperations: f ?? [],
        operations: done ?? [],
      })) as never
    )
      .get('R')
      ?.attempts.map((bag) => bag['P']);
  const refused = { acceptedWrite: undefined };

  it.each<[string, unknown, Array<{ failed?: Op[]; done?: Op[] }>]>([
    ['one', [2], [{ failed: [failed(2)] }]],
    ['one, then a re-send refused before any write', [2], [{ failed: [failed(2)] }, { failed: [failed(1, refused)] }]],
    ['one, then a re-send accepted and failed', [1, 2], [{ failed: [failed(2)] }, { failed: [failed(1)] }]],
    ['one, then a third value refused', [2], [{ failed: [failed(2)] }, { failed: [failed(3, refused)] }]],
    ['two in a row', [3, 2], [{ failed: [failed(2)] }, { failed: [failed(3)] }]],
    ['one before a completed update', undefined, [{ failed: [failed(2)] }, { done: [{ logicalId: 'R' }] }]],
    ['one of another copy', undefined, [{ failed: [failed(2, { previousState: { ...record, physicalId: 'x' } })] }]],
    ['one the record moved on from', undefined, [{ failed: [failed(2, { previousState: { ...record, properties: { P: 9 } } })] }]],
    ['one that began a replacement', undefined, [{ failed: [failed(2, { replacementAttempt: true })] }]],
    ['one AWS refused outright', undefined, [{ failed: [failed(2, refused)] }]],
  ])('%s', (_title, expected, segments) => {
    expect(attempts(segments)).toEqual(expected);
  });

  it.each<[string, Op]>([
    ['is of another type', { previousState: { ...record, resourceType: 'U' } }],
    ['deleted the old copy first', { oldDeletedBeforeCreate: true }],
    ['is a create', { changeType: 'CREATE' }],
  ])('not one that %s', (_title, over) => {
    expect(attempts([{ failed: [failed(2, over)] }])).toBeUndefined();
  });

  it('not one a later successful deploy superseded', () => {
    const segment = { timestamp: 5, runId: 'x', failedOperations: [failed(2)], operations: [] };
    const resend = (supersededJournalSegments: unknown[]): number =>
      updatesToResend({ resources: { R: record }, supersededJournalSegments } as never, [
        segment,
      ] as never).size;
    expect(resend([])).toBe(1);
    expect(resend([{ timestamp: 5, runId: 'x' }])).toBe(0);
  });

  it('plans an update only where the template looks unchanged', () => {
    const change = (changeType: string) => ({ changeType, currentProperties: { P: 1 } });
    const changes = new Map(
      ['NO_CHANGE', 'UPDATE', 'DELETE'].map((type) => [type, change(type)] as const)
    );
    const resent = { attempts: [{ P: 2 }], keys: new Set(['P']) };
    planResentUpdates(
      changes as never,
      { Resources: { NO_CHANGE: { Type: 'T', Properties: { P: 1 } } } },
      new Map([...changes.keys(), 'gone'].map((id) => [id, resent] as const))
    );
    expect(changes.get('NO_CHANGE')).toMatchObject({
      changeType: 'UPDATE',
      propertyChanges: [{ path: 'P', oldValue: 1, newValue: 1, requiresReplacement: false }],
    });
    expect(changes.get('UPDATE')).toEqual(change('UPDATE'));
    expect(changes.get('DELETE')).toEqual(change('DELETE'));
  });

  it('leaves a key marked unsettled to its own convergence', () => {
    expect(attempts([{ failed: [failed(2)] }], { unsettledProperties: ['P'] })).toBeUndefined();
  });
});

describe('an undo AWS refuses (go-to-k/cdkd#9326)', () => {
  const refusal = Object.assign(new Error('refused'), { $metadata: { httpStatusCode: 400 } });
  const run = async (
    live: unknown,
    error: unknown = refusal,
    over: { mayResend?: () => boolean; keys?: Set<string> } = {}
  ) => {
    const sent: unknown[] = [];
    const warn = vi.fn();
    const outcome = await undoSent(
      {
        provider: { readCurrentState: async () => live } as never,
        logicalId: 'R',
        physicalId: 'r',
        resourceType: 'T',
        recordedProperties: {},
        previous: { P: ['a', 'open', 'bad'], Q: 1 },
        desired: { P: ['a'], Q: 1 },
        keys: new Set(['P']),
        mayResend: () => true,
        warn,
        ...over,
      },
      async (side) => {
        sent.push(side['P']);
        if (sent.length === 1) throw new Error('wrapped', { cause: error });
        return 'done';
      }
    ).catch((e: Error) => e.message);
    return { sent, outcome, warned: warn.mock.calls.length };
  };

  it('is sent once more with only what AWS holds, and says so', async () => {
    // `sibling` belongs to someone else.
    const { sent, outcome, warned } = await run({ P: ['a', 'open', 'sibling'] });
    expect(sent).toEqual([
      ['a', 'open', 'bad'],
      ['a', 'open'],
    ]);
    expect([outcome, warned]).toEqual(['done', 1]);
  });

  it.each<[string, Parameters<typeof run>]>([
    ['AWS holds all of it', [{ P: ['a', 'open', 'bad'] }]],
    ['the resource cannot be read', [undefined]],
    ['AWS was throttling', [{ P: [] }, Object.assign(new Error('x'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 400 } })]],
    ['AWS failed', [{ P: [] }, Object.assign(new Error('x'), { $metadata: { httpStatusCode: 500 } })]],
    ['the error is not from AWS', [{ P: [] }, new Error('x')]],
    ['a replacement has begun', [{ P: [] }, refusal, { mayResend: () => false }]],
    ['nothing is being undone', [{ P: [] }, refusal, { keys: new Set<string>() }]],
  ])('stays a failure when %s', async (_title, args) => {
    const { sent, outcome, warned } = await run(...args);
    expect(sent).toHaveLength(1);
    expect([outcome, warned]).toEqual(['wrapped', 0]);
  });

  it('matches entries AWS spells with more members or text', () => {
    const rule = { CidrIp: '0.0.0.0/0', FromPort: 22 };
    expect(
      previousHeldByAws(
        { P: [rule], Login: undefined, Boundary: 'b' },
        { Login: { Password: 'x' } },
        { P: [{ ...rule, FromPort: '22', Description: 'd' }], Login: { Reset: true } },
        ['P', 'Login', 'Boundary']
      )
    ).toEqual({ P: [rule], Login: { Reset: true } });
  });
});
