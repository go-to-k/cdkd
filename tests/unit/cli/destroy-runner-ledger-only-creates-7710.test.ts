/**
 * go-to-k/cdkd#7710, wired: both of `runDestroyForStack`'s record deletes --
 * the empty-record path and the main path -- settle the creates only the
 * create-token ledger names first, and keep the record (reported as a skip)
 * while one is unsettled.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { CreateTokenLedgerDoc } from '../../../src/state/create-token-ledger.js';

const warnSpy = vi.hoisted(() => vi.fn());
const providers = vi.hoisted(() => ({ byType: {} as Record<string, unknown> }));

vi.mock('../../../src/utils/logger.js', () => {
  const quiet: Record<string, unknown> = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
  };
  quiet['child'] = () => quiet;
  return { getLogger: () => quiet };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
// The empty-record path builds its own registry (`lazyProviderFor`).
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: ({ resourceType }: { resourceType: string }) => ({
      provider: providers.byType[resourceType],
    }),
  })),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';

const REGION = 'us-east-1';
const EFS = 'AWS::EFS::FileSystem';
const FSX = 'AWS::FSx::FileSystem';

function state(resources: Record<string, ResourceState>): StackState {
  return { version: 8, stackName: 'S', region: REGION, resources, outputs: {}, lastModified: 1 };
}

const bucket: ResourceState = {
  physicalId: 'bucket-1',
  resourceType: 'AWS::S3::Bucket',
  properties: {},
  attributes: {},
  dependencies: [],
};

const ledgerOf = (ids: string[]): CreateTokenLedgerDoc =>
  ({
    ledgerVersion: 1,
    nonce: 'n',
    stateRecorded: true,
    sent: Object.fromEntries(ids.map((id) => [id, { base: id, token: `tok-${id}`, firstSentAt: 1 }])),
  }) as CreateTokenLedgerDoc;

function harness(current: StackState, ledger: CreateTokenLedgerDoc) {
  const order: string[] = [];
  const efs = {
    findByCreateToken: vi.fn(async (_t: string, token: string) =>
      token === 'tok-Fs' ? ['fs-1'] : []
    ),
    delete: vi.fn(async (_id: string, physicalId: string) => {
      order.push(`delete ${physicalId}`);
    }),
  };
  const s3 = {
    delete: vi.fn(async (_id: string, physicalId: string) => {
      order.push(`delete ${physicalId}`);
    }),
  };
  providers.byType = { [EFS]: efs, 'AWS::S3::Bucket': s3 };
  const stateBackend = {
    getState: vi.fn(async () => ({ state: current, etag: 'e' })),
    saveState: vi.fn(async () => {
      order.push('saveState');
      return '"e"';
    }),
    deleteState: vi.fn(async () => {
      order.push('deleteState');
    }),
    listStacks: vi.fn(async () => []),
    loadCreateTokenLedger: vi.fn(async () => structuredClone(ledger)),
    // go-to-k/cdkd#7710: the stack's history (earlier records, event runs) names nothing.
    earlierStateResources: vi.fn(async () => []),
    listRawKeys: vi.fn(async () => []),
    getRawObject: vi.fn(async () => null),
    prefix: 'cdkd',
    saveCreateTokenLedger: vi.fn(async () => undefined),
  };
  const ctx = {
    stateBackend,
    lockManager: { acquireLock: vi.fn(async () => true), releaseLock: vi.fn(async () => undefined) },
    providerRegistry: {
      getProviderFor: ({ resourceType }: { resourceType: string }) => ({
        provider: providers.byType[resourceType],
      }),
    },
    baseAwsClients: {},
    baseRegion: REGION,
    stateBucket: 'b',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    skipConfirmation: true,
    noEchoReresolver: {
      templateOf: () => ({
        Resources: { Fs: { Type: EFS }, Fsx: { Type: FSX }, Bucket: { Type: 'AWS::S3::Bucket' } },
      }),
    },
  } as unknown as Parameters<typeof runDestroyForStack>[2];
  return { ctx, order, efs, stateBackend };
}

beforeEach(() => warnSpy.mockReset());

describe('runDestroyForStack and the creates only the ledger names (go-to-k/cdkd#7710)', () => {
  it('empty record: deletes the token-found file system, THEN the record', async () => {
    const empty = state({});
    const h = harness(empty, ledgerOf(['Fs']));
    const result = await runDestroyForStack('S', empty, h.ctx);
    expect(h.efs.findByCreateToken).toHaveBeenCalledWith(EFS, 'tok-Fs');
    expect(h.order).toEqual(['delete fs-1', 'deleteState']);
    expect(result.stateDeleted).toBe(true);
    expect(result.skippedCount).toBe(0);
  });

  it('empty record: an unsettled create keeps the record, reported as a skip', async () => {
    const empty = state({});
    const h = harness(empty, ledgerOf(['Fsx']));
    const result = await runDestroyForStack('S', empty, h.ctx);
    expect(h.stateBackend.deleteState).not.toHaveBeenCalled();
    expect(result.stateDeleted).toBe(false);
    expect(result.skippedCount).toBe(1);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('state kept');
  });

  it('main path: deletes the record\'s resources, the token-found one, then the record', async () => {
    const current = state({ Bucket: bucket });
    const h = harness(current, ledgerOf(['Fs']));
    const result = await runDestroyForStack('S', current, h.ctx);
    expect(h.order.filter((o) => o !== 'saveState')).toEqual([
      'delete bucket-1',
      'delete fs-1',
      'deleteState',
    ]);
    expect(result.stateDeleted).toBe(true);
    expect(result.deletedCount).toBe(2);
  });

  it('main path: an unsettled create keeps the record (saved, not deleted)', async () => {
    const current = state({ Bucket: bucket });
    const h = harness(current, ledgerOf(['Fsx']));
    const result = await runDestroyForStack('S', current, h.ctx);
    expect(h.stateBackend.deleteState).not.toHaveBeenCalled();
    expect(h.order.at(-1)).toBe('saveState');
    expect(result.stateDeleted).toBe(false);
    expect(result.skippedCount).toBe(1);
  });

  it("main path: a token holder the record names by physical id is the record's own", async () => {
    const current = state({ Fs: { ...bucket, resourceType: EFS, physicalId: 'fs-rec' } });
    const h = harness(current, ledgerOf(['Fs']));
    h.efs.findByCreateToken.mockResolvedValue(['fs-rec']);
    const result = await runDestroyForStack('S', current, h.ctx);
    expect(h.order.filter((o) => o !== 'saveState')).toEqual(['delete fs-rec', 'deleteState']);
    expect(result.stateDeleted).toBe(true);
  });

  it.each([
    ['typed', true],
    ['untyped', true],
    ['typed', false],
  ] as const)(
    'main path: a repeated destroy settles the FSx entry the first one asked about (%s, ledger written: %s; go-to-k/cdkd#9145)',
    async (kind, written) => {
      const row = { ...bucket, resourceType: FSX, physicalId: 'fs-mine' };
      const current = state({ Fsx: row, Bucket: bucket });
      const doc = ledgerOf(['Fsx']);
      if (kind === 'typed') doc.sent['Fsx']!.resourceType = FSX;
      const h = harness(current, doc);
      const live = new Set(['fs-mine', 'fs-stranger']);
      let saved = doc;
      h.stateBackend.loadCreateTokenLedger.mockImplementation(async () => structuredClone(saved));
      h.stateBackend.saveCreateTokenLedger.mockImplementation((async (_s: string, _r: string, next: CreateTokenLedgerDoc) => {
        if (!written) throw new Error('SlowDown');
        saved = structuredClone(next);
      }) as never);
      providers.byType[FSX] = {
        findCreatedSince: async () => [...live].map((id) => ({ id, afterSend: true })),
        createdResourceExists: async (_t: string, id: string) => live.has(id),
        delete: async (_id: string, physicalId: string) => void live.delete(physicalId),
      };
      const s3 = providers.byType['AWS::S3::Bucket'] as { delete: ReturnType<typeof vi.fn> };
      if (written) s3.delete.mockRejectedValueOnce(new Error('BucketNotEmpty'));
      const first = await runDestroyForStack('S', current, h.ctx);
      expect(live).toEqual(new Set(['fs-stranger']));
      expect(first.stateDeleted).toBe(!written);
      if (!written) return;
      const left = state({ Bucket: bucket });
      h.stateBackend.getState.mockResolvedValue({ state: left, etag: 'e' });
      expect((await runDestroyForStack('S', left, h.ctx)).stateDeleted).toBe(true);
    }
  );

  it('main path: a killed replacement -- the token finds a file system the record does not name', async () => {
    const current = state({ Fs: { ...bucket, resourceType: EFS, physicalId: 'fs-old' } });
    const h = harness(current, ledgerOf(['Fs']));
    const result = await runDestroyForStack('S', current, h.ctx);
    expect(h.order.filter((o) => o !== 'saveState')).toEqual([
      'delete fs-old',
      'delete fs-1',
      'deleteState',
    ]);
    expect(result.stateDeleted).toBe(true);
  });

  it('main path: a kept record names itself in the skip hints', async () => {
    const current = state({ Bucket: bucket });
    const h = harness(current, ledgerOf(['Fsx']));
    await runDestroyForStack('S', current, h.ctx);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('cdkd state show S');
  });

  it('main path: a Ctrl-C during the settle keeps the record and reports the interrupt', async () => {
    const current = state({ Bucket: bucket });
    const h = harness(current, ledgerOf(['Fs']));
    h.efs.findByCreateToken.mockImplementation(async () => {
      // The destroy's own SIGINT handler (the stack lock's), as a first Ctrl-C.
      const handler = process.listeners('SIGINT').at(-1) as (signal: string) => void;
      handler('SIGINT');
      return ['fs-1'];
    });
    const result = await runDestroyForStack('S', current, h.ctx);
    expect(h.efs.delete).not.toHaveBeenCalled();
    expect(h.stateBackend.deleteState).not.toHaveBeenCalled();
    expect(result.interrupted).toBe(true);
    expect(result.stateDeleted).toBe(false);
  });
});
