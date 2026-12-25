import { describe, it, expect, vi } from 'vite-plus/test';
import { previousHeldByAws, undoSent } from '../../../src/deployment/refused-undo.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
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
    over: { mayResend?: () => boolean; keys?: Set<string>; provider?: never } = {}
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
    const { sent, outcome, warned } = await run({ P: ['a', 'open'] });
    expect(sent).toEqual([
      ['a', 'open', 'bad'],
      ['a', 'open'],
    ]);
    expect([outcome, warned]).toEqual(['done', 1]);
  });

  const named = (name: string, httpStatusCode = 400): Error =>
    Object.assign(new Error('x'), { name, $metadata: { httpStatusCode } });

  it.each<[string, Parameters<typeof run>, unknown]>([
    // Either `bad` in AWS's own spelling or a rule someone else added.
    ['an entry cdkd cannot explain', [{ P: ['a', 'open', 'x'] }], ['a', 'open']],
    ['no value for the property', [{ Q: 1 }], undefined],
    [
      'nothing, for a property its reader never returns',
      [
        { Q: 1 },
        named('NoSuchEntity', 404),
        {
          provider: {
            readCurrentState: async () => ({ Q: 1 }),
            getDriftUnknownPaths: () => ['P'],
          } as never,
        },
      ],
      undefined,
    ],
  ])('still fails after undoing the rest when the read shows %s', async (_title, args, second) => {
    const { sent, outcome, warned } = await run(...args);
    expect(sent).toEqual([['a', 'open', 'bad'], second]);
    expect([outcome, warned]).toEqual(['wrapped', 1]);
  });

  it('succeeds when AWS says it is not there and the read agrees', async () => {
    const { sent, outcome } = await run({ Q: 1 }, named('NoSuchEntityException', 404));
    expect([sent.length, outcome]).toEqual([2, 'done']);
  });

  it('asks a reader that lists only what it is given for what was sent', async () => {
    const lists = async (_p: string, _l: string, _t: string, given?: Record<string, unknown>) => ({
      P: (given?.['P'] as string[]).filter((entry) => entry !== 'bad'),
    });
    const provider = { readCurrentState: lists } as never;
    const { sent, outcome } = await run(undefined, refusal, { provider });
    expect([sent[1], outcome]).toEqual([['a', 'open'], 'done']);
  });

  it.each<[string, Parameters<typeof run>]>([
    ['AWS holds all of it', [{ P: ['a', 'open', 'bad'] }]],
    ['the resource cannot be read', [undefined]],
    ['AWS was throttling', [{ P: [] }, Object.assign(new Error('x'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 400 } })]],
    ['AWS denied it', [{ P: [] }, named('AccessDeniedException')]],
    ['AWS denied it with a 403', [{ P: [] }, named('X', 403)]],
    ['a conflict may pass', [{ P: [] }, named('EntityTemporarilyUnmodifiable', 409)]],
    ['AWS did not know the caller', [{ P: [] }, named('X', 401)]],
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
    ).toEqual({ previous: { P: [rule], Login: {} }, unsure: ['Boundary'] });
  });

  it('keeps a member the read never returns, so a password is still sent', () => {
    const held = previousHeldByAws(
      { Login: { Password: 'p2', Reset: true } },
      { Login: { Password: 'p1', Reset: true } },
      { Login: { Reset: false } },
      ['Login']
    );
    expect(held.previous).toEqual({ Login: { Password: 'p2', Reset: false } });
  });

  it('goes on from the record when the provider cannot undo it in place', async () => {
    const unsupported = new ResourceUpdateNotSupportedError('T', 'R', 'removed attribute');
    const sent: unknown[] = [];
    const send = async (side: Record<string, unknown>): Promise<void> => {
      sent.push(side['P']);
      if (side['P'] === 2) throw unsupported;
    };
    const args = {
      provider: {} as never,
      logicalId: 'R',
      physicalId: 'r',
      resourceType: 'T',
      recordedProperties: {},
      previous: { P: 2 },
      desired: { P: 1 },
      keys: new Set(['P']),
      mayResend: () => true,
      warn: vi.fn(),
    };
    await undoSent({ ...args, asRecorded: { P: 1 } }, send);
    expect(sent).toEqual([2, 1]);
    expect(args.warn).toHaveBeenCalledTimes(1);
    await expect(undoSent(args, send)).rejects.toBe(unsupported);
  });

  it("leaves a map's entries only AWS names out", () => {
    expect(
      previousHeldByAws(
        { M: { a: '1', failed: '2' } },
        { M: { a: '1' } },
        { M: { a: '1', failed: '2', person: '3' } },
        ['M']
      )
    ).toEqual({ previous: { M: { a: '1', failed: '2' } }, unsure: [] });
  });
});
