/** Keep this module import-free so a `vi.mock` factory can load it before the mocked modules. */
export const journalHooks: { provider: unknown; setupNext: unknown } = {
  provider: undefined,
  setupNext: undefined,
};
