import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ child: () => child, ...child }) };
});

import {
  CreateTokenLedger,
  type CreateTokenLedgerStore,
} from '../../../src/provisioning/providers/create-token-ledger.js';
import type { CreateTokenLedgerDoc } from '../../../src/state/create-token-ledger.js';

/**
 * go-to-k/cdkd#7704: a rollback lets the creates it took back go from the
 * create-token ledger through the replay's own ledger instance. A second writer
 * (the backend rotating the S3 object directly) would be undone by the
 * instance's cached copy the next time a Retain or a re-create persists it.
 */
function store(initial: CreateTokenLedgerDoc): CreateTokenLedgerStore & {
  body: () => CreateTokenLedgerDoc;
  failSave?: boolean;
} {
  let body = JSON.stringify(initial);
  const s: CreateTokenLedgerStore & { body: () => CreateTokenLedgerDoc; failSave?: boolean } = {
    load: async () => JSON.parse(body) as CreateTokenLedgerDoc,
    save: async (doc) => {
      if (s.failSave) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      body = JSON.stringify(doc);
    },
    body: () => JSON.parse(body) as CreateTokenLedgerDoc,
  };
  return s;
}

const entry = (id: string) => ({ base: `cdkd-${id}`, token: `cdkd-${id}-n0`, firstSentAt: 1 });

describe('CreateTokenLedger.letGo (go-to-k/cdkd#7704)', () => {
  const doc = (): CreateTokenLedgerDoc => ({
    ledgerVersion: 1,
    nonce: 'n0',
    sent: { A: entry('A'), B: entry('B'), C: entry('C') },
  });

  it('drops the entries, rotates the nonce, and a later Retain does not bring them back', async () => {
    const s = store(doc());
    const ledger = new CreateTokenLedger(s);
    expect(await ledger.letGo(['A'])).toBe(true);
    expect(Object.keys(s.body().sent).sort()).toEqual(['B', 'C']);
    expect(s.body().nonce).not.toBe('n0');
    // A Retain the same replay honours later persists the instance's copy.
    await ledger.rotate('B');
    expect(Object.keys(s.body().sent)).toEqual(['C']);
  });

  it('answers false and leaves the entries when the write fails', async () => {
    const s = store(doc());
    s.failSave = true;
    const ledger = new CreateTokenLedger(s);
    expect(await ledger.letGo(['A'])).toBe(false);
    expect(Object.keys(s.body().sent).sort()).toEqual(['A', 'B', 'C']);
  });
});
