/**
 * go-to-k/cdkd#9194: a force-quit or killed `cdkd destroy` keeps records of
 * resources AWS already deleted, marked by `destroyUnsettled`. The next deploy
 * reads each suspect record in AWS: a gone one is re-created, a present one
 * kept, an unreadable one refuses the deploy, and the marker is cleared once
 * every read settles. Without the marker the deploy reads nothing extra.
 * Harness from `deploy-engine-termination-protection.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { resetRefactorMarkerReadsForTest } from '../../../src/state/refactor-marker.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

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

const printing = vi.hoisted(() => ({ depth: 0, readsInside: 0 }));
vi.mock('../../../src/deployment/resource-secrets-scope.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/resource-secrets-scope.js')>();
  return {
    ...actual,
    withPrintingSecrets: ((bag: never, fn: () => unknown) =>
      actual.withPrintingSecrets(bag, () => {
        printing.depth++;
        const out = fn();
        const leave = (): void => void printing.depth--;
        Promise.resolve(out).then(leave, leave);
        return out;
      })) as typeof actual.withPrintingSecrets,
  };
});

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const STACK = 'S';
const REGION = 'us-east-1';

const row = () => ({
  resourceType: 'AWS::SSM::Parameter',
  physicalId: 'p',
  properties: { Value: 'x' },
  attributes: {},
  dependencies: [],
});

function makeState(patch: Partial<StackState>): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: { Kept: row() } as never,
    outputs: {},
    lastModified: 0,
    ...patch,
  };
}

const template: CloudFormationTemplate = {
  Resources: { Kept: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
};


const savedStates = (save: ReturnType<typeof vi.fn>) =>
  save.mock.calls.map((c) => c[2] as StackState);

describe('cdkd deploy after an interrupted destroy (go-to-k/cdkd#9194)', () => {
  let stateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };
  let provider: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRefactorMarkerReadsForTest();
    stateBackend = { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag-new') };
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'p' }),
      update: vi.fn().mockResolvedValue({ physicalId: 'p' }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn().mockResolvedValue(undefined),
      readCurrentState: vi.fn().mockResolvedValue({}),
    };
  });

  function makeEngine(options: Record<string, unknown> = {}): DeployEngine {
    return new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Kept']]),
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
      options,
      REGION,
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
  }



  const observed = () => ({ ...row(), observedProperties: { Value: 'x' } });
  const marked = (patch: Partial<StackState> = {}) =>
    makeState({
      resources: { Kept: observed() } as never,
      destroyUnsettled: { since: 1 },
      ...patch,
    });

  it('CONTROL: without the marker a no-change deploy reads nothing and saves nothing', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ resources: { Kept: observed() } as never }),
      etag: 'e',
    });
    await makeEngine().deploy(STACK, template);
    expect(provider.readCurrentState).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('re-creates a record AWS reports gone and saves without the marker', async () => {
    stateBackend.getState.mockResolvedValue({ state: marked(), etag: 'e' });
    provider.readCurrentState.mockResolvedValueOnce(RESOURCE_NOT_FOUND);
    await makeEngine().deploy(STACK, template);
    // The second read is the created resource's observed-state capture.
    expect(provider.readCurrentState.mock.calls[0]![0]).toBe('p');
    expect(provider.create).toHaveBeenCalledTimes(1);
    const saved = savedStates(stateBackend.saveState);
    expect(saved.at(-1)!.resources['Kept']).toBeDefined();
    expect(saved.some((s) => Object.hasOwn(s, 'destroyUnsettled'))).toBe(false);
  });

  it('the re-create takes the next name generation', async () => {
    stateBackend.getState.mockResolvedValue({
      state: marked({ stackInstanceId: '11111111-1111-4111-8111-111111111111' }),
      etag: 'e',
    });
    provider.readCurrentState.mockResolvedValueOnce(RESOURCE_NOT_FOUND);
    await makeEngine().deploy(STACK, template);
    const saved = savedStates(stateBackend.saveState).at(-1)!;
    expect(saved.resources['Kept']?.nameGeneration).toBe(1);
  });

  it('reads a nested row through its child state record', async () => {
    const childRow = { ...observed(), resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn' };
    stateBackend.getState.mockImplementation(async (name: string) =>
      name === STACK
        ? { state: marked({ resources: { Kept: observed(), Child: childRow } as never }), etag: 'e' }
        : { state: makeState({ stackName: name, destroyUnsettled: { since: 1 } }), etag: 'c' }
    );
    provider.readCurrentState.mockResolvedValue({ Value: 'x' });
    // go-to-k/cdkd#9207: only a declared suspect refuses on an unreadable read.
    const declaring: CloudFormationTemplate = {
      Resources: {
        ...template.Resources,
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } },
      },
    };
    await expect(makeEngine().deploy(STACK, declaring)).rejects.toMatchObject({
      code: 'DEPLOY_DESTROY_UNSETTLED_UNREADABLE',
    });
    expect(stateBackend.getState).toHaveBeenCalledWith(`${STACK}~Child`, REGION);
  });

  it('keeps a record AWS still reports and clears the marker on the no-change save', async () => {
    stateBackend.getState.mockResolvedValue({ state: marked(), etag: 'e' });
    provider.readCurrentState.mockResolvedValue({ Value: 'x' });
    await makeEngine().deploy(STACK, template);
    expect(provider.create).not.toHaveBeenCalled();
    expect(stateBackend.saveState).toHaveBeenCalledTimes(1);
    const saved = savedStates(stateBackend.saveState)[0]!;
    expect(saved.resources['Kept']).toBeDefined();
    expect(Object.hasOwn(saved, 'destroyUnsettled')).toBe(false);
  });

  it('reads each suspect inside its printing-secrets scope', async () => {
    stateBackend.getState.mockResolvedValue({ state: marked(), etag: 'e' });
    printing.readsInside = 0;
    provider.readCurrentState.mockImplementationOnce(async () => {
      if (printing.depth > 0) printing.readsInside++;
      return { Value: 'x' };
    });
    await makeEngine().deploy(STACK, template);
    expect(printing.readsInside).toBe(1);
  });

  it('refuses before any write when a suspect record cannot be read', async () => {
    stateBackend.getState.mockResolvedValue({ state: marked(), etag: 'e' });
    provider.readCurrentState.mockRejectedValue(new Error('AccessDenied'));
    await expect(makeEngine().deploy(STACK, template)).rejects.toMatchObject({
      code: 'DEPLOY_DESTROY_UNSETTLED_UNREADABLE',
    });
    expect(provider.create).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('--dry-run reconciles in memory and writes nothing', async () => {
    stateBackend.getState.mockResolvedValue({ state: marked(), etag: 'e' });
    provider.readCurrentState.mockResolvedValue(RESOURCE_NOT_FOUND);
    await makeEngine({ dryRun: true }).deploy(STACK, template);
    expect(provider.readCurrentState).toHaveBeenCalledTimes(1);
    expect(provider.create).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });
});
