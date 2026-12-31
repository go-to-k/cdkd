/**
 * go-to-k/cdkd#7710: before `cdkd destroy` deletes a record (and with it the
 * create-token ledger), each create only the ledger names is found by its
 * token and deleted, or let go of when its `DeletionPolicy` keeps it; one that
 * cannot be settled keeps the record and the ledger.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  namedAtStart,
  ledgerOnlyCreatesKeepRecord,
  stackHistory,
  type LedgerOnlyCreatesFrame,
} from '../../../src/cli/commands/destroy-runner/ledger-only-creates.js';
import type { CreateTokenLedgerDoc } from '../../../src/state/create-token-ledger.js';
import {
  ADOPTING_CREATE_BASE,
  CREATE_BY_NAME_BASE,
} from '../../../src/provisioning/providers/create-token-ledger.js';
import { loadEverRecordedPhysicalIds } from '../../../src/deployment/kept-in-history.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';

const EFS = 'AWS::EFS::FileSystem';
const OAI = 'AWS::CloudFront::CloudFrontOriginAccessIdentity';
const FSX = 'AWS::FSx::FileSystem';

/** The type each entry records: what the helper's callers declare under that logical id. */
const TYPE_OF: Record<string, string> = { Fsx: FSX, X: FSX, Id: OAI, IdGone: OAI };

function ledger(ids: string[], extra: Record<string, { base: string; token: string }> = {}) {
  return {
    ledgerVersion: 1,
    nonce: 'n0',
    stateRecorded: true,
    sent: {
      ...Object.fromEntries(ids.map((id) => [
          id,
          { base: `b-${id}`, token: `tok-${id}`, firstSentAt: 1, resourceType: TYPE_OF[id] ?? EFS },
        ])),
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

/** FSx reports no token, only what is young enough: here, one file system that may be it. */
const fsxProvider = () => ({
  findCreatedSince: vi.fn(async () => [{ id: 'fs-young', afterSend: true }]),
  createdResourceExists: vi.fn(async () => true),
  delete: vi.fn(async () => undefined),
});

function frame(opts: {
  doc: CreateTokenLedgerDoc | null | 'unreadable';
  resources?: Record<string, { Type: string; DeletionPolicy?: unknown }>;
  noTemplate?: boolean;
  /** The stack the context's template belongs to (default: the destroyed one). */
  templateStack?: string;
  /** The record's rows at the start of the destroy. */
  named?: Record<string, { physicalId: string; resourceType: string; deletionPolicy?: string }>;
  providers?: Record<string, ReturnType<typeof provider>>;
  interrupted?: boolean;
  /** The ledger's write fails (a let-go that cannot persist). */
  saveFails?: boolean;
  /** The physical ids the stack's history names (default none), or unreadable. */
  history?: string[] | 'unreadable';
}) {
  let stored = opts.doc;
  const stateBackend = {
    loadCreateTokenLedger: vi.fn(async () => {
      if (stored === 'unreadable') throw new Error('AccessDenied');
      return stored === null ? null : structuredClone(stored);
    }),
    saveCreateTokenLedger: vi.fn(async (_s: string, _r: string, doc: CreateTokenLedgerDoc) => {
      if (opts.saveFails === true) throw new Error('SlowDown');
      stored = structuredClone(doc);
    }),
  };
  const warns: string[] = [];
  const result = { deletedCount: 0, skippedCount: 0 };
  const debug = vi.fn();
  const info = vi.fn();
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
    named: namedAtStart({ resources: (opts.named ?? {}) as never }, { segments: [] }),
    providerFor: (type) => (opts.providers?.[type] ?? (type === FSX ? fsxProvider() : provider())) as never,
    isInterrupted: () => opts.interrupted === true,
    recordedBefore: vi.fn(async () => {
      if (opts.history === 'unreadable') throw new Error('AccessDenied');
      return new Set(opts.history ?? []);
    }),
    logger: { info, debug, warn: vi.fn((m: string) => warns.push(m)) },
    result: result as never,
  };
  return { f, warns, result, stateBackend, debug, info, stored: () => stored as CreateTokenLedgerDoc };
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
      doc: ledger(['Id', 'IdGone']),
      resources: { Id: { Type: OAI }, IdGone: { Type: OAI } },
      providers: { [OAI]: oai },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(oai.findByCreateToken).toHaveBeenCalledTimes(2);
    expect(oai.delete).toHaveBeenCalledTimes(1);
    expect(oai.delete).toHaveBeenCalledWith('Id', 'E1', OAI, undefined, expect.anything());
  });

  it('Retain and RetainExceptOnCreate: neither looked up nor deleted nor counted, let go of', async () => {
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
    expect(t.result.deletedCount).toBe(0);
    expect(t.info.mock.calls.map((c) => String(c[0])).join('\n')).toContain('let go');
    expect(Object.keys(t.stored().sent)).toEqual(['X']);
    expect(t.stored().nonce).not.toBe('n0');
  });

  it('FSx: a file system young enough to be the one the token made keeps the record and the ledger', async () => {
    const t = frame({ doc: ledger(['Fsx']), resources: { Fsx: { Type: FSX } } });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(t.result.skippedCount).toBe(1);
    expect(t.warns[0]).toContain('Fsx (AWS::FSx::FileSystem fs-young was created about when its create was sent or later');
    expect(t.stateBackend.saveCreateTokenLedger).not.toHaveBeenCalled();
  });

  it('no template (cdkd state destroy), an id the template lacks, or another stack\'s template: a holder is kept, nothing deleted', async () => {
    const cases: Array<Omit<Parameters<typeof frame>[0], 'doc'>> = [
      { noTemplate: true },
      { resources: { Other: { Type: EFS } } },
      { resources: { Fs: { Type: EFS } }, templateStack: 'Parent' },
    ];
    for (const opts of cases) {
      const efs = provider({ 'tok-Fs': ['fs-1'] });
      const t = frame({ doc: ledger(['Fs']), ...opts, providers: { [EFS]: efs } });
      expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
      expect(efs.delete).not.toHaveBeenCalled();
      expect(t.warns[0]).toContain(
        'fs-1, which its create made, still exists, and neither the template nor the state record says whether to keep it'
      );
    }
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

  it('a policy intrinsic never deletes: a record that keeps lets go, any other is not proof', async () => {
    for (const deletionPolicy of ['Retain', 'Delete', undefined]) {
      const efs = provider();
      efs.findByCreateToken.mockResolvedValue(['fs-1']);
      const t = frame({
        doc: ledger(['Fs']),
        resources: { Fs: { Type: EFS, DeletionPolicy: { Ref: 'P' } } },
        named: { Fs: { physicalId: 'fs-0', resourceType: EFS, ...(deletionPolicy && { deletionPolicy }) } },
        providers: { [EFS]: efs },
      });
      expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(deletionPolicy !== 'Retain');
      expect(efs.delete).not.toHaveBeenCalled();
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

  it('a delete AWS refused for deletion protection names the cause (go-to-k/cdkd#8636)', async () => {
    const efs = provider({ 'tok-Fs': ['fs-1'] });
    const aws = new Error('The file system cannot be deleted because deletion protection is enabled');
    aws.name = 'ValidationException';
    (aws as Error & { $metadata: unknown }).$metadata = { httpStatusCode: 400 };
    efs.delete.mockRejectedValue(aws);
    const t = frame({ doc: ledger(['Fs']), resources: { Fs: { Type: EFS } }, providers: { [EFS]: efs } });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(t.warns[0]).toContain('deletion protection is on for this resource');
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
      "Stack MyStack (us-east-1): state kept, with its create-token ledger: the create-token ledger names creates no state record names, and these could not be settled: Fsx (AWS::FSx::FileSystem fs-young was created about when its create was sent or later, and AWS does not report which create made it; nothing was deleted. If this stack did not make it, 'cdkd state orphan' drops this record). If AWS still holds such a resource, delete it there, or run 'cdkd deploy' with an app that declares it, which takes it back by its create token; then run 'cdkd destroy' again. Deleting the state now would drop the ledger, and with it the only record of that resource.",
    ]);
  });

  it("a holder the record names by PHYSICAL id is the record's own: not deleted, its entry kept", async () => {
    const efs = provider({ 'tok-Named': ['fs-old'] });
    const t = frame({
      doc: ledger(['Named']),
      resources: { Named: { Type: EFS } },
      named: { Named: { physicalId: 'fs-old', resourceType: EFS } },
      providers: { [EFS]: efs },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(efs.findByCreateToken).toHaveBeenCalledWith(EFS, 'tok-Named');
    expect(efs.delete).not.toHaveBeenCalled();
  });

  it('a killed replacement: the record names the OLD file system, the token finds a new one -> deleted', async () => {
    const efs = provider({ 'tok-Fs': ['fs-new'] });
    const t = frame({
      doc: ledger(['Fs']),
      resources: { Fs: { Type: EFS } },
      named: { Fs: { physicalId: 'fs-old', resourceType: EFS } },
      providers: { [EFS]: efs },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(efs.delete).toHaveBeenCalledWith('Fs', 'fs-new', EFS, undefined, expect.anything());
    expect(t.result.deletedCount).toBe(1);
  });

  it('a killed replacement under cdkd state destroy (no template): the record supplies the type', async () => {
    const efs = provider({ 'tok-Fs': ['fs-new'] });
    const t = frame({
      doc: ledger(['Fs']),
      noTemplate: true,
      named: { Fs: { physicalId: 'fs-old', resourceType: EFS } },
      providers: { [EFS]: efs },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(efs.delete).toHaveBeenCalledWith('Fs', 'fs-new', EFS, undefined, expect.anything());
  });

  it('a killed replacement under Retain: not looked up, nothing deleted', async () => {
    const efs = provider({ 'tok-Fs': ['fs-new'] });
    const t = frame({
      doc: ledger(['Fs']),
      resources: { Fs: { Type: EFS, DeletionPolicy: 'Retain' } },
      named: { Fs: { physicalId: 'fs-old', resourceType: EFS, deletionPolicy: 'Retain' } },
      providers: { [EFS]: efs },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(efs.findByCreateToken).not.toHaveBeenCalled();
    expect(efs.delete).not.toHaveBeenCalled();
  });

  it("a killed FSx replacement keeps the ledger: a possible second file system is named", async () => {
    const t = frame({
      doc: ledger(['Fsx']),
      resources: { Fsx: { Type: FSX } },
      named: { Fsx: { physicalId: 'fs-0123', resourceType: FSX } },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(t.warns.join()).toContain('fs-young');
  });

  it("the keep path lets go only of settled entries: not the record's own holder, nor a name-adopting intent", async () => {
    const efs = provider({ 'tok-Named': ['fs-old'] });
    const t = frame({
      doc: ledger(['Named', 'Gone', 'X'], {
        Adopt: { base: `${ADOPTING_CREATE_BASE}AWS::S3::Bucket`, token: 'b' },
      }),
      resources: { Named: { Type: EFS }, Gone: { Type: EFS }, X: { Type: FSX } },
      named: { Named: { physicalId: 'fs-old', resourceType: EFS } },
      providers: { [EFS]: efs },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(efs.delete).not.toHaveBeenCalled();
    expect(Object.keys(t.stored().sent).sort()).toEqual(['Adopt', 'Named', 'X']);
  });

  it('a Ctrl-C before the settle keeps the record, naming the interrupt', async () => {
    const efs = provider({ 'tok-Fs': ['fs-1'] });
    const t = frame({
      doc: ledger(['Fs']),
      resources: { Fs: { Type: EFS } },
      providers: { [EFS]: efs },
      interrupted: true,
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(efs.findByCreateToken).not.toHaveBeenCalled();
    expect(t.warns[0]).toContain('Fs (the destroy was interrupted first)');
  });

  it('a let-go that cannot be written still keeps the record and warns', async () => {
    const t = frame({
      doc: ledger(['Gone', 'X']),
      resources: { Gone: { Type: EFS }, X: { Type: FSX } },
      saveFails: true,
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(t.stateBackend.saveCreateTokenLedger).toHaveBeenCalled();
    expect(t.debug).toHaveBeenCalledWith('Could not let go of the settled create-token ledger entries');
    expect(Object.keys(t.stored().sent).sort()).toEqual(['Gone', 'X']);
    expect(t.warns[0]).toContain('X (AWS::FSx::FileSystem fs-young');
  });

  it('history: a holder this stack recorded before is kept, nothing deleted', async () => {
    const efs = provider({ 'tok-Fs': ['fs-kept'] });
    const t = frame({
      doc: ledger(['Fs']),
      resources: { Fs: { Type: EFS } },
      providers: { [EFS]: efs },
      history: ['fs-kept'],
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(efs.delete).not.toHaveBeenCalled();
    expect(t.warns[0]).toContain('this stack recorded it before');
  });

  it('history that cannot be read fails closed: kept, nothing deleted', async () => {
    const efs = provider({ 'tok-Fs': ['fs-1'] });
    const t = frame({
      doc: ledger(['Fs']),
      resources: { Fs: { Type: EFS } },
      providers: { [EFS]: efs },
      history: 'unreadable',
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(true);
    expect(efs.delete).not.toHaveBeenCalled();
    expect(t.warns[0]).toContain("the stack's history could not be read");
  });

  it('history is read only once a holder is found, and a clean one lets the delete run', async () => {
    const none = frame({ doc: ledger(['Fs']), resources: { Fs: { Type: EFS } } });
    await ledgerOnlyCreatesKeepRecord(none.f);
    expect(none.f.recordedBefore).not.toHaveBeenCalled();
    const efs = provider({ 'tok-Fs': ['fs-1'] });
    const t = frame({
      doc: ledger(['Fs']),
      resources: { Fs: { Type: EFS } },
      providers: { [EFS]: efs },
      history: ['fs-other'],
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(efs.delete).toHaveBeenCalledWith('Fs', 'fs-1', EFS, undefined, expect.anything());
  });

  it('no ledger: nothing to settle', async () => {
    const t = frame({ doc: null });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
  });

  it('a create-by-name intent no record names is warned of by name, never looked up or deleted (go-to-k/cdkd#9139)', async () => {
    const stream = provider();
    const t = frame({
      doc: ledger([], {
        S: { base: `${CREATE_BY_NAME_BASE}AWS::Kinesis::Stream`, token: 'MyStack-S-abc' },
        Kept: { base: `${CREATE_BY_NAME_BASE}AWS::Kinesis::Stream`, token: 'MyStack-Kept-abc' },
      }),
      resources: { S: { Type: 'AWS::Kinesis::Stream' } },
      named: { Kept: { physicalId: 'MyStack-Kept-abc', resourceType: 'AWS::Kinesis::Stream' } },
      providers: { 'AWS::Kinesis::Stream': stream },
    });
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(stream.findByCreateToken).not.toHaveBeenCalled();
    expect(stream.delete).not.toHaveBeenCalled();
    expect(t.warns).toHaveLength(1);
    expect(t.warns[0]).toContain('S (AWS::Kinesis::Stream)');
    expect(t.warns[0]).toContain('MyStack-S-abc');
    expect(t.warns[0]).toContain('delete it by hand');
  });
});

describe('namedAtStart', () => {
  it('rows, orphan records, superseded rows and journaled orphans: logical and physical ids', () => {
    const named = namedAtStart(
      {
        resources: { R: { physicalId: 'p-r', resourceType: EFS, deletionPolicy: 'Retain' } as never },
        orphans: [{ logicalId: 'O', state: { physicalId: 'p-o', resourceType: EFS } }] as never,
        supersededResources: [{ logicalId: 'S', state: { physicalId: 'p-s', resourceType: OAI } }] as never,
      },
      { segments: [{ ops: [{ logicalId: 'J', resourceType: EFS, physicalId: 'p-j' }] }] }
    );
    expect([...named.logicalIds].sort()).toEqual(['J', 'O', 'R', 'S']);
    for (const [type, id] of [
      [EFS, 'p-j'],
      [EFS, 'p-o'],
      [EFS, 'p-r'],
      [OAI, 'p-s'],
    ] as const) {
      expect(named.copies.has(type, id)).toBe(true);
      expect(named.copies.has(FSX, id)).toBe(false);
    }
    expect(named.recorded.get('R')).toEqual({
      resourceType: EFS,
      physicalId: 'p-r',
      deletionPolicy: 'Retain',
    });
  });
});

describe('loadEverRecordedPhysicalIds (go-to-k/cdkd#7710)', () => {
  const ev = (e: Partial<DeploymentEvent>): DeploymentEvent =>
    ({ stackName: 'MyStack', timestamp: '2026-01-01T00:00:00Z', ...e }) as DeploymentEvent;
  const sources = (over: Partial<Parameters<typeof loadEverRecordedPhysicalIds>[0]> = {}) => ({
    earlierStateResources: vi.fn(async () => []),
    listRuns: vi.fn(async () => [{ runId: 'r1' }]),
    readRunEvents: vi.fn(async () => [] as DeploymentEvent[]),
    ...over,
  });

  it('names a physical id an earlier record version held', async () => {
    const ids = await loadEverRecordedPhysicalIds(
      sources({
        earlierStateResources: vi.fn(async () => [
          { resources: { Fs: { physicalId: 'fs-kept', resourceType: EFS } } },
        ]) as never,
      }),
      'MyStack',
      'us-east-1'
    );
    expect(ids.has('fs-kept')).toBe(true);
  });

  it("names a physical id any of this stack's rows carries, whatever its type; never another stack's", async () => {
    const ids = await loadEverRecordedPhysicalIds(
      sources({
        readRunEvents: vi.fn(async () => [
          ev({ eventType: 'RESOURCE_SUCCEEDED', operation: 'CREATE', physicalId: 'fs-ev' }),
          ev({ stackName: 'Other', eventType: 'RESOURCE_SUCCEEDED', physicalId: 'fs-other' }),
          ev({ eventType: 'RESOURCE_FAILED', physicalId: 'fs-failed' }),
        ]),
      }),
      'MyStack',
      'us-east-1'
    );
    expect([...ids].sort()).toEqual(['fs-ev', 'fs-failed']);
  });

  it("names a replacement's surviving old copy, recorded only by a RESOURCE_SKIPPED row", async () => {
    const ids = await loadEverRecordedPhysicalIds(
      sources({
        readRunEvents: vi.fn(async () => [
          ev({ eventType: 'RESOURCE_SKIPPED', operation: 'DELETE', physicalId: 'fs-survivor' }),
        ]),
      }),
      'MyStack',
      'us-east-1'
    );
    expect([...ids]).toEqual(['fs-survivor']);
  });

  it("a nested child reads its top-level stack's runs, and only its own rows count", async () => {
    const src = sources({
      readRunEvents: vi.fn(async () => [
        ev({ stackName: 'Parent~Child', eventType: 'RESOURCE_SUCCEEDED', physicalId: 'fs-child' }),
        ev({ stackName: 'Parent', eventType: 'RESOURCE_SUCCEEDED', physicalId: 'fs-parent' }),
      ]),
    });
    const ids = await loadEverRecordedPhysicalIds(src, 'Parent~Child', 'us-east-1');
    expect([...ids]).toEqual(['fs-child']);
    expect(src.listRuns).toHaveBeenCalledWith('Parent', 'us-east-1');
    expect(src.readRunEvents).toHaveBeenCalledWith('Parent', 'us-east-1', 'r1');
    expect(src.earlierStateResources).toHaveBeenCalledWith('Parent~Child', 'us-east-1');
  });

  it('throws when a source cannot be read (the caller fails closed)', async () => {
    await expect(
      loadEverRecordedPhysicalIds(
        sources({
          earlierStateResources: vi.fn(async () => {
            throw new Error('AccessDenied: s3:ListBucketVersions');
          }),
        }),
        'MyStack',
        'us-east-1'
      )
    ).rejects.toThrow('ListBucketVersions');
    await expect(
      loadEverRecordedPhysicalIds(
        sources({ readRunEvents: vi.fn(async () => Promise.reject(new Error('SlowDown'))) }),
        'MyStack',
        'us-east-1'
      )
    ).rejects.toThrow('SlowDown');
  });
});

describe('stackHistory (go-to-k/cdkd#7710)', () => {
  it('reads the history once however many token holders the settle finds', async () => {
    const backend = {
      prefix: 'cdkd',
      earlierStateResources: vi.fn(async () => []),
      listRawKeys: vi.fn(async () => []),
      getRawObject: vi.fn(async () => null),
    };
    const efs = provider({ 'tok-A': ['fs-a'], 'tok-B': ['fs-b'] });
    const t = frame({
      doc: ledger(['A', 'B']),
      resources: { A: { Type: EFS }, B: { Type: EFS } },
      providers: { [EFS]: efs },
    });
    t.f.recordedBefore = stackHistory(backend as never, 'MyStack', 'us-east-1');
    expect(await ledgerOnlyCreatesKeepRecord(t.f)).toBe(false);
    expect(efs.delete).toHaveBeenCalledTimes(2);
    expect(backend.earlierStateResources).toHaveBeenCalledTimes(1);
  });
});
