import { vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

export const SSM = 'AWS::SSM::Parameter';
export const RULE = 'AWS::ElasticLoadBalancingV2::ListenerRule';

export const record = (
  id: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  resourceType = SSM
): ResourceState => ({
  physicalId: `phys-${id}`,
  resourceType,
  properties,
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

export interface Changed {
  id: string;
  kind: 'update' | 'create';
  type?: string;
  /** Dependencies of the record the failed deploy left. */
  now?: string[];
  /** Dependencies of the record from before it. */
  before?: string[];
  nowProps?: Record<string, unknown>;
  beforeProps?: Record<string, unknown>;
  /** More of the journaled op. */
  op?: Partial<CompletedOperation>;
}

/** Replays `changes` (in completion order) with sends that take a turn, and logs each send's span. */
export async function replay(
  changes: readonly Changed[],
  options: {
    concurrency?: number;
    fails?: ReadonlySet<string>;
    /** Whether AWS refuses a send as it ends, given the sends so far. */
    refuses?: (id: string, spans: ReadonlyMap<string, { start: number; end: number }>) => boolean;
    ms?: (id: string) => number;
    onStart?: (id: string) => void;
    isInterrupted?: () => boolean;
    afterOp?: (id: string) => Promise<void>;
    /** More of what the provider's update answers. */
    answers?: (id: string) => Partial<ResourceUpdateResult>;
    extra?: Parameters<typeof replayRollback>[4];
  } = {}
) {
  const state: Record<string, ResourceState> = {};
  const ops: CompletedOperation[] = changes.map((c) => {
    const type = c.type ?? SSM;
    const properties = c.nowProps ?? { Value: `new-${c.id}` };
    state[c.id] = record(c.id, properties, c.now ?? [], type);
    return {
      logicalId: c.id,
      resourceType: type,
      provisionedBy: 'sdk',
      physicalId: `phys-${c.id}`,
      properties,
      ...(c.kind === 'create'
        ? { changeType: 'CREATE' as const }
        : {
            changeType: 'UPDATE' as const,
            previousState: record(
              c.id,
              c.beforeProps ?? { Value: `old-${c.id}` },
              c.before ?? c.now ?? [],
              type
            ),
          }),
      ...c.op,
    } as CompletedOperation;
  });
  let clock = 0;
  let running = 0;
  let most = 0;
  const spans = new Map<string, { start: number; end: number }>();
  const send = async (id: string): Promise<void> => {
    const span = { start: clock++, end: Infinity };
    spans.set(id, span);
    most = Math.max(most, ++running);
    options.onStart?.(id);
    await new Promise((resolve) => setTimeout(resolve, options.ms?.(id) ?? 1));
    running--;
    span.end = clock++;
    if (options.fails?.has(id) || options.refuses?.(id, spans) === true) throw Object.assign(new Error(`refused ${id}`), { name: 'ValidationException' });
  };
  const provider = {
    update: async (id: string, physicalId: string) => {
      await send(id);
      return { physicalId, wasReplaced: false, attributes: {}, ...options.answers?.(id) };
    },
    delete: async (id: string) =>
      send(changes.some((c) => c.id === id && c.kind === 'create') ? id : `${id} delete`),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const result = await replayRollback(ops, state, 'S', ctx, {
    ...(options.concurrency !== undefined && { concurrency: options.concurrency }),
    ...(options.isInterrupted && { isInterrupted: options.isInterrupted }),
    ...(options.afterOp && { afterOp: options.afterOp }),
    ...options.extra,
  });
  return { state, result, spans, most, logger };
}
