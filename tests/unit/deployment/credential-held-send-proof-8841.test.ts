/**
 * go-to-k/cdkd#8841: a held credential copy is deleted by the deploy whose completed update of its
 * holder sent the property holding the secret; an update that sent nothing proves nothing.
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

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const STACK = 'held-send-stack';
const REGION = 'us-east-1';
const HELD = 'AKIAHELDEXAMPLE';

const record = (physicalId: string, resourceType: string, properties: Record<string, unknown>) =>
  ({
    physicalId,
    resourceType,
    properties,
    observedProperties: properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  }) as ResourceState;

describe('a completed send proves a held copy\'s holder off it (#8841)', () => {
  let provider: Record<'create' | 'update' | 'delete' | 'getAttribute', ReturnType<typeof vi.fn>>;
  let stateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    provider = {
      create: vi.fn(),
      update: vi.fn((_l: string, physicalId: string) => Promise.resolve({ physicalId, wasReplaced: false })),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
    stateBackend = { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag-new') };
  });

  async function deploy(): Promise<void> {
    const param = { Name: '/app/k', Type: 'String', Value: 'v', Description: 'a' };
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: { Param: record('/app/k', 'AWS::SSM::Parameter', param) },
      supersededResources: [
        {
          logicalId: 'Key',
          supersededAt: 1,
          state: record(HELD, 'AWS::IAM::AccessKey', { UserName: 'u' }),
          heldForCredentialReaders: {
            macs: {},
            holders: [
              {
                logicalId: 'Param',
                resourceType: 'AWS::SSM::Parameter',
                physicalId: '/app/k',
                attribute: 'SecretAccessKey',
                properties: ['Description'],
              },
            ],
          },
        },
      ],
      outputs: {},
      lastModified: 0,
    };
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
    const t: CloudFormationTemplate = {
      Resources: {
        Param: { Type: 'AWS::SSM::Parameter', Properties: { ...param, Description: 'b' } },
      },
    };
    await new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      { dryRun: false } as never,
      REGION,
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    ).deploy(STACK, t);
  }

  const deletedHeld = (): boolean => provider.delete.mock.calls.some((call) => call[1] === HELD);

  it('deletes the held copy after the holder\'s update sent its holding property', async () => {
    await deploy();
    expect(provider.update).toHaveBeenCalled();
    expect(deletedHeld()).toBe(true);
  });

  it.each([
    ['sent nothing', { sentNothing: true }],
    ['left the holding property unsettled', { leftUnsettled: ['Description'] }],
    ['finished partial', { outcome: 'partial', reason: 'r' }],
  ])('keeps the held copy when the update %s', async (_label, extra) => {
    provider.update.mockImplementation((_l: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, ...extra })
    );
    await deploy();
    expect(deletedHeld()).toBe(false);
  });
});
