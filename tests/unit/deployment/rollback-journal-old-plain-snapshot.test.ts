import { describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { redactOperationsForJournal } from '../../../src/deployment/deploy-engine/rollback.js';
import {
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { UpdateContext } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    secretsManager: { send: async () => ({ SecretString: SECRET }) },
    ssm: { send: vi.fn() },
  }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const SECRET = 'q7Z';
const REF = '{{resolve:secretsmanager:pin}}';
const TYPE = 'AWS::CloudFront::Distribution';
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

/** `added`: a setting only AWS holds, which a rollback restores from the snapshot. */
const origin = (value: string, added: object = {}) => ({
  Id: 'web',
  OriginCustomHeaders: [{ HeaderName: 'x-pin', HeaderValue: value }],
  CustomOriginConfig: { OriginProtocolPolicy: 'https-only', ...added },
});
const SNAPSHOT_ONLY = { OriginSSLProtocols: ['TLSv1.2'] };
const config = (value: string, added?: object) => ({
  DistributionConfig: { Comment: 'as-is', Origins: [origin(value, added)] },
});
const record = (properties: object, observedProperties: object): ResourceState => ({
  physicalId: 'E1',
  resourceType: TYPE,
  properties: properties as Record<string, unknown>,
  observedProperties: observedProperties as Record<string, unknown>,
  attributes: {},
  dependencies: [],
});

describe('a journaled snapshot that an earlier version saved in plain text', () => {
  it.each([
    // Nothing tells a whole value from a hash that AWS returns in its place.
    ['a value it does not hide', '', '', false],
    ['a text it hides', 'pin=', '', true],
    ['a text with more after the value, which it hides', 'pin=', ' end', true],
  ])('restores what only the snapshot holds beside %s', async (_name, before, after, isHidden) => {
    const text = (value: string): string => `${before}${value}${after}`;
    const engine = new DeployEngine(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { dryRun: false },
      'us-east-1'
    );
    const [op] = redactOperationsForJournal(engine.rollbackDeps(), [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'E1',
        previousState: record(config(text(REF)), config(text(SECRET), SNAPSHOT_ONLY)),
        properties: config(text(REF), { OriginSSLProtocols: ['TLSv1'] }),
        oldResourceRetained: false,
      } as CompletedOperation,
    ]);
    expect(JSON.stringify(op).includes(SECRET)).toBe(!isHidden);

    const update = vi.fn().mockResolvedValue({ physicalId: 'E1' });
    await replayRollback(
      [op as CompletedOperation],
      { R: record(config(text(REF), { OriginSSLProtocols: ['TLSv1'] }), {}) },
      'S',
      {
        region: 'us-east-1',
        logger,
        providerRegistry: {
          getProviderFor: () => ({ provider: { update, create: vi.fn(), delete: vi.fn() } }),
        } as unknown as RollbackExecutorContext['providerRegistry'],
        recordEvent: () => {},
      }
    );
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![3]).toEqual(config(text(SECRET)));
    const { restoredObservedProperties } = update.mock.calls[0]![5] as UpdateContext;
    const [own] = (restoredObservedProperties as ReturnType<typeof config>).DistributionConfig.Origins;
    expect(own!.CustomOriginConfig).toEqual({
      OriginProtocolPolicy: 'https-only',
      ...SNAPSHOT_ONLY,
    });
  });
});

it('journals a marked item name that a secret spells only as its reference (#9944)', () => {
  const run = new DeployEngine(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { dryRun: false },
    'us-east-1'
  );
  const name = 'item-name-from-a-secret';
  const deps = run.rollbackDeps();
  deps.secretsRun().perResourceSecrets.set('R', new Map([[name, REF]]));
  const cutOffMarks = { unsettledProperties: ['Tags'], unsettledItems: { Tags: [name] } };
  const [op] = redactOperationsForJournal(deps, [
    {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'E1',
      previousState: record({}, {}),
      cutOffMarks,
      properties: {},
      oldResourceRetained: false,
    } as unknown as CompletedOperation,
  ]);
  expect(JSON.stringify(op)).not.toContain(name);
  expect((op as unknown as FailedOperation).cutOffMarks!.unsettledProperties).toEqual(['Tags']);
});
