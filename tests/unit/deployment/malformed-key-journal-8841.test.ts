/**
 * go-to-k/cdkd#8841: a malformed rollback journal that may hold an access key's only record never
 * carries the parser's advice to remove it; a keyless one keeps that advice.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import {
  malformedJournalText,
  refuseKeyJournalParseFailure,
  refuseUnreadableKeyJournal,
} from '../../../src/deployment/unsettled-key-holds.js';
import { judgeNestedPendingRecords } from '../../../src/cli/commands/rollback/guards.js';
import { previewNestedChildRevert } from '../../../src/cli/commands/rollback/preview.js';

const REMOVE = "Remove the stack's rollback-journal.json";
const failure = (journal: unknown): unknown => {
  try {
    parseRollbackJournal(typeof journal === 'string' ? journal : JSON.stringify(journal), 'MyStack');
  } catch (error) {
    return error;
  }
  throw new Error('expected the journal to be refused');
};
const keyOp = { logicalId: 'K', changeType: 'CREATE', resourceType: 'AWS::IAM::AccessKey' };
const keyed = failure({ journalVersion: 1, segments: [{ operations: [keyOp], failedOperations: 7 }] });
const keyless = failure({ journalVersion: 1, segments: [{ operations: [], failedOperations: 7 }] });
// A truncated body is not JSON, so the parser throws a plain Error.
const truncatedKeyed = failure('{"journalVersion":1,"segments":[{"operations":[{"resourceType":"AWS::IAM::AccessKey"');
const truncatedKeyless = failure('{"journalVersion":1,"segments":[{"operations":[');
const notObjectKeyed = failure('"AWS::IAM::AccessKey"');
const badVersionKeyed = failure({ journalVersion: 0, note: 'AWS::IAM::AccessKey' });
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

  it.each([
    ['not valid JSON', truncatedKeyed],
    ['not an object', notObjectKeyed],
    ['a bad journalVersion', badVersionKeyed],
  ])('keeps a key-naming journal that is %s', (_l, error) => {
    expect(error).toBeInstanceOf(Error);
    const text = malformedJournalText(error, undefined, 'fallback');
    expect(text).toContain('Keep the journal');
    expect(text).not.toContain(REMOVE);
    const refused = (() => {
      try {
        refuseKeyJournalParseFailure('MyStack', error, { resources: {} }, 'cdkd rollback');
      } catch (e) {
        return e as Error & { code?: string };
      }
      return undefined;
    })();
    expect(refused?.code).toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
    expect(refused?.message).not.toContain(REMOVE);
  });

  it('keeps a keyless truncated journal when the state names an access key', () => {
    expect(malformedJournalText(truncatedKeyless, KEY_STATE, 'fallback')).toContain('Keep the journal');
    expect(malformedJournalText(truncatedKeyless, undefined, 'fallback')).toBe('fallback');
  });

  it("leaves a newer cdkd's journal to its upgrade advice", () => {
    const newer = failure({ journalVersion: 99, note: 'AWS::IAM::AccessKey' });
    expect(malformedJournalText(newer, KEY_STATE, 'fallback')).toBe('fallback');
  });

  it('leaves an error the parser did not throw alone', () => {
    const denied = Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' });
    expect(malformedJournalText(denied, KEY_STATE, 'fallback')).toBe('fallback');
    expect(() => refuseKeyJournalParseFailure('MyStack', denied, KEY_STATE, 'cdkd rollback')).not.toThrow();
  });

  it("keeps the parser's text for a keyless stack", () => {
    expect(malformedJournalText(keyless, undefined, 'fallback')).toBe('fallback');
    expect((keyless as Error).message).toContain(REMOVE);
    expect(() => refuseUnreadableKeyJournal('MyStack', keyless, { resources: {} }, 'cdkd rollback')).not.toThrow();
  });
});

describe("cdkd rollback's other journal reads", () => {
  const backend = (error: unknown, state: unknown = { resources: {} }) => ({
    loadRollbackJournal: async () => {
      throw error;
    },
    getState: vi.fn(async () => ({ state, etag: 'e' })),
  });

  // The judge reads no child state, so it never advises removing the journal.
  it.each([
    ['a key-naming journal', keyed],
    ['a keyless journal', keyless],
    ['a truncated keyless journal', truncatedKeyless],
  ])("the parent journal judge on %s", async (_l, error) => {
    const stateBackend = backend(error);
    const thrown = (await judgeNestedPendingRecords(
      { stateBackend: stateBackend as never, lockManager: { getLockInfo: async () => null } },
      'Parent~Child',
      'us-east-1',
      [{ reason: 'nested-pending-parent', runId: 'r1' }]
    ).catch((e: unknown) => e)) as Error;
    expect(thrown.message).not.toContain(REMOVE);
    expect(thrown.message).toContain('Keep the journal');
    expect(stateBackend.getState).not.toHaveBeenCalled();
  });

  it.each([
    ['a key-naming journal', keyed, false],
    ['a keyless journal', keyless, true],
  ])("the nested child preview on %s", async (_l, error, removes) => {
    const lines = await previewNestedChildRevert(backend(error) as never, 'Parent~Child', 'us-east-1', 'r1', false);
    expect(lines.join('\n').includes(REMOVE)).toBe(removes);
  });

  it('the nested child preview keeps a keyless journal of a child whose state names a key', async () => {
    const lines = await previewNestedChildRevert(
      backend(truncatedKeyless, KEY_STATE) as never,
      'Parent~Child',
      'us-east-1',
      'r1',
      false
    );
    expect(lines.join('\n')).toContain('Keep the journal');
    expect(lines.join('\n')).not.toContain(REMOVE);
  });
});
