/** `cdkd rollback --revert-failed` reverts a failed update behind the in-place changes it depends on. */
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
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: vi.fn(),
      config: { region: () => Promise.resolve(region) },
    },
    credentialConfig: {},
    withRegion: (target: string) => clients(target),
    destroy: vi.fn(),
  });
  return {
    AwsClients: vi.fn(() => clients('us-east-1')),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
    getAwsClients: vi.fn(() => clients('us-east-1')),
  };
});
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../../../src/provisioning/resource-name.js', () => ({
  fallbackNamePathFor: () => undefined,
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
const SERVICE = 'AWS::ECS::Service';
const row = (
  resourceType: string,
  physicalId: string,
  dependencies: string[] = [],
  properties: Record<string, unknown> = {}
) => ({
  physicalId,
  resourceType,
  properties,
  attributes: {},
  dependencies,
  provisionedBy: 'sdk' as const,
});
const updated = (logicalId: string, previousState: ReturnType<typeof row>) => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: previousState.resourceType,
  provisionedBy: 'sdk',
  physicalId: previousState.physicalId,
  previousState,
  properties: { ...previousState.properties, Value: 'new' },
  oldResourceRetained: false,
});

/** The service reaches the parameter through an unchanged definition, and a policy through its role. */
function install(changed: readonly string[]) {
  const old = {
    Param: row('AWS::SSM::Parameter', 'param', [], { Value: 'old' }),
    Policy: row('AWS::IAM::ManagedPolicy', 'policy', [], { Value: 'old', Roles: ['role'] }),
  };
  const service = row(SERVICE, 'svc', ['Role', 'Def'], { Value: 'old' });
  const queue = row('AWS::SQS::Queue', 'queue');
  const operations = [
    { logicalId: 'Queue', changeType: 'CREATE', resourceType: queue.resourceType, provisionedBy: 'sdk', physicalId: 'queue' },
    ...Object.entries(old)
      .filter(([id]) => changed.includes(id))
      .map(([id, record]) => updated(id, record)),
  ];
  const now = Object.fromEntries(
    Object.entries(old).map(([id, record]) => [
      id,
      changed.includes(id) ? { ...record, properties: { ...record.properties, Value: 'new' } } : record,
    ])
  );
  const record = {
    version: 15,
    stackName: STACK,
    region: REGION,
    resources: {
      ...now,
      Role: row('AWS::IAM::Role', 'role'),
      Def: row('AWS::ECS::TaskDefinition', 'def:1', ['Param']),
      Queue: queue,
      Svc: service,
    },
    outputs: {},
    lastModified: 1,
  } as unknown as StackState;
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
          operations,
          failedOperations: [
            {
              logicalId: 'Svc',
              changeType: 'UPDATE',
              resourceType: SERVICE,
              provisionedBy: 'sdk',
              physicalId: 'svc',
              previousState: structuredClone(service),
              attemptedProperties: { Value: 'new' },
              reads: ['Role', 'Def'],
            },
          ],
        },
      ],
    }),
    saveState: vi.fn(async (..._args: unknown[]) => 'etag-2'),
    addRollbackJournalEvidence: vi.fn(async () => undefined),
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

describe('cdkd rollback --revert-failed: a failed update and the in-place changes behind it', () => {
  let calls: string[];
  beforeEach(() => {
    vi.clearAllMocks();
    calls = [];
    provider.update.mockImplementation(async (logicalId: string, physicalId: string) => {
      calls.push(`update ${logicalId}`);
      return { physicalId, wasReplaced: false, attributes: {} };
    });
    provider.delete.mockImplementation(async (logicalId: string) => {
      calls.push(`delete ${logicalId}`);
    });
  });

  it.each([
    ['a parameter it reaches through an unchanged resource', ['Param']],
    ["its role's policy", ['Policy']],
    ['both', ['Param', 'Policy']],
  ])('restores %s, then the update, and only then deletes', async (_label, changed) => {
    install(changed);
    await rollbackCommand(STACK, {
      yes: true,
      stateBucket: 'b',
      region: REGION,
      revertFailed: true,
    } as unknown as Parameters<typeof rollbackCommand>[1]);
    expect(calls.slice(0, changed.length).sort()).toEqual(changed.map((id) => `update ${id}`));
    expect(calls.slice(changed.length)).toEqual(['update Svc', 'delete Queue']);
  });
});
