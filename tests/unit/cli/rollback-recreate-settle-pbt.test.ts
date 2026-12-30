/**
 * Property test of the real `cdkd rollback` re-creating what failed delete-first replacements
 * deleted, over runs killed at any write, failing on another op or with the settle's save refused,
 * or with a restored copy an interrupted destroy or deploy deleted between runs, then run again: the twin of `specs/tla/destroy-interrupt/CdkdDestroyInterrupt.tla` for
 * `Op = "cli"` (go-to-k/cdkd#9464), and with a completed reversal in the segment for `Op = "cliRev"`
 * (go-to-k/cdkd#9452):
 *
 *   NoStaleSuspect (CdkdDestroyInterrupt.tla) -> once the segment is popped, the saved marker
 *     names no record whose resource AWS holds.
 *   GoneRecordStaysSuspect (CdkdDestroyInterrupt.tla) -> a saved record naming a resource AWS
 *     lacks is always named by the saved marker.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import type { StackState } from '../../../src/types/state.js';
import { readAtKeyRegion } from '../_state-read-double.js';
import { rollbackJournalFake, type RollbackJournalFakeShape } from '../_rollback-journal-fake.js';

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
  readCurrentState: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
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
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { markedAtOf, markerAfterRemovals } from '../../../src/state/destroy-unsettled.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';

const REGION = 'us-east-1';
const STACK = 'S';
const TYPE = 'AWS::SNS::Subscription';

/** What a provider throws: its wrapper around the SDK error, as the real call does. */
const awsFailure = (name: string, message: string, status: number, logicalId: string, physicalId: string) =>
  new ProvisioningError(
    `${name}: ${message}`,
    TYPE,
    logicalId,
    physicalId,
    Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } })
  );

const rec = (physicalId: string) => ({
  physicalId,
  resourceType: TYPE,
  properties: { Protocol: 'sqs' },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk' as const,
});

interface Run {
  /** Writes that land before the kill; none means no kill. */
  killAt: number | undefined;
  refuseSettle: boolean;
  failElsewhere: boolean;
  /** Before the run, an interrupted destroy or deploy deletes a restored copy and marks it. */
  outsideDelete?: 'destroy' | 'deploy' | undefined;
}

interface Disk {
  state: StackState;
  segments: Array<Record<string, unknown>>;
  live: Set<string>;
  /** Copies a deploy between runs is deleting: AWS still reads them. */
  deleting: Set<string>;
  /** Ids under six characters, which no reader's record can be moved onto. */
  short: boolean;
  /** The marked ids the rollback restores: a settle drops one of them. */
  restores: string[];
  /**
   * A kill stopped the reversal stamp's write after the step save landed: the model's unmodelled
   * window, whose re-run keeps the mark for the next deploy as before #9452.
   */
  stampLost: boolean;
}

/** `reversal`: the segment also holds X, a completed replacement whose new copy state names. */
function initial(ids: string[], elsewhere: boolean, short: boolean, reversal = false): Disk {
  const oldId = (id: string): string => (short ? `${id}o` : `${id}-old`);
  const resources: StackState['resources'] = {};
  for (const id of ids) resources[id] = rec(oldId(id));
  if (elsewhere) resources['C'] = rec('c-1');
  if (reversal) resources['X'] = rec('x-new');
  const marked = reversal ? [...ids, 'X'] : [...ids];
  return {
    state: {
      version: 9,
      stackName: STACK,
      region: REGION,
      resources,
      outputs: {},
      lastModified: 1,
      destroyUnsettled: {
        since: 1,
        inFlight: marked,
        by: 'deploy',
        markedAt: Object.fromEntries(marked.map((id) => [id, 1])),
      },
    } as StackState,
    segments: [
      {
        runId: 'run-1',
        timestamp: 1,
        operations: [
          ...(elsewhere
            ? [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'c-1' }]
            : []),
          ...(reversal
            ? [
                {
                  logicalId: 'X',
                  changeType: 'UPDATE',
                  resourceType: TYPE,
                  provisionedBy: 'sdk',
                  physicalId: 'x-new',
                  properties: { Protocol: 'sqs' },
                  previousState: rec('x-old'),
                },
              ]
            : []),
        ],
        failedOperations: ids.map((id) => ({
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: TYPE,
          provisionedBy: 'sdk',
          physicalId: oldId(id),
          previousState: rec(oldId(id)),
          attemptedProperties: { Protocol: 'sqs', FilterPolicy: {} },
          oldDeletedBeforeCreate: true,
        })),
      },
    ],
    live: new Set([...(elsewhere ? ['c-1'] : []), ...(reversal ? ['x-new'] : [])]),
    short,
    deleting: new Set(),
    restores: marked,
    stampLost: false,
  };
}

async function runOnce(disk: Disk, run: Run): Promise<void> {
  let writes = 0;
  const land = (): boolean => {
    writes++;
    return run.killAt === undefined || writes <= run.killAt;
  };
  let copies = 0;
  provider.create.mockImplementation(async (logicalId: string) => {
    const physicalId = disk.short
      ? `${logicalId}${copies++}`
      : `${logicalId}-copy-${disk.live.size}-${copies++}`;
    disk.live.add(physicalId);
    return { physicalId, attributes: {} };
  });
  provider.readCurrentState.mockImplementation(async (physicalId: string) =>
    disk.live.has(physicalId) || disk.deleting.has(physicalId)
      ? { Protocol: 'sqs' }
      : RESOURCE_NOT_FOUND
  );
  provider.delete.mockImplementation(async (logicalId: string, physicalId: string) => {
    if (run.failElsewhere && logicalId === 'C') throw awsFailure('ValidationError', 'the delete was refused', 400, 'C', physicalId);
    disk.live.delete(physicalId);
  });
  const backend = {
    ...rollbackJournalFake(),
    getRegistryMarker: vi.fn(async () => null),
    claimRegistryMarker: vi.fn(async () => 'claimed'),
    lockUnderPrefix: vi.fn(async () => false),
    listTopLevelPrefixes: vi.fn(async () => []),
    recordUnderPrefix: vi.fn(async () => 'absent'),
    listStacks: vi.fn(async () => [{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn(async () => []),
    getState: vi.fn(async () => readAtKeyRegion(structuredClone(disk.state), REGION)),
    loadRollbackJournal: vi.fn(async () =>
      (
      disk.segments.length === 0
        ? null
        : { journalVersion: 1, stackName: STACK, region: REGION, segments: structuredClone(disk.segments) }
      ) as unknown as RollbackJournal | null
    ),
    saveState: vi.fn(async (_s: string, _r: string, state: StackState) => {
      const kept = new Set(state.destroyUnsettled?.inFlight ?? []);
      const drops = (disk.state.destroyUnsettled?.inFlight ?? []).some(
        (id) => disk.restores.includes(id) && !kept.has(id)
      );
      if (run.refuseSettle && drops) throw new Error('AccessDenied: cannot write the state');
      if (!land()) throw new Error('killed');
      disk.state = structuredClone(state);
      return `etag-${writes}`;
    }),
    readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: 'etag-own' })),
    stackRef: (stack: string) => stack,
    popRollbackJournalSegment: vi.fn(async () => {
      if (!land()) throw new Error('killed');
      disk.segments.pop();
      return disk.segments.length;
    }),
    setRollbackJournalFailedOperations: vi.fn(async (_s: string, _r: string, ops: unknown[]) => {
      if (!land()) throw new Error('killed');
      disk.segments.at(-1)!['failedOperations'] = structuredClone(ops);
    }),
    addRollbackJournalEvidence: vi.fn(
      async (_s: string, _r: string, evidence: Record<string, unknown>, at?: { timestamp: number; runId?: string }) => {
        if (!land()) throw new Error('killed');
        const segment =
          at === undefined
            ? disk.segments.at(-1)
            : disk.segments.findLast((x) => x['timestamp'] === at.timestamp && x['runId'] === at.runId);
        if (segment === undefined) throw new Error('the rollback journal no longer holds the segment');
        // As the real writer: re-creates and held copies merge by logical id, left copies replace.
        const proven = evidence['provenCopies'] as Record<string, Record<string, unknown>> | undefined;
        if (proven !== undefined) {
          const had = (segment['provenCopies'] ?? {}) as Record<string, Record<string, unknown>>;
          for (const [id, links] of Object.entries(proven)) had[id] = { ...had[id], ...structuredClone(links) };
          segment['provenCopies'] = had;
        }
        const held = evidence['heldCopies'] as Record<string, string[]> | undefined;
        if (held !== undefined) {
          const had = (segment['heldCopies'] ?? {}) as Record<string, string[]>;
          for (const [id, ids] of Object.entries(held)) had[id] = [...new Set([...(had[id] ?? []), ...ids])].sort();
          segment['heldCopies'] = had;
        }
        if (evidence['leftCopies'] !== undefined) segment['leftCopies'] = structuredClone(evidence['leftCopies']);
      }
    ),
    rewriteRollbackJournalOperations: vi.fn(
      async (_s: string, _r: string, rewrite: (op: never, segment: never) => unknown) => {
        if (!land()) {
          disk.stampLost = true;
          throw new Error('killed');
        }
        for (const segment of disk.segments) {
          const ops = (segment['operations'] as never[] | undefined) ?? [];
          segment['operations'] = ops.map((op) => structuredClone(rewrite(op, segment as never)));
        }
        return 1;
      }
    ),
    deleteState: vi.fn(async () => undefined),
    deleteRollbackJournal: vi.fn(async () => true),
  } satisfies RollbackJournalFakeShape;
  setupMock.mockResolvedValue({
    stateBackend: { ...backend, prefix: 'cdkd' },
    lockManager: {
      acquireLockWithRetry: vi.fn(async () => undefined),
      releaseLock: vi.fn(async () => undefined),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
  await rollbackCommand(STACK, {
    yes: true,
    stateBucket: 'b',
    region: REGION,
  } as unknown as Parameters<typeof rollbackCommand>[1]).catch(() => undefined);
}

function checkInvariants(disk: Disk, ids: string[]): void {
  const suspects = new Set(disk.state.destroyUnsettled?.inFlight ?? []);
  // A delete sent after the segment is never settled by the rollback: AWS may still be deleting.
  const stamps = markedAtOf(disk.state.destroyUnsettled);
  const beforeSegment = (id: string): boolean => (stamps[id] ?? Infinity) <= 1;
  for (const id of ids) {
    const physicalId = disk.state.resources[id]?.physicalId;
    if (physicalId === undefined) continue;
    const lostWindow = id === 'X' && disk.stampLost;
    if (disk.segments.length === 0 && beforeSegment(id) && disk.live.has(physicalId) && !lostWindow) {
      expect(suspects.has(id), `NoStaleSuspect: ${id}`).toBe(false);
    }
    if (!disk.live.has(physicalId)) {
      expect(suspects.has(id), `GoneRecordStaysSuspect: ${id}`).toBe(true);
    }
  }
}

const runArb = fc.record({
  killAt: fc.option(fc.nat({ max: 8 }), { nil: undefined }),
  refuseSettle: fc.boolean(),
  failElsewhere: fc.boolean(),
  outsideDelete: fc.constantFrom(undefined, 'destroy', 'deploy'),
});

/**
 * An interrupted destroy or deploy between runs: the copy is gone (a deploy's still reads present
 * while it deletes), its record kept and marked after the segment was written.
 */
function deleteOutside(disk: Disk, ids: string[], by: 'destroy' | 'deploy'): void {
  if (disk.segments.length === 0) return;
  const id = ids.find((each) => {
    const physicalId = disk.state.resources[each]?.physicalId;
    return physicalId !== undefined && disk.live.has(physicalId);
  });
  if (id === undefined) return;
  const physicalId = disk.state.resources[id]!.physicalId;
  disk.live.delete(physicalId);
  if (by === 'deploy') disk.deleting.add(physicalId);
  if (by === 'deploy') {
    // A removal pass's force-quit flush, its delete still running, over the marker it started from.
    const marker = markerAfterRemovals(disk.state.destroyUnsettled, [id], disk.state.resources, 2);
    if (marker === undefined) delete disk.state.destroyUnsettled;
    else disk.state.destroyUnsettled = marker;
    return;
  }
  const inFlight = new Set([...(disk.state.destroyUnsettled?.inFlight ?? []), id]);
  disk.state.destroyUnsettled = {
    since: 2,
    inFlight: [...inFlight].sort(),
    markedAt: Object.fromEntries([...inFlight].map((each) => [each, 2])),
  };
}

describe('cdkd rollback settles what it re-created across kills and re-runs (#9464)', () => {
  it('holds NoStaleSuspect and GoneRecordStaysSuspect after every run, and a clean run ends settled', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 2 }),
        fc.boolean(),
        fc.boolean(),
        fc.array(runArb, { minLength: 1, maxLength: 3 }),
        fc.boolean(),
        async (n, elsewhere, short, runs, reversal) => {
          const failedIds = Array.from({ length: n }, (_, i) => `R${i + 1}`);
          const ids = reversal ? [...failedIds, 'X'] : failedIds;
          const disk = initial(failedIds, elsewhere, short, reversal);
          for (const run of runs) {
            if (run.outsideDelete !== undefined) deleteOutside(disk, ids, run.outsideDelete);
            await runOnce(disk, elsewhere ? run : { ...run, failElsewhere: false });
            checkInvariants(disk, ids);
          }
          await runOnce(disk, { killAt: undefined, refuseSettle: false, failElsewhere: false });
          checkInvariants(disk, ids);
          expect(disk.segments).toEqual([]);
          const stamps = markedAtOf(disk.state.destroyUnsettled);
          const left = (disk.state.destroyUnsettled?.inFlight ?? []).filter(
            (id) => (stamps[id] ?? Infinity) <= 1
          );
          const liveIds = ids.filter((id) =>
            disk.live.has(disk.state.resources[id]?.physicalId ?? '')
          );
          expect(
            left.filter((id) => liveIds.includes(id) && !(id === 'X' && disk.stampLost))
          ).toEqual([]);
        }
      ),
      { numRuns: 120 }
    );
  }, 60_000);
});
