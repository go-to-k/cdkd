/**
 * What the save-chain harness's mocked module reads (`_save-chain-harness.ts`):
 * the run's scheduler, and the nodes whose post-create await it holds open.
 * A module of its own, loaded by each test file's `vi.mock` factory.
 */
export const ctl: {
  s: undefined | { schedule: <T>(p: Promise<T>, label?: string) => Promise<T> };
  windows: Set<string>;
} = { s: undefined, windows: new Set() };
