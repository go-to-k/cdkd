import type { S3StateBackend } from '../../src/state/s3-state-backend.js';

/**
 * The rollback-journal methods of the real backend. Derived from the class, so a method added to
 * it is a member here and `JOURNAL_METHODS` below must list it (a type error until it does).
 */
export type RollbackJournalMethod = Exclude<
  Extract<keyof S3StateBackend, `${string}RollbackJournal${string}`>,
  'getRollbackJournalKey' | 'purgeRollbackJournalVersions'
>;

export type RollbackJournalApi = Pick<S3StateBackend, RollbackJournalMethod>;

const JOURNAL_METHODS = [
  'loadRollbackJournal',
  'appendRollbackJournalSegment',
  'setRollbackJournalFailedOperations',
  'dropRollbackJournalFailedOperations',
  'rewriteRollbackJournalFailedOperations',
  'rewriteRollbackJournalOperations',
  'reduceRollbackJournalToFailedOperations',
  'popRollbackJournalSegment',
  'addRollbackJournalEvidence',
  'markRollbackJournalSuperseded',
  'markRollbackJournalImported',
  'dropRollbackJournalSegments',
  'deleteRollbackJournal',
] as const satisfies readonly RollbackJournalMethod[];

// Fails to compile when the backend gains a journal method this list lacks.
const _everyMethodListed: Exclude<RollbackJournalMethod, (typeof JOURNAL_METHODS)[number]> extends never
  ? true
  : never = true;
void _everyMethodListed;

/**
 * A backend fake's journal methods: every method of the real backend's journal family is present.
 * Checked: the method set (a fake that spreads this in cannot lack one, and the class gaining one
 * fails `typecheck:test` until `JOURNAL_METHODS` lists it), and the argument and result types of
 * each typed override. NOT checked: an override with fewer parameters than the real method, a
 * `vi.fn()` member with no implementation, and any value cast with `as`. A method the fake does
 * not override throws when reached, exactly as an absent method would.
 */
export function rollbackJournalFake(overrides: Partial<RollbackJournalApi> = {}): RollbackJournalApi {
  const fake: Record<string, unknown> = {};
  for (const method of JOURNAL_METHODS) {
    fake[method] = () => {
      throw new Error(`${method} is not modelled by this backend fake`);
    };
  }
  return { ...fake, ...overrides } as RollbackJournalApi;
}

/**
 * For a fake built from `vi.fn` members (whose mock handles the test reads): spread
 * `rollbackJournalFake()` first, then end the literal with `satisfies RollbackJournalFakeShape`.
 * The journal members it does write are checked against the real signatures and keep their mock
 * types; the ones it does not write come from the spread.
 */
export type RollbackJournalFakeShape = Partial<RollbackJournalApi> & Record<string, unknown>;
