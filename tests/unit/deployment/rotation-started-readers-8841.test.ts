import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { carriedNotHeldByConsumers } from '../../../src/deployment/deploy-engine/consumer-held-superseded.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { stateSchemaVersionFor } from '../../../src/types/state.js';
import {
  ORPHAN_HELD_ROTATION,
  refuseOrphanedHeldRotations,
} from '../../../src/deployment/rollback-executor/orphan-targets.js';
import {
  ACCESS_KEY_HELD_SKIP_REASON,
  accessKeyDeleteRefusal,
  noteOwnAccessKey,
  recordStackAccessKeys,
  stackRecordsAccessKey,
  strippableAccessKey,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8841: a rotated access key's rollback keeps the new key whenever any operation of
 * the failed deploy that reads its secret started, by every journaled source, with no AWS read and
 * no KMS call; the kept key is recorded held for those readers.
 */

const logs = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const rec = (...a: unknown[]): void => {
    logs.lines.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' '));
  };
  const l = { debug: rec, info: rec, warn: rec, error: rec, setLevel: vi.fn() };
  return { getLogger: () => ({ ...l, child: () => l }) };
});
const iam = vi.hoisted(() => ({ send: vi.fn(), calls: [] as string[] }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    iam: { send: iam.send, config: { region: () => Promise.resolve('us-east-1') } },
    credentialConfig: { profile: 'rotation-started-readers-8841' },
  }),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
const readScans = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../../src/deployment/credential-reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/credential-reads.js')>();
  return {
    ...actual,
    credentialReadsOf: (...args: Parameters<typeof actual.credentialReadsOf>) => {
      readScans.count++;
      return actual.credentialReadsOf(...args);
    },
  };
});
const upFront = vi.hoisted(() => ({ refuses: true }));
vi.mock('../../../src/deployment/rollback-executor/replay-scope.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/rollback-executor/replay-scope.js')>();
  return {
    ...actual,
    refuseRemovingOrphanReadersCopy: (
      ...args: Parameters<typeof actual.refuseRemovingOrphanReadersCopy>
    ) => (upFront.refuses ? actual.refuseRemovingOrphanReadersCopy(...args) : undefined),
  };
});

const NEW = 'rotatedSecretValueEXAMPLEonlyForTests0001';
const OLD = 'previousSecretValueEXAMPLEonlyForTests002';
const STACK = 'rotation-stack';
const KEY_PROPS = { UserName: 'u' };
const ROTATED = { ...KEY_PROPS, Serial: 2 };
const GETATT = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };

interface ReaderSpec {
  type: string;
  physicalId: string;
  leaf: string;
  desired: Record<string, unknown>;
  prior: Record<string, unknown>;
  provisionedBy?: 'cc-api';
}
const READERS: Record<string, ReaderSpec> = {
  Param: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/k',
    leaf: 'Value',
    desired: { Name: '/app/k', Type: 'String', Value: GETATT },
    prior: { Name: '/app/k', Type: 'String', Value: SECRET_MASK },
  },
  CcParam: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/cc',
    leaf: 'Value',
    desired: { Name: '/app/cc', Type: 'String', Value: GETATT },
    prior: { Name: '/app/cc', Type: 'String', Value: SECRET_MASK },
    provisionedBy: 'cc-api',
  },
  Secret: {
    type: 'AWS::SecretsManager::Secret',
    physicalId: 'arn:secret',
    leaf: 'SecretString',
    desired: { Name: 'k', SecretString: GETATT },
    prior: { Name: 'k', SecretString: SECRET_MASK },
  },
  Cond: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/c',
    leaf: 'Value',
    desired: { Name: '/app/c', Type: 'String', Value: { 'Fn::If': ['Never', GETATT, 'plain'] } },
    prior: { Name: '/app/c', Type: 'String', Value: 'plain-old' },
  },
  /** A reader whose update succeeds: a completed reader of the rotated key. */
  Ok: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/ok',
    leaf: 'Value',
    desired: { Name: '/app/ok', Type: 'String', Value: GETATT },
    prior: { Name: '/app/ok', Type: 'String', Value: SECRET_MASK },
  },
  /** A completed reader newly reading the key: its revert restores a plain value. */
  Switch: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/switch',
    leaf: 'Value',
    desired: { Name: '/app/switch', Type: 'String', Value: GETATT },
    prior: { Name: '/app/switch', Type: 'String', Value: 'plain-old' },
  },
  /** A resource reading no key, whose update succeeds. */
  Plain: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/plain',
    leaf: 'Value',
    desired: { Name: '/app/plain', Type: 'String', Value: 'new' },
    prior: { Name: '/app/plain', Type: 'String', Value: 'old' },
  },
  Joined: {
    type: 'AWS::SecretsManager::Secret',
    physicalId: 'arn:joined',
    leaf: 'SecretString',
    desired: { Name: 'j', SecretString: { 'Fn::Join': ['', ['{"k":"', GETATT, '"}']] } },
    prior: { Name: 'j', SecretString: SECRET_MASK },
  },
};

describe('rollback of a rotation any of whose readers started (#8841)', () => {
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let ccProvider: Record<string, ReturnType<typeof vi.fn>>;
  let saves: StackState[];
  let segments: RollbackJournalSegment[];
  let backend: Record<string, ReturnType<typeof vi.fn>>;
  /** What AWS holds at each reader's leaf after the failed update. */
  let live: Record<string, string | undefined>;
  let liveType: string;
  let engineRef: DeployEngine | undefined;

  beforeEach(() => {
    logs.lines.length = 0;
    iam.calls.length = 0;
    saves = [];
    segments = [];
    live = { '/app/k': NEW, '/app/cc': NEW };
    liveType = 'String';
    const read = (physicalId: string): Promise<Record<string, unknown>> =>
      Promise.resolve(
        physicalId.startsWith('/app/')
          ? { Name: physicalId, Type: liveType, Value: live[physicalId] }
          : physicalId.startsWith('AKIA')
            ? { UserName: 'u', Status: 'Active' }
            : { Name: 'k' }
      );
    const make = (): Record<string, ReturnType<typeof vi.fn>> => ({
      create: vi.fn().mockImplementation((logicalId: string) =>
        logicalId === 'Key'
          ? Promise.resolve({
              physicalId: 'AKIANEWEXAMPLE',
              attributes: { SecretAccessKey: NEW, Id: 'AKIANEWEXAMPLE' },
              noEchoAttributeNames: ['SecretAccessKey'],
            })
          : Promise.reject(new Error('Other failed'))
      ),
      // Every reader update applies, then reports failure (a timeout after AWS applied it).
      update: vi.fn().mockImplementation((logicalId: string) =>
        logicalId === 'Key'
          ? // An in-place update keeps its id; the plaintext stands in for a pre-#8832 record's.
            Promise.resolve({ physicalId: 'AKIAOLDEXAMPLE', wasReplaced: false, attributes: { SecretAccessKey: NEW } })
          : logicalId === 'Ok' || logicalId === 'Plain' || logicalId === 'Switch'
            ? Promise.resolve({ physicalId: `/app/${logicalId.toLowerCase()}`, wasReplaced: false, attributes: {} })
            : Promise.reject(new Error('RequestTimeout after apply'))
      ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockImplementation(read),
    });
    provider = make();
    ccProvider = make();
    backend = {
      getState: vi.fn(),
      saveState: vi.fn().mockImplementation((_s: string, _r: string, state: StackState) => {
        saves.push(structuredClone(state));
        return Promise.resolve('etag-new');
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi
        .fn()
        .mockImplementation((_s: string, _r: string, segment: RollbackJournalSegment) => {
          segments.push(structuredClone(segment));
          return Promise.resolve();
        }),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    };
  });

  const routed = (provisionedBy: unknown): Record<string, ReturnType<typeof vi.fn>> =>
    provisionedBy === 'cc-api' ? ccProvider : provider;

  function priorOf(readers: readonly string[]): Record<string, ResourceState> {
    return {
      Key: {
        physicalId: 'AKIAOLDEXAMPLE',
        resourceType: 'AWS::IAM::AccessKey',
        properties: KEY_PROPS,
        attributes: { SecretAccessKey: SECRET_MASK, Id: 'AKIAOLDEXAMPLE' },
        noEchoAttributeNames: ['SecretAccessKey'],
      } as ResourceState,
      ...Object.fromEntries(
        readers.map((id) => [
          id,
          {
            physicalId: READERS[id]!.physicalId,
            resourceType: READERS[id]!.type,
            properties: READERS[id]!.prior,
            dependencies: ['Key'],
            noEchoLeaves: [[READERS[id]!.leaf]],
            ...(READERS[id]!.provisionedBy && { provisionedBy: READERS[id]!.provisionedBy }),
          } as ResourceState,
        ])
      ),
    };
  }

  function deploy(
    readers: readonly string[],
    opts: {
      noRollback?: boolean;
      rotate?: boolean;
      keyChange?: 'CREATE' | 'DELETE';
      held?: boolean;
      failPlan?: boolean;
      keyRetainOnReplace?: boolean;
      keyDeletionRetain?: boolean;
      keyDeletionPolicy?: string;
      recreate?: boolean;
      /** The Key row changes Type to a name-adopting type, named. */
      keyTypeTo?: string;
    } = {}
  ): Promise<Error | undefined> {
    const rotate = opts.rotate !== false;
    const prior = priorOf(readers);
    if (opts.keyChange === 'CREATE') delete prior['Key'];
    if (opts.keyRetainOnReplace) prior['Key']!.updateReplacePolicy = 'Retain';
    if (opts.keyDeletionRetain) prior['Key']!.deletionPolicy = 'Retain';
    if (opts.keyDeletionPolicy) prior['Key']!.deletionPolicy = opts.keyDeletionPolicy as never;
    const loaded = {
        version: 18,
        stackName: STACK,
        region: 'us-east-1',
        resources: structuredClone(prior),
        outputs: {},
        lastModified: Date.now(),
        ...(opts.held && {
          supersededResources: [
            {
              logicalId: 'Key',
              supersededAt: 1,
              state: {
                physicalId: 'AKIAHELDEXAMPLE',
                resourceType: 'AWS::IAM::AccessKey',
                provisionedBy: 'sdk',
                properties: { UserName: 'u' },
              },
              heldForCredentialReaders: { holders: [{ logicalId: 'Param' }] },
            },
          ],
        }),
      } as StackState;
    backend['getState']!.mockResolvedValue({ state: loaded, etag: 'etag-old' });
    const keyChange: ResourceChange =
      opts.keyChange === 'DELETE'
        ? {
            logicalId: 'Key',
            changeType: 'DELETE',
            resourceType: 'AWS::IAM::AccessKey',
            currentProperties: KEY_PROPS,
          }
        : opts.keyTypeTo !== undefined
          ? {
              logicalId: 'Key',
              changeType: 'UPDATE',
              resourceType: opts.keyTypeTo,
              desiredProperties: { QueueName: 'renamed-queue' },
              currentProperties: KEY_PROPS,
              propertyChanges: [
                { path: 'QueueName', oldValue: undefined, newValue: 'renamed-queue', requiresReplacement: true },
              ],
            }
          : opts.keyChange === 'CREATE'
        ? {
            logicalId: 'Key',
            changeType: 'CREATE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: ROTATED,
          }
        : {
            logicalId: 'Key',
            changeType: 'UPDATE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: rotate ? ROTATED : { ...KEY_PROPS, Status: 'Inactive' },
            currentProperties: KEY_PROPS,
            propertyChanges: [
              rotate
                ? { path: 'Serial', oldValue: undefined, newValue: 2, requiresReplacement: true }
                : {
                    path: 'Status',
                    oldValue: undefined,
                    newValue: 'Inactive',
                    requiresReplacement: false,
                  },
            ],
          };
    const plan = new Map<string, ResourceChange>([
      ['Key', keyChange],
      ...readers.map((id): [string, ResourceChange] => [
        id,
        {
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: READERS[id]!.type,
          desiredProperties: READERS[id]!.desired,
          currentProperties: READERS[id]!.prior,
          propertyChanges: [
            {
              path: READERS[id]!.leaf,
              oldValue: SECRET_MASK,
              newValue: READERS[id]!.desired[READERS[id]!.leaf],
              requiresReplacement: false,
            },
          ],
        },
      ]),
    ]);
    const engine = (engineRef = new DeployEngine(
      backend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Key'], [...readers]]),
        getDirectDependencies: vi
          .fn()
          .mockImplementation((_d: unknown, id: string) => (readers.includes(id) ? ['Key'] : [])),
      } as never,
      {
        calculateDiff: opts.failPlan
          ? vi.fn().mockRejectedValue(new Error('plan failed'))
          : vi.fn().mockResolvedValue(plan),
        hasChanges: vi.fn().mockReturnValue(true),
        filterByType: vi
          .fn()
          .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
            Array.from(changes.values()).filter((c) => c.changeType === type)
          ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi
          .fn()
          .mockImplementation((args: { provisionedBy?: unknown }) => ({
            provider: routed(args?.provisionedBy),
            provisionedBy: args?.provisionedBy === 'cc-api' ? 'cc-api' : 'sdk',
          })),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      {
        dryRun: false,
        ...(opts.noRollback === true && { noRollback: true }),
        ...(opts.recreate === true && {
          recreateTargets: { stackName: STACK, viaSdkProvider: new Set(['Key']), viaCcApi: new Set() },
        }),
        unsettledRevertWait: { timeoutMs: 20, pollMs: 5 },
      },
      'us-east-1'
    ));
    const template = {
      Conditions: { Never: { 'Fn::Equals': ['a', 'b'] } },
      Resources: {
        ...(opts.keyChange !== 'DELETE' && {
          Key: {
            Type: opts.keyTypeTo ?? 'AWS::IAM::AccessKey',
            Properties: opts.keyTypeTo !== undefined ? { QueueName: 'renamed-queue' } : rotate ? ROTATED : KEY_PROPS,
            ...(opts.keyRetainOnReplace && { UpdateReplacePolicy: 'Retain' }),
            ...(opts.keyDeletionRetain && { DeletionPolicy: 'Retain' }),
            ...(opts.keyDeletionPolicy && { DeletionPolicy: opts.keyDeletionPolicy }),
          },
        }),
        ...Object.fromEntries(
          readers.map((id) => [id, { Type: READERS[id]!.type, Properties: READERS[id]!.desired }])
        ),
      },
    };
    return engine.deploy(STACK, template as never).then(
      () => undefined,
      (e: Error) => e
    );
  }

  const deletedNewKey = (): boolean =>
    [...provider.delete.mock.calls, ...ccProvider.delete.mock.calls].some(
      (c) => c[0] === 'Key' && c[1] === 'AKIANEWEXAMPLE'
    );

  function replayCtx(extra: Partial<RollbackExecutorContext> = {}): RollbackExecutorContext {
    const push = (m: unknown): void => {
      logs.lines.push(String(m));
    };
    const logger = {
      debug: push,
      info: push,
      warn: push,
      error: push,
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    return {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: (args: { provisionedBy?: unknown }) => ({
          provider: routed(args?.provisionedBy),
          provisionedBy: args?.provisionedBy === 'cc-api' ? 'cc-api' : 'sdk',
        }),
        getProvider: () => provider,
      } as unknown as RollbackExecutorContext['providerRegistry'],
      ...extra,
    };
  }

  /** `cdkd rollback` after `--no-rollback`: the journal's segment, replayed. */
  async function journaled(readers: readonly string[]): Promise<{
    ops: CompletedOperation[];
    failed: FailedOperation[];
    state: Record<string, ResourceState>;
  }> {
    const err = await deploy(readers, { noRollback: true });
    expect(err).toBeDefined();
    expect(deletedNewKey()).toBe(false);
    const ops = segments.flatMap((s) => s.operations) as CompletedOperation[];
    const failed = segments.flatMap((s) => s.failedOperations ?? []) as FailedOperation[];
    expect(ops.map((o) => o.logicalId)).toEqual(['Key']);
    expect(failed.map((o) => o.logicalId).sort()).toEqual([...readers].sort());
    logs.lines.length = 0;
    return { ops, failed, state: structuredClone(saves.at(-1)!.resources) };
  }

  /** What the deploy sets on the rotation when `reader`'s op starts. */
  function markRead(ops: CompletedOperation[], reader: string): void {
    const key = ops[0]!;
    key.readerStarted = true;
    key.startedReaders = [...(key.startedReaders ?? []), reader];
  }
  const KEPT = /may have read its new credential/;

  function heldEntry(entries: StackState['supersededResources']) {
    return entries?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE');
  }
  function expectKept(entries: StackState['supersededResources'], holders: string[]): void {
    expect(deletedNewKey(), logs.lines.join('\n')).toBe(false);
    const entry = heldEntry(entries);
    expect(entry?.heldForCredentialReaders?.holders.map((h) => h.logicalId).sort()).toEqual(holders);
    for (const l of logs.lines) expect(l).not.toContain(NEW);
  }

  /** The old key's delete was not confirmed and AWS reports it gone: the old key is re-created. */
  async function oldKeyGone(ops: CompletedOperation[]): Promise<void> {
    (ops[0] as { oldResourceMaySurvive?: string }).oldResourceMaySurvive = 'unconfirmed';
    const { RESOURCE_NOT_FOUND } = await import('../../../src/types/resource/read-state.js');
    const read = provider.readCurrentState.getMockImplementation() as (...args: unknown[]) => unknown;
    provider.readCurrentState.mockImplementation((id: string, ...rest: unknown[]) =>
      id === 'AKIAOLDEXAMPLE' ? Promise.resolve(RESOURCE_NOT_FOUND) : read(id, ...rest)
    );
    provider.create.mockImplementation(() =>
      Promise.resolve({
        physicalId: 'AKIAREMADEEXAMPLE',
        attributes: { Id: 'AKIAREMADEEXAMPLE' },
        noEchoAttributeNames: ['SecretAccessKey'],
      })
    );
  }

  /** A completed reader of the new key after the rotation, its record replaced by a later attempt. */
  function laterReader(
    ops: CompletedOperation[],
    state: Record<string, ResourceState>,
    extra: Partial<CompletedOperation> = {},
    mark = true
  ): void {
    ops.push({
      logicalId: 'Later',
      changeType: 'UPDATE',
      resourceType: 'AWS::SSM::Parameter',
      provisionedBy: 'sdk',
      physicalId: '/app/later-failed-deploy',
      wasReplaced: true,
      previousState: {
        physicalId: '/app/later-before',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        properties: { Name: '/app/later-before', Type: 'String', Value: SECRET_MASK },
        dependencies: ['Key'],
      },
      ...extra,
    } as CompletedOperation);
    if (mark) markRead(ops, 'Later');
    state['Later'] = {
      physicalId: '/app/later-replaced',
      resourceType: 'AWS::SSM::Parameter',
      provisionedBy: 'sdk',
      properties: { Name: '/app/later-replaced', Type: 'String', Value: SECRET_MASK },
      dependencies: ['Key'],
    } as ResourceState;
  }

  async function replay(
    ops: CompletedOperation[],
    state: Record<string, ResourceState>,
    failed: FailedOperation[],
    ctx = replayCtx()
  ): Promise<Pick<StackState, 'supersededResources'>> {
    const host: Pick<StackState, 'supersededResources'> = {};
    await replayRollback(ops, state, STACK, ctx, {
      failedOperations: failed,
      ...segmentCleanupOptions(true, host),
    });
    return host;
  }

  describe('the journal', () => {
    it('the key op is marked, every failed reader carries its reads, and no secret is written', async () => {
      await deploy(['Param', 'Cond', 'Joined'], { noRollback: true });
      const ops = segments.flatMap((s) => s.operations) as CompletedOperation[];
      const failed = segments.flatMap((s) => s.failedOperations ?? []) as FailedOperation[];
      expect(ops[0]!.readersPresent).toBe(true);
      expect(ops[0]!.readerStarted).toBe(true);
      // An Fn::If branch the deploy does not take reads nothing.
      expect(ops[0]!.startedReaders?.slice().sort()).toEqual(['Joined', 'Param']);
      expect(failed.map((f) => f.logicalId).sort()).toEqual(['Cond', 'Joined', 'Param']);
      for (const seg of segments) expect(JSON.stringify(seg)).not.toContain(NEW);
    });

    it('a completed reader of the rotated key marks the rotation too', async () => {
      await deploy(['Ok', 'Param'], { noRollback: true });
      const ops = segments.flatMap((s) => s.operations) as CompletedOperation[];
      expect(ops[0]!.startedReaders).toContain('Ok');
    });

    it('a deploy with no rotation scans no template for credential reads', async () => {
      readScans.count = 0;
      await deploy(['Plain'], { noRollback: true, rotate: false });
      const ops = segments.flatMap((seg) => seg.operations) as CompletedOperation[];
      expect(ops.every((op) => op.readerStarted === undefined)).toBe(true);
      expect(readScans.count).toBe(0);
    });
  });

  describe('automatic rollback', () => {
    it('a failed reader keeps the new key, held for it (v19), whatever AWS holds', async () => {
      live['/app/k'] = OLD;
      const err = await deploy(['Param']);
      expect(err).toBeDefined();
      expectKept(saves.at(-1)!.supersededResources, ['Param']);
      expect(stateSchemaVersionFor(saves.at(-1)!)).toBe(19);
      const line = logs.lines.find((l) => KEPT.test(l));
      expect(line, logs.lines.join('\n')).toContain('Param');
      expect(logs.lines.join('\n')).toContain(
        'aws iam delete-access-key --user-name u --access-key-id AKIANEWEXAMPLE'
      );
      for (const state of saves) expect(JSON.stringify(state)).not.toContain(NEW);
    });

    it('a completed reader keeps the new key, held, though its revert succeeds', async () => {
      await deploy(['Switch', 'Cond']);
      expect(provider.update.mock.calls.filter((c) => c[0] === 'Switch')).toHaveLength(2);
      expectKept(saves.at(-1)!.supersededResources, ['Switch']);
      expect(saves.at(-1)!.resources['Key']!.physicalId).not.toBe('AKIANEWEXAMPLE');
    });

    it('a completed reader whose revert is refused keeps the new key as the record', async () => {
      await deploy(['Ok', 'Cond']);
      expect(deletedNewKey()).toBe(false);
      expect(saves.at(-1)!.resources['Key']!.physicalId).toBe('AKIANEWEXAMPLE');
    });

    it('a reader through Fn::Join keeps the new key', async () => {
      await deploy(['Joined']);
      expectKept(saves.at(-1)!.supersededResources, ['Joined']);
    });

    it('a failed op reading no credential (an untaken Fn::If branch) reverses the rotation', async () => {
      await deploy(['Cond']);
      expect(deletedNewKey()).toBe(true);
      expect(saves.at(-1)!.resources['Key']!.physicalId).not.toBe('AKIANEWEXAMPLE');
      expect(heldEntry(saves.at(-1)!.supersededResources)).toBeUndefined();
    });
  });

  describe("the rollback's scope holds every kept key, so no delete of the operation takes it", () => {
    // The failed deploy created the new key: it is the stack's own, so only a hold refuses it.
    const inScope = <T>(fn: () => Promise<T>): Promise<T> =>
      withStackAccessKeys(false, () => {
        noteOwnAccessKey('AKIANEWEXAMPLE');
        return fn();
      });
    // Held, or let go (a Retain survivor): either way no delete of the operation takes it.
    const held = (): boolean => !strippableAccessKey('AKIANEWEXAMPLE');

    it('a rollback holds the key it keeps, before any arm runs', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      expect(await inScope(async () => (await replay(ops, state, failed), held()))).toBe(true);
    });

    it('with nowhere to record it, the key it keeps is still held', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      const h = await inScope(async () => {
        await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
        return held();
      });
      expect(deletedNewKey()).toBe(false);
      expect(h).toBe(true);
    });

    it.each([
      ['re-adopting the old key', false],
      ['re-creating the old key', true],
    ])('a new key UpdateReplacePolicy: Retain leaves in AWS is held, %s', async (_l, gone) => {
      const { ops, failed, state } = await journaled(['Param']);
      if (gone) await oldKeyGone(ops);
      state['Key']!.updateReplacePolicy = 'Retain';
      upFront.refuses = false;
      let h = false;
      try {
        h = await inScope(async () => {
          await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
          return held();
        });
      } finally {
        upFront.refuses = true;
      }
      expect(deletedNewKey()).toBe(false);
      expect(h).toBe(true);
    });

    it("a deploy's deletes see its state's keys and the key it created, the kept one held", async () => {
      const seen: boolean[][] = [];
      provider.delete!.mockImplementation(() => {
        seen.push([
          strippableAccessKey('AKIAOLDEXAMPLE'),
          strippableAccessKey('AKIAHELDEXAMPLE'),
          stackRecordsAccessKey('AKIAHELDEXAMPLE'),
          stackRecordsAccessKey('AKIANEWEXAMPLE'),
        ]);
        return Promise.resolve(undefined);
      });
      await deploy(['Ok'], { held: true });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]).toEqual([true, false, true, true]);
    });

    it('a pre-noted kept key is held before an earlier arm runs (an --orphan of the key)', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      const h = await inScope(async () => {
        await replayRollback(ops, state, STACK, replayCtx(), {
          failedOperations: failed,
          orphanLogicalIds: new Set(['Key']),
        });
        return held();
      });
      expect(deletedNewKey()).toBe(false);
      expect(h).toBe(true);
    });

    it('a rollback that keeps nothing holds nothing', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      expect(await inScope(async () => (await replay(ops, state, failed), held()))).toBe(false);
    });
  });

  describe('a deploy over a kept key', () => {
    it('warns from state before any other step, even when the deploy then fails', async () => {
      const err = await deploy(['Param'], { held: true, failPlan: true });
      expect(err?.message).toContain('plan failed');
      const line = logs.lines.find((l) => l.includes('AKIAHELDEXAMPLE'));
      expect(line, logs.lines.join('\n')).toContain('is kept');
      expect(line).toContain('aws iam delete-access-key --user-name u --access-key-id AKIAHELDEXAMPLE');
      expect(provider.readCurrentState.mock.calls.some((c) => c[0] === 'AKIAHELDEXAMPLE')).toBe(false);
    });

    // The real key provider asks the scope before deleting (stack-access-keys-8841.test.ts).
    const keyDeleteAsksScope = (): void => {
      provider.delete.mockImplementation((_l: string, id: string) =>
        Promise.resolve(
          accessKeyDeleteRefusal(id, 'u') === undefined
            ? undefined
            : { outcome: 'skipped', reason: ACCESS_KEY_HELD_SKIP_REASON }
        )
      );
    };

    it('a rotation under DeletionPolicy: Retain and UpdateReplacePolicy: Delete deletes its old key', async () => {
      keyDeleteAsksScope();
      expect(await deploy([], { keyDeletionRetain: true })).toBeUndefined();
      expect(provider.delete.mock.calls.some((c) => c[1] === 'AKIAOLDEXAMPLE')).toBe(true);
      await expect(provider.delete.mock.results.at(-1)?.value).resolves.toBeUndefined();
    });

    it('a rotation under UpdateReplacePolicy: Retain keeps its old key', async () => {
      keyDeleteAsksScope();
      expect(await deploy([], { keyRetainOnReplace: true })).toBeUndefined();
      expect(provider.delete.mock.calls.some((c) => c[1] === 'AKIAOLDEXAMPLE')).toBe(false);
    });

    it('warns nothing without a kept key', async () => {
      await deploy(['Param'], { failPlan: true });
      expect(logs.lines.some((l) => l.includes('delete-access-key'))).toBe(false);
    });
  });

  describe('a deploy that keeps the old key under UpdateReplacePolicy: Retain lets it go', () => {
    /** Whether a user delete inside the deploy, after the replacement, could strip the old key. */
    const strippableAfterReplacement = (): { value: boolean | undefined } => {
      const seen: { value: boolean | undefined } = { value: undefined };
      const update = provider.update.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update.mockImplementation((...args: unknown[]) => {
        if (args[0] === 'Plain') seen.value = strippableAccessKey('AKIAOLDEXAMPLE');
        return update(...args);
      });
      return seen;
    };

    it.each([
      ['a replacement (create first)', {}],
      ['--recreate-via-sdk-provider', { recreate: true }],
    ])('%s', async (_l, extra) => {
      const seen = strippableAfterReplacement();
      expect(await deploy(['Plain'], { keyRetainOnReplace: true, ...extra })).toBeUndefined();
      expect(provider.delete.mock.calls.some((c) => c[1] === 'AKIAOLDEXAMPLE')).toBe(false);
      expect(seen.value).toBe(false);
    });

    it('--recreate-via-sdk-provider moving the row to a named type', async () => {
      const seen = strippableAfterReplacement();
      provider['import'] = vi.fn().mockResolvedValue(null);
      expect(
        await deploy(['Plain'], { keyRetainOnReplace: true, recreate: true, keyTypeTo: 'AWS::SQS::Queue' })
      ).toBeUndefined();
      expect(provider.delete.mock.calls.some((c) => c[1] === 'AKIAOLDEXAMPLE')).toBe(false);
      expect(seen.value).toBe(false);
    });

    it('an update the type does not support, replaced instead', async () => {
      const seen = strippableAfterReplacement();
      const update = provider.update.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update.mockImplementation((...args: unknown[]) =>
        args[0] === 'Key'
          ? Promise.reject(
              Object.assign(new Error('update not supported'), {
                name: 'UnsupportedActionException',
                logicalId: 'Key',
              })
            )
          : update(...args)
      );
      expect(
        await deploy(['Plain'], { keyRetainOnReplace: true, rotate: false })
      ).toBeUndefined();
      expect(provider.create.mock.calls.some((c) => c[0] === 'Key')).toBe(true);
      expect(provider.delete.mock.calls.some((c) => c[1] === 'AKIAOLDEXAMPLE')).toBe(false);
      expect(seen.value).toBe(false);
    });

    it('a key whose update this deploy sets to DeletionPolicy: Retain is kept from then on', async () => {
      const seen = { value: undefined as boolean | undefined };
      const update = provider.update.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update.mockImplementation((...args: unknown[]) => {
        if (args[0] === 'Plain') seen.value = strippableAccessKey('AKIAOLDEXAMPLE');
        return update(...args);
      });
      expect(await deploy(['Plain'], { rotate: false, keyDeletionRetain: true })).toBeUndefined();
      expect(saves.at(-1)?.resources['Key']?.deletionPolicy).toBe('Retain');
      expect(seen.value).toBe(false);
    });

    it('an in-place update under RetainExceptOnCreate creates no key: it stays kept', async () => {
      const seen = { value: undefined as boolean | undefined };
      const update = provider.update.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update.mockImplementation((...args: unknown[]) => {
        if (args[0] === 'Plain') seen.value = strippableAccessKey('AKIAOLDEXAMPLE');
        return update(...args);
      });
      expect(
        await deploy(['Plain'], { rotate: false, keyDeletionPolicy: 'RetainExceptOnCreate' })
      ).toBeUndefined();
      expect(seen.value).toBe(false);
    });

    it('without the policy the old key stays the stack own until its delete', async () => {
      const seen = strippableAfterReplacement();
      expect(await deploy(['Plain'])).toBeUndefined();
      expect(seen.value).toBe(true);
    });
  });

  describe('cdkd rollback from the journal', () => {
    it('a failed reader keeps the new key, with and without --revert-failed', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      expectKept((await replay(ops, state, failed)).supersededResources, ['Param']);
    });

    it('--orphan of a rotation a reader may hold is refused before anything runs', async () => {
      const { ops } = await journaled(['Param']);
      expect(() => refuseOrphanedHeldRotations([{ operations: ops }], new Set(['Key']))).toThrow(
        expect.objectContaining({ code: ORPHAN_HELD_ROTATION })
      );
      expect(() => refuseOrphanedHeldRotations([{ operations: ops }], new Set(['Param']))).not.toThrow();
      const unread = [{ ...ops[0]!, readersPresent: true, readerStarted: false, startedReaders: undefined }];
      expect(() => refuseOrphanedHeldRotations([{ operations: unread }], new Set(['Key']))).not.toThrow();
      const unknown = [{ ...ops[0]!, readerStarted: undefined, startedReaders: undefined }];
      expect(() => refuseOrphanedHeldRotations([{ operations: unknown }], new Set(['Key']))).toThrow();
    });

    it.each([
      ['--orphan', 'flag'],
      ['DeletionPolicy: Retain', 'retain'],
    ])('a created key left by %s is let go, though the loaded state records it', async (_l, how) => {
      expect(await deploy(['Param'], { noRollback: true, keyChange: 'CREATE' })).toBeDefined();
      const ops = segments.flatMap((s) => s.operations) as CompletedOperation[];
      const failed = segments.flatMap((s) => s.failedOperations ?? []) as FailedOperation[];
      const state = structuredClone(saves.at(-1)!.resources);
      expect(state['Key']?.physicalId).toBe('AKIANEWEXAMPLE');
      // The loaded copy predates the policy: only the let-go note revokes the key.
      const loaded = { resources: structuredClone(state) } as unknown as StackState;
      if (how === 'retain') state['Key']!.deletionPolicy = 'Retain';
      await withStackAccessKeys(false, async () => {
        recordStackAccessKeys(loaded);
        await replayRollback(ops, state, STACK, replayCtx(), {
          failedOperations: failed,
          ...(how === 'flag' && { orphanLogicalIds: new Set(['Key']) }),
        });
        expect(deletedNewKey()).toBe(false);
        expect(state['Key']).toBeUndefined();
        expect(strippableAccessKey('AKIANEWEXAMPLE')).toBe(false);
      });
    });

    it.each([
      ['re-adopting the surviving old key', false],
      ['re-creating the old key', true],
    ])('a rotation whose new key the rollback keeps under UpdateReplacePolicy: Retain lets it go: %s', async (_l, oldGone) => {
      // A failing resource reading no key: nothing holds the new key.
      const update = provider.update.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update.mockImplementation((...args: unknown[]) =>
        args[0] === 'Plain' ? Promise.reject(new Error('Plain failed')) : update(...args)
      );
      expect(await deploy(['Plain'], { noRollback: true })).toBeDefined();
      const ops = segments.flatMap((x) => x.operations) as CompletedOperation[];
      const failed = segments.flatMap((x) => x.failedOperations ?? []) as FailedOperation[];
      const state = structuredClone(saves.at(-1)!.resources);
      expect(state['Key']?.physicalId).toBe('AKIANEWEXAMPLE');
      const loaded = { resources: structuredClone(state) } as unknown as StackState;
      state['Key']!.updateReplacePolicy = 'Retain';
      if (oldGone) await oldKeyGone(ops);
      await withStackAccessKeys(false, async () => {
        recordStackAccessKeys(loaded);
        await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
        expect(deletedNewKey()).toBe(false);
        expect(state['Key']?.physicalId).toBe(oldGone ? 'AKIAREMADEEXAMPLE' : 'AKIAOLDEXAMPLE');
        expect(strippableAccessKey('AKIANEWEXAMPLE')).toBe(false);
      });
    });

    it('a failed key CREATE left by DeletionPolicy: Retain lets the key it made go', async () => {
      const failedCreate: FailedOperation = {
        logicalId: 'Key',
        changeType: 'CREATE',
        resourceType: 'AWS::IAM::AccessKey',
        provisionedBy: 'sdk',
        physicalId: 'AKIAFAILEDCREATE1',
        physicalIdRecoveredFromError: true,
        deletionPolicy: 'Retain',
        attemptedProperties: { UserName: 'u' },
      };
      await withStackAccessKeys(false, async () => {
        noteOwnAccessKey('AKIAFAILEDCREATE1');
        await replayFailedOperations([failedCreate], {}, STACK, replayCtx());
        expect(provider.delete.mock.calls.some((c) => c[1] === 'AKIAFAILEDCREATE1')).toBe(false);
        expect(strippableAccessKey('AKIAFAILEDCREATE1')).toBe(false);
      });
    });

    describe('a failed key CREATE no record holds', () => {
      const orphan = (): FailedOperation => ({
        logicalId: 'Key',
        changeType: 'CREATE',
        resourceType: 'AWS::IAM::AccessKey',
        provisionedBy: 'sdk',
        physicalId: 'AKIAFAILEDCREATE1',
        physicalIdRecoveredFromError: true,
        attemptedProperties: { UserName: 'u' },
      });
      const deletedOrphan = async (extra: Partial<RollbackExecutorContext>, op = orphan()) => {
        provider.delete.mockImplementation((_l: string, id: string) =>
          Promise.resolve(
            accessKeyDeleteRefusal(id, 'u') === undefined
              ? undefined
              : { outcome: 'skipped', reason: ACCESS_KEY_HELD_SKIP_REASON }
          )
        );
        return withStackAccessKeys(false, async () => {
          await replayFailedOperations([op], {}, STACK, replayCtx(extra)).catch(() => undefined);
          const call = provider.delete.mock.calls.findIndex((c) => c[1] === 'AKIAFAILEDCREATE1');
          return call >= 0 && (await provider.delete.mock.results[call]!.value) === undefined;
        });
      };

      it.each([
        ['the automatic rollback, from its own provider report', { liveRecordsInMemory: true as const }],
        ['cdkd rollback, after the identity check', { foreignHolder: async () => undefined }],
        ['the destroy journal cleanup, proven up front', 'proven'],
      ] as const)('is deleted by %s', async (_l, extra) => {
        const op = orphan();
        const ctx = extra === 'proven' ? { orphanDeleteProven: new Set([op]) } : extra;
        expect(await deletedOrphan(ctx, op)).toBe(true);
      });

      it('is not deleted unproven', async () => {
        expect(await deletedOrphan({})).toBe(false);
        expect(await deletedOrphan({ foreignHolder: async () => ({ kind: 'held', by: 'Other' }) })).toBe(false);
      });
    });

    it('with nowhere to record the kept key, it is still never deleted', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
      expect(deletedNewKey()).toBe(false);
    });

    it.each([
      ['one step', false],
      ['two steps (re-created before a later reader)', true],
    ])(
      'with nowhere to record it and no up-front refusal, the finish step itself keeps it: %s',
      async (_l, twoStep) => {
        const { ops, failed, state } = await journaled(twoStep ? ['Cond'] : ['Param']);
        await oldKeyGone(ops);
        if (twoStep) laterReader(ops, state);
        upFront.refuses = false;
        try {
          await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
        } finally {
          upFront.refuses = true;
        }
        expect(deletedNewKey()).toBe(false);
      }
    );

    it('a late cdkd rollback, after the failed ops replayed, still keeps it', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      provider.update.mockImplementation((_l: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
      );
      const ctx = replayCtx();
      await replayFailedOperations(failed, state, STACK, ctx);
      expectKept((await replay(ops, state, failed, ctx)).supersededResources, ['Param']);
    });

    it('with no reader the rotation reverses (the control)', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      await replay(ops, state, failed);
      expect(deletedNewKey()).toBe(true);
    });

    it.each([
      ['Key then Later (one step)', false],
      ['Key then Later, the old key re-created', true],
    ])('a completed reader after the key: %s', async (_l, gone) => {
      const { ops, failed, state } = await journaled(['Cond']);
      if (gone) await oldKeyGone(ops);
      laterReader(ops, state);
      expectKept((await replay(ops, state, failed)).supersededResources, ['Later']);
    });

    it('a completed reader whose revert fails still keeps it', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      laterReader(ops, state);
      provider.create.mockImplementation((logicalId: string) =>
        logicalId === 'Later' ? Promise.reject(new Error('boom')) : Promise.resolve({ physicalId: 'AKIAREMADEEXAMPLE', attributes: {} })
      );
      expectKept((await replay(ops, state, failed)).supersededResources, ['Later']);
    });

    it('a reader already reverted (skip-already-done) still keeps it', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      laterReader(ops, state);
      state['Later'] = structuredClone(ops.at(-1)!.previousState!);
      expectKept((await replay(ops, state, failed)).supersededResources, ['Later']);
    });

    it('a completed op before the key cannot read the new copy', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      laterReader(ops, state, {}, false);
      ops.unshift(ops.pop()!);
      // Its own dependency still orders it, but it is no started reader of the new copy.
      await replay(ops, state, failed);
      expect(logs.lines.some((l) => KEPT.test(l) && l.includes('Later'))).toBe(false);
    });

    it('a Retain CREATE reader keeps it', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      ops.push({
        logicalId: 'Made',
        changeType: 'CREATE',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        physicalId: '/app/made',
      } as CompletedOperation);
      markRead(ops, 'Made');
      state['Made'] = {
        physicalId: '/app/made',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        properties: { Name: '/app/made', Type: 'String', Value: SECRET_MASK },
        dependencies: ['Key'],
        deletionPolicy: 'Retain',
      } as ResourceState;
      expectKept((await replay(ops, state, failed)).supersededResources, ['Made']);
    });

    it('an UpdateReplacePolicy Retain reader replacement keeps it', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      laterReader(ops, state, { oldResourceRetained: true });
      ops.at(-1)!.previousState!.updateReplacePolicy = 'Retain';
      expectKept((await replay(ops, state, failed)).supersededResources, ['Later']);
    });

    it.each([
      ['a failed CREATE whose physical id was recovered', { physicalIdRecoveredFromError: true }],
      ['a replacement orphan CREATE', { physicalIdRecoveredFromError: true, replacedPhysicalId: '/app/old-fn', replacedResourceType: 'AWS::Lambda::Function' }],
      ['a Retain failed CREATE', { deletionPolicy: 'Retain' }],
    ])('%s reading the key keeps it', async (_l, extra) => {
      const { ops, failed, state } = await journaled(['Cond']);
      const fn = {
        logicalId: 'Fn',
        changeType: 'CREATE',
        resourceType: 'AWS::Lambda::Function',
        provisionedBy: 'sdk',
        physicalId: 'fn-1',
        ...extra,
      } as FailedOperation;
      markRead(ops, 'Fn');
      expectKept((await replay(ops, state, [...failed, fn])).supersededResources, ['Fn']);
    });

    // Codex M38: an older journal carries no marks, whatever its readers' records say.
    it('an older journal (no marks) keeps it, even with no reader record naming the key', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      delete ops[0]!.readersPresent;
      delete ops[0]!.readerStarted;
      delete ops[0]!.startedReaders;
      laterReader(ops, state, {}, false);
      delete ops.at(-1)!.previousState!.dependencies;
      expectKept((await replay(ops, state, failed)).supersededResources, ['UnrecordedReader']);
    });

    it('an unmarked rotation: a later op that started no read of it keeps nothing, though its record names the key', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      laterReader(ops, state, {}, false);
      await replay(ops, state, failed);
      expect(logs.lines.some((l) => KEPT.test(l))).toBe(false);
    });

    it('a malformed mark keeps it', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      laterReader(ops, state, {}, false);
      ops[0]!.readerStarted = 'yes' as never;
      expectKept((await replay(ops, state, failed)).supersededResources, ['UnrecordedReader']);
    });

    // Codex M36/M37: the reader's own entry gone (an import filter, --drop-failed) loses no mark.
    it('the mark keeps it with the reader entry dropped from the replayed ops', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      laterReader(ops, state);
      ops.pop();
      expectKept((await replay(ops, state, failed)).supersededResources, ['Later']);
    });

    it("a nested child's revert keeps a key its published Output reads; outside one it does not", async () => {
      const first = await journaled(['Cond']);
      first.ops[0]!.newCredentialOutputReads = ['Leak'];
      await replay(first.ops, first.state, first.failed, replayCtx({ nestedChildRevert: true }));
      expect(deletedNewKey()).toBe(false);
      provider.delete.mockClear();
      segments.length = 0;
      const second = await journaled(['Cond']);
      second.ops[0]!.newCredentialOutputReads = ['Leak'];
      await replay(second.ops, second.state, second.failed);
      expect(deletedNewKey()).toBe(true);
    });
  });

  describe('the IAM user owning a kept key (real IAM provider)', () => {
    beforeEach(() => {
      iam.send.mockImplementation(async (command: { constructor: { name: string } }) => {
        iam.calls.push(command.constructor.name);
        if (command.constructor.name === 'ListAccessKeysCommand') {
          return { AccessKeyMetadata: [{ AccessKeyId: 'AKIANEWEXAMPLE' }] };
        }
        return {};
      });
    });

    it.each([
      ['replaced', 'UPDATE'],
      ['created', 'CREATE'],
    ])('a user %s in the failed deploy is kept with the key, and recorded on its entry', async (_l, changeType) => {
      const { ops, failed, state } = await journaled(['Param']);
      const userProvider = new IAMUserGroupProvider();
      const userOp = {
        logicalId: 'User',
        changeType,
        resourceType: 'AWS::IAM::User',
        provisionedBy: 'sdk',
        physicalId: 'u2',
        ...(changeType === 'UPDATE' && {
          wasReplaced: true,
          previousState: { physicalId: 'u', resourceType: 'AWS::IAM::User', provisionedBy: 'sdk', properties: {} },
        }),
      } as CompletedOperation;
      ops.unshift(userOp);
      (ops[1]!.previousState as ResourceState).dependencies = ['User'];
      state['User'] = { physicalId: 'u2', resourceType: 'AWS::IAM::User', provisionedBy: 'sdk', properties: {} } as ResourceState;
      state['Key'] = { ...state['Key']!, properties: { UserName: 'u2' }, dependencies: ['User'] };
      const ctx = replayCtx();
      const route = ctx.providerRegistry.getProviderFor.bind(ctx.providerRegistry);
      ctx.providerRegistry.getProviderFor = ((args: { resourceType: string; provisionedBy?: unknown }) =>
        args.resourceType === 'AWS::IAM::User'
          ? { provider: userProvider, provisionedBy: 'sdk' }
          : route(args as never)) as never;
      const host = await replay(ops, state, failed, ctx);
      expect(iam.calls).not.toContain('DeleteAccessKeyCommand');
      expect(iam.calls).not.toContain('DeleteUserCommand');
      // A later deploy deletes it once the key is gone: a created one stays in state (its removal
      // is held), a replaced one is recorded superseded.
      if (changeType === 'CREATE') expect(state['User']?.physicalId).toBe('u2');
      else expect(host.supersededResources?.some((e) => e.logicalId === 'User' && e.state.physicalId === 'u2')).toBe(true);
      expect(heldEntry(host.supersededResources)?.heldForCredentialReaders?.user).toEqual({
        logicalId: 'User',
        userName: 'u2',
      });
    });

    it("with nowhere to record it, a replaced user owning an earlier run's kept key is not deleted", async () => {
      const userProvider = new IAMUserGroupProvider();
      const userOp = {
        logicalId: 'User',
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::User',
        provisionedBy: 'sdk',
        physicalId: 'u2',
        wasReplaced: true,
        previousState: { physicalId: 'u', resourceType: 'AWS::IAM::User', provisionedBy: 'sdk', properties: {} },
      } as CompletedOperation;
      const state: Record<string, ResourceState> = {
        User: { physicalId: 'u2', resourceType: 'AWS::IAM::User', provisionedBy: 'sdk', properties: {} } as ResourceState,
      };
      const ctx = replayCtx({
        supersededResources: [
          {
            logicalId: 'Key',
            supersededAt: 1,
            state: { physicalId: 'AKIANEWEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u2' } },
            heldForCredentialReaders: { holders: [{ logicalId: 'Param' }] },
          } as never,
        ],
      });
      ctx.providerRegistry.getProviderFor = (() => ({ provider: userProvider, provisionedBy: 'sdk' })) as never;
      ctx.providerRegistry.getProvider = (() => userProvider) as never;
      await replayRollback([userOp], state, STACK, ctx, {});
      expect(logs.lines.join('\n')).toContain('which this reversal cannot keep');
      expect(iam.calls).not.toContain('DeleteUserCommand');
      expect(iam.calls).not.toContain('DeleteAccessKeyCommand');
    });
  });
});
