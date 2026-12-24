/**
 * go-to-k/cdkd#9145, the class: whichever command ends the life of a resource that a create token
 * made, its ledger entry goes exactly when AWS holds nothing the token made outside the record.
 * Every route x type x entry age x template, against one in-memory AWS.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  forgetSettledCreates,
  letGoTakenBackCreates,
} from '../../../src/provisioning/create-token-holders.js';
import {
  CreateTokenLedger,
  LEDGER_TOKEN_RESOURCE_TYPES,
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
} from '../../../src/state/create-token-ledger.js';
import type { ResourceState } from '../../../src/types/state.js';

const FSX = 'AWS::FSx::FileSystem';
const TYPES = [...LEDGER_TOKEN_RESOURCE_TYPES];
const SENT_AT = 1_000;

interface Live {
  id: string;
  type: string;
  token: string;
  createdAt: number;
}

/** What AWS holds, by the time the command under test runs. */
type Life = 'gone' | 'killed-create' | 'killed-replacement' | 'recorded' | 'lookup-refused' | 'stranger';
const LIVES: Life[] = [
  'gone',
  'killed-create',
  'killed-replacement',
  'recorded',
  'lookup-refused',
  'stranger',
];
type Route = 'deploy' | 'rollback' | 'rollback-empties' | 'destroy' | 'destroy-dropped' | 'state-destroy';
const ROUTES: Route[] = [
  'deploy',
  'rollback',
  'rollback-empties',
  'destroy',
  'destroy-dropped',
  'state-destroy',
];

function world(type: string, life: Life, typed: boolean) {
  const live: Live[] = [];
  const mine = { id: 'mine', type, token: 'tok', createdAt: SENT_AT + 1 };
  if (life === 'killed-create' || life === 'killed-replacement' || life === 'recorded') {
    live.push(mine);
  }
  if (life === 'stranger') live.push({ id: 'other', type, token: 'x', createdAt: SENT_AT + 1 });
  const old = { id: 'old', type, token: 'tok-old', createdAt: 1 };
  if (life === 'killed-replacement') live.push(old);
  const recordedId = { 'killed-replacement': 'old', recorded: 'mine' }[life as string];
  const resources: Record<string, ResourceState> =
    recordedId === undefined
      ? {}
      : { Fs: { physicalId: recordedId, resourceType: type } as ResourceState };
  const refuse = (): void => {
    if (life === 'lookup-refused') throw new Error('AccessDenied');
  };
  const lookups = vi.fn();
  const providerFor = (asked: string) => {
    const common = {
      delete: async (_l: string, id: string) => {
        live.splice(live.findIndex((r) => r.id === id), 1);
      },
    };
    return (
      asked === FSX
        ? {
            ...common,
            findCreatedSince: async (t: string, at: number) => {
              lookups();
              refuse();
              return live.filter((r) => r.type === t && r.createdAt >= at).map((r) => r.id);
            },
          }
        : {
            ...common,
            findByCreateToken: async (t: string, token: string) => {
              lookups();
              refuse();
              return live.filter((r) => r.type === t && r.token === token).map((r) => r.id);
            },
          }
    ) as never;
  };
  let doc: CreateTokenLedgerDoc | null = {
    ledgerVersion: 1,
    nonce: 'n',
    sent: {
      Fs: { base: 'b', token: 'tok', firstSentAt: SENT_AT, ...(typed && { resourceType: type }) },
    },
  };
  const backend = {
    loadCreateTokenLedger: async () => structuredClone(doc),
    saveCreateTokenLedger: async (_s: string, _r: string, next: CreateTokenLedgerDoc) => {
      doc = structuredClone(next);
    },
  };
  const ledger = new CreateTokenLedger({
    load: backend.loadCreateTokenLedger,
    save: (next) => backend.saveCreateTokenLedger('S', 'r', next),
  });
  return { live, resources, providerFor, backend, ledger, lookups, entry: () => doc?.sent['Fs'] };
}

/** Whether the entry (or the whole ledger, with the record) is let go of. */
async function run(route: Route, w: ReturnType<typeof world>, type: string): Promise<boolean> {
  if (route === 'deploy') {
    await withCreateTokenLedger(w.ledger, () => forgetSettledCreates(w.resources, w.providerFor));
    return w.entry() === undefined;
  }
  if (route === 'rollback') {
    // The rollback deleted what the record named, and AWS confirmed it.
    for (const { physicalId } of Object.values(w.resources)) {
      w.live.splice(w.live.findIndex((r) => r.id === physicalId), 1);
    }
    const create = { logicalId: 'Fs', resourceType: type, record: {} as never };
    await letGoTakenBackCreates(w.ledger, [create], 0, {
      tracked: new Set(),
      providerFor: w.providerFor,
    });
    return w.entry() === undefined;
  }
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  if (route === 'rollback-empties') {
    for (const { physicalId } of Object.values(w.resources)) {
      w.live.splice(w.live.findIndex((r) => r.id === physicalId), 1);
    }
    return !(await ledgerHoldsRecord(w.backend, 'S', 'us-east-1', logger as never, w.providerFor));
  }
  const template =
    route === 'state-destroy'
      ? undefined
      : { Resources: route === 'destroy' ? { Fs: { Type: type } } : {} };
  const named = namedAtStart({ resources: w.resources }, { segments: [] });
  for (const { physicalId } of Object.values(w.resources)) {
    w.live.splice(w.live.findIndex((r) => r.id === physicalId), 1);
  }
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
    logger,
    result: { deletedCount: 0, skippedCount: 0 } as never,
  }));
}

const rows = TYPES.flatMap((type) =>
  [true, false].flatMap((typed) =>
    LIVES.flatMap((life) => ROUTES.map((route) => ({ type, typed, life, route })))
  )
);

describe('a create-token ledger entry goes exactly when AWS holds nothing its token made (#9145)', () => {
  it('covers every token type', () => {
    expect(TYPES).toHaveLength(3);
    expect(rows).toHaveLength(3 * 2 * 6 * 6);
  });

  it.each(rows)('$type typed=$typed $life: $route', async ({ type, typed, life, route }) => {
    const w = world(type, life, typed);
    const letGo = await run(route, w, type);
    const left = w.live.some((r) => r.id === 'mine' && w.resources['Fs']?.physicalId !== 'mine');

    // FSx names no token. A destroy whose record names the logical id warns and goes on.
    const fsxWarnsOnly =
      type === FSX && life === 'killed-replacement' && route.includes('destroy');
    if (left && !fsxWarnsOnly) expect(letGo).toBe(false);

    if (life === 'gone' || life === 'recorded') expect(letGo).toBe(true);
    if (life === 'lookup-refused') expect(letGo).toBe(false);
    if (life === 'stranger') expect(letGo).toBe(type !== FSX);
    // Only a destroy that knows the policy deletes what the token made.
    if (life === 'killed-create' && type !== FSX) expect(left).toBe(route !== 'destroy');
  });
});

describe('what a deploy pays for the settle (#9145)', () => {
  const FS = { logicalId: 'New', immutableInputs: [], maxLength: 64, resourceType: TYPES[0]! };

  it('asks AWS nothing for an entry this run sent, and forgets it', async () => {
    const w = world(TYPES[0]!, 'gone', true);
    await withStackScope({ stackName: 'S' } as never, () =>
      withCreateTokenLedger(w.ledger, async () => {
        await reserveStackCreateToken(FS);
        const row = { physicalId: 'fs-new', resourceType: TYPES[0]! } as ResourceState;
        await forgetSettledCreates({ New: row }, w.providerFor);
      })
    );
    // The one lookup is the earlier run's entry.
    expect(w.lookups).toHaveBeenCalledTimes(1);
    expect((await w.backend.loadCreateTokenLedger())!.sent).toEqual({});
  });

  it('asks AWS nothing with an empty ledger', async () => {
    const w = world(TYPES[0]!, 'gone', true);
    const ledger = new CreateTokenLedger({ load: async () => null, save: async () => undefined });
    await withCreateTokenLedger(ledger, () => forgetSettledCreates(w.resources, w.providerFor));
    expect(w.lookups).not.toHaveBeenCalled();
  });
});

describe('the recorded type (#9145)', () => {
  it('survives a round trip, and an entry without one still parses', () => {
    const entry = { base: 'b', token: 't', firstSentAt: 1 };
    const body = JSON.stringify({
      ledgerVersion: 1,
      nonce: 'n',
      sent: { A: { ...entry, resourceType: FSX }, B: entry, C: { ...entry, resourceType: 7 } },
    });
    expect(parseCreateTokenLedger(body)!.sent).toEqual({
      A: { ...entry, resourceType: FSX },
      B: entry,
      C: entry,
    });
  });
});
