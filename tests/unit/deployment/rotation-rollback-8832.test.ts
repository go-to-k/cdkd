import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { failedRollbackTail } from '../../../src/cli/commands/rollback/render.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8832: the rollback of a failed access key rotation. The deploy
 * created a new key and updated its readers with the new secret, then another
 * resource failed. A reader's previous value (the old key's secret) is in
 * state only as `***`, and a readable reader's readback returns the NEW
 * secret, so the revert could only "restore" the new secret while the
 * key's reversal deleted the new key: readers left on a deleted key, the run
 * reporting success. Every in-place revert path (the automatic rollback,
 * `cdkd rollback` after `--no-rollback`, a nested child's revert) now refuses
 * that reader's revert, keeps the new key recorded for it, and names the way
 * forward.
 */

const logs = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const rec = (...a: unknown[]): void => {
    logs.lines.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' '));
  };
  const l = { debug: rec, info: rec, warn: rec, error: rec, setLevel: vi.fn() };
  return { getLogger: () => ({ ...l, child: () => l }) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    credentialConfig: { profile: 'rotation-rollback-8832' },
  }),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
/** HMAC-SHA256 under a local key, standing in for kms:GenerateMac (go-to-k/cdkd#8841). */
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac: hmac } = await import('node:crypto');
  class FakeKMSClient {
    async send(command: { input: { Message: Uint8Array } }): Promise<unknown> {
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(hmac('sha256', 'local-hmac-key').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});

const NEW = 'rotatedSecretValueEXAMPLEonlyForTests0001';
const STACK = 'rotation-stack';
const KEY_PROPS = { UserName: 'u' };
const ROTATED = { ...KEY_PROPS, Serial: 2 };
const SECRET_PROPS = { Name: 'k', SecretString: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] } };
const PARAM_PROPS = {
  Name: '/app/k',
  Type: 'String',
  Value: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] },
};

const reader = (
  physicalId: string,
  type: string,
  props: Record<string, unknown>,
  at: string
): ResourceState =>
  ({
    physicalId,
    resourceType: type,
    properties: props,
    dependencies: ['Key'],
    noEchoLeaves: [[at]],
  }) as ResourceState;

const PRIOR: Record<string, ResourceState> = {
  Key: {
    physicalId: 'AKIAOLDEXAMPLE',
    resourceType: 'AWS::IAM::AccessKey',
    properties: KEY_PROPS,
    attributes: { SecretAccessKey: SECRET_MASK, Id: 'AKIAOLDEXAMPLE' },
    noEchoAttributeNames: ['SecretAccessKey'],
  } as ResourceState,
  Secret: reader(
    'arn:secret',
    'AWS::SecretsManager::Secret',
    { Name: 'k', SecretString: SECRET_MASK },
    'SecretString'
  ),
  Param: reader(
    '/app/k',
    'AWS::SSM::Parameter',
    { Name: '/app/k', Type: 'String', Value: SECRET_MASK },
    'Value'
  ),
};
const DESIRED: Record<string, Record<string, unknown>> = {
  Secret: SECRET_PROPS,
  Param: PARAM_PROPS,
};
const LEAF: Record<string, string> = { Secret: 'SecretString', Param: 'Value' };
const TYPE: Record<string, string> = {
  Secret: 'AWS::SecretsManager::Secret',
  Param: 'AWS::SSM::Parameter',
};

describe('rollback of a failed access key rotation (#8832)', () => {
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let saves: StackState[];
  let segments: RollbackJournalSegment[];
  let backend: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    logs.lines.length = 0;
    saves = [];
    segments = [];
    provider = {
      create: vi.fn().mockImplementation((logicalId: string) =>
        logicalId === 'Key'
          ? Promise.resolve({
              physicalId: 'AKIANEWEXAMPLE',
              attributes: { SecretAccessKey: NEW, Id: 'AKIANEWEXAMPLE' },
              noEchoAttributeNames: ['SecretAccessKey'],
            })
          : Promise.reject(new Error('Other failed'))
      ),
      update: vi
        .fn()
        .mockImplementation((_l: string, physicalId: string) =>
          Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
        ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      // SSM returns the parameter's value; Secrets Manager's SecretString is write-only.
      readCurrentState: vi
        .fn()
        .mockImplementation((physicalId: string) =>
          Promise.resolve(
            physicalId === '/app/k'
              ? { Name: '/app/k', Type: 'String', Value: NEW }
              : physicalId.startsWith('AKIA')
                ? { UserName: 'u', Status: 'Active' }
                : { Name: 'k' }
          )
        ),
    };
    backend = {
      getState: vi.fn(),
      saveState: vi.fn().mockImplementation((_s: string, _r: string, state: StackState) => {
        saves.push(structuredClone(state));
        return Promise.resolve('etag-new');
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi
        .fn()
        .mockImplementation((_s: string, _r: string, segment: RollbackJournalSegment) => {
          segments.push(structuredClone(segment));
          return Promise.resolve();
        }),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    };
  });

  function deploy(readers: readonly string[], noRollback = false): Promise<Error | undefined> {
    const prior = {
      Key: PRIOR['Key']!,
      ...Object.fromEntries(readers.map((id) => [id, PRIOR[id]!])),
    };
    backend['getState']!.mockResolvedValue({
      state: {
        version: 18,
        stackName: STACK,
        region: 'us-east-1',
        resources: structuredClone(prior),
        outputs: {},
        lastModified: Date.now(),
      },
      etag: 'etag-old',
    });
    const plan = new Map<string, ResourceChange>([
      [
        'Key',
        {
          logicalId: 'Key',
          changeType: 'UPDATE',
          resourceType: 'AWS::IAM::AccessKey',
          desiredProperties: ROTATED,
          currentProperties: KEY_PROPS,
          propertyChanges: [
            { path: 'Serial', oldValue: undefined, newValue: 2, requiresReplacement: true },
          ],
        },
      ],
      ...readers.map((id): [string, ResourceChange] => [
        id,
        {
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: TYPE[id]!,
          desiredProperties: DESIRED[id]!,
          currentProperties: PRIOR[id]!.properties,
          propertyChanges: [
            {
              path: LEAF[id]!,
              oldValue: SECRET_MASK,
              newValue: DESIRED[id]![LEAF[id]!],
              requiresReplacement: false,
            },
          ],
        },
      ]),
      [
        'Other',
        {
          logicalId: 'Other',
          changeType: 'CREATE',
          resourceType: 'AWS::SQS::Queue',
          desiredProperties: { QueueName: 'q' },
        },
      ],
    ]);
    const engine = new DeployEngine(
      backend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Key'], [...readers], ['Other']]),
        getDirectDependencies: vi
          .fn()
          .mockImplementation((_d: unknown, id: string) =>
            readers.includes(id) ? ['Key'] : id === 'Other' ? [...readers] : []
          ),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(plan),
        hasChanges: vi.fn().mockReturnValue(true),
        filterByType: vi
          .fn()
          .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
            Array.from(changes.values()).filter((c) => c.changeType === type)
          ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, ...(noRollback && { noRollback: true }) },
      'us-east-1'
    );
    const template = {
      Resources: {
        Key: { Type: 'AWS::IAM::AccessKey', Properties: ROTATED },
        ...Object.fromEntries(
          readers.map((id) => [id, { Type: TYPE[id]!, Properties: DESIRED[id]! }])
        ),
        Other: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } },
      },
    };
    return engine.deploy(STACK, template as never).then(
      () => undefined,
      (e: Error) => e
    );
  }

  /** The update calls a rollback made for `id`, after the forward deploy's one. */
  const rollbackUpdatesOf = (id: string): unknown[][] =>
    provider.update.mock.calls.filter((c) => c[0] === id).slice(1);
  const deletedNewKey = (): boolean =>
    provider.delete.mock.calls.some((c) => c[0] === 'Key' && c[1] === 'AKIANEWEXAMPLE');

  function expectKeptForReaders(final: StackState, readers: readonly string[]): void {
    // The new key stays recorded; the old one is left for the next deploy to delete.
    expect(final.resources['Key']!.physicalId).toBe('AKIANEWEXAMPLE');
    const superseded = (final as { supersededResources?: Array<{ state: ResourceState }> })
      .supersededResources;
    expect(superseded?.map((s) => s.state.physicalId)).toContain('AKIAOLDEXAMPLE');
    for (const id of readers) {
      expect(logs.lines.some((l) => l.includes(`Cannot roll ${id} back`))).toBe(true);
    }
    const keyLine = logs.lines.find((l) => l.includes('Not re-adopting the surviving old Key'));
    expect(keyLine).toContain('State and the rollback journal keep the new resource');
    expect(keyLine).toContain('cdkd deploy');
    expect(keyLine).not.toContain('reverts it first');
    for (const state of saves) expect(JSON.stringify(state)).not.toContain(NEW);
  }

  it('automatic rollback: a readable reader is not re-sent the new secret and the new key is kept', async () => {
    const err = await deploy(['Param']);
    expect(err).toBeDefined();
    // Before the fix: the revert read the NEW secret back from SSM, re-sent it,
    // reported success, and the key's reversal deleted the new key.
    expect(rollbackUpdatesOf('Param')).toEqual([]);
    expect(deletedNewKey()).toBe(false);
    expectKeptForReaders(saves.at(-1)!, ['Param']);
    const refusal = logs.lines.find((l) => l.includes('Cannot roll Param back'))!;
    expect(refusal).toContain('never stores');
    expect(refusal).toContain('cdkd deploy');
    expect(refusal).toContain('--orphan');
  });

  it('automatic rollback: a write-only reader refuses with the same cause, not the generic NoEcho one', async () => {
    const err = await deploy(['Param', 'Secret']);
    expect(err).toBeDefined();
    expect(rollbackUpdatesOf('Param')).toEqual([]);
    expect(rollbackUpdatesOf('Secret')).toEqual([]);
    expect(deletedNewKey()).toBe(false);
    expectKeptForReaders(saves.at(-1)!, ['Param', 'Secret']);
    expect(logs.lines.some((l) => l.includes('sends the NoEcho parameter'))).toBe(false);
  });

  function replayCtx(ctxExtra: Partial<RollbackExecutorContext>): RollbackExecutorContext {
    const push = (m: unknown): void => {
      logs.lines.push(String(m));
    };
    const logger = {
      debug: push,
      info: push,
      warn: push,
      error: push,
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    return {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getProvider: () => provider,
      } as unknown as RollbackExecutorContext['providerRegistry'],
      ...ctxExtra,
    };
  }

  /**
   * `cdkd rollback` after `--no-rollback`, and a nested child's revert, which
   * replays the child's journal through the same `replayRollback`: the
   * reader's record and its journaled baseline both hold `***`, which the
   * classifier read as already reverted.
   */
  async function replayFromJournal(
    ctxExtra: Partial<RollbackExecutorContext>
  ): Promise<{ failures: number }> {
    const err = await deploy(['Param'], true);
    expect(err).toBeDefined();
    expect(deletedNewKey()).toBe(false);
    const forwardUpdates = provider.update.mock.calls.length;
    const ops = segments.flatMap((s) => s.operations) as CompletedOperation[];
    expect(ops.map((o) => o.logicalId).sort()).toEqual(['Key', 'Param']);
    const state = structuredClone(saves.at(-1)!.resources);
    expect(state['Param']!.properties).toEqual(PRIOR['Param']!.properties);
    logs.lines.length = 0;
    const result = await replayRollback(ops, state, STACK, replayCtx(ctxExtra));
    expect(provider.update.mock.calls.length).toBe(forwardUpdates);
    expect(deletedNewKey()).toBe(false);
    expect(state['Key']!.physicalId).toBe('AKIANEWEXAMPLE');
    expect(JSON.stringify(state)).not.toContain(NEW);
    return { failures: result.failures };
  }

  it('cdkd rollback after --no-rollback: a masked reader is not read as already reverted', async () => {
    const { failures } = await replayFromJournal({});
    expect(failures).toBe(2);
    const refusal = logs.lines.find((l) => l.includes('Cannot roll Param back'))!;
    expect(refusal).toContain('--orphan');
    expect(logs.lines.some((l) => l.includes('Not re-adopting the surviving old Key'))).toBe(true);
    // Both failures are permanent: the command's closing line names the deploy
    // forward, never a re-run that would refuse the same way.
    const tail = failedRollbackTail(STACK, 'us-east-1', [], failures);
    expect(tail).not.toContain('re-run the rollback');
    expect(tail).toContain('cdkd deploy');
  });

  it("a nested child's revert refuses the same way and names the top-level deploy", async () => {
    const { failures } = await replayFromJournal({
      nestedChildRevert: true,
      nestedChildStack: `${STACK}~Child`,
    });
    expect(failures).toBeGreaterThanOrEqual(2);
    const refusal = logs.lines.find((l) => l.includes('Cannot roll Param back'))!;
    expect(refusal).toContain('of the top-level stack');
    expect(refusal).not.toContain('--orphan');
  });
  it('--revert-failed: a failed reader update AWS rejected is re-sent what AWS holds, and the rotation reverses', async () => {
    // The reader's update failed, so AWS still holds the old key's secret: the
    // readback restores it, and the new key may go.
    const OLD = 'previousSecretValueEXAMPLEonlyForTests002';
    provider.update.mockImplementation((logicalId: string, physicalId: string) =>
      logicalId === 'Param' && provider.update.mock.calls.length === 1
        ? Promise.reject(new Error('ParameterLimitExceeded'))
        : Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
    );
    provider.readCurrentState.mockImplementation((physicalId: string) =>
      Promise.resolve(
        physicalId === '/app/k'
          ? { Name: '/app/k', Type: 'String', Value: OLD }
          : { UserName: 'u', Status: 'Active' }
      )
    );
    const err = await deploy(['Param'], true);
    expect(err).toBeDefined();
    const ops = segments.flatMap((s) => s.operations) as CompletedOperation[];
    const failed = segments.flatMap((s) => s.failedOperations ?? []) as FailedOperation[];
    expect(ops.map((o) => o.logicalId)).toEqual(['Key']);
    expect(failed.map((o) => o.logicalId)).toEqual(['Param']);
    const state = structuredClone(saves.at(-1)!.resources);
    const ctx = replayCtx({});
    const failedResult = await replayFailedOperations(failed, state, STACK, ctx);
    // go-to-k/cdkd#8841: the reader's live value MACs unequal to the new key's.
    const completed = await replayRollback(ops, state, STACK, ctx, { failedOperations: failed });
    expect(failedResult.failures + completed.failures).toBe(0);
    const sent = provider.update.mock.calls.at(-1)!;
    expect(sent[0]).toBe('Param');
    expect((sent[3] as Record<string, unknown>)['Value']).toBe(OLD);
    expect(deletedNewKey()).toBe(true);
    expect(state['Key']!.physicalId).toBe('AKIAOLDEXAMPLE');
    expect(state['Param']!.properties['Value']).toBe(SECRET_MASK);
    expect(JSON.stringify(state)).not.toContain(OLD);
  });
});

