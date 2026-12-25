/**
 * go-to-k/cdkd#9203, generated over the input space of `ImportProducerRecheck`: where the import
 * came from (`recordImport`'s cdkd or CloudFormation answer, in either order), the producer's
 * region, lock and record, and a nested producer's top-level lock. A producer deploy's lock naming
 * the exports it retires is go-to-k/cdkd#9308.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ImportProducerRecheck } from '../../../src/deployment/deploy-engine/import-producer-recheck.js';
import { recordImport } from '../../../src/deployment/intrinsic-resolver/cross-stack/import-value.js';
import { ImportedProducerRetiredError } from '../../../src/utils/error-handler.js';
import type { LockInfo, StackState, StateImportEntry } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const REGION = 'us-east-1';
const SOURCES = ['cdkd', 'cloudformation', 'cloudformation-then-cdkd', 'cdkd-then-cloudformation'] as const;
const PRODUCER_REGIONS = [REGION, 'eu-west-1'] as const;
const LOCKS = [
  'none',
  'destroy',
  'deploy',
  'expired-destroy',
  'no-operation',
  'throws',
  'deploy-retiring',
  'deploy-retiring-other',
  'expired-deploy-retiring',
  'deploy-retiring-malformed',
] as const;
const RECORDS = ['exporting', 'not-exporting', 'gone', 'throws'] as const;
const PRODUCERS = ['Prod', 'Prod~Child'] as const;
const LOCK_ON = ['own', 'top-level'] as const;

type Case = {
  source: (typeof SOURCES)[number];
  producerRegion: (typeof PRODUCER_REGIONS)[number];
  lock: (typeof LOCKS)[number];
  record: (typeof RECORDS)[number];
  producer: (typeof PRODUCERS)[number];
  lockOn: (typeof LOCK_ON)[number];
};

function* cases(): Generator<Case> {
  for (const source of SOURCES)
    for (const producerRegion of PRODUCER_REGIONS)
      for (const lock of LOCKS)
        for (const record of RECORDS)
          for (const producer of PRODUCERS)
            for (const lockOn of LOCK_ON) {
              if (producer === 'Prod' && lockOn === 'top-level') continue;
              yield { source, producerRegion, lock, record, producer, lockOn };
            }
}

const lockOf = (kind: Case['lock']): LockInfo | null => {
  const base = { owner: 'o', timestamp: 0, expiresAt: Date.now() + 60_000 };
  switch (kind) {
    case 'none':
      return null;
    case 'destroy':
      return { ...base, operation: 'destroy' };
    case 'deploy':
      return { ...base, operation: 'deploy' };
    case 'expired-destroy':
      return { ...base, expiresAt: Date.now() - 1, operation: 'destroy' };
    case 'no-operation':
      return base;
    case 'throws':
      return null;
    case 'deploy-retiring':
      return { ...base, operation: 'deploy', retiringExports: ['Other', 'Shared'] };
    case 'deploy-retiring-other':
      return { ...base, operation: 'deploy', retiringExports: ['Other'] };
    case 'expired-deploy-retiring':
      return { ...base, expiresAt: Date.now() - 1, operation: 'deploy', retiringExports: ['Shared'] };
    case 'deploy-retiring-malformed':
      return { ...base, operation: 'deploy', retiringExports: 'Shared' as never };
  }
};

const stack = (over: Partial<StackState>): StackState => ({
  version: STATE_SCHEMA_VERSION_CURRENT,
  region: REGION,
  stackName: 'Consumer',
  resources: {},
  outputs: {},
  lastModified: 0,
  ...over,
});

type Reason = 'destroying' | 'export-retiring' | 'gone' | 'export-removed' | 'unreadable';

function expected(c: Case): {
  checked: boolean;
  refused: boolean;
  recordRead: boolean;
  reason?: Reason;
} {
  const checked = c.source !== 'cloudformation';
  if (!checked) return { checked, refused: false, recordRead: false };
  if (c.lock === 'destroy') return { checked, refused: true, recordRead: false, reason: 'destroying' };
  if (c.lock === 'throws') return { checked, refused: true, recordRead: false, reason: 'unreadable' };
  if (c.lock === 'deploy-retiring' || c.lock === 'deploy-retiring-malformed') {
    return { checked, refused: true, recordRead: false, reason: 'export-retiring' };
  }
  const reason: Reason | undefined =
    c.record === 'throws'
      ? 'unreadable'
      : c.record === 'gone'
        ? 'gone'
        : c.record === 'not-exporting'
          ? 'export-removed'
          : undefined;
  return { checked, refused: reason !== undefined, recordRead: true, ...(reason && { reason }) };
}

async function run(c: Case) {
  const recordedImports: StateImportEntry[] = [];
  const context = { recordedImports } as never;
  const at = c.producerRegion;
  const fromCfn = (): void => recordImport(undefined as never, context, 'Shared', c.producer, at, 'cloudformation');
  const fromCdkd = (): void => recordImport(undefined as never, context, 'Shared', c.producer, at);
  if (c.source === 'cdkd') fromCdkd();
  if (c.source === 'cloudformation') fromCfn();
  if (c.source === 'cloudformation-then-cdkd') (fromCfn(), fromCdkd());
  if (c.source === 'cdkd-then-cloudformation') (fromCdkd(), fromCfn());
  const lockName = c.lockOn === 'own' ? c.producer : c.producer.split('~')[0]!;
  const log: string[] = [];
  const recheck = new ImportProducerRecheck({
    stackRegion: REGION,
    lockManager: {
      getLockInfo: async (name: string, region: string | undefined) => {
        log.push(`lock:${name}:${region}`);
        await Promise.resolve();
        log.push(`lock-returned:${name}:${region}`);
        if (c.lock === 'throws' && name === lockName) throw new Error('AccessDenied on lock');
        return name === lockName ? lockOf(c.lock) : null;
      },
      isLockExpired: (l: LockInfo) => l.expiresAt < Date.now(),
    },
    stateBackend: {
      getState: (async (name: string, region: string, opts: { readOnly?: boolean }) => {
        log.push(`state:${name}:${region}:${String(opts.readOnly)}`);
        if (c.record === 'throws') throw new Error('state read failed');
        if (c.record === 'gone') return null;
        const exportNames = c.record === 'exporting' ? ['Shared'] : ['Other'];
        return { state: stack({ stackName: name, outputs: { Shared: 'v', Other: 'v' }, exportNames }), etag: 'e' };
      }) as never,
    },
  });
  recheck.afterSave(recordedImports, (n) => n);
  const error = await recheck.settle('Consumer', false).then(
    () => undefined,
    (e: unknown) => e
  );
  return { log, error, refusedFlag: recheck.refused };
}

describe('ImportProducerRecheck over its input space (#9203)', () => {
  const all = [...cases()];

  it('covers every class of the space', () => {
    expect(all.length).toBe(SOURCES.length * PRODUCER_REGIONS.length * LOCKS.length * RECORDS.length * 3);
    const verdicts = all.map(expected);
    expect(verdicts.filter((v) => !v.checked).length).toBeGreaterThan(0);
    expect(verdicts.filter((v) => v.refused).length).toBeGreaterThan(0);
    expect(verdicts.filter((v) => v.checked && !v.refused).length).toBeGreaterThan(0);
    for (const reason of ['destroying', 'export-retiring', 'gone', 'export-removed', 'unreadable']) {
      expect(verdicts.filter((v) => v.reason === reason).length, reason).toBeGreaterThan(0);
    }
  });

  it('refuses only the imports a deploy lock lists, and reads the record for the rest (#9308)', async () => {
    const reads: string[] = [];
    const recheck = new ImportProducerRecheck({
      stackRegion: REGION,
      lockManager: {
        getLockInfo: async (n: string) => (
          reads.push(`lock:${n}`),
          { owner: 'o', timestamp: 0, expiresAt: Date.now() + 60_000, operation: 'deploy', retiringExports: ['A'] }
        ),
        isLockExpired: (l: LockInfo) => l.expiresAt < Date.now(),
      },
      stateBackend: {
        getState: (async () => (
          reads.push('state'),
          { state: stack({ outputs: { A: 'v', B: 'v' }, exportNames: ['A', 'B'] }), etag: 'e' }
        )) as never,
      },
    });
    recheck.afterSave(
      [
        { exportName: 'A', sourceStack: 'P', sourceRegion: REGION },
        { exportName: 'B', sourceStack: 'P', sourceRegion: REGION },
        { exportName: 'C', sourceStack: 'P', sourceRegion: REGION },
      ],
      (n) => n
    );
    const error = (await recheck.settle('Consumer', true).catch((e: unknown) => e)) as ImportedProducerRetiredError;
    expect(error.imports.map((i) => [i.exportName, i.reason])).toEqual([
      ['A', 'export-retiring'],
      ['C', 'export-removed'],
    ]);
    expect(reads).toEqual(['lock:P', 'state']);
    expect(error.message).toContain('a cdkd deploy of that stack is removing or changing this export (its lock lists it)');
    expect(error.message).toContain("Once the producer's destroy or deploy has finished, re-run this deploy");
  });

  it.each([
    ['throws', 'unreadable'],
    ['gone', 'gone'],
  ] as const)(
    'refuses a listed import once, and the rest by the record read that %s (#9308)',
    async (record, reason) => {
      const recheck = new ImportProducerRecheck({
        stackRegion: REGION,
        lockManager: {
          getLockInfo: async () => ({
            owner: 'o',
            timestamp: 0,
            expiresAt: Date.now() + 60_000,
            operation: 'deploy',
            retiringExports: ['A'],
          }),
          isLockExpired: () => false,
        },
        stateBackend: {
          getState: (async () => {
            if (record === 'throws') throw new Error('state read failed');
            return null;
          }) as never,
        },
      });
      recheck.afterSave(
        [
          { exportName: 'A', sourceStack: 'P', sourceRegion: REGION },
          { exportName: 'B', sourceStack: 'P', sourceRegion: REGION },
        ],
        (n) => n
      );
      const error = (await recheck.settle('Consumer', false).catch((e: unknown) => e)) as ImportedProducerRetiredError;
      expect(error.imports.map((i) => [i.exportName, i.reason])).toEqual([
        ['A', 'export-retiring'],
        ['B', reason],
      ]);
    }
  );

  it('names the listing lock, its expiry and how to clear it (#9308)', async () => {
    const recheck = new ImportProducerRecheck({
      stackRegion: REGION,
      lockManager: {
        getLockInfo: async (name: string) =>
          name === 'Prod'
            ? { owner: 'o', timestamp: 0, expiresAt: Date.now() + 600_000, operation: 'deploy', retiringExports: ['A'] }
            : null,
        isLockExpired: () => false,
      },
      stateBackend: { getState: (async () => null) as never },
    });
    recheck.afterSave([{ exportName: 'A', sourceStack: 'Prod~Child', sourceRegion: 'eu-west-1' }], (n) => n);
    const error = (await recheck.settle('Consumer', false).catch((e: unknown) => e)) as ImportedProducerRetiredError;
    expect(error.imports[0]!.detail).toMatch(/^its lock expires in (9m\d+s|10m0s); if no cdkd deploy of that stack is running, clear it with: cdkd force-unlock .*Prod\b.*eu-west-1/);
    expect(error.message).toContain('(its lock lists it) (its lock expires in');
  });

  it.each([
    ['the bucket and prefix the deploy used', 'Prod', /clear it with: cdkd force-unlock Prod --stack-region eu-west-1 .*--state-bucket my-bucket/],
    ['no command for a name a shell cannot carry', '-Prod', /if no cdkd deploy of that stack is running, inspect the lock object directly/],
  ] as const)('the force-unlock remedy names %s (#9308)', async (_label, producer, expected) => {
    const recheck = new ImportProducerRecheck({
      stackRegion: REGION,
      options: { refusalRecovery: { stateBucket: 'my-bucket', statePrefix: 'team' } },
      lockManager: {
        getLockInfo: async () => ({
          owner: 'o',
          timestamp: 0,
          expiresAt: Date.now() + 600_000,
          operation: 'deploy',
          retiringExports: ['A'],
        }),
        isLockExpired: () => false,
      },
      stateBackend: { getState: (async () => null) as never },
    });
    recheck.afterSave([{ exportName: 'A', sourceStack: producer, sourceRegion: 'eu-west-1' }], (n) => n);
    const error = (await recheck.settle('Consumer', false).catch((e: unknown) => e)) as ImportedProducerRetiredError;
    expect(error.imports[0]!.detail).toMatch(expected);
  });

  it('compares the name as resolved and shows it as the record stores it (#9308)', async () => {
    const recheck = new ImportProducerRecheck({
      stackRegion: REGION,
      lockManager: {
        getLockInfo: async () => ({
          owner: 'o',
          timestamp: 0,
          expiresAt: Date.now() + 60_000,
          operation: 'deploy',
          retiringExports: ['exp-secret'],
        }),
        isLockExpired: () => false,
      },
      stateBackend: { getState: (async () => { throw new Error('the record must not be read'); }) as never },
    });
    recheck.afterSave(
      [{ exportName: 'exp-secret', sourceStack: 'P', sourceRegion: REGION }],
      (n) => n.replace('secret', '***')
    );
    const error = (await recheck.settle('Consumer', false).catch((e: unknown) => e)) as ImportedProducerRetiredError;
    expect(error.imports.map((i) => [i.exportName, i.reason])).toEqual([['exp-***', 'export-retiring']]);
    expect(error.message).not.toContain('exp-secret');
  });

  it.each(all.map((c) => [JSON.stringify(c), c] as const))('%s', async (_name, c) => {
    const want = expected(c);
    const { log, error, refusedFlag } = await run(c);
    expect(refusedFlag).toBe(want.refused);
    if (want.refused) {
      expect(error).toBeInstanceOf(ImportedProducerRetiredError);
      expect((error as ImportedProducerRetiredError).imports.map((i) => i.reason)).toEqual([want.reason]);
    } else expect(error).toBeUndefined();
    if (!want.checked) {
      expect(log).toEqual([]);
      return;
    }
    const lockNames = [...new Set([c.producer, c.producer.split('~')[0]!])];
    expect(log.filter((e) => e.startsWith('lock:')).sort()).toEqual(
      lockNames.map((n) => `lock:${n}:${c.producerRegion}`).sort()
    );
    const stateAt = log.findIndex((e) => e.startsWith('state:'));
    if (!want.recordRead) {
      expect(stateAt).toBe(-1);
      return;
    }
    expect(log[stateAt]).toBe(`state:${c.producer}:${c.producerRegion}:true`);
    for (const n of lockNames) {
      expect(stateAt).toBeGreaterThan(log.indexOf(`lock-returned:${n}:${c.producerRegion}`));
    }
  });

  it('shows the export name as the record stores it', async () => {
    const recheck = new ImportProducerRecheck({
      stackRegion: REGION,
      lockManager: { getLockInfo: async () => null, isLockExpired: () => false },
      stateBackend: { getState: (async () => null) as never },
    });
    recheck.afterSave(
      [{ exportName: 'exp-secret', sourceStack: 'P', sourceRegion: REGION }],
      (n) => n.replace('secret', '***')
    );
    const error = await recheck.settle('Consumer', false).catch((e: unknown) => e);
    expect((error as ImportedProducerRetiredError).imports[0]!.exportName).toBe('exp-***');
    expect((error as Error).message).not.toContain('exp-secret');
  });

  it('checks each producer once over repeated saves, and a new import on a later save', async () => {
    const reads: string[] = [];
    const recheck = new ImportProducerRecheck({
      stackRegion: REGION,
      lockManager: { getLockInfo: async (n: string) => (reads.push(n), null), isLockExpired: () => false },
      stateBackend: {
        getState: (async () => ({
          state: stack({ outputs: { A: 'v', B: 'v' }, exportNames: ['A', 'B'] }),
          etag: 'e',
        })) as never,
      },
    });
    const a = { exportName: 'A', sourceStack: 'P', sourceRegion: REGION };
    const b = { exportName: 'B', sourceStack: 'P', sourceRegion: REGION };
    recheck.afterSave([a], (n) => n);
    recheck.afterSave([a], (n) => n);
    recheck.afterSave([a, b], (n) => n);
    await recheck.settle('Consumer', false);
    expect(reads).toEqual(['P', 'P']);
  });
});
