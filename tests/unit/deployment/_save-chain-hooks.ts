/** Kept in its own module so each test file's vi.mock factory can load it. */
export const ctl: {
  s: undefined | { schedule: <T>(p: Promise<T>, label?: string) => Promise<T> };
  windows: Set<string>;
} = { s: undefined, windows: new Set() };
