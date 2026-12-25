/**
 * go-to-k/cdkd#7292: `cdkd rollback` of a job definition update moves its
 * reader to the revision the revert registers, and every save from the job
 * definition's on records the stack outputs with that revision. Driven
 * through the real command and executor.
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
const JD = 'AWS::Batch::JobDefinition';
const PARAM = 'AWS::SSM::Parameter';
const BASE = 'arn:aws:batch:us-east-1:123456789012:job-definition/hunt-jd';

const rec = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  attributes: Record<string, unknown> = {}
) => ({
  physicalId,
  resourceType,
  properties,
  attributes,
  dependencies,
  provisionedBy: 'sdk' as const,
});

const OPS = [
  {
    logicalId: 'Jd',
    changeType: 'UPDATE',
    resourceType: JD,
    provisionedBy: 'sdk',
    physicalId: 'hunt-jd',
    previousState: rec('hunt-jd', JD, { Command: 'v1' }, [], { JobDefinitionArn: `${BASE}:3` }),
    wasReplaced: false,
  },
  {
    logicalId: 'Param',
    changeType: 'UPDATE',
    resourceType: PARAM,
    provisionedBy: 'sdk',
    physicalId: '/p',
    previousState: rec('/p', PARAM, { Value: `${BASE}:3` }, ['Jd']),
    wasReplaced: false,
  },
];

let calls: string[];
let saves: StackState[];

function install(ops: unknown[] = OPS, resources?: StackState['resources']): void {
  const record: StackState = {
    version: 9,
    stackName: STACK,
    region: REGION,
    resources: resources ?? {
      Jd: rec('hunt-jd', JD, { Command: 'v2' }, [], { JobDefinitionArn: `${BASE}:4` }),
      Param: rec('/p', PARAM, { Value: `${BASE}:4` }, ['Jd']),
    },
    // The outputs the deploy before the failed one published.
    outputs: { JobDefinitionArn: `${BASE}:3`, Other: 'plain', ExportJd: `${BASE}:3` },
    exportNames: ['ExportJd'],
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
      segments: [{ operations: structuredClone(ops), failedOperations: [] }],
    }),
    saveState: vi.fn(async (_s: string, _r: string, state: StackState) => {
      saves.push(structuredClone(state));
      return 'etag-2';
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
      listRetiringExports: vi.fn(async () => undefined),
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

describe('cdkd rollback of a job definition revision (#7292)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls = [];
    saves = [];
    provider.update.mockImplementation(
      async (logicalId: string, physicalId: string, _t: string, props: Record<string, unknown>) => {
        calls.push(`update ${logicalId} ${JSON.stringify(props)}`);
        return logicalId === 'Jd'
          ? { physicalId, wasReplaced: false, attributes: { JobDefinitionArn: `${BASE}:5` } }
          : { physicalId, wasReplaced: false };
      }
    );
  });

  it('moves the reader and the recorded outputs to the revision the revert registered', async () => {
    install();
    await rollbackCommand(STACK, {
      yes: true,
      stateBucket: 'b',
      region: REGION,
    } as unknown as Parameters<typeof rollbackCommand>[1]);
    expect(calls).toEqual([
      'update Jd {"Command":"v1"}',
      `update Param {"Value":"${BASE}:5"}`,
    ]);
    // The save right after the job definition's revert already moved them. The save before the
    // first revert names its keys unsettled (go-to-k/cdkd#9242), so it is the step's save.
    expect(saves[0]?.resources['Jd']?.unsettledProperties).toEqual(['Command']);
    const afterRevert = saves.find((s) => s.resources['Jd']?.unsettledProperties === undefined);
    expect(afterRevert?.resources['Jd']?.attributes?.['JobDefinitionArn']).toBe(`${BASE}:5`);
    expect(afterRevert?.outputs).toEqual({
      JobDefinitionArn: `${BASE}:5`,
      Other: 'plain',
      ExportJd: `${BASE}:5`,
    });
    expect(saves.at(-1)?.resources['Param']?.properties['Value']).toBe(`${BASE}:5`);
    expect(saves.at(-1)?.outputs?.['ExportJd']).toBe(`${BASE}:5`);
    // Said once, across every save.
    const exportLines = (logger['warn'] as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('moved export'));
    expect(exportLines).toEqual([
      'S: the rollback moved export ExportJd to the current physical id, revision or address; stacks importing it keep the previous one until they are redeployed.',
    ]);
  });

  it.each<[string, boolean, string[]]>([
    ['only the earlier launch template versions a reader holds', false, ['1']],
    ['them all while a reader is not reverted', true, ['1', '2', '5']],
  ])('keeps %s (#9140)', async (_name, refused, expected) => {
    const LT = 'AWS::EC2::LaunchTemplate';
    const GROUP = 'AWS::AutoScaling::AutoScalingGroup';
    const version = (n: string) => ({ LatestVersionNumber: n });
    const previousState = {
      ...rec('lt-1', LT, { Name: 'v1' }, [], version('5')),
      sameContentVersions: { LatestVersionNumber: { current: '5', earlier: ['1', '2'] } },
    };
    const op = { changeType: 'UPDATE', provisionedBy: 'sdk', wasReplaced: false };
    provider.update.mockImplementation(async (logicalId: string, physicalId: string) => {
      if (logicalId === 'Asg' && refused) throw new Error('refused');
      return { physicalId, wasReplaced: false, ...(logicalId === 'Lt' && { attributes: version('7') }) };
    });
    install(
      [
        { ...op, logicalId: 'Lt', resourceType: LT, physicalId: 'lt-1', previousState },
        { ...op, logicalId: 'Asg', resourceType: GROUP, physicalId: 'g', previousState: rec('g', GROUP, { Version: '1' }, ['Lt']) },
      ],
      {
        Lt: rec('lt-1', LT, { Name: 'v2' }, [], version('6')),
        Asg: rec('g', GROUP, { Version: '6' }, ['Lt']),
      }
    );
    await rollbackCommand(STACK, {
      yes: true,
      stateBucket: 'b',
      region: REGION,
    } as unknown as Parameters<typeof rollbackCommand>[1]).catch(() => undefined);
    const saved = saves.at(-1)!.resources;
    expect(saved['Asg']!.properties['Version']).toBe(refused ? '6' : '1');
    expect(saved['Lt']!.attributes).toEqual(version('7'));
    expect(saved['Lt']!.sameContentVersions).toEqual({
      LatestVersionNumber: { current: '7', earlier: expected },
    });
  });
});
