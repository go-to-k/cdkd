/**
 * go-to-k/cdkd#8255, driven through `DeployEngine.deploy`: an in-place update
 * of a parent (an SDK provider that reports no sent keys) re-reads an
 * undeclared key the earlier capture recorded empty with another writer's
 * value, and the saved record names it in `undeclaredWrittenKeys`; a
 * replacement names nothing. Pins the wiring from the update path's own-write
 * mark through the drain to the saved record (no AWS call is added).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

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
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const REGION = 'us-east-1';
const STACK = 'undeclared-written-stack';
const CLUSTER = 'AWS::ECS::Cluster';
const V1 = { ClusterName: 'c', ClusterSettings: [{ Name: 'containerInsights', Value: 'disabled' }] };
const V2 = { ClusterName: 'c', ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }] };
/** The read after the update: a capacity provider another writer attached. */
const READ = { ...V2, CapacityProviders: ['cp-managed-instances'] };

type Provider = Record<string, ReturnType<typeof vi.fn>>;
type Backend = Record<'getState' | 'saveState' | 'listStacks', ReturnType<typeof vi.fn>>;

function provider(): Provider {
  return {
    create: vi.fn(() => Promise.resolve({ physicalId: 'c', attributes: {} })),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn().mockResolvedValue(READ),
    update: vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
    ),
  };
}

function makeEngine(p: Provider, b: Backend, provisionedBy: 'cc-api' | 'sdk') {
  return new DeployEngine(
    b as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(p),
      getProviderFor: vi.fn().mockReturnValue({ provider: p, provisionedBy }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: false, captureObservedState: true },
    REGION,
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
}

function backend(resources: Record<string, ResourceState>): Backend {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources,
  };
  return {
    getState: vi.fn().mockResolvedValue({ state: structuredClone(state), etag: 'e' }),
    saveState: vi.fn().mockResolvedValue('e2'),
    listStacks: vi.fn().mockResolvedValue([]),
  };
}

const savedRecord = (b: Backend): ResourceState => {
  for (const call of b.saveState.mock.calls.slice().reverse()) {
    for (const arg of call) {
      const r = (arg as { resources?: Record<string, ResourceState> })?.resources?.['R'];
      if (r !== undefined) return r;
    }
  }
  throw new Error('no saved record R');
};

const recorded = (): Record<string, ResourceState> => ({
  R: {
    physicalId: 'c',
    resourceType: CLUSTER,
    provisionedBy: 'sdk',
    properties: V1,
    observedProperties: { ...V1, CapacityProviders: [] },
    attributes: {},
    dependencies: [],
  },
});

const template: CloudFormationTemplate = { Resources: { R: { Type: CLUSTER, Properties: V2 } } };

beforeEach(() => vi.clearAllMocks());

describe('an in-place update names another writer\'s undeclared key (#8255)', () => {
  it('names CapacityProviders and keeps the read as the baseline', async () => {
    const p = provider();
    const b = backend(recorded());
    await makeEngine(p, b, 'sdk').deploy(STACK, template);
    expect(p.update).toHaveBeenCalledTimes(1);
    const saved = savedRecord(b);
    expect(saved.undeclaredWrittenKeys).toEqual(['CapacityProviders']);
    expect(saved.observedProperties).toEqual(READ);
  });

  it('a provider-side replacement names nothing', async () => {
    const p = provider();
    p.update = vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: true, attributes: {} })
    );
    const b = backend(recorded());
    await makeEngine(p, b, 'sdk').deploy(STACK, template);
    expect(savedRecord(b).undeclaredWrittenKeys).toBeUndefined();
  });
});
