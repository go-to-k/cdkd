/** Kept in its own module so vi.mock factories can load it before the modules they mock. */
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

export const fakeRef: {
  aws:
    | undefined
    | {
        sleep: (ms: number) => void;
        evaluatorClient: { send: (command: unknown) => Promise<unknown> };
      };
} = { aws: undefined };

export const cli: { registry: unknown; setup: unknown } = { registry: undefined, setup: undefined };
