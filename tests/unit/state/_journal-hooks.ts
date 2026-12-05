/**
 * What the journal harness's mocked modules read (`_journal-harness.ts`): the
 * running command's fake AWS provider and the state setup `cdkd rollback`
 * gets. A module of its own, with no imports, so a test file's `vi.mock`
 * factory can load it before the modules it mocks.
 */
export const journalHooks: { provider: unknown; setupNext: unknown } = {
  provider: undefined,
  setupNext: undefined,
};
