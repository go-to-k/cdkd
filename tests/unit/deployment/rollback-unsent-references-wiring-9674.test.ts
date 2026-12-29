/**
 * go-to-k/cdkd#9674 through the replay itself: what each revert hands the provider as the previous
 * side. The automatic rollback's record holds the resolved value, `cdkd rollback`'s the reference.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const V1 = 'a1b2c3d4-0000-1111-2222-333333333333';
const V2 = 'b1b2c3d4-0000-1111-2222-333333333333';
const OLD = 'previous-password';
const NEW = 'current-password';

const answer = vi.hoisted(() => async (command?: unknown): Promise<unknown> => {
  const id = (command as { input?: { VersionId?: string } } | undefined)?.input?.VersionId;
  const old = id === 'a1b2c3d4-0000-1111-2222-333333333333';
  return {
    SecretString: old ? 'previous-password' : 'current-password',
    VersionId: id ?? 'b1b2c3d4-0000-1111-2222-333333333333',
  };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: { send: answer, config: { region: () => Promise.resolve(region) } },
    credentialConfig: {},
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1'), setAwsClients: () => undefined };
});
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  SecretsManagerClient: class {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    send = answer;
    destroy(): void {}
  },
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  getCreateOnlyPropertyPaths: async () => [['ContainerDefinitions'], ['Family']],
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  withRetry: (fn: () => Promise<unknown>) => fn(),
}));

import {
  replayFailedOperations,
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::ECS::TaskDefinition';
const PID = 'arn:aws:ecs:us-east-1:123456789012:task-definition/app:1';
const REF = '{{resolve:secretsmanager:pw}}';

const bag = (value: string, tag: string, image = 'app') => ({
  Family: 'app',
  ContainerDefinitions: [{ Name: 'c', Image: image, Environment: [{ Name: 'PIN', Value: value }] }],
  Tags: [{ Key: 'step', Value: tag }],
});
const record = (properties: Record<string, unknown>, version: string): ResourceState => ({
  physicalId: PID,
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  referenceProvenance: { [REF]: { region: 'us-east-1', versions: [version] } },
});

describe('a revert of a tag change beside a rotated secret (go-to-k/cdkd#9674)', () => {
  const update = vi.fn(async (..._args: unknown[]) => ({ physicalId: PID, wasReplaced: false }));
  let ctx: RollbackExecutorContext;
  const op = {
    logicalId: 'Def',
    changeType: 'UPDATE' as const,
    resourceType: TYPE,
    provisionedBy: 'sdk' as const,
    physicalId: PID,
    previousState: record(bag(REF, 'one'), V1),
  };

  beforeEach(() => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { update }, provisionedBy: 'sdk' }),
        getProvider: () => ({ update }),
      },
      recordEvent: () => {},
    } as unknown as RollbackExecutorContext;
  });

  const sides = () => {
    expect(update).toHaveBeenCalledTimes(1);
    const [, , , desired, previous] = update.mock.calls[0]!;
    return { desired, previous };
  };

  it.each([
    ['holding the value', NEW],
    ['holding the reference', REF],
  ])('a completed update, its record %s', async (_what, held) => {
    const state = { Def: record(bag(held, 'two'), V2) };
    const done = { ...op, properties: bag(held, 'two'), oldResourceRetained: false };

    const result = await replayRollback([done], state, 'S', ctx, {});

    expect(result.failures).toBe(0);
    expect(sides()).toEqual({ desired: bag(OLD, 'one'), previous: bag(OLD, 'two') });
    expect(state.Def.properties).toEqual(bag(REF, 'one'));
  });

  it.each([
    ['with what it attempted', { attemptedProperties: bag(REF, 'two') }],
    ['with no attempt saved', {}],
  ])('a failed update, %s', async (_what, attempted) => {
    const state = { Def: record(bag(REF, 'two'), V2) };

    const result = await replayFailedOperations([{ ...op, ...attempted }], state, 'S', ctx, {
      revertFailed: true,
    } as never);

    expect(result.failures).toBe(0);
    expect(sides()).toEqual({ desired: bag(OLD, 'one'), previous: bag(OLD, 'two') });
  });
});
