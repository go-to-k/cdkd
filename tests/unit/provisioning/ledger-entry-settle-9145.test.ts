/**
 * go-to-k/cdkd#9145, the class: whichever command ends the life of a resource that a create token
 * made, its ledger entry goes exactly when AWS holds nothing the token made outside the record.
 * What the entry knows x what AWS and the record hold x type x route, against one in-memory AWS.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  forgetSettledCreates,
  letGoTakenBackCreates,
  noteRecordedCreates,
  TrackedCopies,
} from '../../../src/provisioning/create-token-holders.js';
import {
  ADOPTING_CREATE_BASE,
  CreateTokenLedger,
  LEDGER_TOKEN_RESOURCE_TYPES,
  noteTokenCreated,
  noteTokenRefused,
  reserveStackCreateToken,
  settleUnrecordedCreatesByName,
  withCreateTokenLedger,
} from '../../../src/provisioning/providers/create-token-ledger.js';
import { ledgerHoldsRecord } from '../../../src/cli/commands/rollback/ledger-hold.js';
import {
  ledgerOnlyCreatesKeepRecord,
  namedAtStart,
  namedRows,
} from '../../../src/cli/commands/destroy-runner/ledger-only-creates.js';
import { recordImportOnRollbackJournal } from '../../../src/cli/commands/import/stack-state.js';
import { applyStackRefactor } from '../../../src/cli/commands/refactor/apply.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import {
  parseCreateTokenLedger,
  sentCreatesOf,
  setSentCreates,
  type CreateTokenLedgerDoc,
  type SentCreateToken,
} from '../../../src/state/create-token-ledger.js';
import type { ResourceState } from '../../../src/types/state.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: () => l };
  return { getLogger: () => l };
});

const EFS = 'AWS::EFS::FileSystem';
const FSX = 'AWS::FSx::FileSystem';
const OAI = 'AWS::CloudFront::CloudFrontOriginAccessIdentity';
const TYPES = [...LEDGER_TOKEN_RESOURCE_TYPES];
const SENT_AT = 1_000;

interface Copy {
  id: string;
  type: string;
  token: string;
  createdAt: number;
}

/** `mine` is what the token of the entry under `Fs` made. */
const LIVES = {
  gone: { live: [], recorded: undefined },
  'killed create': { live: ['mine'], recorded: undefined },
  recorded: { live: ['mine'], recorded: 'mine' },
  'killed replacement': { live: ['mine', 'old'], recorded: 'old' },
  'killed replacement by another type': { live: ['mine', 'other-type'], recorded: 'other-type' },
  'a record of another type with the same id': { live: ['mine', 'twin'], recorded: 'twin' },
  'killed create beside a recorded sibling': {
    live: ['mine', 'sibling'],
    recorded: undefined,
    sibling: true,
  },
  'gone, and a stranger': { live: ['stranger'], recorded: undefined },
  'recorded, and a stranger': { live: ['mine', 'stranger'], recorded: 'mine' },
} as const satisfies Record<
  string,
  { live: readonly string[]; recorded: string | undefined; sibling?: true }
>;
type Life = keyof typeof LIVES;

const KNOWS = ['the id', 'the type', 'nothing'] as const;
type Knows = (typeof KNOWS)[number];
const ROUTES = [
  'deploy',
  'rollback',
  'rollback empties',
  'destroy',
  'destroy, dropped',
  'state destroy',
] as const;
type Route = (typeof ROUTES)[number];

const copyOf = (id: string, type: string): Copy => {
  const otherType = type === OAI ? EFS : OAI;
  const copies: Record<string, Copy> = {
    mine: { id: 'mine', type, token: 'tok', createdAt: SENT_AT + 1 },
    old: { id: 'old', type, token: 'tok-old', createdAt: 1 },
    sibling: { id: 'sibling', type, token: 'tok-sib', createdAt: SENT_AT + 2 },
    stranger: { id: 'stranger', type, token: 'x', createdAt: SENT_AT + 1 },
    'other-type': { id: 'other', type: otherType, token: 'y', createdAt: 1 },
    twin: { id: 'mine', type: otherType, token: 'z', createdAt: 1 },
  };
  return copies[id]!;
};

function world(opts: {
  live: Copy[];
  resources: Record<string, ResourceState>;
  sent: Record<string, SentCreateToken>;
  /** All, or the types whose lookups AWS refuses. */
  refused?: boolean | readonly string[];
}) {
  const { live, resources } = opts;
  const lookups = vi.fn();
  const ask = <T>(type: string, answer: () => T): T => {
    lookups(type);
    if (opts.refused === true || (Array.isArray(opts.refused) && opts.refused.includes(type))) throw new Error('AccessDenied');
    return answer();
  };
  const remove = (type: string, id: string): void => {
    const at = live.findIndex((r) => r.id === id && r.type === type);
    if (at >= 0) live.splice(at, 1);
  };
  const providerFor = (type: string) =>
    ({
      delete: async (_l: string, id: string) => remove(type, id),
      ...(type === FSX
        ? {
            findCreatedSince: async (t: string, at: number) =>
              ask(t, () =>
                live
                  .filter((r) => r.type === t && r.createdAt >= at)
                  .map((r) => ({ id: r.id, afterSend: true }))
              ),
            createdResourceExists: async (t: string, id: string) =>
              ask(t, () => live.some((r) => r.type === t && r.id === id)),
          }
        : {
            findByCreateToken: async (t: string, token: string) =>
              ask(t, () => live.filter((r) => r.type === t && r.token === token).map((r) => r.id)),
          }),
    }) as never;
  let doc: CreateTokenLedgerDoc | null = { ledgerVersion: 1, nonce: 'n', sent: opts.sent };
  const saves = vi.fn();
  const backend = {
    loadCreateTokenLedger: async () => (doc === null ? null : parseCreateTokenLedger(JSON.stringify(doc))),
    saveCreateTokenLedger: async (_s: string, _r: string, next: CreateTokenLedgerDoc) => {
      saves();
      doc = structuredClone(next);
    },
  };
  const ledger = new CreateTokenLedger({
    load: backend.loadCreateTokenLedger,
    save: (next) => backend.saveCreateTokenLedger('S', 'r', next),
  });
  return { live, resources, providerFor, backend, ledger, lookups, saves, remove, sent: () => doc!.sent };
}
type World = ReturnType<typeof world>;

function worldOf(type: string, life: Life, knows: Knows, refused: boolean): World {
  const { live, recorded, ...rest } = LIVES[life];
  const row = (id: string): ResourceState => {
    const copy = copyOf(id, type);
    return { physicalId: copy.id, resourceType: copy.type } as ResourceState;
  };
  return world({
    live: live.map((id) => copyOf(id, type)),
    resources: {
      ...(recorded !== undefined && { Fs: row(recorded) }),
      ...('sibling' in rest && { Sibling: row('sibling') }),
    },
    sent: {
      Fs: {
        base: 'b',
        token: 'tok',
        firstSentAt: SENT_AT,
        ...(knows !== 'nothing' && { resourceType: type }),
        ...(knows === 'the id' && { createdId: 'mine' }),
      },
    },
    refused,
  });
}

const logger = () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() });

/** Whether the entry (or the whole ledger, with the record) is let go of. */
async function run(
  route: Route,
  w: World,
  declared: string,
  policy?: string,
  log = logger()
): Promise<boolean> {
  if (route === 'deploy') {
    await withCreateTokenLedger(w.ledger, () => forgetSettledCreates(w, w.providerFor));
    return w.sent()['Fs'] === undefined;
  }
  const named = namedAtStart({ resources: w.resources }, { segments: [] });
  const recordedRows = Object.entries(w.resources).map(([logicalId, row]) => ({ ...row, logicalId }));
  await noteRecordedCreates(w.ledger, recordedRows, w.providerFor);
  const takeBack = (): void => {
    for (const { physicalId, resourceType } of Object.values(w.resources)) {
      w.remove(resourceType, physicalId);
    }
  };
  if (route === 'rollback') {
    // The rollback deleted what the record named under this id alone.
    const row = w.resources['Fs'];
    if (row !== undefined) w.remove(row.resourceType, row.physicalId);
    const { Fs: _taken, ...left } = w.resources;
    const create = { logicalId: 'Fs', record: {}, ...(row && { resourceType: row.resourceType }) };
    await letGoTakenBackCreates(w.ledger, [create], 0, {
      tracked: TrackedCopies.of({ resources: left }),
      providerFor: w.providerFor,
    });
    return w.sent()['Fs'] === undefined;
  }
  takeBack();
  if (route === 'rollback empties') {
    return !(await ledgerHoldsRecord(w.backend, 'S', 'us-east-1', logger() as never, w.providerFor));
  }
  const template =
    route === 'state destroy'
      ? undefined
      : {
          Resources:
            route === 'destroy'
              ? { Fs: { Type: declared, ...(policy !== undefined && { DeletionPolicy: policy }) } }
              : {},
        };
  return destroyWith(w, named, template, log);
}

async function destroyWith(
  w: World,
  named: ReturnType<typeof namedAtStart>,
  template: object | undefined,
  log = logger()
): Promise<boolean> {
  return !(await ledgerOnlyCreatesKeepRecord({
    ctx: {
      stateBackend: w.backend,
      ...(template !== undefined && { noEchoReresolver: { templateOf: () => template } as never }),
    },
    stackName: 'S',
    region: 'us-east-1',
    named,
    ledger: w.ledger,
    providerFor: w.providerFor,
    isInterrupted: () => false,
    recordedBefore: async () => new Set(),
    logger: log,
    result: { deletedCount: 0, skippedCount: 0 } as never,
  }));
}

const rows = TYPES.flatMap((type) =>
  KNOWS.flatMap((knows) =>
    (Object.keys(LIVES) as Life[]).flatMap((life) =>
      [false, true].flatMap((refused) =>
        ROUTES.map((route) => ({ type, knows, life, refused, route }))
      )
    )
  )
);

describe('a create-token ledger entry goes exactly when AWS holds nothing its token made (#9145)', () => {
  it('covers every token type', () => {
    expect(TYPES).toHaveLength(3);
    expect(rows).toHaveLength(3 * 3 * 9 * 2 * 6);
  });

  it.each(rows)('$type, knows $knows, $life, refused=$refused: $route', async (row) => {
    const { type, knows, life, refused, route } = row;
    warn.mockClear();
    const w = worldOf(type, life, knows, refused);
    const isMine = (r?: { resourceType: string; physicalId: string }): boolean =>
      r?.physicalId === 'mine' && r.resourceType === type;
    const mineRecorded = isMine(w.resources['Fs']);
    const destroys = route.includes('destroy');
    // The record still holds it after a deploy; a destroy counts what the record held at its start.
    const mineTracked = mineRecorded && (route === 'deploy' || destroys);
    // What names the type of an entry that records none.
    const known = [
      ...(route === 'destroy' ? [type] : []),
      ...(route !== 'rollback empties' && w.resources['Fs'] !== undefined
        ? [w.resources['Fs'].resourceType]
        : []),
    ];
    const letGo = await run(route, w, type);
    const left = w.live.some((r) => r.id === 'mine' && r.type === type) && !mineTracked;

    // FSx never says for sure, so its answer counts for such an entry only when nothing names another type.
    if (type === FSX && knows === 'nothing' && known.length > 0 && !known.includes(FSX)) {
      expect(letGo).toBe(!refused);
      return;
    }
    // An older cdkd settled an entry whose record names an FSx file system without asking, so nothing
    // may hold it once that one is deleted; what may be left is only told.
    if (
      type === FSX &&
      knows === 'nothing' &&
      w.resources['Fs']?.resourceType === FSX &&
      (destroys || route === 'rollback')
    ) {
      expect(letGo).toBe(true);
      expect(warn.mock.calls.flat().some((line) => /no longer tracks it/.test(String(line)))).toBe(
        !refused && life === 'killed replacement'
      );
      return;
    }
    // The one rule that may never break: a live resource nothing else names keeps its entry.
    if (left) expect(letGo).toBe(false);

    // Known to be tracked: no question to ask AWS, so no answer can be refused.
    const needsNoLookup = knows === 'the id' && mineTracked;
    if (refused) {
      expect(letGo).toBe(needsNoLookup);
      return;
    }
    if (left) return;
    const fsxAmbiguous =
      knows !== 'the id' &&
      type === FSX &&
      // Its own file system is among the young ones while the record holds it, which accounts for the token.
      !mineRecorded &&
      w.live.some((r) => r.type === FSX && r.createdAt >= SENT_AT && r.id !== 'mine') &&
      life !== 'killed create beside a recorded sibling';
    expect(letGo).toBe(!fsxAmbiguous);
  });

  it('an untyped entry is any type, whatever the record says of its logical id', async () => {
    for (const route of ROUTES) {
      const w = worldOf(OAI, 'killed replacement by another type', 'nothing', false);
      await run(route, w, EFS);
      expect(w.live.map((r) => r.id)).toContain('mine');
      expect(w.sent()['Fs'], route).toBeDefined();
    }
  });

  it('a recorded FSx file system too old for the create does not account for it', async () => {
    const w = worldOf(FSX, 'recorded, and a stranger', 'the type', false);
    const providerFor = ((type: string) => ({
      ...(w.providerFor(type) as object),
      findCreatedSince: async () => [
        { id: 'mine', afterSend: false },
        { id: 'stranger', afterSend: true },
      ],
    })) as never;
    await withCreateTokenLedger(w.ledger, () => forgetSettledCreates(w, providerFor));
    expect(w.sent()['Fs']).toBeDefined();
  });

  it.each(['destroy', 'state destroy', 'rollback'] as const)(
    '%s: a superseded create keeps its entry though the recorded file system is young enough',
    async (route) => {
      const w = worldOf(FSX, 'recorded, and a stranger', 'the type', false);
      w.sent()['Fs']!.superseded = true;
      expect(await run(route, w, FSX)).toBe(false);
    }
  );

  it('nor does one within the clock margin only account for it before a destroy', async () => {
    const noteCreated = vi.fn();
    const w = worldOf(FSX, 'recorded', 'the type', false);
    const ledger = { sentEntries: async () => w.sent(), noteCreated, saveOutcomes: async () => undefined };
    const row = [{ logicalId: 'Fs', resourceType: FSX, physicalId: 'mine' }];
    for (const afterSend of [false, true]) {
      const providerFor = (() => ({ findCreatedSince: async () => [{ id: 'mine', afterSend }] })) as never;
      await noteRecordedCreates(ledger, row, providerFor);
      expect(noteCreated).toHaveBeenCalledTimes(afterSend ? 1 : 0);
    }
  });

  it('nor does a recorded one account for a create of another type', async () => {
    const w = worldOf(EFS, 'killed create', 'the type', false);
    const fsx = { ...copyOf('stranger', FSX), id: 'fs-new' };
    w.live.push(fsx);
    await noteRecordedCreates(w.ledger, [{ logicalId: 'Fs', resourceType: FSX, physicalId: 'fs-new' }], w.providerFor);
    expect(w.sent()['Fs']!.createdId).toBeUndefined();
    expect((await w.ledger.sentEntries())['Fs']).toMatchObject({ resourceType: EFS });
    expect((await w.ledger.sentEntries())['Fs']!.createdId).toBeUndefined();
  });

  it('a destroy asks for what only the journal names too', async () => {
    const op = { logicalId: 'Fs', resourceType: FSX, physicalId: 'mine' };
    const journaled = { segments: [{ ops: [op] }] };
    const w = worldOf(FSX, 'recorded, and a stranger', 'the type', false);
    await noteRecordedCreates(w.ledger, namedRows({ resources: {} }, journaled), w.providerFor);
    w.remove(FSX, 'mine');
    expect(await destroyWith(w, namedAtStart({ resources: {} } as never, journaled), undefined)).toBe(true);
  });

  it('what is asked before the deletes costs nothing without such an entry', async () => {
    const providerFor = vi.fn();
    const ledger = { sentEntries: vi.fn(async () => ({})), noteCreated: vi.fn(), saveOutcomes: vi.fn() };
    await noteRecordedCreates(ledger, [{ logicalId: 'B', resourceType: 'AWS::S3::Bucket', physicalId: 'b' }], providerFor);
    expect(ledger.sentEntries).not.toHaveBeenCalled();
    const done = worldOf(FSX, 'recorded', 'the id', false);
    await noteRecordedCreates(done.ledger, [{ logicalId: 'Fs', resourceType: FSX, physicalId: 'mine' }], done.providerFor);
    expect(done.lookups).not.toHaveBeenCalled();
  });

  it('a destroy settles every create of a logical id, not only the newest', async () => {
    const entry = { firstSentAt: SENT_AT, resourceType: EFS };
    const w = world({
      live: [copyOf('mine', EFS), copyOf('old', EFS)],
      resources: {},
      sent: { Fs: { ...entry, base: 'b', token: 'tok', earlier: [{ ...entry, base: 'a', token: 'tok-old' }] } },
    });
    expect(await run('destroy', w, EFS)).toBe(true);
    expect(w.live).toEqual([]);
  });

  it("another type's Retain does not let go of a live FSx file system", async () => {
    const w = worldOf(FSX, 'killed create', 'the id', false);
    expect(await run('destroy', w, EFS, 'Retain')).toBe(false);
    expect(w.live.map((r) => r.id)).toEqual(['mine']);
  });

  it("a destroy never deletes a holder by another type's policy", async () => {
    const w = worldOf(OAI, 'killed create', 'the type', false);
    expect(await run('destroy', w, EFS)).toBe(false);
    expect(w.live.map((r) => r.id)).toEqual(['mine']);
  });

  it('a create intent by name is no token create: a deploy drops it with its record, a rollback keeps the record', async () => {
    const intent = { base: `${ADOPTING_CREATE_BASE}AWS::S3::Bucket`, token: 'name', firstSentAt: 1 };
    const row = { physicalId: 'name', resourceType: 'AWS::S3::Bucket' } as ResourceState;
    const make = () => world({ live: [], resources: { Fs: row }, sent: { Fs: intent } });
    for (const route of ['deploy', 'rollback'] as const) {
      const w = make();
      expect(await run(route, w, EFS), route).toBe(true);
      expect(w.lookups).not.toHaveBeenCalled();
    }
    const unrecorded = world({ live: [], resources: {}, sent: { Fs: intent } });
    expect(await run('deploy', unrecorded, EFS)).toBe(false);
    const w = make();
    expect(await run('rollback empties', w, EFS)).toBe(false);
    expect(w.lookups).not.toHaveBeenCalled();
  });
});

const inStack = <T>(w: { ledger: CreateTokenLedger }, fn: () => Promise<T>): Promise<T> =>
  withStackScope({ stackName: 'S' } as never, () => withCreateTokenLedger(w.ledger, fn));
const send = (input: string, type = EFS) =>
  reserveStackCreateToken({ logicalId: 'Fs', immutableInputs: [input], maxLength: 64, resourceType: type });
const again = (w: World): World =>
  world({ live: w.live, resources: w.resources, sent: structuredClone(w.sent()) });

describe('creates of one logical id sent before the last one was settled (#9145)', () => {
  it('a changed create keeps the killed one before it, until AWS shows it gone', async () => {
    let w = world({ live: [], resources: {}, sent: {} });
    const first = await inStack(w, () => send('plain'));
    w.live.push({ id: 'fs-1', type: EFS, token: first.value, createdAt: 1 });
    w = again(w);
    await inStack(w, async () => {
      const second = await send('encrypted');
      expect(second.value).not.toBe(first.value);
      w.live.push({ id: 'fs-2', type: EFS, token: second.value, createdAt: 2 });
      noteTokenCreated(second.value, EFS, 'fs-2');
      w.resources['Fs'] = { physicalId: 'fs-2', resourceType: EFS } as ResourceState;
      await forgetSettledCreates(w, w.providerFor);
    });
    expect(w.sent()['Fs']!.token).toBe(first.value);
    expect(w.sent()['Fs']!.earlier).toBeUndefined();

    w.remove(EFS, 'fs-1');
    w = again(w);
    await inStack(w, () => forgetSettledCreates(w, w.providerFor));
    expect(w.sent()).toEqual({});
  });

  it('going back to the killed create sends its token again, and keeps the other', async () => {
    let w = world({ live: [], resources: {}, sent: {} });
    const first = await inStack(w, () => send('plain'));
    w = again(w);
    const second = await inStack(w, () => send('encrypted'));
    w = again(w);
    const back = await inStack(w, () => send('plain'));
    expect(back.value).toBe(first.value);
    expect(back.earlierFirstSentAt).toBeDefined();
    expect(w.sent()['Fs']!.earlier!.map((e) => e.token)).toEqual([second.value]);
  });

  it('the time from which a holder is taken survives a change and a change back', async () => {
    let w = world({ live: [], resources: {}, sent: {} });
    await inStack(w, () => send('plain'));
    w.sent()['Fs']!.holderUnknown = true;
    w.sent()['Fs']!.firstSentAt = SENT_AT;
    w = again(w);
    await inStack(w, () => send('plain'));
    const { resentAt } = w.sent()['Fs']!;
    expect(resentAt).toBeGreaterThan(SENT_AT);
    for (const input of ['encrypted', 'plain']) {
      w = again(w);
      const { earlierFirstSentAt } = await inStack(w, () => send(input));
      if (input === 'plain') expect(earlierFirstSentAt).toBe(resentAt);
    }
  });

  it('a create by name keeps the token create before it', async () => {
    const w = world({ live: [], resources: {}, sent: {} });
    const first = await inStack(w, () => send('plain'));
    const base = `${ADOPTING_CREATE_BASE}AWS::S3::Bucket`;
    await w.ledger.recordSent([{ logicalId: 'Fs', base, token: 'name' }], 5);
    await w.ledger.settleAdoptingCreates(['Fs'], new Map());
    expect(w.sent()['Fs']!.token).toBe(first.value);
  });

  it('keeps the entry when the write of a new create fails', async () => {
    const w = world({ live: [], resources: {}, sent: {} });
    await inStack(w, () => send('plain'));
    const before = structuredClone(w.sent());
    const failing = new CreateTokenLedger({
      load: async () => ({ ledgerVersion: 1, nonce: 'n', sent: structuredClone(before) }),
      save: async () => Promise.reject(new Error('SlowDown')),
    });
    await expect(inStack({ ledger: failing }, () => send('encrypted'))).rejects.toThrow('was not sent');
    expect(await failing.sentEntries()).toEqual(before);
  });
});

describe('what a create returned (#9145)', () => {
  const createdBy = async (saveIt: boolean) => {
    const w = world({ live: [], resources: {}, sent: {} });
    const token = await inStack(w, async () => {
      const { value } = await send('plain');
      noteTokenCreated(value, EFS, 'fs-1');
      if (saveIt) await w.ledger.saveOutcomes();
      return value;
    });
    return { w, token };
  };

  it('is written by a run that fails, once, and by no other', async () => {
    const { w } = await createdBy(true);
    expect(w.sent()['Fs']!.createdId).toBe('fs-1');
    expect(w.saves).toHaveBeenCalledTimes(2);
    await w.ledger.saveOutcomes();
    expect(w.saves).toHaveBeenCalledTimes(2);
  });

  it('is unwritten before the token is sent again: that create may make another', async () => {
    const { w: first, token } = await createdBy(true);
    const w = again(first);
    const resumed = await inStack(w, () => send('plain'));
    expect(resumed.value).toBe(token);
    expect(w.sent()['Fs']!.createdId).toBeUndefined();
    expect(w.sent()['Fs']!.resourceType).toBe(EFS);
  });

  it('is forgotten in the same run too', async () => {
    const { w } = await createdBy(false);
    await inStack(w, () => send('plain'));
    await w.ledger.saveOutcomes();
    expect(w.sent()['Fs']!.createdId).toBeUndefined();
  });

  it('comes back when the write that unwrites it fails', async () => {
    const { w } = await createdBy(false);
    let fail = true;
    const ledger = new CreateTokenLedger({
      load: w.backend.loadCreateTokenLedger,
      save: async (doc) => {
        if (fail) throw new Error('SlowDown');
        await w.backend.saveCreateTokenLedger('S', 'r', doc);
      },
    });
    const { token } = w.sent()['Fs']!;
    ledger.noteCreated(token, EFS, 'fs-1');
    await expect(inStack({ ledger }, () => send('plain'))).rejects.toThrow('was not sent');
    fail = false;
    await ledger.saveOutcomes();
    expect(w.sent()['Fs']!.createdId).toBe('fs-1');
  });

  it('a let-go of every create lets a refused logical id be created again', async () => {
    const w = worldOf(EFS, 'killed create', 'the type', false);
    let fail = true;
    const ledger = new CreateTokenLedger({
      load: w.backend.loadCreateTokenLedger,
      save: async (doc) => {
        if (fail) throw new Error('SlowDown');
        await w.backend.saveCreateTokenLedger('S', 'r', doc);
      },
    });
    await ledger.rotate('Fs', ['mine']);
    await expect(inStack({ ledger }, () => send('i'))).rejects.toThrow('was not sent');
    fail = false;
    expect(await ledger.letGo(['Fs'])).toBe(true);
    await expect(inStack({ ledger }, () => send('i'))).resolves.toBeDefined();
  });

  it('a kept resource takes its own entry only', async () => {
    const entry = { base: 'a', token: 'a', firstSentAt: 1, resourceType: EFS };
    const killed = { ...entry, base: 'k', token: 'k' };
    const sent = { Fs: { ...killed, earlier: [{ ...entry, createdId: 'fs-1' }] } };
    const known = world({ live: [], resources: {}, sent: structuredClone(sent) });
    await known.ledger.rotate('Fs', ['fs-1']);
    expect(known.sent()['Fs']).toEqual(killed);
    // Nothing says which entry made the kept one, so each that may have goes.
    const unknown = world({ live: [], resources: {}, sent: structuredClone(sent) });
    await unknown.ledger.rotate('Fs', ['fs-9']);
    expect(unknown.sent()['Fs']!.token).toBe('a');
  });

  it('a let-go that could not be written is retried without asking AWS', async () => {
    const w = worldOf(EFS, 'killed create', 'the type', false);
    let fail = true;
    const ledger = new CreateTokenLedger({
      load: w.backend.loadCreateTokenLedger,
      save: async (doc) => {
        if (fail) throw new Error('SlowDown');
        await w.backend.saveCreateTokenLedger('S', 'r', doc);
      },
    });
    await ledger.rotate('Fs', ['mine']);
    expect(w.sent()['Fs']).toBeDefined();
    fail = false;
    const query = { tracked: new TrackedCopies(), providerFor: w.providerFor };
    expect(await letGoTakenBackCreates(ledger, [{ logicalId: 'Fs', record: {} }], 0, query)).toBe(1);
    expect(w.sent()).toEqual({});
    expect(w.lookups).not.toHaveBeenCalled();
  });
});

describe('a deploy that keeps an entry (#9145)', () => {
  it.each([
    [EFS, 'the type', 'mine, which its create made, still exists'],
    [FSX, 'nothing', 'mine was created about when its create was sent or later'],
  ] as const)('names the %s left, and the remedy, once', async (type, knows, text) => {
    warn.mockClear();
    await run('deploy', worldOf(type, 'killed create', knows, false), type);
    expect(warn).toHaveBeenCalledOnce();
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain(`${type} ${text}`);
    expect(line).toContain('Delete it in AWS');
  });

  it('does not let its age vouch for a resource the record may have named', async () => {
    const w = worldOf(EFS, 'recorded', 'the type', true);
    expect(await run('deploy', w, EFS)).toBe(false);
    expect(w.sent()['Fs']!.holderUnknown).toBe(true);
    // The next create under this token takes nothing made before it.
    w.sent()['Fs']!.base = (await inStack(world({ live: [], resources: {}, sent: {} }), () => send('i'))).base;
    const next = again(w);
    expect((await inStack(next, () => send('i'))).earlierFirstSentAt).toBeUndefined();
    const entry = next.sent()['Fs']!;
    expect(entry.firstSentAt).toBe(SENT_AT);
    const resumed = again(next);
    expect((await inStack(resumed, () => send('i'))).earlierFirstSentAt).toBe(entry.resentAt);
  });
});

it('a refused lookup marks no entry whose logical id no record names (#9145)', async () => {
  const w = worldOf(EFS, 'killed create', 'the type', true);
  expect(await run('deploy', w, EFS)).toBe(false);
  expect(w.sent()['Fs']!.holderUnknown).toBeUndefined();
});

describe('what a deploy pays for the settle (#9145)', () => {
  it('asks AWS nothing for an entry this run sent, writes nothing for its id, and forgets it', async () => {
    const w = world({ live: [], resources: {}, sent: {} });
    await inStack(w, async () => {
      const { value } = await send('plain');
      noteTokenCreated(value, EFS, 'fs-1');
      w.resources['Fs'] = { physicalId: 'fs-1', resourceType: EFS } as ResourceState;
      await forgetSettledCreates(w, w.providerFor);
      await w.ledger.saveOutcomes();
    });
    expect(w.lookups).not.toHaveBeenCalled();
    expect(w.saves).toHaveBeenCalledTimes(2);
    expect(w.sent()).toEqual({});
  });

  it('asks AWS and writes nothing with an empty ledger', async () => {
    const w = world({ live: [], resources: {}, sent: {} });
    await inStack(w, () => forgetSettledCreates(w, w.providerFor));
    expect(w.lookups).not.toHaveBeenCalled();
    expect(w.saves).not.toHaveBeenCalled();
  });
});

describe('the ledger file (#9145)', () => {
  it('round-trips each new field, and drops a malformed one', () => {
    const plain = { base: 'b', token: 't', firstSentAt: 1 };
    const full = { ...plain, resourceType: FSX, createdId: 'fs', holderUnknown: true, resentAt: 2, superseded: true };
    const body = JSON.stringify({
      ledgerVersion: 1,
      nonce: 'n',
      sent: {
        A: { ...full, earlier: [full, { base: 1 }] },
        B: plain,
        C: { ...plain, resourceType: 7, createdId: 7, holderUnknown: 'x', resentAt: 'x', superseded: 'x', earlier: 7 },
      },
    });
    expect(parseCreateTokenLedger(body)!.sent).toEqual({
      A: { ...full, earlier: [full] },
      B: plain,
      C: plain,
    });
  });
});

describe('a killed replacement that a later create superseded (#9145)', () => {
  const killedThenReplaced = async (): Promise<{ w: World; killed: string }> => {
    const old = { physicalId: 'fs-a', resourceType: FSX } as ResourceState;
    let w = world({ live: [], resources: { Fs: old }, sent: {} });
    const killed = (await inStack(w, () => send('b', FSX))).value;
    w.live.push({ id: 'fs-b', type: FSX, token: killed, createdAt: Date.now() + 1 });
    w = again(w);
    await inStack(w, async () => {
      const { value } = await send('c', FSX);
      w.live.push({ id: 'fs-c', type: FSX, token: value, createdAt: Date.now() + 2 });
      noteTokenCreated(value, FSX, 'fs-c');
      w.resources['Fs'] = { physicalId: 'fs-c', resourceType: FSX } as ResourceState;
      await forgetSettledCreates(w, w.providerFor);
    });
    expect(w.sent()['Fs']!.token).toBe(killed);
    return { w: again(w), killed };
  };

  it('is not settled by the file system the later create made: no-change deploys, then a destroy', async () => {
    let { w, killed } = await killedThenReplaced();
    for (let i = 0; i < 2; i++) {
      await inStack(w, () => forgetSettledCreates(w, w.providerFor));
      expect(w.sent()['Fs']?.token).toBe(killed);
      w = again(w);
    }
    expect(await run('state destroy', w, FSX)).toBe(false);
    expect(w.live.map((c) => c.id)).toEqual(['fs-b']);
  });

  it('nor once its own token is sent again', async () => {
    const { w, killed } = await killedThenReplaced();
    expect((await inStack(w, () => send('b', FSX))).value).toBe(killed);
    const next = again(w);
    await inStack(next, () => forgetSettledCreates(next, next.providerFor));
    expect(next.sent()['Fs']?.token).toBe(killed);
  });

  it('nor once it is written again for that send', async () => {
    const { w } = await killedThenReplaced();
    w.sent()['Fs']!.holderUnknown = true;
    await inStack(w, () => send('b', FSX));
    expect(w.sent()['Fs']).toMatchObject({ superseded: true, resentAt: expect.any(Number) });
  });

  it('nor when a create by name came after it', async () => {
    let w = world({ live: [], resources: {}, sent: {} });
    const { value } = await inStack(w, () => send('b', FSX));
    w.live.push({ id: 'fs-b', type: FSX, token: value, createdAt: Date.now() + 1 });
    const base = `${ADOPTING_CREATE_BASE}AWS::S3::Bucket`;
    await w.ledger.recordSent([{ logicalId: 'Fs', base, token: 'name' }], 5);
    await w.ledger.settleAdoptingCreates(['Fs'], new Map());
    w.live.push({ id: 'fs-c', type: FSX, token: 'c', createdAt: Date.now() + 2 });
    w.resources['Fs'] = { physicalId: 'fs-c', resourceType: FSX } as ResourceState;
    w = again(w);
    await inStack(w, () => forgetSettledCreates(w, w.providerFor));
    expect(w.sent()['Fs']?.token).toBe(value);
  });
});

describe('a record that takes on a file system no create made (#9145)', () => {
  /** A create of `Fs` was killed; then the record names `fs-new`, made after that create was sent. */
  const killed = () => {
    const w = worldOf(FSX, 'killed create', 'the type', false);
    w.live.push({ id: 'fs-new', type: FSX, token: 'x', createdAt: SENT_AT + 5 });
    return w;
  };
  const fsNew = { physicalId: 'fs-new', resourceType: FSX } as ResourceState;
  const imported = (w: World, over: object = {}, resources = { Fs: fsNew }) =>
    recordImportOnRollbackJournal(
      { ...rollbackJournalFake({ markRollbackJournalImported: async () => [] }), ...w.backend, ...over } as never,
      'S',
      'us-east-1',
      ['Fs'],
      resources,
      null,
      logger() as never
    );

  it('an import: the killed create keeps its entry on a deploy and a destroy', async () => {
    const w = killed();
    await imported(w);
    w.resources['Fs'] = fsNew;
    expect(await run('deploy', w, FSX)).toBe(false);
    expect(await run('state destroy', w, FSX)).toBe(false);
    expect(w.live.map((c) => c.id)).toEqual(['mine']);
  });

  it('an import of the file system the killed create made settles its entry', async () => {
    const w = worldOf(FSX, 'recorded', 'the type', false);
    await imported(w, {}, { Fs: w.resources['Fs']! });
    expect(await run('deploy', w, FSX)).toBe(true);
  });

  it('an import whose ledger cannot be written is refused; one of another type reads no ledger', async () => {
    const fails = async (): Promise<never> => Promise.reject(new Error('SlowDown'));
    await expect(imported(killed(), { saveCreateTokenLedger: fails })).rejects.toThrow('its state was not written');
    const bucket = { physicalId: 'b', resourceType: 'AWS::S3::Bucket' } as ResourceState;
    await imported(killed(), { loadCreateTokenLedger: fails }, { Fs: bucket });
  });

  it('a refactor: a rename onto the killed logical id', async () => {
    const w = killed();
    const state = { version: 8, stackName: 'S', region: 'us-east-1', outputs: {}, lastModified: 1 };
    const saveState = vi.fn(async () => 'e1');
    await applyStackRefactor({
      plan: {
        stackName: 'S',
        region: 'us-east-1',
        etag: 'e0',
        renames: [{ from: 'Old', to: 'Fs', resourceType: FSX }],
        template: { Resources: { Fs: { Type: FSX, Properties: {} } } },
      } as never,
      stateBackend: {
        ...rollbackJournalFake({ loadRollbackJournal: async () => null }),
        ...w.backend,
        getState: async () => ({
          state: { ...state, resources: { Old: { ...fsNew, properties: {}, attributes: {}, dependencies: [] } } },
          etag: 'e0',
        }),
        rotateCreateTokenNonce: async () => undefined,
        saveState,
      } as never,
      lockManager: { acquireLock: async () => true, releaseLock: async () => undefined },
      recovery: {} as never,
      contentionMessage: async () => '',
    });
    expect(saveState).toHaveBeenCalled();
    expect(w.sent()['Fs']!.superseded).toBe(true);
    w.resources['Fs'] = fsNew;
    expect(await run('deploy', w, FSX)).toBe(false);
  });
});

describe('a name intent and a token create under one logical id (#9145, #9139)', () => {
  const NAME = 'S-Fs-abc';
  const intentOf = (kind: 'create-by-name:' | 'adopt-by-name:'): SentCreateToken => ({
    base: `${kind}AWS::Kinesis::Stream`,
    token: NAME,
    firstSentAt: SENT_AT,
  });
  const byName = intentOf('create-by-name:');
  const sentOf = (w: World): SentCreateToken[] => sentCreatesOf(w.sent()['Fs']);
  const put = (w: World, order: 'over' | 'beneath'): World => {
    const token = w.sent()['Fs']!;
    setSentCreates(w.sent(), 'Fs', order === 'over' ? [byName, token] : [token, byName]);
    return again(w);
  };
  const cases = TYPES.flatMap((type) =>
    (['the type', 'nothing'] as const).flatMap((knows) =>
      (['gone', 'killed create', 'recorded', 'killed replacement'] as const).flatMap((life) =>
        [false, true].flatMap((refused) =>
          (['over', 'beneath'] as const).flatMap((order) =>
            (['deploy', 'rollback', 'destroy', 'destroy, dropped', 'state destroy'] as const).map((route) => ({
              type, knows, life, refused, order, route,
            }))
          )
        )
      )
    )
  );

  it.each(cases)(
    '$type, knows $knows, $life, refused=$refused, intent $order it: $route',
    async ({ type, knows, life, refused, order, route }) => {
      const alone = worldOf(type, life, knows, refused);
      const settled = await run(route, alone, type);
      const base = worldOf(type, life, knows, refused);
      const mixed = put(base, order);
      const w = world({ live: base.live, resources: base.resources, sent: mixed.sent(), refused });
      warn.mockClear();
      if (route === 'deploy') {
        const told: string[] = [];
        await withCreateTokenLedger(w.ledger, () =>
          settleUnrecordedCreatesByName(
            (id) => w.resources[id] !== undefined,
            ({ name }) => told.push(name)
          )
        );
        expect(told).toEqual(w.resources['Fs'] === undefined ? [NAME] : []);
      }
      const log = logger();
      const letGo = await run(route, w, type, undefined, log);
      expect(w.live).toEqual(alone.live);
      if (route.includes('destroy')) {
        // The record goes, or stays, by the token create alone; the intent is told of once.
        expect(letGo).toBe(settled);
        expect(log.warn.mock.calls.filter(([line]) => String(line).includes(NAME))).toHaveLength(
          life === 'gone' || life === 'killed create' ? 1 : 0
        );
        return;
      }
      expect(sentOf(w).map((e) => e.token)).toEqual(settled ? [] : ['tok']);
    }
  );

  it('neither send drops the other entry, and a third keeps both', async () => {
    const w = world({ live: [], resources: {}, sent: { Fs: byName } });
    const first = await inStack(w, () => send('a'));
    expect(sentOf(w).map((e) => e.token)).toEqual([first.value, NAME]);
    const second = await inStack(w, () => send('b'));
    expect(sentOf(w).map((e) => e.token)).toEqual([second.value, first.value, NAME]);
    expect(sentOf(w).map((e) => e.superseded)).toEqual([undefined, true, undefined]);
    // The first create again: the killed one it finds is its own.
    expect((await inStack(again(w), () => send('a'))).value).toBe(first.value);
  });

  it('a create sent over a name-adopting intent takes away its license', async () => {
    const w = world({ live: [], resources: {}, sent: { Fs: intentOf('adopt-by-name:') } });
    const { value } = await inStack(w, () => send('a'));
    expect(sentOf(w).map((e) => e.token)).toEqual([value]);
  });

  it('settling a create by name leaves an adoptable one of the same name', async () => {
    const queue = { base: 'adopt-by-name:AWS::SQS::Queue', token: NAME, firstSentAt: SENT_AT };
    const w = world({ live: [], resources: {}, sent: { Fs: { ...queue, earlier: [byName] } } });
    await withCreateTokenLedger(w.ledger, () => settleUnrecordedCreatesByName(() => false, () => undefined));
    expect(sentOf(w)).toEqual([queue]);
  });

  it('a settled name intent uncovers the token create, and a create by name beneath it', async () => {
    const w = put(worldOf(EFS, 'killed create', 'the type', false), 'beneath');
    await w.ledger.recordSent([{ logicalId: 'Fs', ...intentOf('adopt-by-name:') }], 5);
    expect(sentOf(w).map((e) => e.token)).toEqual([NAME, 'tok', NAME]);
    await w.ledger.settleAdoptingCreates(['Fs'], new Map());
    expect(sentOf(w).map((e) => [e.token, e.superseded])).toEqual([['tok', true], [NAME, undefined]]);
  });

  it.each(['over', 'beneath'] as const)('a refused create leaves the intent %s it', async (order) => {
    const w = put(world({ live: [], resources: {}, sent: { Fs: { base: 'x', token: 'tok', firstSentAt: 1, resourceType: EFS } } }), order);
    const { value } = await inStack(w, async () => {
      const token = await send('a');
      noteTokenRefused(token.value);
      return token;
    });
    await w.ledger.saveOutcomes();
    const left = sentOf(w).map((e) => e.token);
    expect(left).not.toContain(value);
    expect([...left].sort()).toEqual([NAME, 'tok'].sort());
  });

  it.each(['over', 'beneath'] as const)('what a create returned is written with the intent %s it', async (order) => {
    const w = put(worldOf(EFS, 'killed create', 'the type', false), order);
    w.ledger.noteCreated('tok', EFS, 'mine');
    await w.ledger.saveOutcomes();
    expect(sentOf(w).find((e) => e.token === 'tok')!.createdId).toBe('mine');
    expect(sentOf(w).find((e) => e.token === NAME)).toEqual(expect.not.objectContaining({ createdId: 'mine' }));
  });
});

describe('an entry an older cdkd wrote, whose type something else names (#9145)', () => {
  const entry = { base: 'b', token: 'tok', firstSentAt: SENT_AT };
  const row = (type: string, deletionPolicy?: string) =>
    ({ physicalId: 'mine', resourceType: type, deletionPolicy }) as ResourceState;
  const untyped = (type: string, over: Partial<Parameters<typeof world>[0]> = {}): World =>
    world({ live: [], resources: { Fs: row(type) }, sent: { Fs: entry }, ...over });
  const others = (type: string): string[] => TYPES.filter((t) => t !== type);
  const stranger = { ...copyOf('stranger', FSX), type: FSX };

  it.each(TYPES.flatMap((type) => (['deploy', 'rollback', 'destroy', 'destroy, dropped', 'state destroy'] as const).map((route) => ({ type, route }))))(
    '$type, $route: a refusal for another type does not hold it',
    async ({ type, route }) => {
      const w = untyped(type, { refused: others(type) });
      expect(await run(route, w, type)).toBe(true);
    }
  );

  it.each([EFS, OAI].flatMap((type) => (['deploy', 'rollback', 'destroy', 'destroy, dropped', 'state destroy'] as const).map((route) => ({ type, route }))))(
    '$type, $route: nor does another person\'s FSx file system',
    async ({ type, route }) => {
      expect(await run(route, untyped(type, { live: [stranger] }), type)).toBe(true);
    }
  );

  it.each(['deploy', 'rollback', 'destroy', 'state destroy'] as const)(
    '%s: a refusal for the named type holds it',
    async (route) => {
      expect(await run(route, untyped(EFS, { refused: [EFS] }), EFS)).toBe(false);
    }
  );

  it('the template alone, or a journal op alone, names the type', async () => {
    const make = () => untyped(EFS, { resources: {}, refused: [FSX, OAI], live: [stranger] });
    expect(await run('destroy', make(), EFS)).toBe(true);
    const op = { logicalId: 'Fs', resourceType: EFS, physicalId: 'mine' };
    const named = namedAtStart(undefined, { segments: [{ ops: [op] }] });
    expect(await destroyWith(make(), named, undefined)).toBe(true);
  });

  it.each(
    TYPES.flatMap((type) => others(type).flatMap((other) => ROUTES.filter((r) => r !== 'rollback empties').map((route) => ({ type, other, route }))))
  )('$type, $route: nor does a refusal for $other alone', async ({ type, other, route }) => {
    expect(await run(route, untyped(type, { refused: [other] }), type)).toBe(true);
  });

  it('with no type named anywhere, every type counts', async () => {
    for (const over of [{ refused: [FSX] }, { live: [stranger] }]) {
      const w = untyped(EFS, { resources: {}, ...over });
      expect(await run('state destroy', w, EFS)).toBe(false);
    }
  });

  it('a type that takes no create token names nothing', async () => {
    const w = untyped('AWS::S3::Bucket', { live: [stranger] });
    expect(await run('state destroy', w, EFS)).toBe(false);
  });

  it.each(['Retain', 'RetainExceptOnCreate'])('%s lets it go before any lookup', async (policy) => {
    const declared = untyped(EFS, { resources: {}, refused: true });
    expect(await run('destroy', declared, EFS, policy)).toBe(true);
    const recorded = untyped(EFS, { resources: { Fs: row(EFS, policy) }, refused: true });
    expect(await run('state destroy', recorded, EFS)).toBe(true);
    for (const w of [declared, recorded]) expect(w.lookups).not.toHaveBeenCalled();
  });
});

describe('the warning of a deploy that leaves a resource (#9145)', () => {
  const lineOf = async (w: World): Promise<string> => {
    warn.mockClear();
    await run('deploy', w, EFS);
    return String(warn.mock.calls[0]![0]);
  };

  it('says that a destroy may delete it, and the way to keep it that it names works', async () => {
    const make = () => worldOf(EFS, 'killed replacement', 'the type', false);
    const line = await lineOf(make());
    expect(line).toMatch(/'cdkd destroy' may delete it/);
    expect(line).toContain('DeletionPolicy: Retain');

    const deleted = make();
    await run('destroy', deleted, EFS);
    expect(deleted.live).toEqual([]);

    const row = { ...make().resources['Fs']!, deletionPolicy: 'Retain' } as ResourceState;
    for (const route of ['destroy', 'state destroy'] as const) {
      const kept = make();
      kept.resources['Fs'] = row;
      expect(await run(route, kept, EFS, 'Retain')).toBe(true);
      expect(kept.live.map((c) => c.id)).toEqual(['mine']);
    }
  });

  it.each([
    ['no record names', EFS, 'killed create'],
    ['the record names with another type', OAI, 'killed replacement by another type'],
  ] as const)('says that a destroy may do either for a logical id %s', async (_name, type, life) => {
    expect(await lineOf(worldOf(type, life, 'the type', false))).toMatch(
      /'cdkd destroy' may delete it, or keep this stack's record/
    );
    // The app declares it under a condition that is false.
    const w = worldOf(type, life, 'the type', false);
    expect(await run('destroy', w, type)).toBe(true);
    expect(w.live).toEqual([]);
  });

  it('does not say so of one no destroy deletes', async () => {
    for (const [type, life, knows] of [
      [FSX, 'killed create', 'the type'],
      [FSX, 'killed replacement', 'the type'],
    ] as const) {
      expect(await lineOf(worldOf(type, life, knows, false))).not.toContain('may delete it');
    }
  });
});

describe('an id noted while the ledger is being written (#9145)', () => {
  it.each([
    [false, 'during'],
    [true, 'during'],
    [true, 'before'],
  ] as const)('reaches the next write (the first one fails: %s, noted %s it)', async (fails, when) => {
    const docs: CreateTokenLedgerDoc[] = [];
    let during: (() => void) | undefined;
    const ledger = new CreateTokenLedger({
      load: async () => structuredClone(docs.at(-1) ?? null),
      save: async (doc) => {
        const copy = structuredClone(doc);
        await Promise.resolve();
        during?.();
        if (during !== undefined && fails) {
          during = undefined;
          throw new Error('SlowDown');
        }
        during = undefined;
        docs.push(copy);
      },
    });
    await inStack({ ledger }, async () => {
      const { value } = await send('plain');
      const note = (): void => noteTokenCreated(value, EFS, 'fs-1');
      if (when === 'before') note();
      during = when === 'before' ? () => undefined : note;
      await reserveStackCreateToken({ logicalId: 'Other', immutableInputs: [], maxLength: 64, resourceType: EFS }).catch(() => undefined);
      await ledger.saveOutcomes();
    });
    expect(docs.at(-1)!.sent['Fs']!.createdId).toBe('fs-1');
  });
});
