import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { ExportIndexStore } from '../../../src/state/export-index-store.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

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

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
// Import the real builder, as the runner classifies by message; use the leaf module, since the
// provider closes an import cycle.
import { nestedStackChildFailureMessage } from '../../../src/provisioning/nested-stack-messages.js';
import {
  getCurrentNestedStackContext,
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';

function nestedCtx(): NestedStackProviderContext {
  return {} as NestedStackProviderContext;
}

const REGION = 'us-east-1';
const NESTED_TYPE = 'AWS::CloudFormation::Stack';

const CHILD_FAILURE_MESSAGE = nestedStackChildFailureMessage('TestStack~Child', 2, 0, false, "cdkd state show 'TestStack~Child'");

function res(extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys-id',
    resourceType: 'AWS::S3::Bucket',
    properties: {},
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

function nestedRes(): ResourceState {
  return res({
    resourceType: NESTED_TYPE,
    physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/TestStack/Child',
  });
}

// makeState must run before makeCtx() (earlier argument): the default getState echoes it for the
// under-lock re-read.
let lastMadeState: StackState | undefined;

function makeState(resources: Record<string, ResourceState>): StackState {
  const state: StackState = {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
  };
  lastMadeState = state;
  return state;
}

describe('runDestroyForStack: a nested-stack child that did not go away (issues #1752 / #1777)', () => {
  const mockSaveState = vi.fn();
  const mockDeleteState = vi.fn();
  const mockProviderDelete = vi.fn();
  const mockRemoveStack = vi.fn();

  function makeCtx() {
    return {
      stateBackend: {
        saveState: mockSaveState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: mockDeleteState,
        getState: vi.fn(async () =>
          lastMadeState ? { state: lastMadeState, etag: 'e' } : null
        ),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({
          provider: {
            delete: mockProviderDelete,
            // Mirrors the real NestedStackProvider; without it the runner retries the delete up to
            // 3 times, unlike production.
            disableOuterRetry: true,
          },
        }),
      } as unknown as ProviderRegistry,
      exportIndexStore: {
        removeStack: mockRemoveStack,
      } as unknown as ExportIndexStore,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      skipConfirmation: true,
    };
  }

  function lastSavedState(): StackState {
    return mockSaveState.mock.calls.at(-1)![2] as StackState;
  }

  // eslint-disable-next-line no-control-regex
  const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');
  const allWarn = (): string =>
    warnSpy.mock.calls.flatMap((c) => stripAnsi(String(c[0])).split('\n')).join('\n');

  beforeEach(() => {
    mockSaveState.mockReset().mockResolvedValue('"etag"');
    mockDeleteState.mockReset().mockResolvedValue(undefined);
    mockRemoveStack.mockReset().mockResolvedValue({ ok: true, heldIn: [] });
    mockProviderDelete.mockReset();
    infoSpy.mockReset();
    warnSpy.mockReset();
  });

  it('a THROWN nested-stack delete keeps the Child row and state.json, and drops the exports the record no longer lists', async () => {
    mockProviderDelete.mockRejectedValue(new Error(CHILD_FAILURE_MESSAGE));

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ Child: nestedRes() }),
      makeCtx()
    );

    expect(result.errorCount).toBe(1);
    expect(result.deletedCount).toBe(0);
    expect(result.skippedCount).toBe(0);

    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(mockRemoveStack).toHaveBeenLastCalledWith('TestStack', REGION, {
      recordIs: 'cleared',
      rewriteIn: [REGION],
    });
    expect(Object.keys(lastSavedState().resources)).toEqual(['Child']);
    expect(lastSavedState().resources['Child']!.physicalId).toBe(
      'arn:cdkd-local:us-east-1:123456789012:nested-stack/TestStack/Child'
    );
    expect(mockProviderDelete).toHaveBeenCalledTimes(1);
  });

  it('the failure message is not mistaken for an already-deleted resource', async () => {
    mockProviderDelete.mockRejectedValue(new Error(CHILD_FAILURE_MESSAGE));

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ Child: nestedRes() }),
      makeCtx()
    );

    expect(result.deletedCount).toBe(0);
    expect(Object.keys(lastSavedState().resources)).toContain('Child');
  });

  it('the last-resort orphan hint names the CHILD state file, never the parent', async () => {
    mockProviderDelete.mockRejectedValue(new Error(CHILD_FAILURE_MESSAGE));

    await runDestroyForStack('TestStack', makeState({ Child: nestedRes() }), makeCtx());

    const warn = allWarn();
    expect(warn).toContain("cdkd state orphan 'TestStack~Child'");
    expect(warn).not.toMatch(/cdkd state orphan TestStack(?![\w~])/);
  });

  it("control: an ordinary failing resource still names THIS stack's file", async () => {
    mockProviderDelete.mockRejectedValue(new Error('AccessDenied on delete'));

    await runDestroyForStack('TestStack', makeState({ Bucket: res() }), makeCtx());

    const warn = allWarn();
    expect(warn).toMatch(/cdkd state orphan TestStack(?![\w~])/);
    expect(warn).not.toContain('TestStack~');
  });

  it('names BOTH targets when a nested-stack row and an ordinary row both fail', async () => {
    mockProviderDelete.mockImplementation((logicalId: string) =>
      Promise.reject(
        new Error(logicalId === 'Child' ? CHILD_FAILURE_MESSAGE : 'AccessDenied on delete')
      )
    );

    await runDestroyForStack(
      'TestStack',
      makeState({ Child: nestedRes(), Bucket: res() }),
      makeCtx()
    );

    const warn = allWarn();
    expect(warn).toContain("cdkd state orphan 'TestStack~Child'");
    expect(warn).toMatch(/cdkd state orphan TestStack(?![\w~])/);
  });

  it('a run with BOTH an error and a skip keeps #1752 guidance for the skipped row', async () => {
    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'Child'
        ? Promise.reject(new Error(CHILD_FAILURE_MESSAGE))
        : Promise.resolve({ outcome: 'skipped', reason: 'malformed physicalId in state' })
    );

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ Child: nestedRes(), Table: res({ resourceType: 'AWS::Glue::Table' }) }),
      makeCtx()
    );

    expect(result.errorCount).toBe(1);
    expect(result.skippedCount).toBe(1);

    const warn = allWarn();
    expect(warn).toContain('were SKIPPED');
    // Assert the whole trailing sequence: checking lines one by one leaves the skipped orphan hint
    // droppable.
    expect(warn.split('\n').slice(-3)).toEqual([
      "Drop the record with: cdkd state orphan 'TestStack~Child' --stack-region us-east-1 --state-bucket test-bucket",
      'Inspect it with: cdkd state show TestStack --stack-region us-east-1 --state-bucket test-bucket',
      'Drop the record with: cdkd state orphan TestStack --stack-region us-east-1 --state-bucket test-bucket',
    ]);
  });

  it('control: an error-only run prints no skipped guidance', async () => {
    mockProviderDelete.mockRejectedValue(new Error(CHILD_FAILURE_MESSAGE));

    await runDestroyForStack('TestStack', makeState({ Child: nestedRes() }), makeCtx());

    const warn = allWarn();
    expect(warn).not.toContain('were SKIPPED');
    expect(warn).not.toMatch(/cdkd state show /);
  });

  it('a SKIPPED nested-stack delete (interrupt / child skip) does the same', async () => {
    mockProviderDelete.mockResolvedValue({
      outcome: 'skipped',
      reason: 'nested stack TestStack~Child was interrupted',
    });

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ Child: nestedRes() }),
      makeCtx()
    );

    expect(result.skippedCount).toBe(1);
    expect(result.deletedCount).toBe(0);
    expect(result.errorCount).toBe(0);
    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(mockRemoveStack).toHaveBeenLastCalledWith('TestStack', REGION, {
      recordIs: 'cleared',
      rewriteIn: [REGION],
    });
    expect(Object.keys(lastSavedState().resources)).toEqual(['Child']);
  });

  it('control: a CLEAN nested-stack delete still drops the row and deletes state + index', async () => {
    mockProviderDelete.mockResolvedValue(undefined);

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ Child: nestedRes() }),
      makeCtx()
    );

    expect(result.deletedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(result.skippedCount).toBe(0);
    expect(mockDeleteState).toHaveBeenCalled();
    expect(mockRemoveStack).toHaveBeenCalledWith('TestStack', REGION);
  });

  it('drops the row and the state when the child left only journaled orphans, still counting them', async () => {
    mockProviderDelete.mockImplementation(async (logicalId: string) => {
      if (logicalId !== 'Child') return undefined;
      const slot = getCurrentNestedStackContext()?.childUnaddressed;
      if (slot) slot.last = { deleteSkipped: 2, updatePartial: 0 };
      return {
        outcome: 'deleted',
        leftInPlace: 'nested stack TestStack~Child left 2 resource(s) a failed deploy created in AWS',
      };
    });

    const record = vi.fn();
    const result = await withNestedStackContext(nestedCtx(), () =>
      runDestroyForStack('TestStack', makeState({ Child: nestedRes(), Bucket: res() }), {
        ...makeCtx(),
        eventRecorder: { record } as never,
      })
    );

    const childEvents = record.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e['logicalId'] === 'Child' && e['eventType'] !== 'RESOURCE_STARTED');
    expect(childEvents.map((e) => e['eventType'])).toEqual(['RESOURCE_SUCCEEDED', 'RESOURCE_SKIPPED']);
    expect(childEvents[1]).toMatchObject({
      reason: 'nested stack TestStack~Child left 2 resource(s) a failed deploy created in AWS',
    });
    expect(childEvents[1]).not.toHaveProperty('physicalId');
    expect(result.deletedCount).toBe(2);
    expect(result.errorCount).toBe(0);
    expect(result.skippedCount).toBe(2);
    expect(result.journaledOrphanSkips).toBe(2);
    expect(mockDeleteState).toHaveBeenCalledWith('TestStack', REGION);
    expect(mockRemoveStack).toHaveBeenCalledWith('TestStack', REGION);
    const info = infoSpy.mock.calls.map((c) => stripAnsi(String(c[0]))).join('\n');
    expect(info).toContain(
      '⚠ Child (AWS::CloudFormation::Stack) deleted (nested stack TestStack~Child left 2 resource(s) a failed deploy created in AWS)'
    );
    expect(info).toContain('Stack TestStack destroyed, with resources left in AWS (2 deleted, 2 skipped');
    expect(allWarn()).toContain('2 resource(s) a failed deploy created were left in AWS');
    expect(allWarn()).not.toContain('State preserved');
  });

  it('names the count itself when the provider reported the slot but no leftInPlace', async () => {
    mockProviderDelete.mockImplementation(async () => {
      const slot = getCurrentNestedStackContext()?.childUnaddressed;
      if (slot) slot.last = { deleteSkipped: 3, updatePartial: 0 };
      return undefined;
    });

    const result = await withNestedStackContext(nestedCtx(), () =>
      runDestroyForStack('TestStack', makeState({ Child: nestedRes() }), makeCtx())
    );

    expect(result.skippedCount).toBe(3);
    const info = infoSpy.mock.calls.map((c) => stripAnsi(String(c[0]))).join('\n');
    expect(info).toContain(
      '⚠ Child (AWS::CloudFormation::Stack) deleted (3 resource(s) a failed deploy created were left in AWS)'
    );
  });

  it('control: a slot written for one row is not read for the next', async () => {
    mockProviderDelete.mockImplementation(async (logicalId: string) => {
      if (logicalId === 'Child') {
        const slot = getCurrentNestedStackContext()?.childUnaddressed;
        if (slot) slot.last = { deleteSkipped: 1, updatePartial: 0 };
        return { outcome: 'deleted', leftInPlace: 'nested stack TestStack~Child left 1 resource(s)' };
      }
      return undefined;
    });

    const result = await withNestedStackContext(nestedCtx(), () =>
      runDestroyForStack(
        'TestStack',
        makeState({ Child: nestedRes(), A: res(), B: res({ physicalId: 'phys-b' }) }),
        makeCtx()
      )
    );

    expect(result.deletedCount).toBe(3);
    expect(result.skippedCount).toBe(1);
    expect(result.journaledOrphanSkips).toBe(1);
  });

  it('a failed child does not stop a sibling from being deleted, but the sibling stays trimmed', async () => {
    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'Child'
        ? Promise.reject(new Error(CHILD_FAILURE_MESSAGE))
        : Promise.resolve(undefined)
    );

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ Child: nestedRes(), Bucket: res() }),
      makeCtx()
    );

    expect(result.errorCount).toBe(1);
    expect(result.deletedCount).toBe(1);
    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(Object.keys(lastSavedState().resources)).toEqual(['Child']);
  });
});
