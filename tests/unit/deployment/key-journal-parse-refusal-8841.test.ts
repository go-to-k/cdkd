/**
 * go-to-k/cdkd#8841: a nested child's revert and `cdkd rollback --drop-failed` refuse an
 * unparseable journal that may hold an access key's only record, and never advise removing it.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import { revertNestedChildFromJournal } from '../../../src/deployment/nested-child-journal.js';
import { dropFailedJournalEntry } from '../../../src/cli/commands/rollback-drop-failed.js';
import { getLogger } from '../../../src/utils/logger.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

const REGION = 'us-east-1';
const REMOVE = "Remove the stack's rollback-journal.json";
const parseFailure = (body: string) => async () => parseRollbackJournal(body, 'Parent~Child');
const TRUNCATED_KEYLESS = '{"journalVersion":1,"segments":[{"operations":[';
const TRUNCATED_KEYED = '{"journalVersion":1,"segments":[{"operations":[{"resourceType":"AWS::IAM::AccessKey"';
const keyState = {
  version: 19,
  stackName: 'Parent~Child',
  region: REGION,
  resources: { K: { resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAX', properties: {} } },
  outputs: {},
  lastModified: 1,
};
const keylessState = { ...keyState, resources: {} };

async function revertChild(state: object, body: string): Promise<Error & { code?: string }> {
  const saveState = vi.fn();
  const error = await revertNestedChildFromJournal({
    ctx: {
      stateBackend: {
        getState: async () => ({ state: structuredClone(state), etag: 'e' }),
        saveState,
        ...rollbackJournalFake({ loadRollbackJournal: parseFailure(body) }),
      },
      lockManager: { acquireLockWithRetry: async () => true, releaseLock: async () => {} },
      parentStackName: 'Parent',
      parentRegion: REGION,
      accountId: '1',
      awsClients: {},
      stateBucket: 'b',
    } as never,
    logicalId: 'Child',
    childStackName: 'Parent~Child',
    region: REGION,
    run: { runId: 'r', settled: new Map(), journaled: true, warnings: 0 },
    logger: getLogger(),
  }).then(
    () => undefined,
    (e: unknown) => e as Error & { code?: string }
  );
  expect(error).toBeDefined();
  expect(saveState).not.toHaveBeenCalled();
  return error!;
}

describe("a nested child's revert over an unparseable journal", () => {
  it.each([
    ['its state names an access key', keyState, TRUNCATED_KEYLESS],
    ['the journal names an access key', keylessState, TRUNCATED_KEYED],
  ])('refuses and keeps the journal when %s', async (_l, state, body) => {
    const error = await revertChild(state, body);
    expect(error.code).toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
    expect(error.message).not.toContain(REMOVE);
  });

  it("keeps the parser's error for a keyless child", async () => {
    const error = await revertChild(keylessState, TRUNCATED_KEYLESS);
    expect(error.code).not.toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
    expect(error.message).toContain('not valid JSON');
  });
});

describe('cdkd rollback --drop-failed over an unparseable journal', () => {
  const drop = (state: () => Promise<unknown>, body: string) => {
    const releaseLock = vi.fn(async () => {});
    const result = dropFailedJournalEntry({
      stateBackend: {
        ...rollbackJournalFake({ loadRollbackJournal: parseFailure(body) }),
        getState: state,
      } as never,
      lockManager: { acquireLockWithRetry: async () => true, releaseLock } as never,
      stackName: 'Parent~Child',
      region: REGION,
      logicalId: 'Policy',
      skipConfirmation: true,
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as never,
    }).then(
      () => undefined,
      (e: unknown) => e as Error & { code?: string }
    );
    return { result, releaseLock };
  };

  it.each([
    ['its state names an access key', async () => ({ state: keyState, etag: 'e' }), TRUNCATED_KEYLESS],
    ['the journal names an access key', async () => ({ state: keylessState, etag: 'e' }), TRUNCATED_KEYED],
    [
      'its state cannot be read',
      async () => {
        throw new Error('AccessDenied');
      },
      TRUNCATED_KEYLESS,
    ],
  ])('refuses and keeps the journal when %s', async (_l, state, body) => {
    const { result, releaseLock } = drop(state, body);
    const error = await result;
    expect(error?.code).toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
    expect(error?.message).not.toContain(REMOVE);
    expect(releaseLock).toHaveBeenCalled();
  });

  it('reads no state when the journal itself names an access key', async () => {
    const getState = vi.fn(async () => ({ state: keylessState, etag: 'e' }));
    const { result } = drop(getState, TRUNCATED_KEYED);
    expect((await result)?.code).toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
    expect(getState).not.toHaveBeenCalled();
  });

  it("keeps the parser's error for a keyless stack", async () => {
    const { result } = drop(async () => ({ state: keylessState, etag: 'e' }), TRUNCATED_KEYLESS);
    const error = await result;
    expect(error?.code).not.toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
    expect(error?.message).toContain('not valid JSON');
  });
});
