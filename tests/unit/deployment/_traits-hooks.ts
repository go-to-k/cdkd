/**
 * What the traits harness's mocked modules read (`_traits-harness.ts`): the
 * logger, the fake AWS the running command talks to, and what `cdkd rollback`
 * builds for itself. A module of its own, loaded by each test file's
 * `vi.mock` factories before the modules they mock.
 */
import { vi } from 'vite-plus/test';

export const logger: Record<string, unknown> = {};
Object.assign(logger, {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
});

/** The fake AWS the running command talks to, and its clock. */
export const fakeRef: {
  aws:
    | undefined
    | {
        sleep: (ms: number) => void;
        evaluatorClient: { send: (command: unknown) => Promise<unknown> };
      };
} = { aws: undefined };

/** What `cdkd rollback` builds for itself: the fake AWS's registry and the in-memory S3's backend. */
export const cli: { registry: unknown; setup: unknown } = { registry: undefined, setup: undefined };
