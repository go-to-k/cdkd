/**
 * go-to-k/cdkd#7710: before `cdkd destroy` deletes a record (and with it the
 * create-token ledger), each create only the ledger names is found by its
 * token and deleted, or let go of when its `DeletionPolicy` keeps it; one that
 * cannot be settled keeps the record and the ledger.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  idsNamedAtStart,
  ledgerOnlyCreatesKeepRecord,
  type LedgerOnlyCreatesFrame,
} from '../../../src/cli/commands/destroy-runner/ledger-only-creates.js';
import type { CreateTokenLedgerDoc } from '../../../src/state/create-token-ledger.js';
import { ADOPTING_CREATE_BASE } from '../../../src/provisioning/providers/create-token-ledger.js';

const EFS = 'AWS::EFS::FileSystem';
const OAI = 'AWS::CloudFront::CloudFrontOriginAccessIdentity';
const FSX = 'AWS::FSx::FileSystem';

function ledger(ids: string[], extra: Record<string, { base: string; token: string }> = {}) {
  return {
    ledgerVersion: 1,
    nonce: 'n0',
    stateRecorded: true,
    sent: {
      ...Object.fromEntries(ids.map((id) => [id, { base: `b-${id}`, token: `tok-${id}`, firstSentAt: 1 }])),
      ...Object.fromEntries(Object.entries(extra).map(([id, e]) => [id, { ...e, firstSentAt: 1 }])),
    },
  } as CreateTokenLedgerDoc;
}

/** A provider whose AWS holds `held` (token -> physical ids). */
function provider(held: Record<string, string[]> = {}) {
  return {
    findByCreateToken: vi.fn(async (_type: string, token: string) => held[token] ?? []),
    delete: vi.fn(async () => undefined),
  };
}

function frame(opts: {
  doc: CreateTokenLedgerDoc | null | 'unreadable';
  resources?: Record<string, { Type: string; DeletionPolicy?: string }>;
  noTemplate?: boolean;
  /** The stack the context's template belongs to (default: the destroyed one). */
  templateStack?: string;
  named?: string[];
  providers?: Record<string, ReturnType<typeof provider>>;
}) {
  let stored = opts.doc;
  const stateBackend = {
    loadCreateTokenLedger: vi.fn(async () => {
      if (stored === 'unreadable') throw new Error('AccessDenied');
      return stored === null ? null : structuredClone(stored);
    }),
    saveCreateTokenLedger: vi.fn(async (_s: string, _r: string, doc: CreateTokenLedgerDoc) => {
      stored = structuredClone(doc);
    }),
  };
  const warns: string[] = [];
  const result = { deletedCount: 0, retainedCount: 0, skippedCount: 0 };
  const f: LedgerOnlyCreatesFrame = {
    ctx: {
      stateBackend,
      ...(opts.noTemplate !== true && {
        noEchoReresolver: {
          templateOf: (stack: string) =>
            stack === (opts.templateStack ?? 'MyStack') ? { Resources: opts.resources ?? {} } : undefined,
        } as never,
      }),
    },
    stackName: 'MyStack',
    region: 'us-east-1',
    named: new Set(opts.named ?? []),
    providerFor: (type) => (opts.providers?.[type] ?? provider()) as never,
    isInterrupted: () => false,
    logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn((m: string) => warns.push(m)) },
    result: result as never,
  };
  return { f, warns, result, stateBackend, stored: () => stored as CreateTokenLedgerDoc };
}

describe('ledgerOnlyCreatesKeepRecord (go-to-k/cdkd#7710)', () => {
  it('EFS found by its CreationToken: deleted through its provider, the record goes', async () => {
    const efs = provider({ 'tok-Fs': ['fs-1'] });
    const t = frame({ doc: ledger(['Fs']), resources: { Fs: { Type: EFS } }, providers: { [EFS]: efs } });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(efs.findByCreateToken).toHaveBeenCalledWith(EFS, 'tok-Fs');
    expect(efs.delete).toHaveBeenCalledWith('Fs', 'fs-1', EFS, undefined, {
      expectedRegion: 'us-east-1',
    });
    expect(t.result.deletedCount).toBe(1);
    expect(t.warns).toEqual([]);
  });

  it('EFS not found: nothing to delete, the record goes', async () => {
    const efs = provider();
    const t = frame({ doc: ledger(['Fs']), resources: { Fs: { Type: EFS } }, providers: { [EFS]: efs } });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(efs.delete).not.toHaveBeenCalled();
  });

  it('OAI found by its CallerReference: deleted; not found: nothing to delete', async () => {
    const oai = provider({ 'tok-Id': ['E1'] });
    const t = frame({
      doc: ledger(['Id', 'Gone']),
      resources: { Id: { Type: OAI }, Gone: { Type: OAI } },
      providers: { [OAI]: oai },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(oai.findByCreateToken).toHaveBeenCalledTimes(2);
    expect(oai.delete).toHaveBeenCalledTimes(1);
    expect(oai.delete).toHaveBeenCalledWith('Id', 'E1', OAI, undefined, expect.anything());
  });

  it('Retain and RetainExceptOnCreate: neither looked up nor deleted, let go of', async () => {
    const efs = provider({ 'tok-A': ['fs-a'], 'tok-B': ['fs-b'] });
    const t = frame({
      // FSx keeps the ledger, so the let-go is visible in what is stored.
      doc: ledger(['A', 'B', 'X']),
      resources: {
        A: { Type: EFS, DeletionPolicy: 'Retain' },
        B: { Type: EFS, DeletionPolicy: 'RetainExceptOnCreate' },
        X: { Type: FSX },
      },
      providers: { [EFS]: efs },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(efs.findByCreateToken).not.toHaveBeenCalled();
    expect(efs.delete).not.toHaveBeenCalled();
    expect(t.result.retainedCount).toBe(2);
    expect(Object.keys(t.stored().sent)).toEqual(['X']);
    expect(t.stored().nonce).not.toBe('n0');
  });

  it('FSx cannot be found by its token: the record and the ledger are kept', async () => {
    const t = frame({ doc: ledger(['Fsx']), resources: { Fsx: { Type: FSX } } });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(t.result.skippedCount).toBe(1);
    expect(t.warns[0]).toContain('Fsx (an FSx file system cannot be found');
    expect(t.stateBackend.saveCreateTokenLedger).not.toHaveBeenCalled();
  });

  it('no template (cdkd state destroy), or an id the template lacks: kept', async () => {
    const none = frame({ doc: ledger(['Fs']), noTemplate: true });
    expect(await ledgerOnlyCreatesKeepRecord(none.f)).toBe(true);
    expect(none.warns[0]).toContain('no synthesized template');
    const lacking = frame({ doc: ledger(['Fs']), resources: { Other: { Type: EFS } } });
    expect(await ledgerOnlyCreatesKeepRecord(lacking.f)).toBe(true);
    expect(lacking.warns[0]).toContain('does not declare it');
  });

  it("another stack's template is never read: a child record's retire under its parent keeps the record", async () => {
    const efs = provider();
    efs.findByCreateToken.mockResolvedValue(['fs-1']);
    const t = frame({
      doc: ledger(['Fs']),
      resources: { Fs: { Type: EFS } },
      templateStack: 'Parent',
      providers: { [EFS]: efs },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(efs.findByCreateToken).not.toHaveBeenCalled();
    expect(efs.delete).not.toHaveBeenCalled();
    expect(t.warns[0]).toContain('no synthesized template');
  });

  it('a DeletionPolicy cdkd does not know fails closed: kept, nothing deleted', async () => {
    for (const policy of ['retain', 'Destroy']) {
      const efs = provider();
      efs.findByCreateToken.mockResolvedValue(['fs-1']);
      const t = frame({
        doc: ledger(['Fs']),
        resources: { Fs: { Type: EFS, DeletionPolicy: policy } },
        providers: { [EFS]: efs },
      });
      expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
      expect(efs.delete).not.toHaveBeenCalled();
      expect(t.warns[0]).toContain('is not one cdkd knows');
    }
  });

  it('a lookup that throws is never read as not-found: kept, nothing deleted', async () => {
    const efs = provider();
    efs.findByCreateToken.mockRejectedValue(new Error('Throttling'));
    const t = frame({ doc: ledger(['Fs']), resources: { Fs: { Type: EFS } }, providers: { [EFS]: efs } });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(efs.delete).not.toHaveBeenCalled();
    expect(t.warns[0]).toContain('the lookup by its create token failed');
  });

  it('a delete that throws keeps the record', async () => {
    const efs = provider({ 'tok-Fs': ['fs-1'] });
    efs.delete.mockRejectedValue(new Error('FileSystemInUse'));
    const t = frame({ doc: ledger(['Fs']), resources: { Fs: { Type: EFS } }, providers: { [EFS]: efs } });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(t.warns[0]).toContain('the delete of fs-1 failed');
  });

  it('a ledger that cannot be read keeps the record', async () => {
    const t = frame({ doc: 'unreadable' });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(t.warns[0]).toContain('could not be read');
  });

  it('warns with the stack, the ids, and the deploy-then-destroy way out', async () => {
    const t = frame({ doc: ledger(['Fsx']), resources: { Fsx: { Type: FSX } } });
    await ledgerOnlyCreatesKeepRecord(t.f);
    expect(t.warns).toEqual([
      "Stack MyStack (us-east-1): state kept, with its create-token ledger: the create-token ledger names creates no state record names, and these could not be settled: Fsx (an FSx file system cannot be found by the client request token it was created with). Run 'cdkd deploy' next, with an app that declares them, which takes such a resource back by its create token; then 'cdkd destroy' again. Deleting the state now would drop the ledger, and with it the only record of that resource.",
    ]);
  });

  it('candidates exclude ids the record named, and name-adopting intents', async () => {
    const efs = provider({ 'tok-Named': ['fs-named'] });
    const t = frame({
      doc: ledger(['Named'], { Adopt: { base: `${ADOPTING_CREATE_BASE}AWS::S3::Bucket`, token: 'b' } }),
      resources: { Named: { Type: EFS } },
      named: ['Named'],
      providers: { [EFS]: efs },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(efs.findByCreateToken).not.toHaveBeenCalled();
    expect(t.stateBackend.saveCreateTokenLedger).not.toHaveBeenCalled();
  });

  it('no ledger: nothing to settle', async () => {
    const t = frame({ doc: null });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
  });
});

describe('idsNamedAtStart', () => {
  it('rows, orphan records, superseded rows and journaled orphans', () => {
    const named = idsNamedAtStart(
      {
        resources: { R: {} as never },
        orphans: [{ logicalId: 'O' }] as never,
        supersededResources: [{ logicalId: 'S' }] as never,
      },
      { segments: [{ ops: [{ logicalId: 'J' }] }] }
    );
    expect([...named].sort()).toEqual(['J', 'O', 'R', 'S']);
  });
});
