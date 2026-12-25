/**
 * go-to-k/cdkd#8870: the deploy engine's wiring of the used-asset check. The gc marker HEAD runs
 * beside the post-lock state read, never after it; a gone asset refuses before any provider call
 * or save; a nested child and a run using no cdkd-storage asset make no call.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const sdk = vi.hoisted(() => ({ assetHead: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('../../../src/utils/logger.js', () => {
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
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
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return { ...actual, S3Client: vi.fn(() => ({ send: sdk.assetHead, destroy: vi.fn() })) };
});

import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { UsedAssetLedger } from '../../../src/assets/used-assets.js';
import { resetRefactorMarkerReadsForTest } from '../../../src/state/refactor-marker.js';
import type { DeployEngineOptions } from '../../../src/deployment/deploy-engine/options.js';

const STACK = 'S';
const REGION = 'us-east-1';
const template: CloudFormationTemplate = {
  Resources: {
    Fn: { Type: 'AWS::SSM::Parameter', Properties: { Value: 's3://cdkd-assets/code.zip' } },
  },
};

let markerHead: ReturnType<typeof vi.fn>;
let stateBackend: Record<string, unknown> & {
  getState: ReturnType<typeof vi.fn>;
  saveState: ReturnType<typeof vi.fn>;
};
let provider: Record<string, ReturnType<typeof vi.fn>>;

const loaded = () => ({
  state: {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      Fn: {
        resourceType: 'AWS::SSM::Parameter',
        physicalId: 'p',
        properties: { Value: 'old' },
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  },
  etag: 'etag-old',
});

function used(): UsedAssetLedger {
  const l = new UsedAssetLedger({ assetBucket: 'cdkd-assets', containerRepo: 'cdkd-repo' }, Date.now() - 1000);
  l.noteFile('cdkd-assets', 'code.zip', REGION);
  return l;
}

beforeEach(() => {
  resetRefactorMarkerReadsForTest();
  markerHead = vi.fn(async () => {
    throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
  });
  stateBackend = {
    getState: vi.fn(async () => loaded()),
    saveState: vi.fn().mockResolvedValue('etag-new'),
    ensureClientForBucket: async () => undefined,
    ownerParam: async () => ({}),
    s3Client: { send: markerHead },
    config: { bucket: 'cdkd-state', prefix: 'cdkd' },
  };
  provider = {
    create: vi.fn().mockResolvedValue({ physicalId: 'p' }),
    update: vi.fn().mockResolvedValue({ physicalId: 'p' }),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn().mockResolvedValue(undefined),
    readCurrentState: vi.fn().mockResolvedValue({}),
  };
  sdk.assetHead.mockResolvedValue({});
});

function makeEngine(options: Partial<DeployEngineOptions>): DeployEngine {
  return new DeployEngine(
    stateBackend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['Fn']]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      reportSdkUnwiredDecisions: vi.fn(),
      getEffectivePropertiesFn: vi.fn().mockReturnValue(undefined),
    } as never,
    options as DeployEngineOptions,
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

const doneNow = () => ({
  ETag: '"m"',
  LastModified: new Date(),
  Metadata: { 'cdkd-gc-state': 'done', 'cdkd-gc-heartbeat': String(Date.now()) },
});

describe('deploy engine: used-asset check wiring (go-to-k/cdkd#8870)', () => {
  it('sends the marker HEAD while the state read is still pending', async () => {
    let headSent!: () => void;
    const sent = new Promise<void>((r) => (headSent = r));
    markerHead.mockImplementation(async () => {
      headSent();
      throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    });
    stateBackend.getState.mockImplementation(async () => {
      const timeout = new Promise<'serial'>((r) => setTimeout(() => r('serial'), 500));
      if ((await Promise.race([sent.then(() => 'joined' as const), timeout])) === 'serial') {
        throw new Error('the gc marker HEAD did not run beside the state read');
      }
      return loaded();
    });
    await makeEngine({ usedAssets: used() }).deploy(STACK, template);
    const head = markerHead.mock.calls[0]![0] as HeadObjectCommand;
    expect(head.input.Key).toBe('_cdkd-gc/us-east-1.json');
    expect(provider.update).toHaveBeenCalled();
  });

  it('refuses before any provider call or save when a gc deleted an asset the run uses', async () => {
    markerHead.mockResolvedValue(doneNow());
    sdk.assetHead.mockRejectedValue(
      Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } })
    );
    await expect(makeEngine({ usedAssets: used() }).deploy(STACK, template)).rejects.toMatchObject({
      code: 'ASSET_DELETED_BY_GC',
    });
    for (const fn of Object.values(provider)) expect(fn).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('deploys when the re-checked assets are still there', async () => {
    markerHead.mockResolvedValue(doneNow());
    await makeEngine({ usedAssets: used() }).deploy(STACK, template);
    expect(sdk.assetHead).toHaveBeenCalledTimes(1);
    expect(provider.update).toHaveBeenCalled();
  });

  it.each([
    ['a run using no cdkd-storage asset', {}],
    ['a nested child', { usedAssets: used(), parentStackInfo: { parentStack: 'P', parentLogicalId: 'C', parentRegion: REGION }, parameters: {} }],
  ])('makes no marker call for %s', async (_label, options) => {
    markerHead.mockResolvedValue(doneNow());
    sdk.assetHead.mockRejectedValue(new Error('must not be called'));
    await makeEngine(options).deploy(STACK, template);
    expect(markerHead).not.toHaveBeenCalled();
    expect(sdk.assetHead).not.toHaveBeenCalled();
  });
});
