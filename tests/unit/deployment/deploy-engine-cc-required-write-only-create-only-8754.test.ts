/**
 * go-to-k/cdkd#8754: an in-place update through Cloud Control of a type whose
 * top-level `required` list holds a write-only create-only key (a DataZone
 * project's `DomainIdentifier`) fails whatever it changes. `cdkd deploy`
 * refuses it before any provider call, and `cdkd diff` blocks on it.
 *
 * Driven through `DeployEngine.deploy` with the REAL `DiffCalculator`, and
 * through `cdkd diff`'s `computeStackDiff` with the real registry's route.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { CC_UPDATE_REFUSED_MEMBER } from '../../../src/provisioning/cc-update-refused-members.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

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

const providerClasses = await loadProviderClasses();

const REGION = 'us-east-1';
const STACK = 'datazone-stack';
const PROJECT = 'AWS::DataZone::Project';
const PROPS = { DomainIdentifier: 'dzd_abc123', Name: 'p' };

type Provider = Record<string, ReturnType<typeof vi.fn>>;
type Backend = { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

function provider(): Provider {
  return {
    create: vi.fn(),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn().mockResolvedValue(undefined),
    update: vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
    ),
  };
}

function makeEngine(
  p: Provider,
  stateBackend: Backend,
  provisionedBy: 'cc-api' | 'sdk',
  options: Record<string, unknown> = {}
) {
  return new DeployEngine(
    stateBackend as never,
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
    { dryRun: false, ...options },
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

const record = (props: Record<string, unknown>): ResourceState =>
  ({
    physicalId: 'dzd_abc123|prj1',
    resourceType: PROJECT,
    provisionedBy: 'cc-api',
    properties: props,
    attributes: {},
    dependencies: [],
  }) as ResourceState;

function stackState(props: Record<string, unknown>): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources: { R: record(props) },
  };
}

function backend(props: Record<string, unknown>): Backend {
  return {
    getState: vi.fn().mockResolvedValue({ state: stackState(props), etag: 'e' }),
    saveState: vi.fn().mockResolvedValue('e2'),
  };
}

const template = (props: Record<string, unknown>): CloudFormationTemplate => ({
  Resources: { R: { Type: PROJECT, Properties: props } },
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('DeployEngine - a required write-only create-only key on Cloud Control (#8754)', () => {
  it("refuses a DataZone project's Description change before any provider call", async () => {
    const p = provider();
    const stateBackend = backend({ ...PROPS, Description: 'a' });
    let error: (Error & { code?: string }) | undefined;
    try {
      await makeEngine(p, stateBackend, 'cc-api').deploy(
        STACK,
        template({ ...PROPS, Description: 'b' })
      );
    } catch (e) {
      error = e as Error & { code?: string };
    }
    expect(error?.code).toBe(CC_UPDATE_REFUSED_MEMBER);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(error?.message).toContain(
      `Refusing to deploy ${STACK}: an update Cloud Control cannot apply. No resource was changed.`
    );
    expect(error?.message).toContain(
      `R (${PROJECT}): DomainIdentifier is declared, and Cloud Control refuses every in-place update of this type`
    );
    expect(error?.message).toContain('--replace-resource R');
    expect(error?.message).toContain('deploy it with CloudFormation');
    expect(p['update']).not.toHaveBeenCalled();
    expect(p['create']).not.toHaveBeenCalled();
    expect(p['delete']).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('does not refuse the same update on an SDK route', async () => {
    const p = provider();
    await makeEngine(p, backend({ ...PROPS, Description: 'a' }), 'sdk').deploy(
      STACK,
      template({ ...PROPS, Description: 'b' })
    );
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('does not refuse a change of the key itself: a replacement creates the new project', async () => {
    const p = provider();
    p['create']!.mockResolvedValue({ physicalId: 'dzd_other|prj2', attributes: {} });
    // A project is a stateful candidate, so its replacement is confirmed.
    await makeEngine(p, backend(PROPS), 'cc-api', { forceStatefulRecreation: true }).deploy(
      STACK,
      template({ ...PROPS, DomainIdentifier: 'dzd_other' })
    );
    expect(p['create']).toHaveBeenCalledTimes(1);
    expect(p['update']).not.toHaveBeenCalled();
  });
});

describe("cdkd diff blocks the same update through the registry's route (#8754)", () => {
  it('blocks a Cloud Control DataZone project update', async () => {
    const registry = new ProviderRegistry();
    registerAllProviders(registry, providerClasses);
    const state = stackState({ ...PROPS, Description: 'a' });
    const routed = await computeStackDiff(
      state,
      template({ ...PROPS, Description: 'b' }),
      REGION,
      STACK,
      { getState: async () => ({ state, etag: 'e' }) } as never,
      new DiffCalculator(),
      { createRouteOf: (input: never) => registry.getProviderFor(input) } as never
    );
    expect(routed.blocking.join('\n')).toContain(
      'DomainIdentifier is declared, and Cloud Control refuses every in-place update of this type'
    );
    expect(routed.blocking.join('\n')).toContain('cdkd deploy refuses this update before any AWS call.');
  });
});
