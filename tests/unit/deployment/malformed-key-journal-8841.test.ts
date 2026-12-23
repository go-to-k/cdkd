/**
 * go-to-k/cdkd#8841: a malformed rollback journal that may hold an access key's only record never
 * carries the parser's advice to remove it; a keyless one keeps that advice.
 */
import { describe, expect, it } from 'vite-plus/test';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import {
  malformedJournalText,
  refuseUnreadableKeyJournal,
} from '../../../src/deployment/unsettled-key-holds.js';
import { judgeNestedPendingRecords } from '../../../src/cli/commands/rollback/guards.js';
import { previewNestedChildRevert } from '../../../src/cli/commands/rollback/preview.js';

const REMOVE = "Remove the stack's rollback-journal.json";
const failure = (journal: unknown): unknown => {
  try {
    parseRollbackJournal(JSON.stringify(journal), 'MyStack');
  } catch (error) {
    return error;
  }
  throw new Error('expected the journal to be refused');
};
const keyOp = { logicalId: 'K', changeType: 'CREATE', resourceType: 'AWS::IAM::AccessKey' };
const keyed = failure({ journalVersion: 1, segments: [{ operations: [keyOp], failedOperations: 7 }] });
const keyless = failure({ journalVersion: 1, segments: [{ operations: [], failedOperations: 7 }] });
const KEY_STATE = { resources: { K: { resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAX' } } };

describe('a malformed rollback journal', () => {
  it('keeps the journal when its own text names an access key, whatever the state', () => {
    const text = malformedJournalText(keyed, undefined, 'fallback');
    expect(text).toContain('failedOperations must be an array');
    expect(text).not.toContain(REMOVE);
    expect(text).toContain('Keep the journal');
    expect(() => refuseUnreadableKeyJournal('MyStack', keyed, { resources: {} }, 'cdkd rollback')).toThrow(
      expect.objectContaining({ code: 'UNREADABLE_ACCESS_KEY_JOURNAL' })
    );
  });

  it('keeps the journal when the state names an access key', () => {
    expect(malformedJournalText(keyless, KEY_STATE, 'fallback')).toContain('Keep the journal');
  });

  it("keeps the parser's text for a keyless stack", () => {
    expect(malformedJournalText(keyless, undefined, 'fallback')).toBe('fallback');
    expect((keyless as Error).message).toContain(REMOVE);
    expect(() => refuseUnreadableKeyJournal('MyStack', keyless, { resources: {} }, 'cdkd rollback')).not.toThrow();
  });
});

describe("cdkd rollback's other journal reads", () => {
  const backend = (error: unknown) => ({
    loadRollbackJournal: async () => {
      throw error;
    },
    getState: async () => ({ state: { resources: {} }, etag: 'e' }),
  });

  it.each([
    ['a key-naming journal', keyed, false],
    ['a keyless journal', keyless, true],
  ])("the parent journal judge on %s", async (_l, error, removes) => {
    const thrown = (await judgeNestedPendingRecords(
      { stateBackend: backend(error) as never, lockManager: { getLockInfo: async () => null } },
      'Parent~Child',
      'us-east-1',
      [{ reason: 'nested-pending-parent', runId: 'r1' }]
    ).catch((e: unknown) => e)) as Error;
    expect(thrown.message.includes(REMOVE)).toBe(removes);
  });

  it.each([
    ['a key-naming journal', keyed, false],
    ['a keyless journal', keyless, true],
  ])("the nested child preview on %s", async (_l, error, removes) => {
    const lines = await previewNestedChildRevert(backend(error) as never, 'Parent~Child', 'us-east-1', 'r1', false);
    expect(lines.join('\n').includes(REMOVE)).toBe(removes);
  });
});
