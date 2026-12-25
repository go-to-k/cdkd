/**
 * go-to-k/cdkd#9243: a consumer record the destroy's scan could not read counted as no consumer,
 * so the producer was destroyed with exit 0 while that consumer may import its export. Every
 * destroy entry point now refuses on one, as the deploy does. The fence below keeps every caller
 * of the scan on a path that decides on an unreadable record.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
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

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { refuseDestroyOfImportedProducer } from '../../../src/state/active-import-consumers.js';
import { StackHasActiveImportsError, StateError } from '../../../src/utils/error-handler.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { resetRefactorMarkerReadsForTest } from '../../../src/state/refactor-marker.js';

await loadProviderClasses();

const REGION = 'us-east-1';
const CONSUMER_REGION = 'eu-west-1';

function producer(resources: StackState['resources']): StackState {
  return {
    version: 19,
    stackName: 'Prod',
    region: REGION,
    resources,
    outputs: {},
    exportNames: ['Prod:QueueUrl'],
    lastModified: 0,
  };
}

const QUEUE: StackState['resources'] = {
  Queue: {
    physicalId: 'https://sqs/queue',
    resourceType: 'AWS::SQS::Queue',
    properties: {},
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  },
};

const READ_FAILURES: Array<[string, () => Error]> = [
  ['an S3 read failing after retries', () => new Error('SlowDown: please reduce your request rate')],
  ['a record written by a newer cdkd', () => new StateError('state schema version 99 is newer than this cdkd supports')],
  ['a malformed body', () => new SyntaxError('Unexpected token < in JSON at position 0')],
];

/** The destroy entry point that refuses, keyed by the file that calls the refusal. */
type EntryPoint = 'run.ts' | 'preflight.ts' | 'under-lock-steps.ts';
const ENTRY_POINTS: Record<EntryPoint, { resources: StackState['resources']; unreadableFrom: 'start' | 'lock' }> = {
  // The pre-flight scan of a stack with resources, before the lock.
  'run.ts': { resources: QUEUE, unreadableFrom: 'start' },
  // A record with no resources takes the empty-stack path, which scans only under its lock.
  'preflight.ts': { resources: {}, unreadableFrom: 'start' },
  // The scan under the lock of a stack with resources: the consumer appears after the pre-flight.
  'under-lock-steps.ts': { resources: QUEUE, unreadableFrom: 'lock' },
};

async function destroy(entry: EntryPoint, failure: () => Error, stateDestroy: boolean) {
  const { resources, unreadableFrom } = ENTRY_POINTS[entry];
  const prod = producer(resources);
  let locked = false;
  const stateBackend = {
    deleteState: vi.fn().mockResolvedValue(undefined),
    saveState: vi.fn().mockResolvedValue(undefined),
    listStacks: vi.fn(async () => [
      { stackName: 'Prod', region: REGION },
      ...(unreadableFrom === 'start' || locked ? [{ stackName: 'Cons', region: CONSUMER_REGION }] : []),
    ]),
    getState: vi.fn(async (name: string) => {
      if (name === 'Cons') throw failure();
      return { state: structuredClone(prod), etag: 'e' };
    }),
  } as unknown as S3StateBackend;
  const provider = { delete: vi.fn().mockResolvedValue(undefined) };
  const lockManager = {
    acquireLock: vi.fn(async () => {
      locked = true;
      return true;
    }),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  };
  const ctx = {
    stateBackend,
    lockManager: lockManager as unknown as LockManager,
    providerRegistry: {
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
    } as unknown as ProviderRegistry,
    baseAwsClients: {} as unknown as AwsClients,
    baseRegion: REGION,
    stateBucket: 'state-bucket',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
    skipConfirmation: true,
    ...(stateDestroy && { stateDestroy: true }),
  };
  resetRefactorMarkerReadsForTest();
  const thrown = await runDestroyForStack('Prod', structuredClone(prod), ctx).then(
    () => undefined,
    (e: unknown) => e
  );
  return { thrown, provider, stateBackend, lockManager };
}

describe('a destroy refuses while a consumer record cannot be read (#9243)', () => {
  beforeEach(() => vi.clearAllMocks());

  for (const entry of Object.keys(ENTRY_POINTS) as EntryPoint[]) {
    for (const [label, failure] of READ_FAILURES) {
      for (const stateDestroy of [false, true]) {
        const command = stateDestroy ? 'cdkd state destroy' : 'cdkd destroy';
        it(`${command}, ${entry}: ${label}`, async () => {
          const { thrown, provider, stateBackend, lockManager } = await destroy(entry, failure, stateDestroy);
          expect(thrown).toBeInstanceOf(StackHasActiveImportsError);
          const refusal = thrown as StackHasActiveImportsError;
          expect(refusal.consumers).toEqual([]);
          expect(refusal.unreadable).toEqual([{ stackName: 'Cons', region: CONSUMER_REGION }]);
          expect(refusal.message).toContain('Cons (eu-west-1)');
          expect(refusal.message).toContain('cdkd state show');
          expect(provider.delete).not.toHaveBeenCalled();
          expect(stateBackend.deleteState).not.toHaveBeenCalled();
          if (entry === 'run.ts') expect(lockManager.acquireLock).not.toHaveBeenCalled();
          else expect(lockManager.releaseLock).toHaveBeenCalled();
        });
      }
    }
  }

  it('gives only the read check as the next step when no importer is named', () => {
    const err = new StackHasActiveImportsError('Prod', REGION, [], {
      unreadable: [{ stackName: 'Cons', region: CONSUMER_REGION }],
    });
    expect(err.message).toContain('other stacks may still import its outputs');
    expect(err.message).not.toContain('Destroy the consumer first');
  });

  it('counts a record whose imports is not a list as unreadable', async () => {
    const backend = {
      listStacks: vi.fn(async () => [{ stackName: 'Cons', region: REGION }]),
      getState: vi.fn(async () => ({
        state: { ...producer(QUEUE), stackName: 'Cons', imports: { length: 0 } },
        etag: 'e',
      })),
    } as unknown as S3StateBackend;
    const refusal = await refuseDestroyOfImportedProducer('Prod', REGION, {
      stateBackend: backend,
      baseRegion: REGION,
    }).catch((e: unknown) => e);
    expect((refusal as StackHasActiveImportsError).unreadable).toEqual([
      { stackName: 'Cons', region: REGION },
    ]);
  });

  it('lists unreadable records in a fixed order', async () => {
    const backend = {
      listStacks: vi.fn(async () => [
        { stackName: 'b', region: REGION },
        { stackName: 'B', region: REGION },
        { stackName: 'a', region: REGION },
      ]),
      getState: vi.fn(async () => {
        throw new Error('read failed');
      }),
    } as unknown as S3StateBackend;
    const refusal = await refuseDestroyOfImportedProducer('Prod', REGION, {
      stateBackend: backend,
      baseRegion: REGION,
    }).catch((e: unknown) => e);
    expect((refusal as StackHasActiveImportsError).unreadable.map((u) => u.stackName)).toEqual([
      'B',
      'a',
      'b',
    ]);
  });

  it('names both the importer and the unreadable record when both are found', async () => {
    const err = new StackHasActiveImportsError(
      'Prod',
      REGION,
      [{ consumerStack: 'Reader', consumerRegion: REGION, exportName: 'Prod:QueueUrl' }],
      { unreadable: [{ stackName: 'Cons', region: CONSUMER_REGION }] }
    );
    expect(err.message).toContain('the following stacks still import its outputs');
    expect(err.message).toContain('Reader (us-east-1)');
    expect(err.message).toContain('Cons (eu-west-1)');
  });
});

const SRC = join(import.meta.dirname, '../../../src');

function callers(callee: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const file of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(join(SRC, file), 'utf8');
    // An import or re-export may rename the function: count calls under every local name.
    const names = [
      callee,
      ...[...text.matchAll(new RegExp(`\\b${callee}\\s+as\\s+(\\w+)`, 'g'))].map((m) => m[1]!),
    ];
    const hits = names.reduce(
      (n, name) =>
        n + (text.match(new RegExp(`(?<!function |typeof )\\b${name}\\s*\\(`, 'g'))?.length ?? 0),
      0
    );
    if (hits > 0) found.set(relative(SRC, join(SRC, file)).split('\\').join('/'), hits);
  }
  return found;
}

describe('every caller of the consumer scan decides on an unreadable record', () => {
  it('calls the raw scan only from the destroy refusal and the deploy, which refuses on its own', () => {
    // A new caller either refuses through `refuseDestroyOfImportedProducer` or, like the deploy,
    // collects the unreadable records itself and is listed here with a test that drives it.
    expect(Object.fromEntries(callers('scanActiveConsumers'))).toEqual({
      'state/active-import-consumers.ts': 1,
      'deployment/deploy-engine/deploy-flow/plan-checks.ts': 1,
    });
  });

  it('drives every destroy call site of the refusal above', () => {
    const sites = callers('refuseDestroyOfImportedProducer');
    const driven = Object.keys(ENTRY_POINTS).map((f) => `cli/commands/destroy-runner/${f}`);
    expect([...sites.keys()].sort()).toEqual(driven.sort());
    expect([...sites.values()]).toEqual([1, 1, 1]);
  });
});
