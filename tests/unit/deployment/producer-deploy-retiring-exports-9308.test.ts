/**
 * go-to-k/cdkd#9308, through the real `DeployEngine` and `LockManager`: a producer deploy that
 * removes or changes an export names it in its lock before its consumer scan, and the lock keeps
 * the name until it is released, after the save that drops the export. An ordinary deploy makes no
 * extra S3 call.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

const log = vi.hoisted(() => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => fns,
  };
  return fns;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => log }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { LockManager } from '../../../src/state/lock-manager.js';
import { ExportInUseError, LockError } from '../../../src/utils/error-handler.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { FakeLockS3, s3Status } from '../state/_fake-lock-s3.js';

const REGION = 'us-east-1';
const KEY = `cdkd/Producer/${REGION}/lock.json`;
const SSM = 'AWS::SSM::Parameter';

async function deploy(opts: {
  /** The template's export of `Shared`: kept, its value changed, or removed. */
  shared: 'kept' | 'changed' | 'removed';
  consumerImports?: boolean;
  dryRun?: boolean;
  failListing?: boolean;
}) {
  const s3 = new FakeLockS3();
  const events: string[] = [];
  const lockBody = (): string => JSON.stringify(s3.body(KEY)?.retiringExports ?? null);
  s3.onCall = (call, key) => {
    if (key === KEY) events.push(call);
  };
  const producer: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'Producer',
    region: REGION,
    resources: {
      Param: {
        physicalId: 'p',
        resourceType: SSM,
        properties: { Type: 'String', Value: 'one' },
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      },
    },
    outputs: { Shared: 'one', Kept: 'k' },
    exportNames: ['Shared', 'Kept'],
    lastModified: 0,
  } as StackState;
  const consumer = {
    imports: [
      {
        sourceStack: 'Producer',
        sourceRegion: REGION,
        exportName: opts.consumerImports === true ? 'Shared' : 'Kept',
      },
    ],
  };
  const template = {
    Resources: { Param: { Type: SSM, Properties: { Type: 'String', Value: 'one' } } },
    Outputs: {
      ...(opts.shared !== 'removed' && {
        Shared: { Value: opts.shared === 'changed' ? 'two' : 'one', Export: { Name: 'Shared' } },
      }),
      Kept: { Value: 'k', Export: { Name: 'Kept' } },
    },
  } as unknown as CloudFormationTemplate;
  const listStacks = vi.fn(async () => {
    events.push(`scan retiring=${lockBody()}`);
    return [
      { stackName: 'Producer', region: REGION },
      { stackName: 'Consumer', region: REGION },
    ];
  });
  const getState = vi.fn(async (name: string) =>
    name === 'Producer' ? { state: producer, etag: 'e0' } : { state: consumer, etag: 'c0' }
  );
  const saveState = vi.fn(async (_name: string, _region: string, state: StackState) => {
    events.push(`save exports=${JSON.stringify(state.exportNames)} retiring=${lockBody()}`);
    return 'etag';
  });
  const provider = {
    create: vi.fn(),
    update: vi.fn(async (_l: string, pid: string) => ({ physicalId: pid, attributes: {} })),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  };
  const lockManager = new LockManager(
    s3.client(),
    { bucket: 'b', prefix: 'cdkd' },
    { disableRenewal: true }
  );
  if (opts.failListing === true) {
    const put = lockManager.putLockObject.bind(lockManager);
    lockManager.putLockObject = async (key, info, condition) => {
      if (info.retiringExports !== undefined) throw s3Status('InternalError', 500);
      return put(key, info, condition);
    };
  }
  const engine = new DeployEngine(
    {
      getState,
      listStacks,
      saveState,
      getStateIfExists: vi.fn(async () => ({ state: producer, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    lockManager,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['Param']]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: opts.dryRun === true },
    REGION
  );
  let thrown: unknown;
  await engine.deploy('Producer', template).catch((e: unknown) => {
    thrown = e;
  });
  return { events, thrown, s3, listStacks };
}

describe('a producer deploy names the exports it retires in its lock (#9308)', () => {
  it.each(['removed', 'changed'] as const)(
    'an export it %s is listed before the scan and until the release',
    async (shared) => {
      const run = await deploy({ shared });
      expect(run.thrown).toBeUndefined();
      const puts = run.events.filter((e) => e === 'PutObjectCommand');
      expect(puts).toHaveLength(2);
      const scan = run.events.indexOf('scan retiring=["Shared"]');
      expect(scan).toBeGreaterThan(run.events.lastIndexOf('PutObjectCommand'));
      const finalSave = run.events.findLastIndex((e) => e.startsWith('save '));
      expect(run.events[finalSave]).toBe(
        `save exports=${JSON.stringify(shared === 'removed' ? ['Kept'] : ['Shared', 'Kept'])} retiring=["Shared"]`
      );
      expect(run.events.indexOf('DeleteObjectCommand')).toBeGreaterThan(finalSave);
      expect(run.s3.body(KEY)).toBeUndefined();
    }
  );

  it('an ordinary deploy writes the lock once, at its acquisition, and never scans', async () => {
    const run = await deploy({ shared: 'kept' });
    expect(run.thrown).toBeUndefined();
    expect(run.events.filter((e) => e.endsWith('Command'))).toEqual([
      'PutObjectCommand',
      'DeleteObjectCommand',
    ]);
    expect(run.listStacks).not.toHaveBeenCalled();
  });

  it('a dry run lists nothing in the lock', async () => {
    const run = await deploy({ shared: 'removed', dryRun: true });
    expect(run.events.filter((e) => e === 'PutObjectCommand')).toHaveLength(1);
    expect(run.events.some((e) => e.startsWith('scan retiring=null'))).toBe(true);
  });

  it('a refused deploy keeps the name listed through its scan and then releases the lock', async () => {
    const run = await deploy({ shared: 'removed', consumerImports: true });
    expect(run.thrown).toBeInstanceOf(ExportInUseError);
    expect(run.events).toContain('scan retiring=["Shared"]');
    expect(run.s3.body(KEY)).toBeUndefined();
  });

  it('stops before the scan when the names cannot be written', async () => {
    const run = await deploy({ shared: 'removed', failListing: true });
    expect(run.thrown).toBeInstanceOf(LockError);
    expect((run.thrown as Error).message).toMatch(/exports this deploy removes or changes/);
    expect(run.listStacks).not.toHaveBeenCalled();
    expect(run.events.some((e) => e.startsWith('save exports=["Kept"]'))).toBe(false);
  });
});
