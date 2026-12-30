/**
 * A deploy whose template keeps `Kept` and removes each of `removed`, driven through the real
 * `executeDeployment` over an in-memory state store (the S3 body a kill would leave). The calling
 * test file mocks the logger, the resolver, the deadline wrapper, the AWS clients and the live
 * renderer, as `removals-post-success-7209.test.ts` does.
 */
import { vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { executeDeployment } from '../../../src/deployment/deploy-engine/execute.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

export const TYPE = 'AWS::SQS::QueuePolicy';
export const KEPT_TYPE = 'AWS::SNS::Topic';

export const record = (
  physicalId: string,
  extra: Partial<ResourceState> = {},
  type = TYPE
): ResourceState =>
  ({
    physicalId,
    resourceType: type,
    properties: { Name: physicalId },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...extra,
  }) as ResourceState;

export interface Harness {
  live: Set<string>;
  order: string[];
  /** physical id -> what its delete does; a throw is the delete's failure. */
  onDelete: Map<string, () => unknown>;
  store: Map<string, { state: StackState; etag: string }>;
  saves: Array<{ stack: string; state: StackState; expectedEtag?: string }>;
  failSaveWhen: (state: StackState) => boolean;
  provider: ResourceProvider;
  makeEngine(opts?: {
    nested?: true;
    concurrency?: number;
    wait?: { timeoutMs: number; pollMs: number };
  }): DeployEngine;
  deploy(
    engine: DeployEngine,
    opts?: {
      stackName?: string;
      removed?: string[];
      records?: Record<string, Partial<ResourceState>>;
      /** Nested stack rows the template keeps -> what each depends on. */
      rows?: Record<string, string[]>;
      marker?: StackState['destroyUnsettled'];
    }
  ): Promise<{ state: StackState; actualCounts: Record<string, number>; host: StackState }>;
}

export function removalHarness(): Harness {
  const h = {
    live: new Set<string>(),
    order: [] as string[],
    onDelete: new Map<string, () => unknown>(),
    store: new Map<string, { state: StackState; etag: string }>(),
    saves: [] as Array<{ stack: string; state: StackState; expectedEtag?: string }>,
    failSaveWhen: (_state: StackState) => false,
  } as Harness;
  h.provider = {
    create: vi.fn(),
    update: vi.fn(async (logicalId: string, physicalId: string) => {
      h.order.push(`update ${logicalId}`);
      return { physicalId, wasReplaced: false, attributes: {} };
    }),
    delete: vi.fn(async (_logicalId: string, physicalId: string) => {
      h.order.push(`delete ${physicalId}`);
      await h.onDelete.get(physicalId)?.();
      h.live.delete(physicalId);
    }),
    readCurrentState: vi.fn(async (physicalId: string) =>
      h.live.has(physicalId) ? { Name: physicalId } : RESOURCE_NOT_FOUND
    ),
    getAttribute: vi.fn(),
    disableOuterRetry: true,
  } as unknown as ResourceProvider;

  h.makeEngine = (opts = {}) => {
    const registry = {
      getProvider: vi.fn(() => h.provider),
      getProviderFor: vi.fn(() => ({ provider: h.provider, provisionedBy: 'sdk' as const })),
      getRegisteredTypes: vi.fn(() => []),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn(() => undefined),
    };
    let etagSeq = 0;
    return new DeployEngine(
      {
        getState: vi.fn(async (stack: string) => {
          const held = h.store.get(stack);
          return held === undefined ? null : { state: structuredClone(held.state), etag: held.etag };
        }),
        listStacks: vi.fn(async () => []),
        saveState: vi.fn(
          async (stack: string, _region: string, state: StackState, options?: { expectedEtag?: string }) => {
            if (h.failSaveWhen(state)) throw new Error('AccessDenied: cannot write the state');
            const etag = `e${++etagSeq}`;
            h.store.set(stack, { state: structuredClone(state), etag });
            h.saves.push({ stack, state: structuredClone(state), expectedEtag: options?.expectedEtag });
            return etag;
          }
        ),
        loadRollbackJournal: vi.fn(async () => null),
        deleteRollbackJournal: vi.fn(async () => undefined),
        purgeRollbackJournalVersions: vi.fn(async () => undefined),
        rollbackJournalReadAbsent: vi.fn(() => false),
        warmConnections: vi.fn(async () => undefined),
      } as unknown as never,
      {
        acquireLockWithRetry: vi.fn(async () => undefined),
        listRetiringExports: vi.fn(async () => undefined),
        releaseLock: vi.fn(async () => undefined),
      } as unknown as never,
      { getDirectDependencies: () => [] } as unknown as never,
      {} as unknown as never,
      registry as unknown as never,
      {
        concurrency: opts.concurrency ?? 4,
        noRollback: true,
        ...(opts.wait !== undefined && { unsettledRevertWait: opts.wait }),
        ...(opts.nested === true && {
          parentStackInfo: { parentStack: 'Root', parentLogicalId: 'Child', parentRegion: 'us-east-1' },
        }),
      } as never,
      'us-east-1'
    );
  };

  h.deploy = async (engine, opts = {}) => {
    const stackName = opts.stackName ?? 'MyStack';
    const removed = opts.removed ?? [];
    const resources: Record<string, ResourceState> = { Kept: record('kept-1', {}, KEPT_TYPE) };
    for (const id of removed) {
      resources[id] = record(`${id}-1`, opts.records?.[id]);
      h.live.add(`${id}-1`);
    }
    for (const [row, dependencies] of Object.entries(opts.rows ?? {})) {
      resources[row] = record(`arn:nested/${row}`, { dependencies }, 'AWS::CloudFormation::Stack');
    }
    const template = {
      Resources: {
        Kept: { Type: KEPT_TYPE, Properties: { Name: 'kept-2' } },
        ...Object.fromEntries(
          Object.keys(opts.rows ?? {}).map((row) => [row, { Type: 'AWS::CloudFormation::Stack' }])
        ),
      },
    } as unknown as CloudFormationTemplate;
    const currentState = {
      version: 13,
      stackName,
      region: 'us-east-1',
      resources,
      outputs: {},
      ...(opts.marker !== undefined && { destroyUnsettled: opts.marker }),
      lastModified: 0,
    } as unknown as StackState;
    h.store.set(stackName, { state: structuredClone(currentState), etag: 'etag-0' });
    const changes = new Map<string, ResourceChange>([
      [
        'Kept',
        {
          logicalId: 'Kept',
          changeType: 'UPDATE',
          resourceType: KEPT_TYPE,
          currentProperties: { Name: 'kept-1' },
          desiredProperties: { Name: 'kept-2' },
          propertyChanges: [
            { path: 'Name', oldValue: 'kept-1', newValue: 'kept-2', requiresReplacement: false },
          ],
        } as unknown as ResourceChange,
      ],
      ...removed.map(
        (id) =>
          [
            id,
            { logicalId: id, changeType: 'DELETE', resourceType: TYPE, currentProperties: {} },
          ] as [string, ResourceChange]
      ),
    ]);
    const result = (await executeDeployment(
      engine,
      template,
      currentState,
      changes,
      {} as never,
      [['Kept']],
      stackName,
      template,
      undefined,
      undefined,
      'etag-0'
    )) as unknown as { state: StackState; actualCounts: Record<string, number> };
    return { ...result, host: currentState };
  };
  return h;
}
