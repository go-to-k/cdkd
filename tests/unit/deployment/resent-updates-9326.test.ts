import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { describe, it, expect, vi } from 'vite-plus/test';
import { previousHeldByAws, undoSent } from '../../../src/deployment/refused-undo.js';
import {
  withDeclaredShells,
  withoutForeignMembers,
  withSentMembers,
} from '../../../src/deployment/sent-members.js';
import {
  deployedBaseline,
  restoredBaseline,
  settleUnsettledPrevious,
} from '../../../src/deployment/unsettled-convergence.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { planResentUpdates,
  previousAsSent,
  sentByFailedUpdates,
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

  it.each<[string, unknown, unknown, boolean]>([
    ['a value the template dropped', '***', undefined, true],
    ['a member the template dropped', { A: '1', Key: '***' }, { A: '2' }, true],
    ['one in a dropped list', ['***'], undefined, true],
    ['an entry of a list declared empty', [{ Name: 'a', Secret: '***' }], [], true],
    ['one beside a declared entry', [{ Name: 'a', Secret: '***' }], [{ Name: 'b' }], true],
    ['a member its declared entry lacks', [{ Name: 'a', Secret: '***' }], [{ Name: 'a' }], true],
    ['nothing where a later entry sets it', [{ Name: 'a', S: '***' }], [{ Name: 'b' }, { Name: 'a', S: 's' }], false],
    ['nothing where the entry sets it', [{ Name: 'a', S: '***' }], [{ Name: 'a', S: 's' }], false],
    ['a value the template sets again', '***', 'secret', false],
    ['no mask', { Key: 'plain' }, {}, false],
  ])('names %s when the handler needs the value', (_name, attempt, desired, named) => {
    const masked = vi.fn();
    const run = (needsValues: boolean): unknown =>
      previousAsSent({}, bagOf(desired), { attempts: [bagOf(attempt)], keys: new Set(['P']) }, masked, needsValues);
    // A list entry only known masked is named for every type.
    run(false);
    expect(masked).toHaveBeenCalledTimes(Array.isArray(attempt) && attempt[0] === '***' ? 1 : 0);
    masked.mockClear();
    run(true);
    expect(masked.mock.calls).toEqual(named ? [['P']] : []);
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

  it('undoes the rest when the provider cannot undo one key in place', async () => {
    const unsupported = new ResourceUpdateNotSupportedError('T', 'R', 'removed attribute');
    const attempt = async (blocked: string[], asRecorded?: Record<string, unknown>) => {
      const sent: unknown[] = [];
      const warn = vi.fn();
      const outcome = await undoSent(
        {
          provider: {} as never,
          logicalId: 'R',
          physicalId: 'r',
          resourceType: 'T',
          recordedProperties: {},
          previous: { Grant: 2, Schema: 2, Tags: 2 },
          desired: { Grant: 1, Schema: 1, Tags: 1 },
          keys: new Set(['Tags', 'Schema', 'Grant']),
          mayResend: () => true,
          warn,
          ...(asRecorded && { asRecorded }),
        },
        async (side) => {
          sent.push(side);
          if (blocked.some((key) => side[key] === 2)) throw unsupported;
          return 'done';
        }
      ).catch((error: unknown) => error);
      return { last: sent.at(-1), outcome, warnings: warn.mock.calls.map(([text]) => text) };
    };
    const recorded = { Grant: 1, Schema: 1, Tags: 1 };
    const one = await attempt(['Schema'], recorded);
    expect(one).toMatchObject({ last: { Grant: 2, Schema: 1, Tags: 2 }, outcome: 'done' });
    expect(one.warnings).toEqual([expect.stringContaining('sent in Schema,')]);
    // Leaving an undoable grant behind silently is worse than failing.
    expect(await attempt(['Schema', 'Tags'], recorded)).toMatchObject({ outcome: unsupported });
    expect(await attempt(['Schema'])).toMatchObject({ outcome: unsupported, warnings: [] });
  });

  const rule = (CidrIp: string, more = {}) => ({ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp, ...more });
  it.each<[string, unknown[], unknown[], unknown[], string[]]>([
    [
      'finds a rule AWS spells its own way',
      [rule('203.0.113.7/24')],
      [rule('203.0.113.0/24')],
      [rule('203.0.113.7/24')],
      [],
    ],
    [
      "is sure a person's rule is another one",
      [rule('10.0.0.0/33')],
      [rule('172.16.0.0/12')],
      [],
      [],
    ],
    [
      'cannot tell all traffic whose ports AWS leaves out',
      [{ IpProtocol: '-1', FromPort: 0, ToPort: 65535, CidrIp: '0.0.0.0/0' }],
      [{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }],
      [],
      ['P'],
    ],
    [
      'cannot tell a peer named by its name',
      [{ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, SourceSecurityGroupName: 'x' }],
      [{ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, SourceSecurityGroupId: 'sg-1' }],
      [],
      ['P'],
    ],
    [
      'cannot tell a rule whose description was edited',
      [rule('0.0.0.0/0', { Description: 'sent' })],
      [rule('0.0.0.0/0', { Description: 'edited' })],
      [],
      ['P'],
    ],
    ['is sure an entry with another identity is', [{ Id: 'm2', V: 1 }], [{ Id: 'person', V: 1 }], [], []],
    ['takes the sent spelling of one identity', [{ Id: 'm', V: 1 }], [{ Id: 'm', V: 2 }], [{ Id: 'm', V: 1 }], []],
    ['cannot tell where neither has one', [{ V: 'A' }], [{ V: 'a' }], [], ['P']],
  ])('%s', (_title, sent, live, kept, unsure) => {
    expect(previousHeldByAws({ P: sent }, {}, { P: live }, ['P'])).toEqual({
      previous: { P: kept },
      unsure,
    });
  });

  it('reads missing tags as none, and leaves nested lists as sent', () => {
    expect(
      previousHeldByAws(
        { Tags: [{ Key: 'a' }], C: { L: ['sent'] } },
        { C: { New: ['x'] } },
        { C: { L: ['sent', 'person'], New: ['person'] } },
        ['Tags', 'C']
      )
    ).toEqual({ previous: { C: { L: ['sent'] } }, unsure: [] });
  });

  it('stays a failure when the read throws', async () => {
    const provider = {
      readCurrentState: async () => {
        throw new Error('unreadable');
      },
    } as never;
    const { sent, outcome } = await run(undefined, refusal, { provider });
    expect([sent.length, outcome]).toEqual([1, 'wrapped']);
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

describe('when a key counts as restored to its baseline (go-to-k/cdkd#9327)', () => {
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const record = {
    physicalId: 'r',
    resourceType: 'T',
    properties: { P: 'declared', U: 'declared' },
    observedProperties: { P: 'spelled', U: 'spelled' },
    unsettledProperties: ['U'],
  } as never;

  it('trusts a restored record only for a key it does not mark, sent as recorded', () => {
    const trusts = (name: string, sent: Record<string, unknown>): boolean =>
      restoredBaseline(record, sent).trusts(name, same);
    expect(trusts('P', { P: 'declared' })).toBe(true);
    expect(trusts('P', { P: 'other' })).toBe(false);
    expect(trusts('P', {})).toBe(false);
    expect(trusts('U', { U: 'declared' })).toBe(false);
  });

  it('trusts a deployed record only where the update moved AWS to it', () => {
    const trusts = (sent: unknown, before: unknown): boolean =>
      deployedBaseline(record, { P: sent }, { P: before }).trusts('P', same);
    expect(trusts('declared', 'attempted')).toBe(true);
    expect(trusts('declared', 'spelled')).toBe(false);
    expect(trusts('other', 'attempted')).toBe(false);
  });
});

describe('what a read of declared members is told (go-to-k/cdkd#9327)', () => {
  const globalTable = new DynamoDBGlobalTableProvider();
  const nested = globalTable.unsettledReadHides.bind(globalTable);

  it('adds what failed updates sent to an entry the record holds, never an entry of its own', () => {
    const recorded = {
      I: [{ IndexName: 'a', K: 1 }],
      R: [{ Region: 'r' }],
      L: [{ V: 1 }],
      S: 's',
      M: { View: 'NEW' },
    };
    const newest = { I: [{ IndexName: 'a', K: 2, C: { Max: 10 } }, { IndexName: 'theirs' }] };
    const older = {
      I: [{ IndexName: 'a', C: { Max: 5, W: 1 } }],
      R: [{ Region: 'r', I: [{ IndexName: 'a', On: true }] }],
      L: [{ V: 1, X: 1 }],
      S: 't',
      M: { View: 'OLD', Policy: { Open: true }, Tags: [{ Key: 'planned' }] },
      Added: { x: 1 },
    };
    expect(withSentMembers(recorded, [newest, older], ['I', 'R', 'L', 'S', 'M', 'Added'], nested)).toEqual({
      I: [{ IndexName: 'a', K: 1, C: { Max: 10, W: 1 } }],
      R: [{ Region: 'r', I: [{ IndexName: 'a', On: true }] }],
      L: [{ V: 1 }],
      S: 's',
      M: { View: 'NEW', Policy: { Open: true } },
      Added: undefined,
    });
    expect(withSentMembers(recorded, [newest], ['R'], nested)).toEqual(recorded);
  });

  it('leaves what AWS holds at another value, and takes back what it holds as sent', () => {
    const policy = (AWS: string, Action = 'a:b') => ({
      PolicyDocument: { Statement: [{ Effect: 'Allow', Principal: { AWS }, Action }] },
    });
    const account = '1'.repeat(12);
    const recorded = {
      S: { View: 'NEW' },
      I: [{ IndexName: 'a' }],
      R: [{ Region: 'r', I: [{ IndexName: 'a' }] }],
    };
    const older = { I: [{ IndexName: 'a', C: { Max: 5 } }] };
    const newest = {
      S: { View: 'NEW', Policy: policy(account) },
      I: [{ IndexName: 'a', C: { Max: 10 } }],
      R: [{ Region: 'r', I: [{ IndexName: 'b', On: true }] }],
    };
    const read = (S: unknown, Max: number, On: boolean) => {
      const live = {
        S: { View: 'NEW', Policy: S },
        I: [{ IndexName: 'a', C: { Max, W: -1 } }, { IndexName: 'theirs' }],
        R: [{ Region: 'r', I: [{ IndexName: 'b', On }] }],
      };
      const { live: left, foreign } = withoutForeignMembers({
        live,
        recorded,
        desired: recorded,
        sent: [newest, older],
        names: ['S', 'I', 'R'],
        hides: nested,
      });
      return { same: JSON.stringify(left) === JSON.stringify(live), left, foreign };
    };
    const root = policy(`arn:aws:iam::${account}:root`);
    expect(read(root, 10, true)).toMatchObject({ same: true, foreign: [] });
    expect(read(root, 5, true)).toMatchObject({ same: true, foreign: [] });
    expect(read(policy(account, 'a:other'), 7, false)).toMatchObject({
      left: {
        S: { View: 'NEW' },
        I: [{ IndexName: 'a' }, { IndexName: 'theirs' }],
        R: [{ Region: 'r', I: [] }],
      },
      foreign: ['S.Policy', 'I[IndexName=a].C', 'R[Region=r].I[IndexName=b]'],
    });
  });

  it.each<[string, unknown, unknown, unknown, object]>([
    ['takes back a map AWS holds as sent', { D: 'mine' }, { D: 'mine', W: 1 }, undefined, { kept: true }],
    ["leaves another tool's map", { D: 'mine' }, { D: 'theirs' }, undefined, { foreign: ['P.M'] }],
    ['cannot tell where a secret was sent', { D: '***' }, { D: 'x' }, undefined, { unsure: ['P.M'] }],
    [
      'takes a key ARN for the alias that was sent',
      { K: 'alias/mine' },
      { K: 'arn:aws:kms:us-east-1:<ACCOUNT_ID>:key/k-1' },
      undefined,
      { kept: true },
    ],
    [
      'takes a key ARN for the id that was sent',
      { K: 'k-1' },
      { K: 'arn:aws:kms:us-east-1:<ACCOUNT_ID>:key/k-1' },
      undefined,
      { kept: true },
    ],
    [
      'knows another key id',
      { K: 'k-2' },
      { K: 'arn:aws:kms:us-east-1:<ACCOUNT_ID>:key/k-1' },
      undefined,
      { foreign: ['P.M'] },
    ],
    [
      'ignores order and what the read leaves out',
      { L: ['a', 'b'], M: { Seed: 1, Max: 2 } },
      { L: ['b', 'a'], M: { Max: 2 } },
      undefined,
      { kept: true },
    ],
    ...(
      [
        [{ Condition: { Bool: { x: 'true' } } }, {}],
        [{}, { Condition: { Bool: { x: 'true' } } }],
        [{ Sid: 'mine' }, {}],
        [{ Principal: undefined, NotPrincipal: 'a' }, {}],
      ] as const
    ).flatMap(([sent, held]) =>
      [JSON.stringify, (doc: unknown) => doc].map(
        (spell): [string, unknown, unknown, unknown, object] => {
          const policy = (more: object) => ({
            D: spell({ Statement: [{ Effect: 'Allow', Principal: 'b', Action: 'a:b', ...more }] }),
          });
          return [
            `leaves a policy that differs in ${Object.keys({ ...sent, ...held }).join()}`,
            policy(sent),
            policy(held),
            undefined,
            { foreign: ['P.M'] },
          ];
        }
      )
    ),
    [
      'cannot tell a policy whose principal AWS may have respelled',
      { D: { Statement: { Effect: 'Allow', Principal: { AWS: 'role' }, Action: 'a:b' } } },
      { D: { Statement: [{ Effect: 'Allow', Principal: { AWS: 'AROA' }, Action: 'a:b' }] } },
      undefined,
      { unsure: ['P.M'] },
    ],
    ['keeps what the template declares', { D: '***' }, { D: 'x' }, { D: 'y' }, { kept: true }],
  ])('%s', (_title, sent, held, declared, expected) => {
    const memberOf = (bag: unknown): unknown => (bag as { M?: unknown }).M;
    const { live, foreign, unsure } = withoutForeignMembers({
      live: { P: { M: held } },
      recorded: { P: {} },
      desired: { P: declared === undefined ? {} : { M: declared } },
      sent: [{ P: { M: sent } }],
      names: ['P'],
      hides: nested,
    });
    expect({ kept: memberOf(live['P']) !== undefined, foreign, unsure }).toEqual({
      kept: false,
      foreign: [],
      unsure: [],
      ...expected,
    });
  });

  it.each([
    ['a masked value', [[{ Key: 'a', Value: '***' }]]],
    ['two attempts that sent different tags', [[{ Key: 'a', Value: '1' }], [{ Key: 'b', Value: '2' }]]],
  ])('never judges tags, whose keys AWS accepted: %s', (_title, attempts) => {
    const live = { R: [{ Region: 'r', Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] }] };
    const recorded = { R: [{ Region: 'r' }] };
    const sent = attempts.map((Tags) => ({ R: [{ Region: 'r', Tags }] }));
    expect(
      withoutForeignMembers({ live, recorded, desired: recorded, sent, names: ['R'], hides: nested })
    ).toEqual({ live, foreign: [], unsure: [] });
  });

  it('takes back only the hidden tags AWS holds as a failed update sent them', () => {
    const provider = new DynamoDBTableProvider();
    const hides = provider.unsettledReadHides.bind(provider);
    const recorded = { StreamSpecification: { StreamViewType: 'KEYS_ONLY' } };
    const tag = (Key: string, Value?: string) => ({ Key, ...(Value !== undefined && { Value }) });
    const tried = {
      StreamViewType: 'KEYS_ONLY',
      Tags: [tag('a', '1'), tag('b', '2'), tag('s', '***'), tag('empty')],
    };
    const sent = [{ StreamSpecification: tried }];
    const names = ['StreamSpecification'];
    expect(withSentMembers(recorded, sent, names, hides)).toEqual({ StreamSpecification: tried });
    const kept = (live: object[], known: Record<string, unknown> = recorded, Tags?: object[]) => {
      const { live: out, ...rest } = withoutForeignMembers({
        live: { StreamSpecification: { StreamViewType: 'KEYS_ONLY', Tags: live } },
        recorded: known,
        desired: { StreamSpecification: { StreamViewType: 'KEYS_ONLY', ...(Tags && { Tags }) } },
        sent,
        names,
        hides,
      });
      return { tags: (out['StreamSpecification'] as { Tags?: object[] }).Tags, ...rest };
    };
    const live = [tag('a', '1'), tag('b', 'theirs'), tag('s', 'secret'), tag('empty', ''), tag('x', '')];
    const at = (key: string) => `StreamSpecification.Tags[Key=${key}]`;
    expect(kept(live)).toEqual({ tags: [live[0], live[3]], foreign: [at('b'), at('s')], unsure: [] });
    expect(kept(live, recorded, [tag('b', 'new')])).toEqual({
      tags: [live[0], live[3]],
      foreign: [at('s')],
      unsure: [],
    });
    expect(kept([tag('x', '')])).toEqual({ tags: undefined, foreign: [], unsure: [] });
    const declared = { StreamSpecification: { StreamViewType: 'KEYS_ONLY', Tags: [tag('x', '1')] } };
    expect(kept([...live, tag('hand', '1')], declared)).toEqual({
      tags: [live[0], live[3], live[4]],
      foreign: [at('b'), at('s')],
      unsure: [],
    });
  });

  it('takes back what a failed update sent into a map or an entry it made itself', () => {
    const sent = [{ S: { View: 'a', Open: true }, I: [{ IndexName: 'n', Max: 1 }] }];
    const known = (desired: object) =>
      withDeclaredShells({ I: [{ IndexName: 'old' }] }, desired as never, sent, ['S', 'I', 'X']);
    const desired = { S: { View: 'a' }, I: [{ IndexName: 'n' }, { IndexName: 'new' }], X: {} };
    expect(known(desired)).toEqual({ S: {}, I: [{ IndexName: 'old' }, { IndexName: 'n' }] });
    expect(known({})).toEqual({ I: [{ IndexName: 'old' }] });
    expect(withSentMembers(known(desired), sent, ['S', 'I'], (path) => path !== 'S.View')).toEqual({
      S: { Open: true },
      I: [{ IndexName: 'old' }, { IndexName: 'n', Max: 1 }],
    });
  });

  it('leaves alone what the read shows whatever the record declares', () => {
    const args = {
      live: { P: { M: 'theirs' }, Whole: { M: 'theirs' } },
      recorded: { P: {} },
      desired: {},
      sent: [{ P: { M: '***' }, Whole: { M: 'x' } }],
      names: ['P', 'Whole'],
    };
    const shown = withoutForeignMembers({ ...args, hides: () => false });
    expect(shown).toEqual({ live: args.live, foreign: [], unsure: [] });
    expect(withoutForeignMembers({ ...args, hides: nested }).live['Whole']).toEqual({ M: 'theirs' });
    expect(withSentMembers({ P: {} }, args.sent, ['P'], () => false)).toEqual({ P: {} });
  });

  it('leaves a tag nobody recorded or sent out of the previous side, also with no journal', async () => {
    const block = (...keys: string[]) => ({
      StreamSpecification: { Tags: keys.map((Key) => ({ Key, Value: '1' })) },
    });
    const converge = (recorded: Record<string, unknown>, sent: Array<Record<string, unknown>>) =>
      settleUnsettledPrevious({
        provider: {
          unsettledReadHides: (path: string) => path === 'StreamSpecification.Tags',
          readUnsettled: async () => block('own', 'sent', 'person'),
        } as never,
        logicalId: 'R',
        physicalId: 'r',
        resourceType: 'AWS::DynamoDB::Table',
        names: new Set(['StreamSpecification']),
        recordedProperties: recorded,
        previous: recorded,
        desired: block('own'),
        sent,
      });
    expect(await converge(block('own'), [])).toEqual(block('own'));
    expect(await converge(block('own'), [block('own', 'sent')])).toEqual(block('own', 'sent'));
  });

  it('refuses to go on where a secret hides whose value AWS holds', async () => {
    const converge = settleUnsettledPrevious({
      provider: {
        unsettledReadHides: () => true,
        readUnsettled: async () => ({ A: { B: 'x' } }),
      } as never,
      logicalId: 'R',
      physicalId: 'r',
      resourceType: 'T',
      recordedProperties: { A: {} },
      names: new Set(['A']),
      previous: { A: {} },
      desired: { A: {} },
      sent: [{ A: { B: '***' } }],
    });
    await expect(converge).rejects.toThrow(/set A\.B, and cdkd cannot tell .* remove it there, or declare it in the template/);
  });

  it('tells only a provider whose reads hide them, and names what it leaves', async () => {
    const planned = { A: { Used: true, Planned: true } };
    const converge = async (hides: boolean, live: Record<string, unknown>) => {
      const asked: unknown[] = [];
      const warn = vi.fn();
      const previous = await settleUnsettledPrevious({
        provider: {
          ...(hides && { unsettledReadHides: () => true }),
          readUnsettled: async (...args: unknown[]) => {
            asked.push(args.find((arg) => typeof arg === 'object' && arg !== null && 'A' in arg));
            return { A: live };
          },
        } as never,
        logicalId: 'R',
        physicalId: 'r',
        resourceType: 'T',
        recordedProperties: { A: { Used: true } },
        names: new Set(['A']),
        previous: { A: { Used: true } },
        sent: [planned],
        warn,
      });
      return { asked: asked[0], previous, warnings: warn.mock.calls.length };
    };
    const theirs = { Used: true, Planned: 'theirs' };
    expect(await converge(false, theirs)).toEqual({
      asked: { A: { Used: true } },
      previous: { A: theirs },
      warnings: 0,
    });
    expect(await converge(true, planned.A)).toEqual({
      asked: planned,
      previous: planned,
      warnings: 0,
    });
    expect(await converge(true, theirs)).toEqual({
      asked: planned,
      previous: { A: { Used: true } },
      warnings: 1,
    });
  });

  it('collects them only for a record with unsettled keys', () => {
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: 'T',
      ownUpdateMarked: true,
      attemptedProperties: { P: 2 },
      previousState: { physicalId: 'r', resourceType: 'T', properties: { P: 1 } },
    };
    const sent = (more: object, over: object = {}): unknown =>
      sentByFailedUpdates(
        { resources: { R: { ...op.previousState, ...more } } } as never,
        [{ timestamp: 1, failedOperations: [{ ...op, ...over }], operations: [] }] as never
      ).get('R');
    expect(sent({ unsettledProperties: ['P'] })).toEqual([{ P: 2 }]);
    expect(sent({})).toBeUndefined();
    const marked = { unsettledProperties: ['P'] };
    expect(sent(marked, { ownUpdateMarked: undefined })).toBeUndefined();
    expect(sent(marked, { ownUpdateMarked: undefined, acceptedWrite: true })).toBeDefined();
  });
});

describe('whose whole policy AWS holds (go-to-k/cdkd#9333)', () => {
  const policy = (Action: string) => ({
    PolicyDocument: { Statement: [{ Effect: 'Allow', Principal: '*', Action }] },
  });
  const theirs = policy('a:theirs');
  const [statement] = policy('a:sent').PolicyDocument.Statement;
  const masked = {
    PolicyDocument: {
      Statement: [{ ...statement, Condition: { StringEquals: { 'aws:x': '***' } } }],
    },
  };
  it.each<[string, unknown, unknown, unknown[], boolean]>([
    ['another than sent', undefined, theirs, [policy('a:sent')], true],
    ['another, where the template declares one', policy('a:declared'), theirs, [policy('a:sent')], false],
    ['one a single attempt sent', undefined, theirs, [policy('a:sent'), theirs], false],
    ['one a masked attempt may have sent', undefined, theirs, [masked], false],
    ['one with no attempt known', undefined, theirs, [], false],
    [
      'a property with more members than a policy',
      undefined,
      theirs,
      [{ ...policy('a:sent'), Other: 1 }],
      false,
    ],
  ])('%s', (_label, declared, held, sent, foreign) => {
    const run = withoutForeignMembers({
      live: bagOf(held),
      recorded: {},
      desired: bagOf(declared),
      sent: sent.map(bagOf),
      names: ['P'],
      hides: () => false,
    });
    expect(run.foreign).toEqual(foreign ? ['P'] : []);
    expect(run.live).toEqual(foreign ? {} : { P: held });
  });
});
