/**
 * go-to-k/cdkd#9242: `cdkd rollback` saves the `destroyUnsettled` marker naming a record before the
 * delete of the resource it names, and names an in-place revert's keys unsettled in every save
 * until the step's own, so a kill inside either step leaves the next deploy a record it reads in
 * AWS or sends again. Driven through the real command and the real executor.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import { readAtKeyRegion } from '../_state-read-double.js';

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const provider = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
const recorded = vi.hoisted(() => ({ events: [] as Array<Record<string, unknown>> }));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({
    record: (e: Record<string, unknown>) => recorded.events.push(e),
    finalize: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(() => ({})),
}));
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../../../src/provisioning/resource-name.js', () => ({
  fallbackNamePathFor: () => undefined,
  // go-to-k/cdkd#5064 phase 2: a replay binds the record's name generation.
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  explicitNamePropertyFor: () => undefined,
}));

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';

const REGION = 'us-east-1';
const STACK = 'S';
const TYPE = 'AWS::SNS::Topic';

const rec = (physicalId: string, properties: Record<string, unknown> = {}) => ({
  physicalId,
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk' as const,
});

let saved: StackState[];
let atCall: Array<{ call: string; body: StackState | undefined }>;
let refuseSave: (state: StackState) => boolean;

function install(
  ops?: Record<string, unknown>[],
  resources?: StackState['resources'],
  extra: { marker?: StackState['destroyUnsettled']; failedOperations?: Record<string, unknown>[] } = {}
): void {
  const record: StackState = {
    version: 9,
    stackName: STACK,
    region: REGION,
    resources: resources ?? { C: rec('c-1', { Side: 'b' }), U: rec('u-1', { Tag: 'v2' }) },
    outputs: {},
    ...(extra.marker !== undefined && { destroyUnsettled: extra.marker }),
    lastModified: 1,
  };
  const backend = {
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    lockUnderPrefix: vi.fn().mockResolvedValue(false),
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    recordUnderPrefix: vi.fn().mockResolvedValue('absent'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue(readAtKeyRegion(record, REGION)),
    loadRollbackJournal: vi.fn().mockResolvedValue({
      journalVersion: 1,
      stackName: STACK,
      region: REGION,
      segments: [
        {
          operations: ops ?? [
            {
              logicalId: 'C',
              changeType: 'CREATE',
              resourceType: TYPE,
              provisionedBy: 'sdk',
              physicalId: 'c-1',
            },
            {
              logicalId: 'U',
              changeType: 'UPDATE',
              resourceType: TYPE,
              provisionedBy: 'sdk',
              physicalId: 'u-1',
              properties: { Tag: 'v2' },
              previousState: rec('u-1', { Tag: 'v1' }),
            },
          ],
          ...(extra.failedOperations !== undefined && { failedOperations: extra.failedOperations }),
        },
      ],
    }),
    saveState: vi.fn(async (_stack: string, _region: string, state: StackState) => {
      if (refuseSave(state)) throw new Error('AccessDenied: cannot write the state');
      saved.push(structuredClone(state));
      return `etag-${saved.length + 1}`;
    }),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
  };
  setupMock.mockResolvedValue({
    stateBackend: { ...backend, prefix: 'cdkd' },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
}

const opts = () =>
  ({ yes: true, stateBucket: 'b', region: REGION }) as unknown as Parameters<
    typeof rollbackCommand
  >[1];

describe('cdkd rollback leaves a kill inside a step a record the next deploy checks (#9242)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saved = [];
    atCall = [];
    refuseSave = () => false;
    provider.delete.mockImplementation(async (logicalId: string, physicalId: string) => {
      atCall.push({ call: `delete ${logicalId} ${physicalId}`, body: saved.at(-1) });
    });
    provider.update.mockImplementation(async (logicalId: string, physicalId: string) => {
      atCall.push({ call: `update ${logicalId} ${physicalId}`, body: saved.at(-1) });
      return { physicalId, wasReplaced: false, attributes: {} };
    });
  });

  it('marks the created resource before its delete and the revert keys before the update', async () => {
    install();
    await rollbackCommand(STACK, opts());
    const del = atCall.find((c) => c.call === 'delete C c-1');
    const upd = atCall.find((c) => c.call === 'update U u-1');
    expect(del?.body?.resources['C']?.physicalId).toBe('c-1');
    expect(del?.body?.destroyUnsettled?.inFlight).toEqual(['C']);
    expect(upd?.body?.resources['U']?.properties).toEqual({ Tag: 'v2' });
    expect(upd?.body?.resources['U']?.unsettledProperties).toEqual(['Tag']);
    const last = saved.at(-1)!;
    expect(last.resources).not.toHaveProperty('C');
    expect(last.resources['U']?.properties).toEqual({ Tag: 'v1' });
    expect(last.resources['U']).not.toHaveProperty('unsettledProperties');
    expect(last).not.toHaveProperty('destroyUnsettled');
  });

  it("leaves no marker in S3 after a create-first reversal's delete, the run's last step", async () => {
    install([
      {
        logicalId: 'X',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'x-new',
        previousState: rec('x-old', { V: 1 }),
      },
    ], { X: rec('x-new', { V: 2 }) });
    provider.create.mockResolvedValue({ physicalId: 'x-old', attributes: {} });
    await rollbackCommand(STACK, opts());
    expect(atCall.map((c) => c.call)).toContain('delete X x-new');
    const del = atCall.find((c) => c.call === 'delete X x-new');
    expect(del?.body?.destroyUnsettled?.inFlight).toEqual(['X']);
    expect(saved.at(-1)!.resources['X']?.physicalId).toBe('x-old');
    expect(saved.at(-1)).not.toHaveProperty('destroyUnsettled');
  });

  it('a clean rollback re-creating a resource the failed deploy deleted drops its mark (#9437)', async () => {
    install(
      [],
      { L: rec('l-old', { V: 1 }), K: rec('k-1') },
      {
        marker: { since: Date.now(), inFlight: ['K', 'L'], by: 'deploy' },
        failedOperations: [
          {
            logicalId: 'L',
            changeType: 'UPDATE',
            resourceType: TYPE,
            provisionedBy: 'sdk',
            physicalId: 'l-old',
            previousState: rec('l-old', { V: 1 }),
            oldDeletedBeforeCreate: true,
          },
        ],
      }
    );
    provider.create.mockResolvedValue({ physicalId: 'l-new', attributes: {} });
    await rollbackCommand(STACK, opts());
    const last = saved.at(-1)!;
    expect(last.resources['L']?.physicalId).toBe('l-new');
    // The other suspect is no record this rollback re-created: it stays marked.
    expect(last.destroyUnsettled).toMatchObject({ inFlight: ['K'] });
  });

  it('sends no revert whose keys could not be saved unsettled', async () => {
    install();
    refuseSave = (state) => state.resources['U']?.unsettledProperties !== undefined;
    await rollbackCommand(STACK, opts()).catch(() => undefined);
    expect(atCall.map((c) => c.call)).not.toContain('update U u-1');
    expect(saved.every((s) => s.resources['U']?.properties?.['Tag'] === 'v2')).toBe(true);
  });
});
