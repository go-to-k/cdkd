import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/deployment/retained-readoption.js', () => ({
  recordRetainedForReadoption: vi.fn(async () => undefined),
}));
vi.mock('../../../src/cli/commands/registry-release.js', () => ({
  releaseRegistryMarkerQuietly: vi.fn(async () => undefined),
}));

import {
  ledgerHoldsRecord,
  removeFullyRolledBackRecord,
} from '../../../src/cli/commands/rollback/ledger-hold.js';
import { letGoTakenBackCreates, TrackedCopies } from '../../../src/provisioning/create-token-holders.js';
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

/** No provider can look a token up, so nothing is proven gone. */
const nothingFindable = () => ({}) as never;

const sent = (ids: string[]) => ({
  ledgerVersion: 1,
  nonce: 'n',
  sent: Object.fromEntries(ids.map((id) => [id, { base: id, token: id, firstSentAt: 1 }])),
});

const exportIndex = { removeStack: async () => ({ ok: true, heldIn: [] }) };

describe('ledgerHoldsRecord (go-to-k/cdkd#7704)', () => {
  it('lets the record go with no ledger or an empty one, silently', async () => {
    for (const doc of [null, sent([])]) {
      const log = logger();
      const held = await ledgerHoldsRecord(
        { loadCreateTokenLedger: vi.fn(async () => doc) },
        'S',
        'us-east-1',
        log,
        nothingFindable
      );
      expect(held).toBe(false);
      expect(log.warns).toEqual([]);
    }
  });

  it('names the import, not a take-back, when only create-by-name intents remain (go-to-k/cdkd#9139)', async () => {
    const log = logger();
    const doc = {
      ledgerVersion: 1,
      nonce: 'n',
      sent: { S: { base: 'create-by-name:AWS::Kinesis::Stream', token: 'S-abc', firstSentAt: 1 } },
    };
    const held = await ledgerHoldsRecord({ loadCreateTokenLedger: vi.fn(async () => doc) }, 'S', 'us-east-1', log, nothingFindable);
    expect(held).toBe(true);
    expect(log.warns[0]).toContain('refuses the name and prints the');
    expect(log.warns[0]).not.toContain('by its create token');
  });

  it('names the take-back when a token entry sits beside create-by-name intents (go-to-k/cdkd#9139)', async () => {
    const log = logger();
    const doc = {
      ledgerVersion: 1,
      nonce: 'n',
      sent: {
        S: { base: 'create-by-name:AWS::Kinesis::Stream', token: 'S-abc', firstSentAt: 1 },
        Files: { base: 'Files', token: 'Files', firstSentAt: 1 },
      },
    };
    expect(await ledgerHoldsRecord({ loadCreateTokenLedger: vi.fn(async () => doc) }, 'S', 'us-east-1', log, nothingFindable)).toBe(true);
    expect(log.warns[0]).toContain('by its create token');
  });

  it.each([
    ['gone', [], 'refuses the name and prints the'],
    ['live', ['fs-1'], 'by its create token'],
  ])('one logical id with a name intent over a token create that is %s (go-to-k/cdkd#9145)', async (_name, found, says) => {
    const log = logger();
    const earlier = [{ base: 'b', token: 't', firstSentAt: 1, resourceType: 'AWS::EFS::FileSystem' }];
    const doc = {
      ledgerVersion: 1,
      nonce: 'n',
      sent: { S: { base: 'create-by-name:AWS::Kinesis::Stream', token: 'S-abc', firstSentAt: 1, earlier } },
    };
    const providerFor = (() => ({ findByCreateToken: async () => found })) as never;
    expect(await ledgerHoldsRecord({ loadCreateTokenLedger: async () => doc }, 'S', 'us-east-1', log, providerFor)).toBe(true);
    expect(log.warns[0]).toContain(says);
  });

  it('a name intent over an FSx create that only may have made what is there promises no take-back (go-to-k/cdkd#9145)', async () => {
    const log = logger();
    const earlier = [{ base: 'b', token: 't', firstSentAt: 1, resourceType: 'AWS::FSx::FileSystem' }];
    const doc = {
      ledgerVersion: 1,
      nonce: 'n',
      sent: { S: { base: 'create-by-name:AWS::Kinesis::Stream', token: 'S-abc', firstSentAt: 1, earlier } },
    };
    const providerFor = (() => ({ findCreatedSince: async () => [{ id: 'fs-1', afterSend: true }] })) as never;
    expect(await ledgerHoldsRecord({ loadCreateTokenLedger: async () => doc }, 'S', 'us-east-1', log, providerFor)).toBe(true);
    expect(log.warns[0]).toContain('Delete it in AWS if this stack made it');
    expect(log.warns[0]).not.toContain('takes such a resource back');
  });

  it('keeps it while the ledger names a create, naming it and cdkd deploy before cdkd destroy', async () => {
    const log = logger();
    const held = await ledgerHoldsRecord(
      { loadCreateTokenLedger: vi.fn(async () => sent(['Files'])) },
      'S',
      'us-east-1',
      log,
      nothingFindable
    );
    expect(held).toBe(true);
    expect(log.warns).toHaveLength(1);
    expect(log.warns[0]).toContain('may have left a resource that no rollback deleted: Files (its lookup failed');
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
      log,
      nothingFindable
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
    await removeFullyRolledBackRecord(free as never, exportIndex, 'S', 'us-east-1', logger(), true, {}, nothingFindable);
    expect(free.deleteState).toHaveBeenCalledWith('S', 'us-east-1');

    const notEmptied = backend([]);
    await removeFullyRolledBackRecord(notEmptied as never, exportIndex, 'S', 'us-east-1', logger(), false, {}, nothingFindable);
    expect(notEmptied.deleteState).not.toHaveBeenCalled();
    expect(notEmptied.loadCreateTokenLedger).not.toHaveBeenCalled();

    vi.mocked(recordRetainedForReadoption).mockClear();
    vi.mocked(releaseRegistryMarkerQuietly).mockClear();
    const held = backend(['Files']);
    await removeFullyRolledBackRecord(held as never, exportIndex, 'S', 'us-east-1', logger(), true, {}, nothingFindable);
    expect(held.deleteState).not.toHaveBeenCalled();
    expect(recordRetainedForReadoption).not.toHaveBeenCalled();
    expect(releaseRegistryMarkerQuietly).not.toHaveBeenCalled();
  });
});

describe('removeFullyRolledBackRecord keeps the record that names an import (go-to-k/cdkd#8951)', () => {
  const reads = { imports: [{ exportName: 'E', sourceStack: 'P', sourceRegion: 'us-east-1' }] };
  const orphans = [{ logicalId: 'Q' }];
  const backend = (child: object | Error) => ({
    listNestedStackNames: vi.fn(async () => {
      if (child instanceof Error) throw child;
      return ['S~Child'];
    }),
    getState: vi.fn(async () => ({ state: { resources: {}, outputs: {}, ...child }, etag: 'n' })),
    loadRollbackJournal: vi.fn(async () => null),
    loadCreateTokenLedger: vi.fn(async () => sent([])),
    deleteState: vi.fn(async () => undefined),
  });

  it.each([
    ['a nested stack kept an orphan', { orphans }, 'S~Child'],
    ['the nested stacks cannot be read', new Error('AccessDenied'), 'could not be read'],
  ])('when %s', async (_name, child, why) => {
    const log = logger();
    const held = backend(child);
    await removeFullyRolledBackRecord(held as never, exportIndex, 'S', 'us-east-1', log, true, reads, nothingFindable);
    expect(held.deleteState).not.toHaveBeenCalled();
    expect(log.warns.join()).toContain(why);
  });

  it('when it names only an output read', async () => {
    const held = backend({ orphans });
    const outputReads = [{ outputName: 'O', sourceStack: 'P', sourceRegion: 'us-east-1' }];
    await removeFullyRolledBackRecord(held as never, exportIndex, 'S', 'us-east-1', logger(), true, { outputReads }, nothingFindable);
    expect(held.deleteState).not.toHaveBeenCalled();
  });

  it('when the nested stack never saved a record but sent a create', async () => {
    const world = {
      ...backend({}),
      getState: vi.fn(async () => null),
      loadCreateTokenLedger: vi.fn(async (name: string) => sent(name === 'S~Child' ? ['Fs'] : [])),
    };
    await removeFullyRolledBackRecord(world as never, exportIndex, 'S', 'us-east-1', logger(), true, reads, nothingFindable);
    expect(world.deleteState).not.toHaveBeenCalled();
  });

  it.each(['no-rollback-failure', 'interrupted'])(
    'only while a nested %s journal has something to revert',
    async (reason) => {
      const refused = { logicalId: 'Q', changeType: 'CREATE', resourceType: 'AWS::SQS::Queue' };
      const journalOf = (op: object) => ({
        ...backend({}),
        loadRollbackJournal: vi.fn(async () => ({
          segments: [{ reason, operations: [], failedOperations: [op] }],
        })),
      });
      const free = journalOf(refused);
      await removeFullyRolledBackRecord(free as never, exportIndex, 'S', 'us-east-1', logger(), true, reads, nothingFindable);
      expect(free.deleteState).toHaveBeenCalledOnce();

      const held = journalOf({ ...refused, physicalId: 'q' });
      await removeFullyRolledBackRecord(held as never, exportIndex, 'S', 'us-east-1', logger(), true, reads, nothingFindable);
      expect(held.deleteState).not.toHaveBeenCalled();
    }
  );

  it('but not when its nested stacks hold nothing, or it names no import', async () => {
    const empty = backend({});
    await removeFullyRolledBackRecord(empty as never, exportIndex, 'S', 'us-east-1', logger(), true, reads, nothingFindable);
    expect(empty.deleteState).toHaveBeenCalledOnce();

    const noReads = backend({ orphans });
    await removeFullyRolledBackRecord(noReads as never, exportIndex, 'S', 'us-east-1', logger(), true, {}, nothingFindable);
    expect(noReads.deleteState).toHaveBeenCalledOnce();
    expect(noReads.listNestedStackNames).not.toHaveBeenCalled();
  });
});

describe('letGoTakenBackCreates (go-to-k/cdkd#7704)', () => {
  const record = { nameGeneration: undefined } as never;
  const sentEntries = async () => ({});
  const retryLetGo = async () => true;
  const aws = { tracked: new TrackedCopies(), providerFor: nothingFindable };

  it('lets go only of creates whose record was taken back, and resumes after them', async () => {
    const letGo = vi.fn(async () => true);
    const creates = [
      { logicalId: 'A', record },
      { logicalId: 'Gone', record: undefined },
      { logicalId: 'C', record },
    ];
    expect(await letGoTakenBackCreates({ letGo, sentEntries, retryLetGo }, creates, 0, aws)).toBe(3);
    expect(letGo).toHaveBeenCalledWith(['A', 'C']);
    expect(await letGoTakenBackCreates({ letGo, sentEntries, retryLetGo }, creates, 3, aws)).toBe(3);
    expect(letGo).toHaveBeenCalledOnce();
  });

  it('keeps its place when the ledger write fails, so the next save retries', async () => {
    const letGo = vi.fn(async () => false);
    expect(await letGoTakenBackCreates({ letGo, sentEntries, retryLetGo }, [{ logicalId: 'A', record }], 0, aws)).toBe(0);
  });

  it('retries a let-go the user asked for before any lookup, and drops nothing when it fails again', async () => {
    const letGo = vi.fn(async () => true);
    const failing = { letGo, sentEntries: vi.fn(sentEntries), retryLetGo: async () => false };
    expect(await letGoTakenBackCreates(failing, [{ logicalId: 'A', record }], 0, aws)).toBe(0);
    expect(failing.sentEntries).not.toHaveBeenCalled();
    expect(letGo).not.toHaveBeenCalled();
  });

  it('keeps its place when the ledger cannot be read', async () => {
    const letGo = vi.fn(async () => true);
    const unreadable = {
      letGo,
      retryLetGo,
      sentEntries: async () => Promise.reject(new Error('SlowDown')),
    };
    expect(await letGoTakenBackCreates(unreadable, [{ logicalId: 'A', record }], 0, aws)).toBe(0);
    expect(letGo).not.toHaveBeenCalled();
  });
});
