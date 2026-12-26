/** What the deploy engine tells and believes about a property an earlier failed update left unsettled. */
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
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate, UpdateContext } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const KEY = 'TargetGroupAttributes';
const entry = (Key: string, Value: string) => ({ Key, Value });

async function deploy(
  recorded: Record<string, unknown>,
  desired: Record<string, unknown>,
  result: Record<string, unknown> = {},
  cc?: { observed: Record<string, unknown>; reads: Record<string, unknown>[] }
) {
  const saves: StackState[] = [];
  const contexts: UpdateContext[] = [];
  const provider = Object.assign(cc ? Object.create(CloudControlProvider.prototype) : {}, {
    create: vi.fn(),
    update: vi.fn(async (...args: unknown[]) => {
      contexts.push(args[5] as UpdateContext);
      return { physicalId: 'r', wasReplaced: false, ...result };
    }),
    readCurrentState: vi.fn(
      async () =>
        (cc && cc.reads.length > 1 ? cc.reads.shift() : cc?.reads[0]) ?? {
          ...desired,
          [KEY]: [entry('level', 'debug'), entry('idle', '60')],
        }
    ),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  });
  const state = {
    version: 13,
    stackName: 's',
    region: 'us-east-1',
    resources: {
      R: {
        physicalId: 'r',
        resourceType: TYPE,
        properties: recorded,
        ...(cc && { observedProperties: cc.observed }),
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api',
        unsettledProperties: Object.keys(recorded).sort(),
      },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Resources: { R: { Type: TYPE, Properties: desired } },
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
      getExecutionLevels: vi.fn().mockReturnValue([['R']]),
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
    { dryRun: false, noRollback: true },
    'us-east-1'
  );
  await engine.deploy('s', template);
  return { context: contexts[0], record: saves.at(-1)?.resources['R'] };
}

describe('a property an earlier failed update left unsettled (go-to-k/cdkd#8873)', () => {
  const recorded = { Name: 'n', [KEY]: [entry('level', 'info')] };
  const desired = { Name: 'n', [KEY]: [entry('level', 'debug')] };

  it('is settled when the provider confirmed the list AWS reads back with its defaults', async () => {
    const { record } = await deploy(recorded, desired, { confirmedLists: [KEY] });
    expect(record?.unsettledProperties).toBeUndefined();
  });

  it('stays unsettled without that confirmation', async () => {
    const { record } = await deploy(recorded, desired);
    expect(record?.unsettledProperties).toEqual([KEY]);
  });

  it.each([
    ['settles', ['Protocol'], undefined],
    ['keeps', undefined, ['Protocol']],
  ])('%s a Cloud Control value back at its own spelling, held=%s', async (_w, heldNames, kept) => {
    const spelled = { Protocol: 'AWS spells it so' };
    const { record } = await deploy(
      { Protocol: 'HTTP' },
      { Protocol: 'HTTP' },
      heldNames ? { heldNames } : {},
      { observed: spelled, reads: [{ Protocol: 'attempted' }, spelled] }
    );
    expect(record?.unsettledProperties).toEqual(kept);
  });
});
