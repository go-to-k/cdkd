import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/deployment/retained-readoption.js', () => ({
  recordRetainedForReadoption: vi.fn(async () => undefined),
}));
vi.mock('../../../src/cli/commands/registry-release.js', () => ({
  releaseRegistryMarkerQuietly: vi.fn(async () => undefined),
}));

import {
  ledgerHoldsRecord,
  letGoTakenBackCreates,
  removeFullyRolledBackRecord,
} from '../../../src/cli/commands/rollback/ledger-hold.js';
import type { ConsoleLogger } from '../../../src/utils/logger.js';
import { recordRetainedForReadoption } from '../../../src/deployment/retained-readoption.js';
import { releaseRegistryMarkerQuietly } from '../../../src/cli/commands/registry-release.js';

/**
 * go-to-k/cdkd#7704: a first deploy's emptied record (and with it the
 * create-token ledger) stays while the ledger names a create no rollback
 * undid, or cannot be read; and the replay lets go only of creates whose
 * record it took back.
 */
function logger(): ConsoleLogger & { warns: string[] } {
  const warns: string[] = [];
  return {
    warns,
    warn: vi.fn((m: string) => warns.push(m)),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  } as unknown as ConsoleLogger & { warns: string[] };
}

const sent = (ids: string[]) => ({
  ledgerVersion: 1,
  nonce: 'n',
  sent: Object.fromEntries(ids.map((id) => [id, { base: id, token: id, firstSentAt: 1 }])),
});

describe('ledgerHoldsRecord (go-to-k/cdkd#7704)', () => {
  it('lets the record go with no ledger or an empty one, silently', async () => {
    for (const doc of [null, sent([])]) {
      const log = logger();
      const held = await ledgerHoldsRecord(
        { loadCreateTokenLedger: vi.fn(async () => doc) },
        'S',
        'us-east-1',
        log
      );
      expect(held).toBe(false);
      expect(log.warns).toEqual([]);
    }
  });

  it('keeps it while the ledger names a create, naming it and cdkd deploy before cdkd destroy', async () => {
    const log = logger();
    const held = await ledgerHoldsRecord(
      { loadCreateTokenLedger: vi.fn(async () => sent(['Files'])) },
      'S',
      'us-east-1',
      log
    );
    expect(held).toBe(true);
    expect(log.warns).toHaveLength(1);
    expect(log.warns[0]).toContain('names Files, whose create no rollback undid');
    expect(log.warns[0]!.indexOf('cdkd deploy')).toBeLessThan(log.warns[0]!.indexOf('cdkd destroy'));
  });

  it('keeps it when the ledger cannot be read, saying so', async () => {
    const log = logger();
    const held = await ledgerHoldsRecord(
      {
        loadCreateTokenLedger: vi.fn(async () => {
          throw new Error('AccessDenied');
        }),
      },
      'S',
      'us-east-1',
      log
    );
    expect(held).toBe(true);
    expect(log.warns[0]).toContain('could not be read');
  });
});

describe('removeFullyRolledBackRecord (go-to-k/cdkd#7704)', () => {
  const backend = (ids: string[]) => ({
    loadCreateTokenLedger: vi.fn(async () => sent(ids)),
    deleteState: vi.fn(async () => undefined),
  });

  it('deletes the record only when emptied and nothing holds it', async () => {
    const free = backend([]);
    await removeFullyRolledBackRecord(free as never, 'S', 'us-east-1', logger(), true);
    expect(free.deleteState).toHaveBeenCalledWith('S', 'us-east-1');

    const notEmptied = backend([]);
    await removeFullyRolledBackRecord(notEmptied as never, 'S', 'us-east-1', logger(), false);
    expect(notEmptied.deleteState).not.toHaveBeenCalled();
    expect(notEmptied.loadCreateTokenLedger).not.toHaveBeenCalled();

    vi.mocked(recordRetainedForReadoption).mockClear();
    vi.mocked(releaseRegistryMarkerQuietly).mockClear();
    const held = backend(['Files']);
    await removeFullyRolledBackRecord(held as never, 'S', 'us-east-1', logger(), true);
    expect(held.deleteState).not.toHaveBeenCalled();
    expect(recordRetainedForReadoption).not.toHaveBeenCalled();
    expect(releaseRegistryMarkerQuietly).not.toHaveBeenCalled();
  });
});

describe('letGoTakenBackCreates (go-to-k/cdkd#7704)', () => {
  const record = { nameGeneration: undefined } as never;

  it('lets go only of creates whose record was taken back, and resumes after them', async () => {
    const letGo = vi.fn(async () => true);
    const creates = [
      { logicalId: 'A', record },
      { logicalId: 'Gone', record: undefined },
      { logicalId: 'C', record },
    ];
    expect(await letGoTakenBackCreates({ letGo }, creates, 0)).toBe(3);
    expect(letGo).toHaveBeenCalledWith(['A', 'C']);
    expect(await letGoTakenBackCreates({ letGo }, creates, 3)).toBe(3);
    expect(letGo).toHaveBeenCalledOnce();
  });

  it('keeps its place when the ledger write fails, so the next save retries', async () => {
    const letGo = vi.fn(async () => false);
    expect(await letGoTakenBackCreates({ letGo }, [{ logicalId: 'A', record }], 0)).toBe(0);
  });
});
