/** Reach this module by dynamic import from the hoisted `vi.mock` factory. */
import { expect, vi } from 'vite-plus/test';

export interface StandInConfig {
  region: () => Promise<string>;
  profile?: string;
  accessKeyId?: string;
  retryStrategy: () => Promise<unknown>;
}

interface Command {
  constructor: { name: string };
  input: Record<string, unknown>;
}

export const baseStrategy = {
  acquireInitialRetryToken: async (_scope: string) => 'token',
  refreshRetryTokenForRetry: async (_token: unknown, info: { error?: unknown }) => {
    if ((info.error as { $fault?: string } | undefined)?.$fault !== 'server') {
      throw new Error('not retryable');
    }
    return 'retry-token';
  },
  recordSuccess: (_token: unknown) => undefined,
};

const SDK_MAX_ATTEMPTS = 3;

export const sentVia: Array<[string, StandInConfig]> = [];

let service: (command: Command) => Promise<unknown> = async () => ({});

export function useService(send: (command: Command) => Promise<unknown>): void {
  service = send;
  sentVia.length = 0;
}

export function sdkClientStandIn(
  cfg: { region?: string; profile?: string; credentials?: { accessKeyId?: string } } = {}
): {
  config: StandInConfig;
  send: (command: Command) => Promise<unknown>;
} {
  const config: StandInConfig = {
    region: () => Promise.resolve(cfg.region ?? 'unset'),
    ...(cfg.profile !== undefined && { profile: cfg.profile }),
    ...(cfg.credentials?.accessKeyId !== undefined && {
      accessKeyId: cfg.credentials.accessKeyId,
    }),
    retryStrategy: async (): Promise<unknown> => baseStrategy,
  };
  return {
    config,
    send: async (command: Command) => {
      sentVia.push([command.constructor.name, config]);
      const strategy = (await config.retryStrategy()) as typeof baseStrategy;
      let token: unknown = await strategy.acquireInitialRetryToken('svc');
      for (let attempt = 1; ; attempt++) {
        try {
          return await service(command);
        } catch (error) {
          if (attempt >= SDK_MAX_ATTEMPTS) throw error;
          try {
            token = await strategy.refreshRetryTokenForRetry(token, { error });
          } catch {
            throw error;
          }
        }
      }
    },
  };
}

export const transient500 = (): Error =>
  Object.assign(new Error('Internal failure'), {
    name: 'InternalFailure',
    $fault: 'server',
    $metadata: { httpStatusCode: 500 },
  });

const throttled = (): Error =>
  Object.assign(new Error('Rate exceeded'), {
    name: 'ThrottlingException',
    $fault: 'server',
    $metadata: { httpStatusCode: 503 },
  });

export const advancingSleep = (ms: number): Promise<void> => {
  vi.setSystemTime(Date.now() + Math.max(ms, 1000));
  return Promise.resolve();
};

export interface NamedCreate {
  nameOf: (input: Record<string, unknown>) => string;
  collision: (name: string) => Error;
  response?: (name: string) => unknown;
}

export const topLevel =
  (key: string) =>
  (input: Record<string, unknown>): string =>
    input[key] as string;

/** `names` counts resources, not calls. */
export class FakeNamedCreates {
  readonly names = new Map<string, Set<string>>();
  readonly calls: string[] = [];
  readonly loseNextResponse = new Map<string, Error>();
  others: Record<string, unknown> = {};

  constructor(private readonly creates: Record<string, NamedCreate>) {
    for (const command of Object.keys(creates)) this.names.set(command, new Set());
  }

  send = async (command: Command): Promise<unknown> => {
    const name = command.constructor.name;
    this.calls.push(name);
    const create = this.creates[name];
    if (!create) return this.others[name] ?? {};
    const resourceName = create.nameOf(command.input);
    expect(typeof resourceName).toBe('string');
    const made = this.names.get(name)!;
    if (made.has(resourceName)) throw create.collision(resourceName);
    made.add(resourceName);
    const error = this.loseNextResponse.get(name);
    if (error) {
      this.loseNextResponse.delete(name);
      throw error;
    }
    return create.response?.(resourceName) ?? {};
  };
}

export function configsOf(command: string): StandInConfig[] {
  const configs = sentVia.filter(([n]) => n === command).map(([, c]) => c);
  expect(configs.length).toBeGreaterThan(0);
  return configs;
}

export async function expectRefusesServerErrorReplay(config: StandInConfig): Promise<void> {
  const strategy = (await config.retryStrategy()) as typeof baseStrategy;
  await expect(
    strategy.refreshRetryTokenForRetry('t', { error: transient500() } as never)
  ).rejects.toThrow();
  await expect(
    strategy.refreshRetryTokenForRetry('t', { error: throttled() } as never)
  ).resolves.toBe('retry-token');
}

export async function expectFullSdkRetry(config: StandInConfig): Promise<void> {
  expect(await config.retryStrategy()).toBe(baseStrategy);
}
