/**
 * Each remover of a journal segment carries what its rollback kept in state onto the older
 * segments it leaves: the automatic rollback's pop, `cdkd rollback`'s pop, and a nested child's
 * revert across the child's segments.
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
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const replayRollback = vi.hoisted(() => vi.fn());
vi.mock('../../../src/deployment/rollback-executor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/rollback-executor.js')>()),
  replayRollback,
}));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  type RollbackDeps,
  performRollback,
} from '../../../src/deployment/deploy-engine/rollback.js';
import { popCarryingMoves } from '../../../src/cli/commands/rollback/deferred-readers.js';
import {
  keptCreatesFor,
  withKeptCreatesRun,
} from '../../../src/deployment/rollback-executor/kept-creates-run.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Topic';
const clean = {
  failures: 0,
  warnings: 0,
  skipped: 0,
  interrupted: false,
  orphaned: [],
  rolledBackCreates: [],
};

const previousState: StackState = {
  version: 10,
  stackName: 'S',
  region: 'us-east-1',
  resources: {},
  outputs: {},
  lastModified: 0,
};

function rollbackDeps(): RollbackDeps {
  return {
    options: { eventRecorder: { runId: 'run-1' } },
    recordedImports: () => [],
    resumedCreates: () => new Map(),
    recordedOutputReads: () => [],
    crossStackReadKeyNormalizer: () => (name: string) => name,
  } as unknown as RollbackDeps;
}

describe('the automatic rollback returns what it kept (#9400)', () => {
  it('per stack record, a nested child revert included', async () => {
    replayRollback.mockImplementation(async () => {
      keptCreatesFor('S').add('T');
      keptCreatesFor('S~Child').add('U');
      return clean;
    });
    const result = await performRollback(rollbackDeps(), [], {}, 'S', previousState);
    expect(result.keptCreates && Object.fromEntries(result.keptCreates)).toEqual({
      S: new Set(['T']),
      'S~Child': new Set(['U']),
    });
  });

  it('returns no field when nothing was kept', async () => {
    replayRollback.mockResolvedValue(clean);
    const result = await performRollback(rollbackDeps(), [], {}, 'S', previousState);
    expect(result).not.toHaveProperty('keptCreates');
  });
});

async function failedDeploy(saveFailsAfterRollback: boolean) {
  let replayed = false;
  replayRollback.mockImplementation(async () => {
    keptCreatesFor('s').add('T');
    replayed = true;
    return clean;
  });
  const provider = {
    create: vi.fn(),
    update: vi.fn(async () => {
      throw markNonRetryable(new Error('ValidationException: refused'));
    }),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  };
  const record: ResourceState = {
    physicalId: 'x-1',
    resourceType: TYPE,
    properties: { DisplayName: 'one' },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };
  const state = {
    version: 15,
    stackName: 's',
    region: 'us-east-1',
    resources: { X: record },
    outputs: {},
    lastModified: 0,
  } as StackState;
  const template = {
    Resources: { X: { Type: TYPE, Properties: { DisplayName: 'two' } } },
  } as unknown as CloudFormationTemplate;
  let failed = false;
  const saveState = vi.fn(async () => {
    if (saveFailsAfterRollback && replayed && !failed) {
      failed = true;
      throw Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
        name: 'PreconditionFailed',
      });
    }
    return 'etag';
  });
  const popRollbackJournalSegment = vi.fn();
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state, etag: 'e0' })),
      saveState,
      readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: 'e-own' })),
      stackRef: (stack: string, region: string) => `${stack} (${region})`,
      getStateIfExists: vi.fn(async () => ({ state, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment,
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['X']]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false },
    'us-east-1'
  );
  await expect(engine.deploy('s', template)).rejects.toBeDefined();
  return { popRollbackJournalSegment, failed: () => failed };
}

describe('the automatic rollback pops its segment carrying them (#9400)', () => {
  it('hands them to the pop that leaves the older kept segments', async () => {
    const run = await failedDeploy(false);
    expect(run.popRollbackJournalSegment).toHaveBeenCalledOnce();
    expect(run.popRollbackJournalSegment.mock.calls[0]![4]).toEqual({ s: ['T'] });
  });

  it('hands them on when the save after the rollback lands only on its retry', async () => {
    const run = await failedDeploy(true);
    expect(run.failed()).toBe(true);
    expect(run.popRollbackJournalSegment).toHaveBeenCalledOnce();
    expect(run.popRollbackJournalSegment.mock.calls[0]![4]).toEqual({ s: ['T'] });
  });
});

describe("cdkd rollback's pop carries the run's kept creates (#9400)", () => {
  it('passes the bound run by default, every record name', async () => {
    const backend = { popRollbackJournalSegment: vi.fn().mockResolvedValue(1) };
    await withKeptCreatesRun(async () => {
      keptCreatesFor('S').add('T');
      keptCreatesFor('S~Child').add('U');
      await popCarryingMoves(backend, 'S', 'us-east-1', new Map(), new Set());
    });
    expect(backend.popRollbackJournalSegment.mock.calls[0]![4]).toEqual({
      S: ['T'],
      'S~Child': ['U'],
    });
  });
});
