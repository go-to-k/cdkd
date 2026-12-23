/**
 * go-to-k/cdkd#8968 through `DeployEngine.deploy`: the create is wired to the leftover it may meet,
 * and what it deleted reaches both journal writers.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

const TYPE = 'AWS::EC2::VPCEndpoint';
const STACK = 'create-over-leftover-wiring';
const LEFT = 'vpce-0aaaaaaaaaaaaaaaa';
const MADE = 'vpce-0bbbbbbbbbbbbbbbb';

const refused = (logicalId: string): ProvisioningError =>
  new ProvisioningError(
    `Failed to create VPC endpoint ${logicalId}`,
    TYPE,
    logicalId,
    undefined,
    Object.assign(new Error('refused'), {
      name: 'InvalidParameter',
      $fault: 'client',
      $metadata: { httpStatusCode: 400 },
    })
  );

const leftover = {
  logicalId: 'Vpce',
  changeType: 'CREATE',
  resourceType: TYPE,
  physicalId: LEFT,
  provisionedBy: 'sdk',
  physicalIdRecoveredFromError: true,
  attemptedProperties: {},
};
const segment = { timestamp: 1, runId: 'r1', reason: 'interrupted', operations: [], failedOperations: [leftover] };

function setup(ids: string[]) {
  const calls: string[] = [];
  let refusals = 1;
  const provider = {
    create: vi.fn(async (logicalId: string) => {
      calls.push(`create ${logicalId}`);
      if (logicalId === 'Later' || refusals-- > 0) throw refused(logicalId);
      return { physicalId: MADE, attributes: {} };
    }),
    update: vi.fn(),
    delete: vi.fn(async (_logicalId: string, physicalId: string) => {
      calls.push(`delete ${physicalId}`);
    }),
  };
  const changes = new Map(
    ids.map((logicalId) => [
      logicalId,
      {
        logicalId,
        changeType: 'CREATE',
        resourceType: TYPE,
        desiredProperties: {},
        propertyChanges: [],
      } as unknown as ResourceChange,
    ])
  );
  const append = vi.fn(async (..._args: unknown[]) => undefined);
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({
        state: {
          version: 8,
          stackName: STACK,
          region: 'us-east-1',
          resources: {},
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      })),
      saveState: vi.fn(async () => 'e1'),
      stackRef: vi.fn((name: string, region: string) => `${name} (${region})`),
      stackInstanceIdForFirstWrite: vi.fn(async () => '00000000-0000-4000-8000-000000000000'),
      listStacks: vi.fn(async () => []),
      appendRollbackJournalSegment: append,
      deleteRollbackJournal: vi.fn(async () => undefined),
      loadRollbackJournal: vi.fn(async () => ({ segments: [structuredClone(segment)] })),
      purgeRollbackJournalVersions: vi.fn(async () => undefined),
      rollbackJournalReadAbsent: vi.fn(() => false),
      warmConnections: vi.fn(async () => undefined),
      popRollbackJournalSegment: vi.fn(async () => 0),
    } as never,
    {
      acquireLockWithRetry: vi.fn(async () => true),
      releaseLock: vi.fn(async () => undefined),
    } as never,
    {
      buildGraph: vi.fn(() => ({})),
      getExecutionLevels: vi.fn(() => ids.map((id) => [id])),
      getDirectDependencies: vi.fn((_graph: unknown, id: string) =>
        id === 'Later' ? ['Vpce'] : []
      ),
    } as never,
    {
      calculateDiff: vi.fn(async () => changes),
      hasChanges: vi.fn(() => true),
      filterByType: vi.fn((all: Map<string, ResourceChange>, type: string) =>
        [...all.values()].filter((c) => c.changeType === type)
      ),
    } as never,
    {
      getProvider: vi.fn(() => provider),
      getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
      getRegisteredTypes: vi.fn(() => []),
      getCloudControlProvider: vi.fn(() => provider),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { concurrency: 2, noRollback: true },
    'us-east-1'
  );
  const template = {
    Resources: Object.fromEntries(ids.map((id) => [id, { Type: TYPE, Properties: {} }])),
  } as CloudFormationTemplate;
  return { deploy: () => engine.deploy(STACK, template), calls, append };
}

describe('a deploy whose create meets its own leftover (go-to-k/cdkd#8968)', () => {
  it('deletes the leftover once, and the success settle does not delete it again', async () => {
    const { deploy, calls } = setup(['Vpce']);
    await deploy();
    expect(calls).toEqual(['create Vpce', `delete ${LEFT}`, 'create Vpce']);
  });

  it('drops the deleted leftover from the journal when a later resource fails', async () => {
    const { deploy, calls, append } = setup(['Vpce', 'Later']);
    await expect(deploy()).rejects.toThrow();
    expect(calls.filter((c) => c.startsWith('delete'))).toEqual([`delete ${LEFT}`]);
    const settled = append.mock.calls.at(-1)![3] as (op: unknown, of: unknown) => boolean;
    expect(settled(leftover, segment)).toBe(true);
    expect(settled({ ...leftover, physicalId: MADE }, segment)).toBe(false);
  });
});
