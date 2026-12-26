import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { carriedNotHeldByConsumers } from '../../../src/deployment/deploy-engine/consumer-held-superseded.js';
import { settleHeldCredentialCopies } from '../../../src/deployment/deploy-engine/credential-held-superseded.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { planRollback } from '../../../src/deployment/rollback-executor.js';
import { actionLabel } from '../../../src/cli/commands/rollback/render.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { stateSchemaVersionFor } from '../../../src/types/state.js';
import {
  ORPHAN_HELD_ROTATION,
  refuseOrphanedHeldRotations,
} from '../../../src/deployment/rollback-executor/orphan-targets.js';
import {
  ACCESS_KEY_HELD_SKIP_REASON,
  accessKeyDeleteRefusal,
  recordStackAccessKeys,
  stackRecordsAccessKey,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { getNestedRevertRun } from '../../../src/deployment/nested-child-journal.js';
import { unsettledKeyHolds } from '../../../src/deployment/unsettled-key-holds.js';
import { pendingHoldRows, RollbackKeyHolds, withPendingHolds } from '../../../src/deployment/pending-key-holds.js';
import { heldAndCurrentKeyIds } from '../../../src/deployment/held-current-keys.js';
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
    // The held-key read goes through the same mock, so counts and answers stay one source.
    const withHeld = <T extends Record<string, ReturnType<typeof vi.fn>>>(p: T) =>
      Object.assign(p, {
        readHeldKey: (id: string, props: unknown) => (p['readCurrentState'] as unknown as (...a: unknown[]) => unknown)(id, 'Key', 'AWS::IAM::AccessKey', props),
        readKeyOwnerId: vi.fn(async (name: string, keyId: string) =>
          name === 'u' && keyId === 'AKIANEWEXAMPLE' ? 'AIDAOWNERU' : undefined
        ),
      });
    provider = withHeld(make());
    ccProvider = withHeld(make());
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
      loadRetainedRecord: vi.fn().mockResolvedValue(null),
      saveRetainedResources: vi.fn().mockResolvedValue(undefined),
      ensureRetainedTombstone: vi.fn().mockResolvedValue(undefined),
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
      /** The current key is also held: a rollback began and never saved its result. */
      unsavedHold?: boolean;
      failPlan?: boolean;
      keyRetainOnReplace?: boolean;
      keyDeletionRetain?: boolean;
      keyDeletionPolicy?: string;
      recreate?: boolean;
      /** The Key row changes Type to a name-adopting type, named. */
      keyTypeTo?: string;
      orphans?: StackState['orphans'];
      dryRun?: boolean;
      parentStack?: string;
      journal?: unknown;
    } = {}
  ): Promise<Error | undefined> {
    const rotate = opts.rotate !== false;
    const prior = priorOf(readers);
    if (opts.keyChange === 'CREATE') delete prior['Key'];
    if (opts.keyRetainOnReplace) prior['Key']!.updateReplacePolicy = 'Retain';
    if (opts.keyDeletionRetain && prior['Key']) prior['Key'].deletionPolicy = 'Retain';
    if (opts.keyDeletionPolicy) prior['Key']!.deletionPolicy = opts.keyDeletionPolicy as never;
    const loaded = {
        version: 18,
        stackName: STACK,
        region: 'us-east-1',
        resources: structuredClone(prior),
        outputs: {},
        lastModified: Date.now(),
        ...(opts.orphans && { orphans: structuredClone(opts.orphans) }),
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
    if (opts.unsavedHold && loaded.resources['Key']) {
      loaded.supersededResources = [
        {
          logicalId: 'Key',
          supersededAt: 1,
          state: structuredClone(loaded.resources['Key']),
          heldForCredentialReaders: { holders: [{ logicalId: 'Fn' }] },
        },
      ];
    }
    backend['getState']!.mockResolvedValue({ state: loaded, etag: 'etag-old' });
    if (opts.journal !== undefined) backend['loadRollbackJournal']!.mockResolvedValue(opts.journal);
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
        listRetiringExports: vi.fn(async () => undefined),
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
        dryRun: opts.dryRun === true,
        ...(opts.noRollback === true && { noRollback: true }),
        ...(opts.recreate === true && {
          recreateTargets: { stackName: STACK, viaSdkProvider: new Set(['Key']), viaCcApi: new Set() },
        }),
        unsettledRevertWait: { timeoutMs: 20, pollMs: 5 },
        ...(opts.parentStack !== undefined && {
          parentStackInfo: { parentStack: opts.parentStack, parentLogicalId: 'Child', parentRegion: 'us-east-1' },
        }),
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
      // The owner's identity is recorded with the hold: a later deploy proves the delete from it.
      expect(heldEntry(saves.at(-1)!.supersededResources)?.heldForCredentialReaders?.ownerUserId).toBe('AIDAOWNERU');
      expect(stateSchemaVersionFor(saves.at(-1)!)).toBe(19);
      const line = logs.lines.find((l) => KEPT.test(l));
      expect(line, logs.lines.join('\n')).toContain('Param');
      expect(logs.lines.join('\n')).toContain(
        'aws iam delete-access-key --user-name u --access-key-id AKIANEWEXAMPLE'
      );
      for (const state of saves) expect(JSON.stringify(state)).not.toContain(NEW);
    });

    /** The rollback's result, not the hold it saves before its first step. */
    const isResultSave = (state: StackState): boolean =>
      JSON.stringify(state).includes('heldForCredentialReaders') && heldAndCurrentKeyIds(state).size === 0;

    it('a held key the failed save cannot record points at journal recovery and moving readers first', async () => {
      backend.saveState.mockImplementation((_s: string, _r: string, state: StackState) =>
        isResultSave(state)
          ? Promise.reject(new Error('SlowDown'))
          : (saves.push(structuredClone(state)), Promise.resolve('etag-new'))
      );
      expect(await deploy(['Param'])).toBeDefined();
      const all = logs.lines.join('\n');
      const line = logs.lines.find((l) => l.includes("the rollback kept for its readers is recorded as kept, but the rollback's result is not"));
      expect(line, all).toBeDefined();
      expect(line).toContain('cdkd rollback');
      expect(line).toContain('move every reader off it first');
      expect(line).toContain('aws iam delete-access-key --user-name u --access-key-id AKIANEWEXAMPLE');
      expect(line!.indexOf('cdkd rollback')).toBeLessThan(line!.indexOf('aws iam delete-access-key'));
      expect(all).not.toContain('AKIANEWEXAMPLE) the rollback left to delete is NOT recorded');
      expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
      expect(segments.length).toBeGreaterThan(0);
    });

    const saved = (): void => {
      backend.saveState.mockImplementation((_s: string, _r: string, state: StackState) => {
        saves.push(structuredClone(state));
        return Promise.resolve('etag-new');
      });
    };
    const slowDown = () => Promise.reject(new Error('SlowDown'));

    it('saves the hold beside the current record before the first rollback step', async () => {
      const order: string[] = [];
      backend.saveState.mockImplementation((_s: string, _r: string, state: StackState) => {
        saves.push(structuredClone(state));
        order.push(heldAndCurrentKeyIds(state).size > 0 ? 'hold' : 'save');
        return Promise.resolve('etag-new');
      });
      const create = provider.create.getMockImplementation() as (...a: unknown[]) => unknown;
      const update = provider.update.getMockImplementation() as (...a: unknown[]) => unknown;
      provider.create.mockImplementation((...a: unknown[]) => (order.push('aws'), create(...a)));
      provider.update.mockImplementation((...a: unknown[]) => (order.push('aws'), update(...a)));
      await deploy(['Switch', 'Cond']);
      const hold = order.indexOf('hold');
      expect(hold).toBeGreaterThan(0);
      expect(order.slice(hold + 1)).toContain('aws');
      const before = saves[order.slice(0, hold + 1).filter((o) => o !== 'aws').length - 1]!;
      expect(before.resources['Key']!.physicalId).toBe('AKIANEWEXAMPLE');
      expect(heldEntry(before.supersededResources)?.heldForCredentialReaders?.holders.map((h) => h.logicalId)).toEqual(['Switch']);
      expect(stateSchemaVersionFor(before)).toBe(19);
      expect(heldAndCurrentKeyIds(saves.at(-1)!).size).toBe(0);
    });

    it.each([
      ['the hold cannot be saved', true, false],
      ['another process wrote the state', true, true],
      ['no rollback journal was written', false, false],
    ])('does not start when %s', async (_l, journaled, foreign) => {
      if (journaled) {
        backend.saveState.mockImplementation((_s: string, _r: string, state: StackState) =>
          heldAndCurrentKeyIds(state).size > 0
            ? Promise.reject(new Error(foreign ? 'PreconditionFailed' : 'SlowDown'))
            : (saves.push(structuredClone(state)), Promise.resolve('etag-new'))
        );
        if (foreign) backend['readOwnStateWrite'] = vi.fn().mockResolvedValue({ kind: 'foreign' });
        backend['stackRef'] = vi.fn().mockReturnValue('S');
      } else {
        backend.appendRollbackJournalSegment.mockImplementation(slowDown);
      }
      expect(await deploy(['Param'])).toBeDefined();
      // Only the deploy's own calls reached AWS, and the state is what the failed deploy left.
      expect(provider.create.mock.calls.filter((c) => c[0] === 'Key')).toHaveLength(1);
      expect(provider.update).toHaveBeenCalledTimes(1);
      expect(provider.delete).not.toHaveBeenCalled();
      expect(saves.at(-1)!.resources['Key']!.physicalId).toBe('AKIANEWEXAMPLE');
      expect(heldEntry(saves.at(-1)!.supersededResources)).toBeUndefined();
      const line = logs.lines.find((l) => l.includes('The automatic rollback did not start'));
      expect(line, logs.lines.join('\n')).toContain('AKIANEWEXAMPLE (Key)');
      expect(line).toContain(journaled ? 'cdkd rollback' : 'No rollback journal was written, so run');
      expect(line).not.toContain(NEW);
      if (journaled) expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
      // The journal it leaves stops no later deploy: nothing was reverted.
      saved();
      expect(unsettledKeyHolds({ segments }, saves.at(-1)!)).toEqual([]);
    });

    it('a rollback holding no key takes no extra save, and starts without a journal', async () => {
      backend.appendRollbackJournalSegment.mockImplementation(slowDown);
      await deploy(['Cond']);
      expect(deletedNewKey()).toBe(true);
      const withoutHold = backend.saveState.mock.calls.length;
      expect(saves.every((st) => heldAndCurrentKeyIds(st).size === 0)).toBe(true);
      backend.saveState.mockClear();
      backend.appendRollbackJournalSegment.mockResolvedValue(undefined);
      await deploy(['Param']);
      // The held run saves its hold first (+1) and sends no delete of the kept key, so no
      // marker save goes before one (-1, go-to-k/cdkd#9242).
      expect(backend.saveState.mock.calls.length).toBe(withoutHold);
    });

    it.each([
      ['written', true],
      ['not written', false],
    ])("tells a nested row's revert that this stack's journal was %s", async (_l, journaled) => {
      if (!journaled) backend.appendRollbackJournalSegment.mockImplementation(slowDown);
      const seen: unknown[] = [];
      const remove = provider.delete.getMockImplementation() as ((...a: unknown[]) => unknown) | undefined;
      provider.delete.mockImplementation((...a: unknown[]) => {
        seen.push(getNestedRevertRun()?.journaled);
        return remove?.(...a) ?? Promise.resolve(undefined);
      });
      await deploy(['Cond']);
      expect(seen).toEqual([journaled]);
    });

    it('saves the hold over the etag it read, and the result over the etag of the hold', async () => {
      const etags: unknown[] = [];
      let n = 0;
      backend.saveState.mockImplementation((_s: string, _r: string, state: StackState, opts?: { expectedEtag?: string }) => {
        saves.push(structuredClone(state));
        etags.push([heldAndCurrentKeyIds(state).size > 0, opts?.expectedEtag]);
        return Promise.resolve(`etag-${++n}`);
      });
      await deploy(['Param']);
      const hold = etags.findIndex((e) => (e as unknown[])[0] === true);
      expect(hold).toBeGreaterThan(0);
      expect(etags[hold]).toEqual([true, `etag-${hold}`]);
      expect(etags[hold + 1]).toEqual([false, `etag-${hold + 1}`]);
    });

    it('starts when the refused hold save turns out to be its own write', async () => {
      let refused = false;
      backend.saveState.mockImplementation((_s: string, _r: string, state: StackState) => {
        if (heldAndCurrentKeyIds(state).size > 0 && !refused) {
          refused = true;
          return Promise.reject(new Error('PreconditionFailed'));
        }
        saves.push(structuredClone(state));
        return Promise.resolve('etag-new');
      });
      backend['readOwnStateWrite'] = vi.fn().mockResolvedValue({ kind: 'own', etag: 'etag-own' });
      await deploy(['Param']);
      expect(refused).toBe(true);
      expectKept(saves.at(-1)!.supersededResources, ['Param']);
      expect(logs.lines.some((l) => l.includes('The automatic rollback did not start'))).toBe(false);
    });

    it('a refused overwrite of the result says the journal is kept', async () => {
      backend.saveState.mockImplementation((_s: string, _r: string, state: StackState) =>
        isResultSave(state)
          ? Promise.reject(new Error('PreconditionFailed'))
          : (saves.push(structuredClone(state)), Promise.resolve('etag-new'))
      );
      backend['readOwnStateWrite'] = vi.fn().mockResolvedValue({ kind: 'foreign' });
      backend['stackRef'] = vi.fn().mockReturnValue('S');
      expect(await deploy(['Param'])).toBeDefined();
      const line = logs.lines.find((l) => l.includes('Failed to save state after rollback'));
      expect(line, logs.lines.join('\n')).toContain('The rollback journal is kept');
      // What is left on S3 is the hold beside the current record: the next command stops on it.
      expect(unsettledKeyHolds({ segments }, saves.at(-1)!)).toEqual([
        { keyId: 'AKIANEWEXAMPLE', logicalId: 'Key' },
      ]);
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
      // The last save drops the hold, so the journal it leaves stops no later operation.
      expect(heldEntry(saves.at(-1)!.supersededResources)).toBeUndefined();
      expect(segments.length).toBeGreaterThan(0);
      expect(unsettledKeyHolds({ segments }, saves.at(-1)!)).toEqual([]);
      expect(await deploy([], { journal: { segments: structuredClone(segments) } })).toBeUndefined();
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
    const inScope = <T>(fn: () => Promise<T>): Promise<T> => withStackAccessKeys(false, fn);
    const held = (): boolean => accessKeyDeleteRefusal('AKIANEWEXAMPLE', 'u') !== undefined;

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

    it.each([
      ['re-adopting the old key', false],
      ['re-creating the old key', true],
    ])('a Retain-left new key it cannot record refuses before any change, %s', async (_l, gone) => {
      const { ops, failed, state } = await journaled(['Param']);
      if (gone) await oldKeyGone(ops);
      state['Key']!.updateReplacePolicy = 'Retain';
      state['Key']!.noEchoLeaves = [['UserName']];
      const before = JSON.stringify(state['Key']);
      upFront.refuses = false;
      let error: unknown;
      try {
        await inScope(() => replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed }));
      } catch (e) {
        error = e;
      } finally {
        upFront.refuses = true;
      }
      const text = String(error ?? logs.lines.join('\n'));
      expect(text).toContain('Not letting go of the new Key');
      expect(JSON.stringify(state['Key'])).toBe(before);
      expect(deletedNewKey()).toBe(false);
      // Nothing is held, so nothing is marked: the `cdkd deploy` the refusal names is not stopped.
      const segment = { timestamp: 1, reason: 'auto-rollback-started', operations: ops, failedOperations: failed };
      expect(unsettledKeyHolds({ segments: [segment] }, { resources: state } as never)).toEqual([]);
      expect(await deploy([], { journal: { segments: [structuredClone(segment)] } })).toBeUndefined();
    });

    it.each([
      ['re-adopting the old key', false],
      ['re-creating the old key', true],
    ])('the hold beats UpdateReplacePolicy: Retain and is recorded across a reload, %s', async (_l, gone) => {
      const { ops, failed, state } = await journaled(['Param']);
      if (gone) await oldKeyGone(ops);
      state['Key']!.updateReplacePolicy = 'Retain';
      upFront.refuses = false;
      let host: Pick<StackState, 'supersededResources'>;
      try {
        host = await inScope(() => replay(ops, state, failed));
      } finally {
        upFront.refuses = true;
      }
      expectKept(host.supersededResources, ['Param']);
      expect(logs.lines.some((l) => l.includes('is RETAINED by this rollback'))).toBe(false);
      const reloaded = JSON.parse(JSON.stringify({ resources: state, ...host })) as StackState;
      const warn = vi.fn();
      const reader = {
        logger: { warn, info: vi.fn(), debug: vi.fn() },
        providerRegistry: {
          getProviderFor: () => ({ provider: { readHeldKey: async () => ({ UserName: 'u' }) }, provisionedBy: 'sdk' }),
        },
      };
      await settleHeldCredentialCopies(reader as never, STACK, reloaded);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('AKIANEWEXAMPLE');
      await withStackAccessKeys(false, async () => {
        recordStackAccessKeys(reloaded);
        expect(accessKeyDeleteRefusal('AKIANEWEXAMPLE', 'u')?.reason).toBe(ACCESS_KEY_HELD_SKIP_REASON);
      });
      await withStackAccessKeys(true, async () => {
        recordStackAccessKeys(reloaded);
        expect(accessKeyDeleteRefusal('AKIANEWEXAMPLE', 'u')).toBeUndefined();
      });
    });

    it.each([
      ['re-adopting the old key', false],
      ['re-creating the old key', true],
    ])('under UpdateReplacePolicy: Retain the last per-op save already holds the key, %s', async (_l, gone) => {
      const { ops, failed, state } = await journaled(['Param']);
      if (gone) await oldKeyGone(ops);
      state['Key']!.updateReplacePolicy = 'Retain';
      upFront.refuses = false;
      const host: Pick<StackState, 'supersededResources'> = {};
      const saved: string[] = [];
      try {
        await inScope(() =>
          replayRollback(ops, state, STACK, replayCtx(), {
            failedOperations: failed,
            ...segmentCleanupOptions(true, host),
            afterOp: () => {
              saved.push(JSON.stringify({ resources: state, ...host }));
            },
          })
        );
      } finally {
        upFront.refuses = true;
      }
      expect(saved.length).toBeGreaterThan(0);
      const reloaded = JSON.parse(saved.at(-1)!) as StackState;
      expectKept(reloaded.supersededResources, ['Param']);
      await withStackAccessKeys(false, async () => {
        recordStackAccessKeys(reloaded);
        expect(accessKeyDeleteRefusal('AKIANEWEXAMPLE', 'u')?.reason).toBe(ACCESS_KEY_HELD_SKIP_REASON);
      });
    });

    it("a deploy's deletes see its state's keys and the key it created, the kept one held", async () => {
      const seen: boolean[][] = [];
      provider.delete!.mockImplementation(() => {
        seen.push([
          accessKeyDeleteRefusal('AKIAOLDEXAMPLE', 'u') === undefined,
          accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'u') === undefined,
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
    it('warns after one IAM read at the start, even when the deploy then fails', async () => {
      const err = await deploy(['Param'], { held: true, failPlan: true });
      expect(err?.message).toContain('plan failed');
      const line = logs.lines.find((l) => l.includes('AKIAHELDEXAMPLE'));
      expect(line, logs.lines.join('\n')).toContain('is kept');
      expect(line).toContain('aws iam delete-access-key --user-name u --access-key-id AKIAHELDEXAMPLE');
      expect(provider.readCurrentState.mock.calls.filter((c) => c[0] === 'AKIAHELDEXAMPLE')).toHaveLength(1);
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
      // Recorded in retained.json, so a later operation's user delete refuses it too.
      const written = backend['saveRetainedResources']!.mock.calls.flatMap(
        (c) => c[2] as Array<{ physicalId: string }>
      );
      expect(written.map((e) => e.physicalId)).toContain('AKIAOLDEXAMPLE');
    });

    it('a rotation under UpdateReplacePolicy: Retain whose kept key cannot be recorded fails, keeping its record', async () => {
      keyDeleteAsksScope();
      backend['saveRetainedResources']!.mockRejectedValue(new Error('SlowDown'));
      expect(await deploy([], { keyRetainOnReplace: true })).toBeDefined();
      expect(provider.delete.mock.calls.some((c) => c[1] === 'AKIAOLDEXAMPLE')).toBe(false);
      expect(saves.at(-1)?.resources['Key']?.physicalId).toBe('AKIAOLDEXAMPLE');
      // Recorded before its successor exists: no new key is left untracked.
      expect(provider.create.mock.calls.some((c) => c[0] === 'Key')).toBe(false);
    });

    it('a dry run writes no retained.json for an orphan row it would drop', async () => {
      const earlier = {
        logicalId: 'Key',
        orphanedAt: 1,
        state: { physicalId: 'AKIAEARLIEREXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
      };
      await deploy([], { dryRun: true, orphans: [earlier] });
      expect(backend['saveRetainedResources']).not.toHaveBeenCalled();
      expect(saves).toHaveLength(0);
    });

    it("a journal-only failed CREATE's key under DeletionPolicy: Retain is protected from the deploy's first delete", async () => {
      const seen: unknown[] = [];
      provider.delete.mockImplementation(() => {
        seen.push(stackRecordsAccessKey('AKIAJOURNALEXAMPLE'));
        return Promise.resolve(undefined);
      });
      const failed = {
        logicalId: 'Other',
        changeType: 'CREATE',
        resourceType: 'AWS::IAM::AccessKey',
        physicalId: 'AKIAJOURNALEXAMPLE',
        deletionPolicy: 'Retain',
      };
      await deploy([], {
        keyChange: 'DELETE',
        journal: { segments: [{ runId: 'r0', completedOperations: [], failedOperations: [failed] }] },
      });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((r) => r === true)).toBe(true);
    });

    it.each([
      ['a deploy removing the key, and its re-run', 'DELETE'],
      ['a deploy leaving the key, and its re-run', 'UPDATE'],
    ])('a rollback that never saved its result stops %s before any write', async (_l, change) => {
      keyDeleteAsksScope();
      const rotated = {
        logicalId: 'Key',
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::AccessKey',
        physicalId: 'AKIAOLDEXAMPLE',
        readersPresent: true,
        readerStarted: true,
        startedReaders: ['Fn'],
        previousState: { physicalId: 'AKIAPRIOREXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
      };
      const journal = {
        segments: [{ runId: 'r0', reason: 'auto-rollback-started', operations: [rotated], failedOperations: [] }],
      };
      const before = saves.length;
      for (let run = 0; run < 2; run++) {
        expect(
          await deploy([], { ...(change === 'DELETE' && { keyChange: 'DELETE' }), journal, unsavedHold: true })
        ).toMatchObject({ code: 'UNSETTLED_ACCESS_KEY_HOLD' });
      }
      expect(provider.delete).not.toHaveBeenCalled();
      expect(provider.create).not.toHaveBeenCalled();
      expect(saves.length).toBe(before);
      expect(backend['deleteRollbackJournal']?.mock.calls ?? []).toEqual([]);
    });

    it.each([
      ['a deploy', false, true, ['AKIALOSTEXAMPLE']],
      ["a nested child's deploy, though only its Outputs read it", false, false, ['AKIALOSTEXAMPLE'], 'P'],
      ['a dry run', true, true, []],
      // A top-level stack's own rollback keeps no key for its published Outputs.
      ['a deploy, unless only its Outputs read it', false, false, []],
    ])('a rotated key no state save recorded goes to retained.json at the start of %s (#9008)', async (_l, dryRun, readerStarted, kept, parentStack?: string) => {
      const lost = {
        logicalId: 'Key',
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::AccessKey',
        physicalId: 'AKIALOSTEXAMPLE',
        readersPresent: true,
        readerStarted,
        ...(readerStarted ? { startedReaders: ['Fn'] } : { newCredentialOutputReads: ['Secret'] }),
        previousState: { physicalId: 'AKIAOLDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
      };
      const written: Array<{ physicalId: string; heldForCredentialReaders?: true }> = [];
      backend['loadRetainedRecord'] = vi.fn().mockResolvedValue(null);
      backend['saveRetainedResources'] = vi.fn(async (_s: string, _r: string, entries: typeof written) => {
        written.push(...entries);
      });
      await deploy([], { dryRun, ...(parentStack && { parentStack }), journal: { segments: [{ runId: 'r0', reason: 'no-rollback', operations: [lost] }] } });
      expect([...new Set(written.map((e) => e.physicalId))]).toEqual(kept);
      expect(written.every((e) => e.heldForCredentialReaders === true)).toBe(true);
    });

    it.each([
      ['removing the key', 'DELETE'],
      ['rotating it again', 'UPDATE'],
    ])('with its journal settled by the parent, a deploy %s still never deletes the held key (#9008)', async (_l, change) => {
      keyDeleteAsksScope();
      await deploy([], { ...(change === 'DELETE' && { keyChange: 'DELETE' }), unsavedHold: true, journal: null });
      const outcomes = await Promise.all(
        provider.delete.mock.calls.flatMap((c, i) =>
          c[1] === 'AKIAOLDEXAMPLE' ? [provider.delete.mock.results[i]!.value as Promise<unknown>] : []
        )
      );
      expect(outcomes.every((o) => (o as { outcome?: string } | undefined)?.outcome === 'skipped')).toBe(true);
      expect(saves.length).toBeGreaterThan(0);
      for (const st of saves) {
        expect(
          st.supersededResources?.some(
            (r) => r.state.physicalId === 'AKIAOLDEXAMPLE' && r.heldForCredentialReaders !== undefined
          )
        ).toBe(true);
      }
    });

    it('a journal it cannot read stops a deploy of a stack recording an access key', async () => {
      keyDeleteAsksScope();
      backend['loadRollbackJournal']!.mockRejectedValue(new Error('SlowDown'));
      expect(await deploy([], { keyChange: 'DELETE' })).toMatchObject({
        code: 'UNREADABLE_ACCESS_KEY_JOURNAL',
      });
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('a journal hold the state records as held is settled: the deploy goes ahead', async () => {
      const rotated = {
        logicalId: 'Key',
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::AccessKey',
        physicalId: 'AKIAHELDEXAMPLE',
        readersPresent: true,
        readerStarted: true,
        startedReaders: ['Fn'],
        previousState: { physicalId: 'AKIAPRIOREXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
      };
      expect(
        await deploy([], {
          held: true,
          journal: {
            segments: [{ runId: 'r0', reason: 'auto-rollback-started', operations: [rotated], failedOperations: [] }],
          },
        })
      ).toBeUndefined();
    });

    it.each([
      ['--no-rollback failure', 'no-rollback-failure'],
      ['interrupted deploy', 'interrupted'],
      // A refused reader revert (an unrestorable credential, a new copy in use) leaves the new key
      // current and says to fix forward.
      ['rollback that left the new key current', 'auto-rollback-started'],
    ])('a started rotation no rollback decided to keep lets a fix-forward deploy after a %s run', async (_l, reason) => {
      const rotated = {
        logicalId: 'Key',
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::AccessKey',
        physicalId: 'AKIAOLDEXAMPLE',
        readersPresent: true,
        readerStarted: true,
        startedReaders: ['Fn'],
        previousState: { physicalId: 'AKIAPRIOREXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
      };
      const segment = { runId: 'r0', reason, operations: [rotated], failedOperations: [] };
      expect(await deploy([], { journal: { segments: [segment] } })).toBeUndefined();
      // The hold a rollback saved before its first step, and never settled, stops the same deploy.
      expect(await deploy([], { journal: { segments: [segment] }, unsavedHold: true })).toMatchObject({
        code: 'UNSETTLED_ACCESS_KEY_HOLD',
      });
    });

    it.each([
      ['recorded first, then the save drops its row', false],
      ['not recorded, so no save drops its row', true],
    ])("a Retain-kept key displacing an earlier kept key's orphan: %s", async (_l, writeFails) => {
      const update = provider.update.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update.mockImplementation((...args: unknown[]) =>
        args[0] === 'Plain' ? Promise.reject(new Error('Plain failed')) : update(...args)
      );
      backend['saveRetainedResources']!.mockImplementation(
        async (_s: string, _r: string, entries: Array<{ physicalId: string }>) => {
          if (writeFails && entries.some((e) => e.physicalId === 'AKIAEARLIEREXAMPLE')) {
            throw new Error('SlowDown');
          }
        }
      );
      const earlier = {
        logicalId: 'Key',
        orphanedAt: 1,
        state: { physicalId: 'AKIAEARLIEREXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
      };
      const before = saves.length;
      expect(
        await deploy(['Plain'], { keyChange: 'CREATE', keyDeletionRetain: true, orphans: [earlier] })
      ).toBeDefined();
      expect(deletedNewKey()).toBe(false);
      const dropping = saves
        .slice(before)
        .filter((st) => !(st.orphans ?? []).some((o) => o.state.physicalId === 'AKIAEARLIEREXAMPLE'));
      expect(dropping.length > 0).toBe(!writeFails);
    });

    it.each([
      ['recorded, then its record goes', false],
      ['not recorded: the delete fails and its record stays', true],
    ])('a removed key under DeletionPolicy: Retain is %s', async (_l, writeFails) => {
      if (writeFails) backend['saveRetainedResources']!.mockRejectedValue(new Error('SlowDown'));
      const outcome = await deploy([], { keyChange: 'DELETE', keyDeletionRetain: true });
      if (!writeFails) expect(outcome).toBeUndefined();
      expect(provider.delete.mock.calls.some((c) => c[1] === 'AKIAOLDEXAMPLE')).toBe(false);
      expect(backend['saveRetainedResources']!.mock.calls.flatMap((c) => c[2] as Array<{ physicalId: string }>).map((e) => e.physicalId)).toContain('AKIAOLDEXAMPLE');
      expect(saves.at(-1)?.resources['Key']?.physicalId).toBe(writeFails ? 'AKIAOLDEXAMPLE' : undefined);
    });

    it('warns nothing without a kept key', async () => {
      await deploy(['Param'], { failPlan: true });
      expect(logs.lines.some((l) => l.includes('delete-access-key'))).toBe(false);
    });
  });

  describe('cdkd rollback from the journal', () => {
    it('a completed reader whose revert is refused keeps the new key as the record, as the plan says; --orphan of it holds the key', async () => {
      await deploy(['Ok', 'Param'], { noRollback: true });
      const ops = segments.flatMap((s) => s.operations) as CompletedOperation[];
      const failed = segments.flatMap((s) => s.failedOperations ?? []) as FailedOperation[];
      expect(ops.map((o) => o.logicalId).sort()).toEqual(['Key', 'Ok']);
      const state = structuredClone(saves.at(-1)!.resources);
      const orphaned = structuredClone(state);
      const keyItem = planRollback(ops, state).find((item) => item.op.logicalId === 'Key')!;
      expect(keyItem.keyStaysForReaders).toEqual(['Ok']);
      const label = actionLabel(keyItem, false);
      expect(label).toContain("KEEP the new key as the stack's key and do not restore the old one: Ok");
      expect(label).toContain('cdkd deploy');
      expect(label).not.toContain('restore the old key;');
      expect(label).toContain('re-run with --orphan Ok to restore');
      expect(actionLabel({ ...keyItem, keyStaysForReaders: ['A', 'B'] }, false)).toContain('with --orphan A --orphan B to restore');
      logs.lines.length = 0;
      const kept = await replay(ops, state, failed);
      expect(deletedNewKey()).toBe(false);
      expect(state['Key']!.physicalId).toBe('AKIANEWEXAMPLE');
      expect(heldEntry(kept.supersededResources)).toBeUndefined();
      const deferred = logs.lines.find((l) => l.includes('Not re-adopting the surviving old Key'))!;
      // Each reader is named once.
      expect(deferred, logs.lines.join('\n')).toContain('old Key yet: Ok, Param did not revert');
      // The plan's other way out: --orphan of the refused reader holds the new key.
      const orphanPlan = planRollback(ops, orphaned, new Set(['Ok']));
      expect(orphanPlan.find((item) => item.op.logicalId === 'Key')!.keyStaysForReaders).toBeUndefined();
      const host: Pick<StackState, 'supersededResources'> = {};
      await replayRollback(ops, orphaned, STACK, replayCtx(), {
        failedOperations: failed,
        orphanLogicalIds: new Set(['Ok']),
        ...segmentCleanupOptions(true, host),
      });
      expect(orphaned['Key']!.physicalId).toBe('AKIAOLDEXAMPLE');
      expectKept(host.supersededResources, ['Ok', 'Param']);
    });

    it('a re-create of the old key under a Retain-kept new copy records the new copy first; a failed write re-creates nothing', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      state['Key']!.updateReplacePolicy = 'Retain';
      provider.create.mockClear();
      const failing = vi.fn(async () => {
        throw new Error('SlowDown');
      });
      await withStackAccessKeys(false, () => replay(ops, state, failed), undefined, failing).catch(
        () => undefined
      );
      expect(failing).toHaveBeenCalled();
      expect(provider.create).not.toHaveBeenCalled();
      expect(state['Key']!.physicalId).toBe('AKIANEWEXAMPLE');
    });

    it('a failed reader keeps the new key, with and without --revert-failed', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      expectKept((await replay(ops, state, failed)).supersededResources, ['Param']);
    });

    it('re-run after a rollback whose result was never saved, it keeps the key held again and settles the journal', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      const journal = {
        segments: [{ timestamp: 1, reason: 'auto-rollback-started', operations: ops, failedOperations: failed }],
      };
      expect(unsettledKeyHolds(journal, { resources: state } as never)).toEqual([]);
      const saved = withPendingHolds(
        { resources: structuredClone(state) } as Pick<StackState, 'resources' | 'supersededResources'>,
        pendingHoldRows(ops, state)
      );
      // The rollback replays in AWS and its result is lost: S3 still has the hold beside the record.
      await replay(ops, structuredClone(state), failed);
      expect(unsettledKeyHolds(journal, saved)).toEqual([{ keyId: 'AKIANEWEXAMPLE', logicalId: 'Key' }]);
      new RollbackKeyHolds(saved, ops, false);
      expect(saved.supersededResources).toBeUndefined();
      const host = await replay(ops, saved.resources, failed);
      expectKept(host.supersededResources, ['Param']);
      expect(unsettledKeyHolds(journal, { resources: saved.resources, ...host } as never)).toEqual([]);
    });

    it('a delete-first rotation re-creates the old key beside the new one and keeps the new one held', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      (ops[0] as { oldDeletedBeforeCreate?: boolean }).oldDeletedBeforeCreate = true;
      upFront.refuses = false;
      let host: Pick<StackState, 'supersededResources'>;
      try {
        host = await replay(ops, state, failed);
      } finally {
        upFront.refuses = true;
      }
      expectKept(host.supersededResources, ['Param']);
      expect(state['Key']?.physicalId).toBe('AKIAREMADEEXAMPLE');
      expect(logs.lines.some((l) => l.includes('--orphan'))).toBe(false);
    });

    it('a rotation refusal it cannot keep names a runnable way forward, never the refused --orphan', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      (ops[0] as { oldDeletedBeforeCreate?: boolean }).oldDeletedBeforeCreate = true;
      const result = await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
      expect(deletedNewKey()).toBe(false);
      expect(result.failures).toBeGreaterThan(0);
      const text = logs.lines.join('\n');
      expect(text).toContain('Not reversing the replacement of Key');
      expect(text).toContain('cdkd deploy');
      expect(text).not.toContain('--orphan');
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
    ])('a created key left by %s is kept in AWS, its record dropped', async (_l, how) => {
      expect(await deploy(['Param'], { noRollback: true, keyChange: 'CREATE' })).toBeDefined();
      const ops = segments.flatMap((s) => s.operations) as CompletedOperation[];
      const failed = segments.flatMap((s) => s.failedOperations ?? []) as FailedOperation[];
      const state = structuredClone(saves.at(-1)!.resources);
      expect(state['Key']?.physicalId).toBe('AKIANEWEXAMPLE');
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
      });
    });

    it.each([
      ['re-adopting the surviving old key', false],
      ['re-creating the old key', true],
    ])('a rotation whose new key the rollback keeps under UpdateReplacePolicy: Retain, no reader started: %s', async (_l, oldGone) => {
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
      const order: string[] = [];
      await withStackAccessKeys(
        false,
        async () => {
          recordStackAccessKeys(loaded);
          await replayRollback(ops, state, STACK, replayCtx(), {
            failedOperations: failed,
            afterOp: async (logicalId: string) => void order.push(`save:${logicalId}`),
          });
          expect(deletedNewKey()).toBe(false);
          expect(state['Key']?.physicalId).toBe(oldGone ? 'AKIAREMADEEXAMPLE' : 'AKIAOLDEXAMPLE');
          // A later user delete of the same operation refuses the kept key.
          expect(accessKeyDeleteRefusal('AKIANEWEXAMPLE', 'u', 'Other')).toBeDefined();
        },
        undefined,
        async (e) => void order.push(`retained:${e.physicalId}`)
      );
      // Recorded in retained.json before the save that drops it, so a re-run's user delete refuses it.
      expect(order.filter((o) => o === 'retained:AKIANEWEXAMPLE')).toHaveLength(1);
      expect(order.indexOf('retained:AKIANEWEXAMPLE')).toBeLessThan(order.indexOf('save:Key'));
    });

    it('a kept new key whose record cannot be written fails its step and keeps it in state', async () => {
      const update = provider.update.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update.mockImplementation((...args: unknown[]) =>
        args[0] === 'Plain' ? Promise.reject(new Error('Plain failed')) : update(...args)
      );
      expect(await deploy(['Plain'], { noRollback: true })).toBeDefined();
      const ops = segments.flatMap((x) => x.operations) as CompletedOperation[];
      const failed = segments.flatMap((x) => x.failedOperations ?? []) as FailedOperation[];
      const state = structuredClone(saves.at(-1)!.resources);
      state['Key']!.updateReplacePolicy = 'Retain';
      const result = await withStackAccessKeys(
        false,
        () => replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed }),
        undefined,
        async () => {
          throw new Error('SlowDown');
        }
      );
      expect(result.failures).toBeGreaterThan(0);
      expect(deletedNewKey()).toBe(false);
      expect(state['Key']?.physicalId).toBe('AKIANEWEXAMPLE');
    });

    it('a failed key CREATE an earlier orphan demoted is still recorded under DeletionPolicy: Retain', async () => {
      const demoted: FailedOperation = {
        logicalId: 'Key',
        changeType: 'CREATE',
        resourceType: 'AWS::IAM::AccessKey',
        provisionedBy: 'sdk',
        physicalId: 'AKIAFAILEDCREATE2',
        physicalIdRecoveredFromError: false,
        deletionPolicy: 'Retain',
        attemptedProperties: { UserName: 'u2' },
      };
      const written: string[] = [];
      await withStackAccessKeys(
        false,
        async () => {
          await replayFailedOperations([demoted], {}, STACK, replayCtx());
          expect(accessKeyDeleteRefusal('AKIAFAILEDCREATE2', 'u2', 'User')).toBeDefined();
        },
        undefined,
        async (e) => void written.push(e.physicalId)
      );
      expect(provider.delete.mock.calls.some((c) => c[1] === 'AKIAFAILEDCREATE2')).toBe(false);
      expect(written).toEqual(['AKIAFAILEDCREATE2']);
      // Under Delete it is left alone as before and not recorded.
      written.length = 0;
      await withStackAccessKeys(
        false,
        () => replayFailedOperations([{ ...demoted, deletionPolicy: 'Delete' }], {}, STACK, replayCtx()),
        undefined,
        async (e) => void written.push(e.physicalId)
      );
      expect(written).toEqual([]);
    });

    it('a failed key CREATE left by DeletionPolicy: Retain keeps the key it made', async () => {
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
        const result = await replayFailedOperations([failedCreate], {}, STACK, replayCtx());
        expect(provider.delete.mock.calls.some((c) => c[1] === 'AKIAFAILEDCREATE1')).toBe(false);
        // Never in state, it is still recorded, and no later step of the operation deletes it.
        expect(result.orphaned.map((o) => [o.logicalId, o.state.physicalId])).toEqual([
          ['Key', 'AKIAFAILEDCREATE1'],
        ]);
        expect(accessKeyDeleteRefusal('AKIAFAILEDCREATE1', 'u', 'Other')).toBeDefined();
        expect(stackRecordsAccessKey('AKIAFAILEDCREATE1')).toBe(true);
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

      it('is not deleted when another holder is proven', async () => {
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

    // #9435: a retained reader whose record names another attempt's copy is no skip: the
    // journal is the retained old copy's only record, so the replay fails and keeps it.
    it('an UpdateReplacePolicy Retain reader replacement fails and keeps the journal', async () => {
      const { ops, failed, state } = await journaled(['Cond']);
      laterReader(ops, state, { oldResourceRetained: true });
      ops.at(-1)!.previousState!.updateReplacePolicy = 'Retain';
      const result = await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(true, {}),
      });
      expect(result.failures).toBeGreaterThan(0);
      const lines = logs.lines.join('\n');
      expect(lines).toContain('Cannot reverse the replacement of Later');
      expect(lines).toContain('/app/later-before');
      expect(lines).toContain('The journal is kept');
      expect(ops.at(-1)!.previousState!.physicalId).toBe('/app/later-before');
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

  describe('a delete-first reversal of a user a created key is on', () => {
    it.each([
      ['no recorded dependency', []],
      ['a recorded dependency on the user', ['User']],
    ])('deletes the key before the new user (%s)', async (_l, dependencies) => {
      const order: string[] = [];
      let keyLive = true;
      const fake = {
        handledProperties: new Map(),
        delete: vi.fn(async (logicalId: string, _p: string, resourceType: string) => {
          if (resourceType === 'AWS::IAM::User' && keyLive) throw new Error('DeleteConflict: the user has access keys');
          if (resourceType === 'AWS::IAM::AccessKey') keyLive = false;
          order.push(`delete ${logicalId}`);
        }),
        create: vi.fn(async (logicalId: string) => {
          order.push(`create ${logicalId}`);
          return { physicalId: 'alice', attributes: {} };
        }),
      };
      const user = (path: string) =>
        ({ physicalId: 'alice', resourceType: 'AWS::IAM::User', provisionedBy: 'sdk', properties: { UserName: 'alice', Path: path }, attributes: {}, dependencies: [] }) as ResourceState;
      const state: Record<string, ResourceState> = {
        User: user('/new/'),
        Key: { physicalId: 'AKIANEWEXAMPLE', resourceType: 'AWS::IAM::AccessKey', provisionedBy: 'sdk', properties: { UserName: 'alice' }, attributes: {}, dependencies } as ResourceState,
      };
      const ops = [
        { logicalId: 'User', changeType: 'UPDATE', resourceType: 'AWS::IAM::User', provisionedBy: 'sdk', physicalId: 'alice', wasReplaced: true, oldDeletedBeforeCreate: true, properties: { UserName: 'alice', Path: '/new/' }, previousState: user('/old/') },
        { logicalId: 'Key', changeType: 'CREATE', resourceType: 'AWS::IAM::AccessKey', provisionedBy: 'sdk', physicalId: 'AKIANEWEXAMPLE' },
      ] as CompletedOperation[];
      const ctx = replayCtx();
      ctx.providerRegistry.getProviderFor = (() => ({ provider: fake, provisionedBy: 'sdk' })) as never;
      ctx.providerRegistry.getProvider = (() => fake) as never;
      const result = await replayRollback(ops, state, STACK, ctx, {});
      expect(order.indexOf('delete Key')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('delete Key')).toBeLessThan(order.indexOf('delete User'));
      expect(result.failures).toBe(0);
    });
  });
});
