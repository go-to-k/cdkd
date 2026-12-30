/**
 * go-to-k/cdkd#6597: `cdkd rollback --revert-failed` reverts a failed UPDATE
 * that reads a secret AFTER the segment's completed revert of that secret
 * regenerates it, at the secret's new value — not first, at the version its
 * record pinned. Driven through the real command and executor.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import { readAtKeyRegion } from '../_state-read-double.js';

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const provider = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
const secret = vi.hoisted(() => ({
  value: '',
  version: '',
  history: {} as Record<string, string>,
}));
const answer = vi.hoisted(() => async (command?: unknown): Promise<unknown> => {
  const input = (command as { input?: { SecretId?: string; VersionId?: string } } | undefined)
    ?.input;
  if (input?.VersionId !== undefined) {
    const value = secret.history[input.VersionId];
    if (value === undefined) {
      throw Object.assign(new Error('no such version'), { name: 'ResourceNotFoundException' });
    }
    return { SecretString: value, VersionId: input.VersionId };
  }
  return { SecretString: secret.value, VersionId: secret.version };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: (command: unknown) => answer(command),
      config: { region: () => Promise.resolve(region) },
    },
    credentialConfig: {},
    withRegion: (target: string) => clients(target),
    destroy: vi.fn(),
  });
  return {
    AwsClients: vi.fn(() => clients('us-east-1')),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
    getAwsClients: vi.fn(() => clients('us-east-1')),
  };
});
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    send(command: unknown): Promise<unknown> {
      return answer(command);
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../../../src/provisioning/resource-name.js', () => ({
  fallbackNamePathFor: () => undefined,
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  explicitNamePropertyFor: () => undefined,
}));

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';

const REGION = 'us-east-1';
const STACK = 'S';
const SECRET = 'AWS::SecretsManager::Secret';
const FN = 'AWS::Lambda::Function';
const ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:hunt-sec-AbCdEf';
const REF = `{{resolve:secretsmanager:${ARN}:SecretString:password::}}`;
const PRE = 'a1b2c3d4-0000-1111-2222-000000000001';
const FWD = 'a1b2c3d4-0000-1111-2222-000000000002';
const RB = 'a1b2c3d4-0000-1111-2222-000000000003';
const pw = (p: string): string => JSON.stringify({ username: 'u', password: p });
const gen = (length: number): Record<string, unknown> => ({
  SecretStringTemplate: '{"username":"u"}',
  GenerateStringKey: 'password',
  PasswordLength: length,
});
const rec = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  extra: Record<string, unknown> = {}
) => ({
  physicalId,
  resourceType,
  properties,
  attributes: {},
  dependencies: [] as string[],
  provisionedBy: 'sdk' as const,
  ...extra,
});
const fnProps = (plain: string): Record<string, unknown> => ({
  Environment: { Variables: { PW: REF, PLAIN: plain } },
});
const fnRecord = rec('fn', FN, fnProps('one'), {
  dependencies: ['Sec'],
  referenceProvenance: { [REF]: { region: REGION, versions: [PRE] } },
});

let calls: string[];
let sent: Record<string, Record<string, unknown>>;

function install(
  extraFailed: Record<string, unknown> = {},
  olderSegments: Array<Record<string, unknown>> = []
) {
  const record: StackState = {
    version: 15,
    stackName: STACK,
    region: REGION,
    resources: {
      Sec: rec(ARN, SECRET, { Name: 'hunt-sec', GenerateSecretString: gen(24) }),
      // A failed update keeps the pre-deploy record.
      Fn: structuredClone(fnRecord),
    },
    outputs: {},
    lastModified: 1,
  } as unknown as StackState;
  const backend = {
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    lockUnderPrefix: vi.fn().mockResolvedValue(false),
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    recordUnderPrefix: vi.fn().mockResolvedValue('absent'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue(readAtKeyRegion(record, REGION)),
    loadRollbackJournal: vi.fn().mockResolvedValue({
      journalVersion: 1,
      stackName: STACK,
      region: REGION,
      segments: [
        ...olderSegments,
        {
          operations: [
            {
              logicalId: 'Sec',
              changeType: 'UPDATE',
              resourceType: SECRET,
              provisionedBy: 'sdk',
              physicalId: ARN,
              previousState: rec(ARN, SECRET, { Name: 'hunt-sec', GenerateSecretString: gen(20) }),
              properties: { Name: 'hunt-sec', GenerateSecretString: gen(24) },
              oldResourceRetained: false,
            },
          ],
          failedOperations: [
            {
              logicalId: 'Fn',
              changeType: 'UPDATE',
              resourceType: FN,
              provisionedBy: 'sdk',
              physicalId: 'fn',
              previousState: structuredClone(fnRecord),
              attemptedProperties: { ...fnProps('two'), MemorySize: 20000 },
              ...extraFailed,
            },
          ],
        },
      ],
    }),
    saveState: vi.fn(async (..._args: unknown[]) => 'etag-2'),
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
  };
  setupMock.mockResolvedValue({
    stateBackend: { ...backend, prefix: 'cdkd' },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
  return backend;
}

describe('cdkd rollback --revert-failed: a failed reader of a regenerated secret (#6597)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls = [];
    sent = {};
    secret.history = { [PRE]: pw('pre-deploy-pw'), [FWD]: pw('forward-pw') };
    secret.value = pw('forward-pw');
    secret.version = FWD;
    provider.update.mockImplementation(
      async (logicalId: string, physicalId: string, _t: string, props: Record<string, unknown>) => {
        calls.push(`update ${logicalId}`);
        sent[logicalId] = props;
        if (logicalId === 'Sec') {
          secret.history[RB] = pw('rollback-pw');
          secret.value = pw('rollback-pw');
          secret.version = RB;
        }
        return { physicalId, wasReplaced: false, attributes: {} };
      }
    );
  });

  it('reverts the secret first, then the failed reader at the regenerated value', async () => {
    const backend = install();
    await rollbackCommand(STACK, {
      yes: true,
      stateBucket: 'b',
      region: REGION,
      revertFailed: true,
    } as unknown as Parameters<typeof rollbackCommand>[1]);
    expect(calls).toEqual(['update Sec', 'update Fn']);
    const env = sent['Fn']?.['Environment'] as { Variables: { PW: unknown } } | undefined;
    expect(env?.Variables.PW).toBe('rollback-pw');
    // Naming the pre-deploy version would make the next rollback send the old password (#9096).
    const saved = backend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['Fn']!.referenceProvenance?.[REF]?.versions).toEqual([RB]);
  });

  it('an older segment of the same run gets the regenerated value too (#9096)', async () => {
    const older = {
      operations: [
        {
          logicalId: 'Fn',
          changeType: 'UPDATE',
          resourceType: FN,
          provisionedBy: 'sdk',
          physicalId: 'fn',
          previousState: { ...structuredClone(fnRecord), properties: fnProps('zero') },
          properties: fnProps('one'),
          oldResourceRetained: false,
        },
      ],
    };
    const backend = install({}, [older]);
    await rollbackCommand(STACK, {
      yes: true,
      stateBucket: 'b',
      region: REGION,
      revertFailed: true,
    } as unknown as Parameters<typeof rollbackCommand>[1]);
    expect(calls).toEqual(['update Sec', 'update Fn', 'update Fn']);
    const env = sent['Fn']?.['Environment'] as { Variables: Record<string, unknown> } | undefined;
    expect(env?.Variables).toEqual({ PW: 'rollback-pw', PLAIN: 'zero' });
    // A re-run after an interrupt learns it from the journal.
    expect([...(backend.popRollbackJournalSegment.mock.calls[0]![3] as Set<string>)]).toContain(ARN);
  });

  it('re-creates a delete-first failed reader after the secret, at the regenerated value (#9096)', async () => {
    provider.create.mockImplementation(async (...args: unknown[]) => {
      const logicalId = args[0] as string;
      calls.push(`create ${logicalId}`);
      sent[logicalId] = args[2] as Record<string, unknown>;
      return { physicalId: `${logicalId}-recreated`, attributes: {} };
    });
    install({ oldDeletedBeforeCreate: true });
    await rollbackCommand(STACK, {
      yes: true,
      stateBucket: 'b',
      region: REGION,
      revertFailed: true,
    } as unknown as Parameters<typeof rollbackCommand>[1]);
    expect(calls).toEqual(['update Sec', 'create Fn']);
    const env = sent['Fn']?.['Environment'] as { Variables: { PW: unknown } } | undefined;
    expect(env?.Variables.PW).toBe('rollback-pw');
  });

  it('re-creates it when the secret left the state, so its restore is skipped (#9096)', async () => {
    provider.create.mockImplementation(async (logicalId: string) => {
      calls.push(`create ${logicalId}`);
      return { physicalId: `${logicalId}-recreated`, attributes: {} };
    });
    const backend = install({ oldDeletedBeforeCreate: true });
    const loaded = (await backend.getState()) as { state: StackState };
    delete loaded.state.resources['Sec'];
    await rollbackCommand(STACK, {
      yes: true,
      stateBucket: 'b',
      region: REGION,
      revertFailed: true,
    } as unknown as Parameters<typeof rollbackCommand>[1]).catch(() => undefined);
    expect(calls).toEqual(['create Fn']);
  });

  it.each(['its dependency', 'its text only'])(
    'does not re-create it while the restore of that secret fails, by %s (#9096)',
    async (how) => {
      provider.create.mockImplementation(async (logicalId: string) => {
        calls.push(`create ${logicalId}`);
        return { physicalId: `${logicalId}-recreated`, attributes: {} };
      });
      provider.update.mockImplementation(async (logicalId: string) => {
        calls.push(`update ${logicalId}`);
        throw new Error('AccessDeniedException');
      });
      const previousState = structuredClone(fnRecord);
      if (how === 'its text only') previousState.dependencies = [];
      const backend = install({ oldDeletedBeforeCreate: true, previousState });
      await expect(
        rollbackCommand(STACK, {
          yes: true,
          stateBucket: 'b',
          region: REGION,
          revertFailed: true,
        } as unknown as Parameters<typeof rollbackCommand>[1])
      ).rejects.toThrow();
      expect(calls).not.toContain('create Fn');
      expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
      expect(backend.setRollbackJournalFailedOperations).not.toHaveBeenCalled();
    }
  );
});
