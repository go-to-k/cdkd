/**
 * go-to-k/cdkd#8841: a held credential copy is deleted by the deploy whose completed update of its
 * holder DECLARED it wrote the property holding the secret whole; an undeclared write proves
 * nothing. A held check that drops or narrows an entry is saved, a no-change deploy included.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT, stateSchemaVersionFor } from '../../../src/types/state.js';
import { setCredentialRereadDelayMs } from '../../../src/deployment/credential-holder-read.js';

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

vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-ref-lookups.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveSSMReference: vi.fn(async () => ({ value: 'from-ssm', secure: false, type: 'String' })),
}));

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
  let provider: Record<'create' | 'update' | 'delete' | 'getAttribute' | 'readCurrentState', ReturnType<typeof vi.fn>>;
  let stateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    setCredentialRereadDelayMs(0);
    provider = {
      create: vi.fn(),
      update: vi.fn((_l: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false, wroteWholeValuesAt: [['Value']] })
      ),
      readCurrentState: vi.fn(async () => ({})),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
    stateBackend = { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag-new') };
  });

  type Holder = NonNullable<StackState['supersededResources']>[number]['heldForCredentialReaders'];
  const PARAM_HOLDER = {
    logicalId: 'Param',
    resourceType: 'AWS::SSM::Parameter',
    physicalId: '/app/k',
    attribute: 'SecretAccessKey',
    // Positioned at the one member the SSM provider is audited to write whole.
    path: ['Value'],
    properties: ['Value'],
  };

  async function deploy(
    holders: NonNullable<Holder>['holders'] = [PARAM_HOLDER],
    // Undefined drops Value, so the sent leaf is absent and needs no MAC.
    description: unknown = undefined,
    carried?: StackState
  ): Promise<void> {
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
          heldForCredentialReaders: { macs: {}, holders: structuredClone(holders) },
        },
      ],
      outputs: {},
      lastModified: 0,
    };
    stateBackend.getState.mockResolvedValue({ state: carried ?? state, etag: 'etag-old' });
    const t: CloudFormationTemplate = {
      Resources:
        description === null
          ? { Other: { Type: 'AWS::SQS::Queue', Properties: {} } }
          : {
              Param: {
                Type: 'AWS::SSM::Parameter',
                Properties:
                  description === undefined
                    ? { Name: param.Name, Type: param.Type }
                    : typeof description === 'object'
                      ? { Name: param.Name, Type: param.Type, ...(description as object) }
                      : { ...param, Description: description },
              },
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

  const saved = (): StackState | undefined =>
    stateBackend.saveState.mock.calls.at(-1)?.[2] as StackState | undefined;

  const deletedHeld = (): boolean => provider.delete.mock.calls.some((call) => call[1] === HELD);

  it('deletes the held copy after the holder\'s update sent its holding property', async () => {
    await deploy();
    expect(provider.update).toHaveBeenCalled();
    expect(deletedHeld()).toBe(true);
  });

  const taintOfSaved = (state: StackState | undefined) =>
    state?.supersededResources?.[0]?.heldForCredentialReaders?.holders[0]?.tainted;

  it.each([
    ['a Join', { 'Fn::Join': ['', ['{{res', 'olve:ssm:/src}}']] }],
    ['a Sub', { 'Fn::Sub': ['{{${v}:ssm:/src}}', { v: 'resolve' }] }],
  ])('a reference %s assembles in the written member taints the holder, saved before the send', async (_l, assembled) => {
    await deploy(undefined, { Value: assembled });
    expect(provider.update.mock.calls[0]![3]).toMatchObject({ Value: 'from-ssm' });
    expect(deletedHeld()).toBe(false);
    expect(taintOfSaved(saved())).toBe(true);
    const ahead = stateBackend.saveState.mock.calls.findIndex((c) => taintOfSaved(c[2] as StackState) === true);
    expect(ahead).toBeGreaterThanOrEqual(0);
    expect(stateBackend.saveState.mock.invocationCallOrder[ahead]).toBeLessThan(
      provider.update.mock.invocationCallOrder[0]!
    );
  });

  it('an assembled reference outside the written member neither taints nor blocks the proof', async () => {
    await deploy(undefined, { Description: { 'Fn::Join': ['', ['{{res', 'olve:ssm:/src}}']] } });
    expect(provider.update.mock.calls[0]![3]).toMatchObject({ Description: 'from-ssm' });
    expect(deletedHeld()).toBe(true);
  });

  it('an already tainted holder is not saved again before the send', async () => {
    await deploy([{ ...PARAM_HOLDER, tainted: true }], { Value: { 'Fn::Join': ['', ['{{res', 'olve:ssm:/src}}']] } });
    const before = stateBackend.saveState.mock.invocationCallOrder.filter(
      (order) => order < provider.update.mock.invocationCallOrder[0]!
    );
    expect(before).toEqual([]);
  });

  it('keeps the held copy when the value sent at the position cannot be checked against the MAC', async () => {
    // The hold carries no MAC here, so a sent string answers unknown; only an absent leaf proves.
    await deploy(undefined, 'b');
    expect(provider.update).toHaveBeenCalled();
    expect(deletedHeld()).toBe(false);
  });

  it.each([
    ['declared no write (unknown)', { wroteWholeValuesAt: undefined, sentTopLevelKeys: ['Value'] }],
    ['declared another property', { wroteWholeValuesAt: [['Description']] }],
    ['sent nothing', { sentNothing: true }],
    ['left the holding property unsettled', { leftUnsettled: ['Value'] }],
    ['finished partial', { outcome: 'partial', reason: 'r' }],
  ])('keeps the held copy when the update %s', async (_label, extra) => {
    provider.update.mockImplementation((_l: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, ...extra })
    );
    await deploy();
    expect(deletedHeld()).toBe(false);
  });

  it('a no-change deploy saves the drop of a held copy AWS reports gone (no delete, v19 cleared)', async () => {
    provider.readCurrentState.mockImplementation(async (id: string) =>
      id === HELD ? (await import('../../../src/types/resource/read-state.js')).RESOURCE_NOT_FOUND : {}
    );
    await deploy([{ logicalId: 'Out', attribute: 'SecretAccessKey' }], 'a');
    expect(provider.update).not.toHaveBeenCalled();
    expect(deletedHeld()).toBe(false);
    expect(provider.readCurrentState.mock.calls.filter((c) => c[0] === HELD)).toHaveLength(2);
    expect(stateBackend.saveState).toHaveBeenCalled();
    expect(saved()?.supersededResources ?? []).toEqual([]);
    expect(stateSchemaVersionFor(saved()!)).toBeLessThan(19);
  });

  it('a holder proven off is dropped from the saved entry, so a later deploy keeps the proof', async () => {
    const other = { ...PARAM_HOLDER, logicalId: 'Other', physicalId: '/app/o' };
    await deploy([PARAM_HOLDER, other]);
    expect(deletedHeld()).toBe(false);
    const entry = saved()?.supersededResources?.[0];
    expect(entry?.heldForCredentialReaders?.holders.map((h) => h.logicalId)).toEqual(['Other']);
  });

  it('a reader removed from the template counts as gone from the next deploy', async () => {
    const { RESOURCE_NOT_FOUND } = await import('../../../src/types/resource/read-state.js');
    let paramDeleted = false;
    provider.create.mockResolvedValue({ physicalId: 'q', attributes: {} });
    provider.delete.mockImplementation(async (_l: string, id: string) => {
      if (id === '/app/k') paramDeleted = true;
    });
    provider.readCurrentState.mockImplementation(async (id: string) =>
      id === '/app/k' && paramDeleted ? RESOURCE_NOT_FOUND : {}
    );
    const routed = { ...PARAM_HOLDER, provisionedBy: 'sdk' as const };
    await deploy([routed], null);
    expect(paramDeleted).toBe(true);
    expect(deletedHeld()).toBe(false);
    const next = saved()!;
    expect(next.supersededResources).toHaveLength(1);
    await deploy([routed], null, next);
    expect(deletedHeld()).toBe(true);
  });
});
