/**
 * A deploy replacing `Link`, driven through the real `executeDeployment` over an in-memory state
 * store (the S3 body a kill would leave). The calling test file mocks the logger, the resolver,
 * the deadline wrapper, the AWS clients and the live renderer, as
 * `deploy-engine-delete-first-association-6958.test.ts` does.
 */
import { vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { executeDeployment } from '../../../src/deployment/deploy-engine/execute.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { deleteOldFirst } from '../../../src/provisioning/old-delete-first.js';
import type {
  CloudFormationTemplate,
  ResourceProvider,
  UpdateContext,
} from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';

export const DELETE_FIRST_TYPE = 'AWS::EC2::SubnetRouteTableAssociation';
export const PLAIN_TYPE = 'AWS::SQS::QueuePolicy';
/** Never deferred to the cleanup pass: a create-first replacement deletes its old copy inline. */
export const INLINE_DELETE_TYPE = 'AWS::IAM::Policy';

/** How the deploy reaches the old resource's delete. */
export type Entry =
  | 'delete-first-type'
  | 'create-first-inline-delete'
  | 'recreate-flag'
  | 'update-unsupported-fallback'
  | 'provider-delete-first'
  | 'provider-create-first'
  | 'in-place';

export interface Harness {
  live: Map<string, Record<string, unknown>>;
  order: string[];
  store: { state: StackState | undefined };
  saves: StackState[];
  /** `trace` length when the automatic rollback journaled its start. */
  rollbackStartedAt: number | undefined;
  /** The stored body and what AWS holds after each delete, create and save: what a kill leaves. */
  trace: Array<{
    body: StackState;
    live: Set<string>;
    values: Record<string, Record<string, unknown>>;
  }>;
  /** The stored body each time a delete of the named physical id was sent. */
  atDelete: Map<string, StackState>;
  failSaveWhen: (state: StackState) => boolean;
  /** Throws from the delete of the named physical id. */
  deleteFails: Map<string, () => Error>;
  createFails: boolean;
  /** The rollback's revert of `Other` fails. */
  otherRevertFails: boolean;
  /** The rollback's revert of these in-place ids fails. */
  revertFails: Set<string>;
  /** The `expectedEtag` each save was sent with. */
  expectedEtags: Array<string | undefined>;
  /** `Other` runs after the replaced ids and its update fails. */
  otherFailsAfter: boolean;
  /** Each rollback journal the deploy saved. */
  journals: Array<{ segments: Array<{ operations: CompletedOperation[] }> }>;
  /** Physical ids whose delete is skipped: not destroyed. */
  skip: Set<string>;
  /** Physical ids whose delete hands the resource over to its parent, leaving it alive. */
  handOver: Set<string>;
  /** The next create makes the resource and then fails, marked as having created it. */
  createLeavesCopyOnce: boolean;
  /** Fails only the next create. */
  createFailsOnce: boolean;
  /** A provider's create-first `update()` throws after its old delete. */
  throwsAfterOldDelete: boolean;
  /** A provider's own replacing `update()` ignores `UpdateContext.retainOldOnReplace`. */
  ignoresRetain: boolean;
  /** A delete-first provider's first `update()` is throttled before it asks `beforeReplace`. */
  deleteFirstThrottledOnce: boolean;
  /** A delete-first provider's change is one CloudFormation updates in place. */
  deleteFirstCfnInPlace: boolean;
  /** The resource a delete-first provider replaces is gone before its update, deleted outside cdkd. */
  deleteFirstOldGone: boolean;
  /** A delete-first provider's result leaves out `oldDeletedBeforeCreate`, as Route's does. */
  deleteFirstResultOmitsFlag: boolean;
  provider: ResourceProvider;
  deploy(opts?: {
    entry?: Entry;
    ids?: string[];
    noRollback?: boolean;
    marker?: StackState['destroyUnsettled'];
    concurrency?: number;
    /** Resources the deploy creates (`<id>-b`). */
    creates?: string[];
    /** Resources the deploy updates in place, `Tag` v1 to v2. */
    inPlace?: string[];
    /** The template's `UpdateReplacePolicy` on the replaced ids. */
    updateReplacePolicy?: 'Delete' | 'Retain' | 'Snapshot';
  }): Promise<{ state: StackState; completedOperations: CompletedOperation[] }>;
}

export function replacementHarness(): Harness {
  const h = {
    live: new Map<string, Record<string, unknown>>(),
    order: [] as string[],
    store: { state: undefined },
    saves: [] as StackState[],
    atDelete: new Map<string, StackState>(),
    trace: [] as Harness['trace'],
    failSaveWhen: (_state: StackState) => false,
    deleteFails: new Map<string, () => Error>(),
    createFails: false,
    createFailsOnce: false,
    throwsAfterOldDelete: false,
    ignoresRetain: false,
    deleteFirstThrottledOnce: false,
    deleteFirstCfnInPlace: false,
    deleteFirstResultOmitsFlag: false,
    deleteFirstOldGone: false,
    createLeavesCopyOnce: false,
    handOver: new Set<string>(),
    skip: new Set<string>(),
    otherFailsAfter: false,
    otherRevertFails: false,
    revertFails: new Set<string>(),
    expectedEtags: [],
    journals: [],
  } as unknown as Harness;
  let entry: Entry = 'delete-first-type';
  let replacedIds = new Set<string>();
  const snap = (): void => {
    h.trace.push({
      body: structuredClone(h.store.state!),
      live: new Set(h.live.keys()),
      values: structuredClone(Object.fromEntries(h.live)),
    });
  };

  const create = async (logicalId: string, _type: string, props: Record<string, unknown>) => {
    const id = `${logicalId}-${String(props['Side'])}`;
    h.order.push(`create ${id}`);
    if (h.createLeavesCopyOnce) {
      h.createLeavesCopyOnce = false;
      h.live.set(id, { ...props });
      throw markCreatedBeforeFailure(
        new Error('InternalFailure: the create failed after making the resource'),
        logicalId,
        _type,
        id
      );
    }
    if (h.createFails || h.createFailsOnce) {
      h.createFailsOnce = false;
      throw new Error('InvalidParameterValue: the create was refused');
    }
    h.live.set(id, { ...props });
    snap();
    return { physicalId: id, attributes: {} };
  };
  const del = async (_logicalId: string, physicalId: string) => {
    h.order.push(`delete ${physicalId}`);
    h.atDelete.set(physicalId, structuredClone(h.store.state!));
    const failure = h.deleteFails.get(physicalId);
    if (failure !== undefined) throw failure();
    if (h.skip.has(physicalId)) return { outcome: 'skipped' as const, reason: 'no address' };
    if (h.handOver.has(physicalId)) return { outcome: 'deleted' as const, handedOver: true as const };
    h.live.delete(physicalId);
    snap();
    return undefined;
  };
  h.provider = {
    create: vi.fn(create),
    update: vi.fn(
      async (
        logicalId: string,
        physicalId: string,
        _type: string,
        props: Record<string, unknown>,
        _previous: Record<string, unknown>,
        context?: UpdateContext
      ) => {
        h.order.push(`update ${physicalId}`);
        if (h.revertFails.has(logicalId) && props['Tag'] === 'v1') {
          throw new Error('ValidationException: the revert was refused');
        }
        if (h.otherRevertFails && logicalId === 'Other' && props['Tag'] === 'v1') {
          throw new Error('ValidationException: the revert was refused');
        }
        if (h.otherFailsAfter && logicalId === 'Other') {
          throw new Error('ValidationException: the update was refused');
        }
        if (entry === 'update-unsupported-fallback' && replacedIds.has(logicalId)) {
          const error = new Error('the type does not support updates');
          error.name = 'UnsupportedActionException';
          throw error;
        }
        if (entry === 'provider-delete-first' && replacedIds.has(logicalId)) {
          if (h.deleteFirstThrottledOnce) {
            h.deleteFirstThrottledOnce = false;
            throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
          }
          if (h.deleteFirstCfnInPlace) {
            await context?.beforeReplace?.('delete-first', { cfnUpdatesInPlace: true });
          } else if (context?.retainOldOnReplace === true && !h.ignoresRetain) {
            await context.beforeReplace?.('create-first');
            return { ...(await create(logicalId, _type, props)), wasReplaced: true };
          } else {
            await context?.beforeReplace?.('delete-first');
          }
          if (h.deleteFirstOldGone) h.live.delete(physicalId);
          // As the providers do: a delete finding nothing reports it, and a skip aborts the create.
          const deleted = await deleteOldFirst(context, async (reporting) => {
            if (!h.live.has(physicalId)) reporting.onNothingRemoved?.();
            return del(logicalId, physicalId);
          });
          if (deleted?.outcome === 'skipped') throw new Error('the old copy was not deleted');
          const made = await create(logicalId, _type, props);
          return {
            ...made,
            wasReplaced: true,
            ...(!h.deleteFirstResultOmitsFlag && { oldDeletedBeforeCreate: true as const }),
          };
        }
        if (entry === 'provider-create-first' && replacedIds.has(logicalId)) {
          await context?.beforeReplace?.('create-first');
          const made = await create(logicalId, _type, props);
          if (context?.retainOldOnReplace === true && !h.ignoresRetain) {
            return { ...made, wasReplaced: true };
          }
          try {
            await context?.beforeOldDelete?.(made);
            await del(logicalId, physicalId);
          } catch {
            // As the providers do: the new copy is recorded, the old one reported as a survivor.
            return {
              ...made,
              wasReplaced: true,
              outcome: 'partial' as const,
              reason: 'the old copy could not be deleted',
            };
          }
          if (h.throwsAfterOldDelete) throw new Error('InternalFailure: the update failed');
          return { ...made, wasReplaced: true };
        }
        if (h.live.has(physicalId)) {
          h.live.set(physicalId, { ...props });
          snap();
        }
        return { physicalId, wasReplaced: false, attributes: {} };
      }
    ),
    delete: vi.fn(del),
    readCurrentState: vi.fn(async (physicalId: string) =>
      h.live.has(physicalId) ? { ...h.live.get(physicalId) } : RESOURCE_NOT_FOUND
    ),
    getAttribute: vi.fn(),
    disableOuterRetry: true,
  } as unknown as ResourceProvider;

  h.deploy = async (opts = {}) => {
    entry = opts.entry ?? 'delete-first-type';
    const ids = opts.ids ?? ['Link'];
    const creates = opts.creates ?? [];
    const inPlace = opts.inPlace ?? [];
    replacedIds = new Set(ids);
    const type =
      entry === 'delete-first-type'
        ? DELETE_FIRST_TYPE
        : entry === 'create-first-inline-delete'
          ? INLINE_DELETE_TYPE
          : PLAIN_TYPE;
    const registry = {
      getProvider: vi.fn(() => h.provider),
      getProviderFor: vi.fn(() => ({ provider: h.provider, provisionedBy: 'sdk' as const })),
      getRegisteredTypes: vi.fn(() => []),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn(() => undefined),
      getCloudControlProvider: vi.fn(() => h.provider),
    };
    let etagSeq = 0;
    const engine = new DeployEngine(
      {
        getState: vi.fn(async () => null),
        listStacks: vi.fn(async () => []),
        saveState: vi.fn(async (_stack: string, _region: string, state: StackState, opts?: { expectedEtag?: string }) => {
          if (h.failSaveWhen(state)) throw new Error('AccessDenied: cannot write the state');
          h.expectedEtags.push(opts?.expectedEtag);
          h.store.state = structuredClone(state);
          h.saves.push(structuredClone(state));
          snap();
          return `e${++etagSeq}`;
        }),
        loadRollbackJournal: vi.fn(async () => null),
        appendRollbackJournalSegment: vi.fn(async (_stack: string, _region: string, segment: unknown) => {
          if ((segment as { reason?: unknown }).reason === 'auto-rollback-started') {
            h.rollbackStartedAt ??= h.trace.length;
          }
          h.journals.push({ segments: [structuredClone(segment) as Harness['journals'][number]['segments'][number]] });
        }),
        addRollbackJournalEvidence: vi.fn(async () => undefined),
        deleteRollbackJournal: vi.fn(async () => undefined),
        popRollbackJournalSegment: vi.fn(async () => undefined),
        purgeRollbackJournalVersions: vi.fn(async () => undefined),
        rollbackJournalReadAbsent: vi.fn(() => false),
        warmConnections: vi.fn(async () => undefined),
      } as unknown as never,
      {
        acquireLockWithRetry: vi.fn(async () => undefined),
        listRetiringExports: vi.fn(async () => undefined),
        releaseLock: vi.fn(async () => undefined),
      } as unknown as never,
      {
        getDirectDependencies: (_dag: unknown, id: string) =>
          h.otherFailsAfter && id === 'Other' ? [...ids, ...creates, ...inPlace] : [],
      } as unknown as never,
      {} as unknown as never,
      registry as unknown as never,
      {
        concurrency: opts.concurrency ?? 4,
        noRollback: opts.noRollback ?? true,
        ...(entry === 'recreate-flag' && {
          recreateTargets: {
            stackName: 'MyStack',
            viaCcApi: new Set(ids),
            viaSdkProvider: new Set<string>(),
          },
        }),
      } as never,
      'us-east-1'
    );

    const resources: Record<string, ResourceState> = {
      Other: {
        physicalId: 'other-1',
        resourceType: PLAIN_TYPE,
        properties: { Tag: 'v1' },
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      } as ResourceState,
    };
    h.live.set('other-1', { Tag: 'v1' });
    const templateResources: Record<string, unknown> = {
      Other: { Type: PLAIN_TYPE, Properties: { Tag: 'v2' } },
    };
    const changes = new Map<string, ResourceChange>([
      [
        'Other',
        {
          logicalId: 'Other',
          changeType: 'UPDATE',
          resourceType: PLAIN_TYPE,
          currentProperties: { Tag: 'v1' },
          desiredProperties: { Tag: 'v2' },
          propertyChanges: [{ path: 'Tag', oldValue: 'v1', newValue: 'v2', requiresReplacement: false }],
        } as unknown as ResourceChange,
      ],
    ]);
    for (const id of ids) {
      const oldProps = { SubnetId: `subnet-${id}`, Side: 'a' };
      const newProps = { SubnetId: `subnet-${id}`, Side: 'b' };
      resources[id] = {
        physicalId: `${id}-a`,
        resourceType: type,
        properties: oldProps,
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      } as ResourceState;
      h.live.set(`${id}-a`, { ...oldProps });
      templateResources[id] = {
        Type: type,
        Properties: newProps,
        ...(opts.updateReplacePolicy !== undefined && {
          UpdateReplacePolicy: opts.updateReplacePolicy,
        }),
      };
      changes.set(id, {
        logicalId: id,
        changeType: 'UPDATE',
        resourceType: type,
        currentProperties: oldProps,
        desiredProperties: newProps,
        propertyChanges: [
          {
            path: 'Side',
            oldValue: 'a',
            newValue: 'b',
            requiresReplacement:
              entry === 'delete-first-type' || entry === 'create-first-inline-delete',
          },
        ],
      } as unknown as ResourceChange);
    }
    for (const id of creates) {
      templateResources[id] = { Type: PLAIN_TYPE, Properties: { Side: 'b' } };
      changes.set(id, {
        logicalId: id,
        changeType: 'CREATE',
        resourceType: PLAIN_TYPE,
        desiredProperties: { Side: 'b' },
      } as unknown as ResourceChange);
    }
    for (const id of inPlace) {
      resources[id] = {
        physicalId: `${id}-1`,
        resourceType: PLAIN_TYPE,
        properties: { Tag: 'v1' },
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      } as ResourceState;
      h.live.set(`${id}-1`, { Tag: 'v1' });
      templateResources[id] = { Type: PLAIN_TYPE, Properties: { Tag: 'v2' } };
      changes.set(id, {
        logicalId: id,
        changeType: 'UPDATE',
        resourceType: PLAIN_TYPE,
        currentProperties: { Tag: 'v1' },
        desiredProperties: { Tag: 'v2' },
        propertyChanges: [
          { path: 'Tag', oldValue: 'v1', newValue: 'v2', requiresReplacement: false },
        ],
      } as unknown as ResourceChange);
    }
    const template = { Resources: templateResources } as unknown as CloudFormationTemplate;
    const currentState = {
      version: 13,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources,
      outputs: {},
      ...(opts.marker !== undefined && { destroyUnsettled: opts.marker }),
      lastModified: 0,
    } as unknown as StackState;
    h.store.state = structuredClone(currentState);
    return (await executeDeployment(
      engine,
      template,
      currentState,
      changes,
      {} as never,
      h.otherFailsAfter
        ? [[...ids, ...creates, ...inPlace], ['Other']]
        : [['Other', ...ids, ...creates, ...inPlace]],
      'MyStack',
      template,
      undefined,
      undefined,
      'etag-0'
    )) as unknown as { state: StackState; completedOperations: CompletedOperation[] };
  };
  return h;
}
