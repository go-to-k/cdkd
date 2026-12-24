/**
 * go-to-k/cdkd#9108, through the real `DeployEngine`: an update that succeeded but left a name
 * unsettled while its record keeps the value the update replaced (Cloud Control's
 * `[cc-silent-noop]`, or the late-apply confirmation at its bound) records the name in
 * `unsettledReplacedKeys`. A name whose record holds the sent value, an engine-kept name, and a
 * failed update's mark are not recorded there.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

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

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { CloudFormationTemplate, UpdateContext } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::SSM::MaintenanceWindow';
const BEFORE = { Name: 'mw', Schedule: 'cron(0 2 ? * SAT *)', Duration: 2 };
const FAILED = { Name: 'mw', Schedule: 'cron(0 3 ? * SUN *)', Duration: 3 };

async function deploy(
  record: ResourceState,
  update: (context: UpdateContext | undefined, pid: string) => Promise<Record<string, unknown>>,
  options: Record<string, unknown> = {}
): Promise<{ thrown: unknown; saved: StackState | undefined }> {
  const saves: StackState[] = [];
  const provider = {
    create: vi.fn(),
    update: vi.fn(
      async (
        _id: string,
        pid: string,
        _type: string,
        _props: Record<string, unknown>,
        _prev: Record<string, unknown>,
        context?: UpdateContext
      ) => ({ physicalId: pid, wasReplaced: false, ...(await update(context, pid)) })
    ),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  };
  const state = {
    version: 13,
    stackName: 's',
    region: 'us-east-1',
    resources: { Mw: record },
    outputs: {},
    lastModified: 0,
  } as StackState;
  const template = {
    Resources: { Mw: { Type: TYPE, Properties: FAILED } },
  } as CloudFormationTemplate;
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state, etag: 'e0' })),
      saveState: vi.fn(async (_s: string, _r: string, saved: StackState) => {
        saves.push(JSON.parse(JSON.stringify(saved)) as StackState);
        return 'etag';
      }),
      getStateIfExists: vi.fn(async () => ({ state, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['Mw']]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false, forceStatefulRecreation: true, ...options },
    'us-east-1'
  );
  let thrown: unknown;
  await engine.deploy('s', template).catch((e: unknown) => {
    thrown = e;
  });
  return { thrown, saved: saves.at(-1) };
}

const recordOf = (extra: Partial<ResourceState> = {}): ResourceState =>
  ({
    physicalId: 'w',
    resourceType: TYPE,
    properties: { ...BEFORE },
    attributes: {},
    dependencies: [],
    ...extra,
  }) as ResourceState;

describe('a success that left names unsettled records which keep the replaced value (go-to-k/cdkd#9108)', () => {
  it('names only the left names whose recorded value is not the sent one', async () => {
    const run = await deploy(recordOf(), async () => ({
      // Schedule is kept at its previous value; Duration is recorded as sent.
      effectiveProperties: { ...FAILED, Schedule: BEFORE.Schedule },
      leftUnsettled: ['Duration', 'Schedule'],
    }));
    expect(run.thrown).toBeUndefined();
    const mw = run.saved?.resources['Mw'];
    expect(mw?.properties).toEqual({ ...FAILED, Schedule: BEFORE.Schedule });
    expect(mw?.unsettledProperties).toEqual(['Duration', 'Schedule']);
    expect(mw?.unsettledReplacedKeys).toEqual(['Schedule']);
  });

  it('a left name recorded as sent (no effectiveProperties) is not named', async () => {
    const run = await deploy(recordOf(), async () => ({ leftUnsettled: ['Duration'] }));
    const mw = run.saved?.resources['Mw'];
    expect(mw?.unsettledProperties).toEqual(['Duration']);
    expect(mw).not.toHaveProperty('unsettledReplacedKeys');
  });

  it('the next update that settles the name drops it', async () => {
    const marked = recordOf({
      unsettledProperties: ['Schedule'],
      unsettledReplacedKeys: ['Schedule'],
    });
    const run = await deploy(marked, async () => ({}));
    const mw = run.saved?.resources['Mw'];
    expect(mw).not.toHaveProperty('unsettledProperties');
    expect(mw).not.toHaveProperty('unsettledReplacedKeys');
  });

  it("an update left unsettled again is named from its own result, not the old record's", async () => {
    const marked = recordOf({
      unsettledProperties: ['Schedule'],
      unsettledReplacedKeys: ['Schedule'],
    });
    const run = await deploy(marked, async () => ({ leftUnsettled: ['Schedule'] }));
    const mw = run.saved?.resources['Mw'];
    expect(mw?.unsettledProperties).toEqual(['Schedule']);
    expect(mw).not.toHaveProperty('unsettledReplacedKeys');
  });

  it("a failed update's mark is not named (--no-rollback keeps the deployed record)", async () => {
    const run = await deploy(
      recordOf(),
      async (context) => {
        context?.markUnsettled?.('Schedule');
        throw markNonRetryable(new Error('refused after a partial write'));
      },
      { noRollback: true }
    );
    expect(run.thrown).toBeDefined();
    const mw = run.saved?.resources['Mw'];
    expect(mw?.unsettledProperties).toEqual(['Schedule']);
    expect(mw).not.toHaveProperty('unsettledReplacedKeys');
  });
});
