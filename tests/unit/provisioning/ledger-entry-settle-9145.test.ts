/**
 * go-to-k/cdkd#9145, the class: whichever command ends the life of a resource that a create token
 * made, its ledger entry goes exactly when AWS holds nothing the token made outside the record.
 * What the entry knows x what AWS and the record hold x type x route, against one in-memory AWS.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  forgetSettledCreates,
  letGoTakenBackCreates,
  TrackedCopies,
} from '../../../src/provisioning/create-token-holders.js';
import {
  ADOPTING_CREATE_BASE,
  CreateTokenLedger,
  LEDGER_TOKEN_RESOURCE_TYPES,
  noteTokenCreated,
  reserveStackCreateToken,
  withCreateTokenLedger,
} from '../../../src/provisioning/providers/create-token-ledger.js';
import { ledgerHoldsRecord } from '../../../src/cli/commands/rollback/ledger-hold.js';
import {
  ledgerOnlyCreatesKeepRecord,
  namedAtStart,
} from '../../../src/cli/commands/destroy-runner/ledger-only-creates.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import {
  parseCreateTokenLedger,
  type CreateTokenLedgerDoc,
  type SentCreateToken,
} from '../../../src/state/create-token-ledger.js';
import type { ResourceState } from '../../../src/types/state.js';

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
  refused?: boolean;
}) {
  const { live, resources } = opts;
  const lookups = vi.fn();
  const ask = <T>(answer: () => T): T => {
    lookups();
    if (opts.refused === true) throw new Error('AccessDenied');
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
              ask(() =>
                live
                  .filter((r) => r.type === t && r.createdAt >= at)
                  .map((r) => ({ id: r.id, afterSend: true }))
              ),
            createdResourceExists: async (t: string, id: string) =>
              ask(() => live.some((r) => r.type === t && r.id === id)),
          }
        : {
            findByCreateToken: async (t: string, token: string) =>
              ask(() => live.filter((r) => r.type === t && r.token === token).map((r) => r.id)),
          }),
    }) as never;
  let doc: CreateTokenLedgerDoc | null = { ledgerVersion: 1, nonce: 'n', sent: opts.sent };
  const saves = vi.fn();
  const backend = {
    loadCreateTokenLedger: async () => structuredClone(doc),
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
async function run(route: Route, w: World, declared: string): Promise<boolean> {
  if (route === 'deploy') {
    await withCreateTokenLedger(w.ledger, () => forgetSettledCreates(w, w.providerFor));
    return w.sent()['Fs'] === undefined;
  }
  const named = namedAtStart({ resources: w.resources }, { segments: [] });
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
    await letGoTakenBackCreates(w.ledger, [{ logicalId: 'Fs', record: {} }], 0, {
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
      : { Resources: route === 'destroy' ? { Fs: { Type: declared } } : {} };
  return !(await ledgerOnlyCreatesKeepRecord({
    ctx: {
      stateBackend: w.backend,
      ...(template !== undefined && { noEchoReresolver: { templateOf: () => template } as never }),
    },
    stackName: 'S',
    region: 'us-east-1',
    named,
    providerFor: w.providerFor,
    isInterrupted: () => false,
    recordedBefore: async () => new Set(),
    logger: logger(),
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
    const w = worldOf(type, life, knows, refused);
    const isMine = (r?: { resourceType: string; physicalId: string }): boolean =>
      r?.physicalId === 'mine' && r.resourceType === type;
    const mineRecorded = isMine(w.resources['Fs']);
    const destroys = route.includes('destroy');
    // The record still holds it after a deploy; a destroy counts what the record held at its start.
    const mineTracked = mineRecorded && (route === 'deploy' || destroys);
    const letGo = await run(route, w, type);
    const left = w.live.some((r) => r.id === 'mine' && r.type === type) && !mineTracked;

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
      // A successful deploy sees its own file system among the young ones, which accounts for the token.
      !(mineRecorded && route === 'deploy') &&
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
      if (saveIt) await w.ledger.saveCreatedIds();
      return value;
    });
    return { w, token };
  };

  it('is written by a run that fails, once, and by no other', async () => {
    const { w } = await createdBy(true);
    expect(w.sent()['Fs']!.createdId).toBe('fs-1');
    expect(w.saves).toHaveBeenCalledTimes(2);
    await w.ledger.saveCreatedIds();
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
    await w.ledger.saveCreatedIds();
    expect(w.sent()['Fs']!.createdId).toBeUndefined();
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

describe('what a deploy pays for the settle (#9145)', () => {
  it('asks AWS nothing for an entry this run sent, writes nothing for its id, and forgets it', async () => {
    const w = world({ live: [], resources: {}, sent: {} });
    await inStack(w, async () => {
      const { value } = await send('plain');
      noteTokenCreated(value, EFS, 'fs-1');
      w.resources['Fs'] = { physicalId: 'fs-1', resourceType: EFS } as ResourceState;
      await forgetSettledCreates(w, w.providerFor);
      await w.ledger.saveCreatedIds();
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
    const full = { ...plain, resourceType: FSX, createdId: 'fs', holderUnknown: true, resentAt: 2 };
    const body = JSON.stringify({
      ledgerVersion: 1,
      nonce: 'n',
      sent: {
        A: { ...full, earlier: [full, { base: 1 }] },
        B: plain,
        C: { ...plain, resourceType: 7, createdId: 7, holderUnknown: 'x', resentAt: 'x', earlier: 7 },
      },
    });
    expect(parseCreateTokenLedger(body)!.sent).toEqual({
      A: { ...full, earlier: [full] },
      B: plain,
      C: plain,
    });
  });
});
