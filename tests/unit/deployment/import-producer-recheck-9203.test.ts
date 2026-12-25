/**
 * go-to-k/cdkd#9203, driven through `DeployEngine.deploy`: after the save that persists an import,
 * the deploy reads the producer's lock and then its record, and stops on a destroy lock, a gone
 * record or a dropped export.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { LockInfo, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { ImportedProducerRetiredError } from '../../../src/utils/error-handler.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const REGION = 'us-east-1';
const STACK = 'Consumer9203';
const PRODUCER = 'Producer9203';
const SSM = 'AWS::SSM::Parameter';

const destroyLock = (expiresIn = 60_000): LockInfo => ({
  owner: 'someone@host:1',
  timestamp: Date.now(),
  expiresAt: Date.now() + expiresIn,
  operation: 'destroy',
});

const producerRecord = (exportNames: string[] = ['Shared']): StackState => ({
  version: STATE_SCHEMA_VERSION_CURRENT,
  region: REGION,
  stackName: PRODUCER,
  resources: {},
  outputs: Object.fromEntries(exportNames.map((n) => [n, 'shared-value'])),
  exportNames,
  lastModified: 0,
});

const keep: ResourceState = {
  physicalId: 'keep-phys',
  resourceType: SSM,
  provisionedBy: 'sdk',
  properties: { Type: 'String', Value: 'k' },
  attributes: {},
  dependencies: [],
};

interface World {
  /** What the producer's lock and record are once the consumer's first save lands. */
  afterSave: { lock?: LockInfo | null; record?: StackState | null; lockFails?: boolean };
  consumer: StackState | null;
  log: string[];
  saves: number;
  lockInfo: LockInfo | null;
  producer: StackState | null;
}

function world(overrides: Partial<World> = {}): World {
  return {
    afterSave: {},
    consumer: {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: { Keep: keep },
      outputs: {},
      lastModified: 0,
    },
    log: [],
    saves: 0,
    lockInfo: null,
    producer: producerRecord(),
    ...overrides,
  };
}

function backend(w: World) {
  return {
    getState: vi.fn(async (name: string) => {
      if (name === STACK) return w.consumer === null ? null : { state: structuredClone(w.consumer), etag: 'c' };
      if (name === PRODUCER) {
        w.log.push(`state:${w.saves}`);
        return w.producer === null ? null : { state: structuredClone(w.producer), etag: 'p' };
      }
      return null;
    }),
    saveState: vi.fn(async (name: string, _region: string, state: StackState) => {
      if (name === STACK && state.imports !== undefined && w.saves++ === 0) {
        if ('lock' in w.afterSave) w.lockInfo = w.afterSave.lock ?? null;
        if ('record' in w.afterSave) w.producer = w.afterSave.record ?? null;
      }
      w.log.push(`save:${name}`);
      return `etag-${w.saves}`;
    }),
    listStacks: vi.fn().mockResolvedValue([
      { stackName: PRODUCER, region: REGION },
      { stackName: STACK, region: REGION },
    ]),
    loadRollbackJournal: vi.fn().mockResolvedValue(null),
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    warmConnections: vi.fn().mockResolvedValue(undefined),
    appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    stackInstanceIdForFirstWrite: vi.fn().mockResolvedValue('00000000-0000-4000-8000-000000009203'),
  };
}

function provider() {
  return {
    create: vi.fn(async (logicalId: string) => ({ physicalId: `${logicalId}-phys`, attributes: {} })),
    update: vi.fn(async (_id: string, physicalId: string) => ({ physicalId, wasReplaced: false, attributes: {} })),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
  };
}

function makeEngine(w: World, p = provider(), options: Record<string, unknown> = {}) {
  const b = backend(w);
  const lockManager = {
    acquireLockWithRetry: vi.fn().mockResolvedValue(true),
    listRetiringExports: vi.fn().mockResolvedValue(undefined),
    releaseLock: vi.fn().mockResolvedValue(undefined),
    getLockInfo: vi.fn(async (name: string) => {
      w.log.push(`lock:${name}:${w.saves}`);
      await new Promise((r) => setTimeout(r, 5));
      if (w.afterSave.lockFails && w.saves > 0) throw new Error('lock read failed');
      w.log.push(`lock-returned:${name}`);
      return name === PRODUCER ? w.lockInfo : null;
    }),
    isLockExpired: (l: LockInfo) => l.expiresAt < Date.now(),
  };
  const engine = new DeployEngine(
    b as never,
    lockManager as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(p),
      getProviderFor: vi.fn().mockReturnValue({ provider: p, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: false, captureObservedState: false, ...options },
    REGION
  );
  return { engine, backend: b, lockManager, provider: p };
}

const importing = (...ids: string[]): CloudFormationTemplate =>
  ({
    Resources: {
      Keep: { Type: SSM, Properties: { Type: 'String', Value: 'k' } },
      ...Object.fromEntries(
        ids.map((id, i) => [
          id,
          {
            Type: SSM,
            Properties: { Type: 'String', Value: i === 0 ? { 'Fn::ImportValue': 'Shared' } : `v${i}` },
            ...(i > 0 && { DependsOn: ids[i - 1] }),
          },
        ])
      ),
    },
  }) as unknown as CloudFormationTemplate;

beforeEach(() => vi.clearAllMocks());

describe('a consumer deploy re-checks its cdkd producer after the save (#9203)', () => {
  it('stops and rolls back while a destroy holds the producer lock', async () => {
    const w = world({ afterSave: { lock: destroyLock() } });
    const { engine, provider: p } = makeEngine(w);
    const error = await engine.deploy(STACK, importing('R')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportedProducerRetiredError);
    expect((error as Error).message).toContain(`export 'Shared' of stack ${PRODUCER}`);
    expect((error as Error).message).toContain('another cdkd process is destroying that stack');
    expect((error as Error).message).toContain('deploy the producer again');
    expect((error as Error).message).toContain('rolled back unless --no-rollback');
    expect(p.create).toHaveBeenCalledTimes(1);
    expect(p.delete).toHaveBeenCalledWith('R', 'R-phys', SSM, expect.anything(), expect.anything());
  });

  it('stops when the producer record is gone, and when it no longer exports the name', async () => {
    for (const record of [null, producerRecord(['Other'])]) {
      const w = world({ afterSave: { record } });
      const { engine } = makeEngine(w);
      const error = await engine.deploy(STACK, importing('R')).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ImportedProducerRetiredError);
      expect((error as Error).message).toContain(
        record === null ? 'has no cdkd state record any more' : 'no longer exports it'
      );
    }
  });

  it('reads the record only after the lock read returned', async () => {
    const w = world();
    const { engine } = makeEngine(w);
    await engine.deploy(STACK, importing('R'));
    const afterSave = w.log.slice(w.log.indexOf(`save:${STACK}`));
    const lockReturned = afterSave.indexOf(`lock-returned:${PRODUCER}`);
    const stateRead = afterSave.findIndex((e) => e.startsWith('state:') && e !== 'state:0');
    expect(lockReturned).toBeGreaterThan(-1);
    expect(stateRead).toBeGreaterThan(lockReturned);
  });

  it('goes ahead under a deploy lock or an expired destroy lock', async () => {
    for (const lock of [{ ...destroyLock(), operation: 'deploy' }, destroyLock(-1000)]) {
      const w = world({ afterSave: { lock } });
      const { engine } = makeEngine(w);
      await expect(engine.deploy(STACK, importing('R'))).resolves.toBeDefined();
    }
  });

  it('fails closed when the lock cannot be read', async () => {
    const w = world({ afterSave: { lockFails: true } });
    const { engine } = makeEngine(w);
    const error = await engine.deploy(STACK, importing('R')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportedProducerRetiredError);
    expect((error as Error).message).toContain('lock read failed');
    expect((error as Error).message).toContain('Re-run the deploy.');
  });

  it('dispatches nothing more once the check refused', async () => {
    const w = world({ afterSave: { lock: destroyLock() } });
    const p = provider();
    p.create.mockImplementation(async (logicalId: string) => {
      if (logicalId === 'B') {
        while (!w.log.includes(`lock-returned:${PRODUCER}`)) await new Promise((r) => setTimeout(r, 2));
        await new Promise((r) => setTimeout(r, 2));
      }
      return { physicalId: `${logicalId}-phys`, attributes: {} };
    });
    const { engine } = makeEngine(w, p, { concurrency: 1 });
    await expect(engine.deploy(STACK, importing('A', 'B', 'C'))).rejects.toBeInstanceOf(
      ImportedProducerRetiredError
    );
    expect(p.create.mock.calls.map((c) => c[0])).toEqual(['A', 'B']);
  });

  it('reads nothing for a deploy with no imports', async () => {
    const w = world();
    const { engine, lockManager, backend: b } = makeEngine(w);
    const template = importing('R');
    (template.Resources!['R']!.Properties as Record<string, unknown>)['Value'] = 'plain';
    await engine.deploy(STACK, template);
    expect(lockManager.getLockInfo).not.toHaveBeenCalled();
    expect(b.getState.mock.calls.filter((c) => c[0] === PRODUCER)).toHaveLength(0);
  });

  it('checks an import the record already lists, as a re-run after a refused deploy leaves it', async () => {
    const w = world({ afterSave: { lock: destroyLock() } });
    w.consumer!.imports = [{ exportName: 'Shared', sourceStack: PRODUCER, sourceRegion: REGION }];
    const { engine } = makeEngine(w);
    await expect(engine.deploy(STACK, importing('R'))).rejects.toBeInstanceOf(
      ImportedProducerRetiredError
    );
  });

  it('reads no cdkd producer for an import a CloudFormation export answered', async () => {
    const outputOnly = {
      Resources: {
        Keep: { Type: SSM, Properties: { Type: 'String', Value: 'k' } },
        R: { Type: SSM, Properties: { Type: 'String', Value: 'plain' } },
      },
      Outputs: { Imported: { Value: { 'Fn::ImportValue': 'Shared' } } },
    } as unknown as CloudFormationTemplate;
    for (const template of [importing('R'), outputOnly]) {
      const w = world({ producer: producerRecord(['Other']), afterSave: { lock: destroyLock() } });
      const { engine, lockManager } = makeEngine(w);
      const cache = (engine as unknown as { resolver: { cfnFallbackCache: Record<string, unknown> } })
        .resolver.cfnFallbackCache;
      cache['lookupCfnExport'] = vi.fn(async () => ({
        value: 'cfn-value',
        exportingStackId: `arn:aws:cloudformation:${REGION}:<ACCOUNT_ID>:stack/${PRODUCER}/x`,
      }));
      cache['recordNameOfCfnStack'] = vi.fn(async () => PRODUCER);
      await expect(engine.deploy(STACK, template)).resolves.toBeDefined();
      expect(lockManager.getLockInfo).not.toHaveBeenCalled();
    }
  });

  it('a nested child refused on its no-change path says it is handled as a failed deploy', async () => {
    const w = world({ afterSave: { record: null } });
    const { engine } = makeEngine(w, provider(), {
      parentStackInfo: { parentStack: 'Parent', parentLogicalId: 'Child', parentRegion: REGION },
    });
    const template = {
      Resources: { Keep: { Type: SSM, Properties: { Type: 'String', Value: 'k' } } },
      Outputs: { Imported: { Value: { 'Fn::ImportValue': 'Shared' } } },
    } as unknown as CloudFormationTemplate;
    const error = await engine.deploy(STACK, template).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportedProducerRetiredError);
    expect((error as Error).message).toContain('handled as any failed deploy');
  });

  it('a nested child refused after its final save says it is handled as a failed deploy', async () => {
    const w = world({ afterSave: { lock: destroyLock() } });
    const { engine } = makeEngine(w, provider(), {
      parentStackInfo: { parentStack: 'Parent', parentLogicalId: 'Child', parentRegion: REGION },
    });
    const template = {
      Resources: {
        Keep: { Type: SSM, Properties: { Type: 'String', Value: 'k' } },
        R: { Type: SSM, Properties: { Type: 'String', Value: 'plain' } },
      },
      Outputs: { Imported: { Value: { 'Fn::ImportValue': 'Shared' } } },
    } as unknown as CloudFormationTemplate;
    const error = await engine.deploy(STACK, template).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportedProducerRetiredError);
    expect((error as Error).message).toContain('handled as any failed deploy');
  });

  it('checks an import a record holding nothing listed', async () => {
    const w = world({ afterSave: { lock: destroyLock() } });
    w.consumer = { ...w.consumer!, resources: {} };
    w.consumer.imports = [{ exportName: 'Shared', sourceStack: PRODUCER, sourceRegion: REGION }];
    const { engine } = makeEngine(w);
    await expect(engine.deploy(STACK, importing('R'))).rejects.toBeInstanceOf(
      ImportedProducerRetiredError
    );
  });

  it('checks a first deploy', async () => {
    const w = world({ consumer: null, afterSave: { record: null } });
    const { engine } = makeEngine(w);
    await expect(engine.deploy(STACK, importing('R'))).rejects.toBeInstanceOf(
      ImportedProducerRetiredError
    );
  });

  it('checks an import only an Output reads, after the final save, keeping the deploy', async () => {
    const w = world({ afterSave: { lock: destroyLock() } });
    const { engine, provider: p } = makeEngine(w);
    const template = {
      Resources: {
        Keep: { Type: SSM, Properties: { Type: 'String', Value: 'k' } },
        R: { Type: SSM, Properties: { Type: 'String', Value: 'plain' } },
      },
      Outputs: { Imported: { Value: { 'Fn::ImportValue': 'Shared' } } },
    } as unknown as CloudFormationTemplate;
    const error = await engine.deploy(STACK, template).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportedProducerRetiredError);
    expect((error as Error).message).toContain("This deploy's changes are in place");
    expect(p.delete).not.toHaveBeenCalled();
  });

  it('checks the no-change path after the save that adds the import', async () => {
    const w = world({ afterSave: { record: null } });
    const { engine } = makeEngine(w);
    const template = {
      Resources: { Keep: { Type: SSM, Properties: { Type: 'String', Value: 'k' } } },
      Outputs: { Imported: { Value: { 'Fn::ImportValue': 'Shared' } } },
    } as unknown as CloudFormationTemplate;
    const error = await engine.deploy(STACK, template).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportedProducerRetiredError);
    expect((error as Error).message).toContain("This deploy's changes are in place");
  });

  it('reads the top-level lock too for a nested producer record', async () => {
    const w = world();
    const nested = `${PRODUCER}~Child`;
    const { engine, lockManager, backend: b } = makeEngine(w);
    b.listStacks.mockResolvedValue([{ stackName: nested, region: REGION }]);
    const getState = b.getState.getMockImplementation()!;
    b.getState.mockImplementation(async (name: string, ...rest: unknown[]) =>
      name === nested ? getState(PRODUCER, ...(rest as [])) : getState(name, ...(rest as []))
    );
    lockManager.getLockInfo.mockImplementation(async (name: string) =>
      name === PRODUCER && w.saves > 0 ? destroyLock() : null
    );
    await expect(engine.deploy(STACK, importing('R'))).rejects.toBeInstanceOf(
      ImportedProducerRetiredError
    );
    expect(lockManager.getLockInfo.mock.calls.map((c) => c[0]).sort()).toEqual([nested, PRODUCER].sort());
  });

  it('starts each deploy of a reused engine without the previous refusal', async () => {
    const w = world({ afterSave: { lock: destroyLock() } });
    const { engine } = makeEngine(w);
    await expect(engine.deploy(STACK, importing('R'))).rejects.toBeInstanceOf(
      ImportedProducerRetiredError
    );
    w.lockInfo = null;
    w.saves = 0;
    w.afterSave = {};
    await expect(engine.deploy(STACK, importing('R'))).resolves.toBeDefined();
  });
});
