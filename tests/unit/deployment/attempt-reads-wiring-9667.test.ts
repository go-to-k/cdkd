/**
 * go-to-k/cdkd#9667 through the nested-child driver (`revertNestedChildFromJournal`): a failed
 * update left unreverted whose sent value spells a copy only the child's journal names saves that
 * resource as its read.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { StackState } from '../../../src/types/state.js';
import { rollbackJournalFake, type RollbackJournalFakeShape } from '../_rollback-journal-fake.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { getLogger: () => l };
});

import { revertNestedChildFromJournal } from '../../../src/deployment/nested-child-journal.js';

const REGION = 'us-east-1';
const PARENT = 'Parent';
const CHILD = 'Parent~Child';
const SSM = 'AWS::SSM::Parameter';

const rec = (physicalId: string, value: string) => ({
  physicalId,
  resourceType: SSM,
  provisionedBy: 'sdk',
  properties: { Value: value },
  attributes: {},
  dependencies: [],
});

describe("a nested child's revert saves the reads of a failed update it leaves (#9667)", () => {
  it('saves the resource whose copy, named only by the journal, the sent value spells', async () => {
    const replaced = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: SSM,
      previousResourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: '/app/t-new',
      properties: { Value: 'v' },
      previousState: rec('/app/t-old', 'u'),
      wasReplaced: true,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
    };
    const failed = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: '/app/x',
      previousState: rec('/app/x', 'a'),
      attemptedProperties: { Value: '/app/t-old' },
      acceptedWrite: true,
      reads: [],
    };
    const segments = [
      {
        runId: 'r',
        timestamp: 1,
        reason: 'nested-pending-parent',
        initialDeploy: false,
        operations: [replaced],
        failedOperations: [failed],
      },
    ] as unknown as RollbackJournalSegment[];
    let child = {
      version: 19,
      stackName: CHILD,
      region: REGION,
      resources: { T: rec('/app/t-new', 'v'), X: rec('/app/x', 'a') },
      outputs: {},
      lastModified: 1,
    } as unknown as StackState;
    const parent = { version: 10, stackName: PARENT, region: REGION, resources: {}, outputs: {} };
    const evidence: Array<{ leftLiveReads?: unknown[] }> = [];
    const stateBackend = {
      ...rollbackJournalFake(),
      getState: vi.fn(async (name: string) => ({
        state: structuredClone(name === CHILD ? child : parent),
        etag: 'e0',
      })),
      listStacks: vi.fn(async () => [
        { stackName: PARENT, region: REGION },
        { stackName: CHILD, region: REGION },
      ]),
      loadRollbackJournal: vi.fn(async () => ({ segments: structuredClone(segments) }) as RollbackJournal),
      addRollbackJournalEvidence: vi.fn(async (_s: string, _r: string, e: unknown) => {
        evidence.push(e as { leftLiveReads?: unknown[] });
      }),
      saveState: vi.fn(async (name: string, _region: string, state: StackState) => {
        if (name === CHILD) child = structuredClone(state);
        return 'e1';
      }),
      readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: 'e1' })),
      stackRef: (stack: string) => stack,
      dropRollbackJournalFailedOperations: vi.fn(async () => 1),
      rewriteRollbackJournalFailedOperations: vi.fn(async () => 1),
      rewriteRollbackJournalOperations: vi.fn(async () => 1),
      loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
      saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
    } satisfies RollbackJournalFakeShape;
    const provider = {
      create: vi.fn(async () => ({ physicalId: '/app/t-re', attributes: {} })),
      update: vi.fn(),
      delete: vi.fn(async () => undefined),
    };
    await revertNestedChildFromJournal({
      ctx: {
        stateBackend,
        lockManager: {
          acquireLockWithRetry: vi.fn().mockResolvedValue(true),
          releaseLock: vi.fn().mockResolvedValue(undefined),
        },
        providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
        parentStackName: PARENT,
        parentRegion: REGION,
        accountId: '1',
        awsClients: {},
        stateBucket: 'b',
      } as never,
      logicalId: 'Child',
      childStackName: CHILD,
      region: REGION,
      run: { runId: 'r', settled: new Map(), journaled: true, warnings: 0, childMoves: new Map() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    }).catch(() => undefined);
    expect(provider.create).toHaveBeenCalled();
    expect(evidence.flatMap((e) => e.leftLiveReads ?? [])).toContainEqual(
      expect.objectContaining({
        logicalId: 'T',
        leftBy: [expect.objectContaining({ logicalId: 'X' })],
      })
    );
  });
});
