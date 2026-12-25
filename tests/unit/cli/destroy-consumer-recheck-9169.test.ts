/**
 * go-to-k/cdkd#9169: the consumer scan under the destroy's lock reused the verdict of the
 * pre-prompt read, so a producer deployed with a new export while the prompt waited, and imported
 * by a consumer deployed after it, was destroyed. Exhaustive twin of
 * `specs/tla/destroy-consumer-recheck/CdkdDestroyConsumerRecheck.tla`, over the real
 * `runDestroyForStack`, every export-set shape at each read, both consumer timings and every
 * route (`cdkd destroy` and `cdkd state destroy`, prompt or `--yes`, with and without
 * `--remove-protection`), and a record with no resources (the empty-stack path):
 *
 *   NoImportedProducerDestroyed -> nothing is deleted while a live consumer imports the producer
 *     at the lock (the generator keeps the model's imports => exports).
 *   (performance, unit test only) no stack listing under the lock when neither read may publish
 *     an export.
 *   NoUnlistedOrphanDropped -> a rollback orphan added while the prompt waited refuses the destroy.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vite-plus/test';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (fn: () => void) => fn(),
  }),
}));
const onPrompt = vi.hoisted(() => ({ write: (): void => undefined }));
vi.mock('node:readline/promises', () => ({
  createInterface: () => ({
    question: async () => {
      onPrompt.write();
      return 'y';
    },
    close: () => undefined,
  }),
}));

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { mayPublishImportedExports } from '../../../src/cli/commands/destroy-runner/helpers.js';
import { CdkdError, StackHasActiveImportsError } from '../../../src/utils/error-handler.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { resetRefactorMarkerReadsForTest } from '../../../src/state/refactor-marker.js';

await loadProviderClasses();

const REGION = 'us-east-1';

type ExportSet = Pick<StackState, 'outputs' | 'exportNames'>;
const SHAPES: Array<[string, ExportSet]> = [
  ['known empty', { outputs: {}, exportNames: [] }],
  ['unknown', { outputs: {} }],
  ['an export', { outputs: {}, exportNames: ['Prod:QueueUrl'] }],
  ['an output', { outputs: { QueueUrl: 'u' }, exportNames: [] }],
  ['malformed', { outputs: {}, exportNames: 'Prod:QueueUrl' as unknown as string[] }],
];

function producer(exportSet: ExportSet, extra: Partial<StackState> = {}): StackState {
  return {
    version: 19,
    stackName: 'Prod',
    region: REGION,
    resources: {
      Queue: {
        physicalId: 'https://sqs/queue',
        resourceType: 'AWS::SQS::Queue',
        properties: {},
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      },
    },
    ...exportSet,
    ...extra,
    lastModified: 0,
  };
}

const consumer: StackState = {
  version: 19,
  stackName: 'Cons',
  region: REGION,
  resources: { Param: { physicalId: 'p', resourceType: 'AWS::SSM::Parameter', properties: {} } },
  outputs: {},
  exportNames: [],
  imports: [{ exportName: 'Prod:QueueUrl', sourceStack: 'Prod', sourceRegion: REGION }],
  lastModified: 0,
};

interface Route {
  prompt: boolean;
  stateDestroy: boolean;
  removeProtection: boolean;
}

/** A world whose `write` lands between the pre-prompt read and the lock. */
function world(snapshot: StackState, afterWrite: StackState, consumerAfterWrite: boolean) {
  let prod = snapshot;
  let consumerLive = false;
  let written = false;
  let listingsAfterWrite = 0;
  const write = (): void => {
    written = true;
    prod = afterWrite;
    consumerLive = consumerAfterWrite;
  };
  const stateBackend = {
    deleteState: vi.fn().mockResolvedValue(undefined),
    saveState: vi.fn().mockResolvedValue(undefined),
    listStacks: vi.fn(async () => {
      if (written) listingsAfterWrite++;
      return [
        { stackName: 'Prod', region: REGION },
        ...(consumerLive ? [{ stackName: 'Cons', region: REGION }] : []),
      ];
    }),
    getState: vi.fn(async (name: string) => ({
      state: structuredClone(name === 'Cons' ? consumer : prod),
      etag: 'e',
    })),
  } as unknown as S3StateBackend;
  return {
    stateBackend,
    write,
    setConsumerLive: (live: boolean) => (consumerLive = live),
    listingsAfterWrite: () => listingsAfterWrite,
  };
}

async function destroy(
  snapshot: StackState,
  afterWrite: StackState,
  timing: { consumerBefore: boolean; consumerAfterWrite: boolean },
  route: Route
) {
  const w = world(snapshot, afterWrite, timing.consumerAfterWrite);
  w.setConsumerLive(timing.consumerBefore);
  onPrompt.write = route.prompt ? w.write : () => undefined;
  const provider = { delete: vi.fn().mockResolvedValue(undefined) };
  const ctx = {
    stateBackend: w.stateBackend,
    lockManager: {
      acquireLock: vi.fn(async () => {
        if (!route.prompt) w.write();
        return true;
      }),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as unknown as LockManager,
    providerRegistry: {
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
    } as unknown as ProviderRegistry,
    baseAwsClients: {} as unknown as AwsClients,
    baseRegion: REGION,
    stateBucket: 'state-bucket',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
    skipConfirmation: !route.prompt,
    ...(route.stateDestroy && { stateDestroy: true }),
    ...(route.removeProtection && { removeProtection: true }),
  };
  resetRefactorMarkerReadsForTest();
  const thrown = await runDestroyForStack('Prod', structuredClone(snapshot), ctx).then(
    () => undefined,
    (e: unknown) => e
  );
  return { thrown, deleted: provider.delete.mock.calls.length > 0, w };
}

const ROUTES: Route[] = [false, true].flatMap((prompt) =>
  [false, true].flatMap((stateDestroy) =>
    [false, true].map((removeProtection) => ({ prompt, stateDestroy, removeProtection }))
  )
);

describe('the consumer scan under the destroy lock re-derives its gate (#9169)', () => {
  let originalIsTTY: boolean | undefined;
  beforeAll(() => {
    originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  });
  afterAll(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
  });

  it('refuses a producer that gained an export and a consumer while the prompt waited', async () => {
    const { thrown, deleted } = await destroy(
      producer({ outputs: {}, exportNames: [] }),
      producer({ outputs: {}, exportNames: ['Prod:QueueUrl'] }),
      { consumerBefore: false, consumerAfterWrite: true },
      { prompt: true, stateDestroy: false, removeProtection: false }
    );
    expect(thrown).toBeInstanceOf(StackHasActiveImportsError);
    expect(deleted).toBe(false);
  });

  it('holds the model invariants over every shape, timing and route', async () => {
    let refusedUnderLock = 0;
    let destroyedWithoutScan = 0;
    for (const [, before] of SHAPES) {
      for (const [, after] of SHAPES) {
        for (const consumerBefore of [false, true]) {
          for (const consumerAfterWrite of [false, true]) {
            if (consumerBefore && !mayPublishImportedExports(before)) continue;
            if (consumerAfterWrite && !mayPublishImportedExports(after)) continue;
            for (const route of ROUTES) {
              const label = JSON.stringify({ before, after, consumerBefore, consumerAfterWrite, route });
              const { thrown, deleted, w } = await destroy(
                producer(before),
                producer(after),
                { consumerBefore, consumerAfterWrite },
                route
              );
              if (consumerBefore) {
                expect(thrown, label).toBeInstanceOf(StackHasActiveImportsError);
                expect(w.listingsAfterWrite(), `${label}: refused before the prompt`).toBe(0);
              } else if (consumerAfterWrite) {
                expect(thrown, label).toBeInstanceOf(StackHasActiveImportsError);
                refusedUnderLock++;
              } else {
                expect(thrown, label).toBeUndefined();
              }
              if (consumerAfterWrite) expect(deleted, label).toBe(false);
              if (!mayPublishImportedExports(before) && !mayPublishImportedExports(after)) {
                expect(w.listingsAfterWrite(), `${label}: no scan`).toBe(0);
                if (deleted) destroyedWithoutScan++;
              }
            }
          }
        }
      }
    }
    expect(refusedUnderLock).toBe(5 * 4 * ROUTES.length);
    expect(destroyedWithoutScan).toBe(ROUTES.length);
  });

  it('still scans under the lock on the pre-prompt verdict when the record now exports nothing', async () => {
    for (const route of ROUTES) {
      const { thrown, deleted } = await destroy(
        producer({ outputs: {}, exportNames: ['Prod:QueueUrl'] }),
        producer({ outputs: {}, exportNames: [] }),
        { consumerBefore: false, consumerAfterWrite: true },
        route
      );
      expect(thrown, JSON.stringify(route)).toBeInstanceOf(StackHasActiveImportsError);
      expect(deleted).toBe(false);
    }
  });

  it('scans a record with no resources under its lock, over every shape and route', async () => {
    for (const [, before] of SHAPES) {
      for (const [, after] of SHAPES) {
        for (const [consumerBefore, consumerAfterWrite] of [
          [false, false],
          [false, true],
          [true, true],
        ]) {
          if (consumerBefore && !mayPublishImportedExports(before)) continue;
          if (consumerAfterWrite && !mayPublishImportedExports(after)) continue;
          for (const stateDestroy of [false, true]) {
            const label = JSON.stringify({ before, after, consumerBefore, consumerAfterWrite, stateDestroy });
            const { thrown, w } = await destroy(
              producer(before, { resources: {} }),
              producer(after, { resources: {} }),
              { consumerBefore, consumerAfterWrite },
              { prompt: false, stateDestroy, removeProtection: false }
            );
            if (consumerAfterWrite) expect(thrown, label).toBeInstanceOf(StackHasActiveImportsError);
            else expect(thrown, label).toBeUndefined();
            if (!mayPublishImportedExports(after)) expect(w.listingsAfterWrite(), label).toBe(0);
          }
        }
      }
    }
  });

  it('refuses a rollback orphan a failed deploy added while the prompt waited', async () => {
    const orphan = {
      logicalId: 'Kept',
      state: { physicalId: 'kept-1', resourceType: 'AWS::SQS::Queue', properties: {} },
    } as unknown as NonNullable<StackState['orphans']>[number];
    for (const route of ROUTES) {
      const { thrown, deleted } = await destroy(
        producer({ outputs: {}, exportNames: [] }),
        producer({ outputs: {}, exportNames: [] }, { orphans: [orphan] }),
        { consumerBefore: false, consumerAfterWrite: false },
        route
      );
      expect((thrown as CdkdError | undefined)?.code, JSON.stringify(route)).toBe('STATE_CHANGED');
      expect(deleted).toBe(false);
    }
  });
});
