/**
 * A `cdkd rollback`-shaped replay driver over a modelled AWS, recording what a kill leaves at each
 * save and on each side of each delete, and the next deploy's first step over it.
 */
import { vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  replayDeleteMarks,
  settlingAfterOp,
} from '../../../src/deployment/rollback-executor/replay-delete-marks.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import {
  supersededAfterRollback,
  supersededResourcesOf,
} from '../../../src/deployment/superseded-resources.js';
import { reconcileDestroyUnsettled } from '../../../src/deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type {
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../../src/types/state.js';

export const TYPE = 'AWS::SNS::Topic';
export const OLD = 'topic-old';
export const NEW = 'topic-new';
export const RECREATED = 'topic-old-2';

const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  setLevel: () => undefined,
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

export function rec(physicalId: string, overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    properties: { DisplayName: physicalId === RECREATED ? OLD : physicalId },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...overrides,
  };
}

export type ReadoptEntry = 'retained' | 'kept' | 'deferred';

export function readoptOp(entry: ReadoptEntry): CompletedOperation {
  return {
    logicalId: 'Topic',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: NEW,
    ...(entry === 'retained'
      ? {
          previousState: rec(OLD, { updateReplacePolicy: 'Retain' }),
          oldResourceRetained: true,
        }
      : {
          previousState: rec(OLD),
          oldResourceRetained: false,
          oldResourceMaySurvive: entry,
        }),
  };
}

export interface KillPoint {
  at: string;
  saved: Pick<StackState, 'resources' | 'supersededResources' | 'destroyUnsettled'>;
  live: Set<string>;
}

export function driver(
  live: Set<string>,
  state: Record<string, ResourceState>,
  opts: {
    base?: SupersededResourceRecord[];
    deleteError?: Error;
    /** Only this physical id's delete fails. */
    deleteErrorFor?: string;
    unlisted?: boolean;
    unmarked?: boolean;
    /** The automatic rollback's shape: one shared queue, no loaded superseded list. */
    automatic?: boolean;
    failSave?: boolean;
    /** 1-based calls of the driver's throwing save that fail. */
    failSaves?: number[];
  } = {}
) {
  const host: Pick<StackState, 'destroyUnsettled'> = {};
  const base: Pick<StackState, 'supersededResources'> =
    opts.base === undefined ? {} : { supersededResources: [...opts.base] };
  const pending: Pick<StackState, 'supersededResources'> = {};
  const body = (): KillPoint['saved'] =>
    structuredClone({
      resources: state,
      ...supersededAfterRollback(base, pending, state),
      ...(host.destroyUnsettled !== undefined && { destroyUnsettled: host.destroyUnsettled }),
    });
  const store = { saved: body() };
  const kills: KillPoint[] = [{ at: 'start', saved: store.saved, live: new Set(live) }];
  const save = (at: string): void => {
    store.saved = body();
    kills.push({ at, saved: store.saved, live: new Set(live) });
  };
  let calls = 0;
  const marks = replayDeleteMarks(
    host,
    async (onStart) => {
      onStart();
      calls++;
      if (opts.failSave === true || opts.failSaves?.includes(calls)) {
        throw new Error('SlowDown: the state was not saved');
      }
      save('marker save');
    },
    'S'
  );
  const afterOp = settlingAfterOp(marks, () => save('step save'));
  const deleted: string[] = [];
  const provider = {
    create: vi.fn(async () => {
      live.add(RECREATED);
      return { physicalId: RECREATED, attributes: {} };
    }),
    delete: vi.fn(async (_logicalId: string, physicalId: string) => {
      kills.push({ at: `before deleting ${physicalId}`, saved: store.saved, live: new Set(live) });
      if (
        opts.deleteError !== undefined &&
        (opts.deleteErrorFor === undefined || opts.deleteErrorFor === physicalId)
      ) {
        throw opts.deleteError;
      }
      deleted.push(physicalId);
      live.delete(physicalId);
      kills.push({ at: `after deleting ${physicalId}`, saved: store.saved, live: new Set(live) });
    }),
    readCurrentState: vi.fn(async (physicalId: string) =>
      live.has(physicalId)
        ? { DisplayName: physicalId === RECREATED ? OLD : physicalId }
        : RESOURCE_NOT_FOUND
    ),
  };
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
      getCloudControlProvider: () => provider,
    } as unknown as RollbackExecutorContext['providerRegistry'],
    ...(opts.unmarked !== true && { deleteMarks: marks }),
    ...(opts.automatic !== true && { supersededResources: supersededResourcesOf(base) }),
  };
  const cleanup =
    opts.unlisted === true ? {} : segmentCleanupOptions(opts.automatic === true, pending, base);
  const run = (ops: CompletedOperation[]) =>
    replayRollback(ops, state, 'S', ctx, { afterOp, ...cleanup });
  /** A later step's save of the same run. */
  const saveAgain = (): void => save('later save');
  return { ctx, run, kills, deleted, provider, store, base, pending, saveAgain };
}

export function namedIds(saved: Pick<StackState, 'resources' | 'supersededResources'>): Set<string> {
  return new Set([
    ...Object.values(saved.resources).map((r) => r.physicalId),
    ...supersededResourcesOf(saved).map((e) => e.state.physicalId),
  ]);
}

/** The next deploy's first step (`reconcileDestroyUnsettled`) over what the kill saved. */
export async function nextDeploy(point: KillPoint): Promise<StackState> {
  const state = structuredClone({ version: 19, stackName: 'S', ...point.saved }) as StackState;
  const reader = {
    readCurrentState: async (physicalId: string) =>
      point.live.has(physicalId) ? {} : RESOURCE_NOT_FOUND,
  };
  await reconcileDestroyUnsettled(
    {
      providerRegistry: {
        getProviderFor: () => ({ provider: reader }),
        getCloudControlProvider: () => reader,
      } as never,
      childState: async () => null,
      logger: { info: () => undefined, warn: () => undefined },
    },
    'S',
    state,
    new Set(Object.keys(point.saved.resources))
  );
  return state;
}
