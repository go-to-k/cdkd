/**
 * go-to-k/cdkd#9805: right after cdkd writes a secret's value, `AWSCURRENT` can
 * still serve the previous version. A reader resolved after that write, in a
 * rollback or a forward deploy, reads the version the write returned.
 */
import fc from 'fast-check';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const secret = vi.hoisted(() => ({
  current: '',
  history: {} as Record<string, string>,
  // A version becomes readable by id only after this many reads of it.
  hiddenFor: {} as Record<string, number>,
  lookups: [] as string[],
  // The ARN of the secret AWSCURRENT is read from.
  currentArn: undefined as string | undefined,
  // AWS refuses a request naming a version and a stage the version lost.
  bothNamed: [] as string[],
}));
const answer = vi.hoisted(() => async (command?: unknown): Promise<unknown> => {
  const input = (
    command as
      | { input?: { SecretId?: string; VersionId?: string; VersionStage?: string } }
      | undefined
  )?.input;
  secret.lookups.push(`${String(input?.SecretId)}@${input?.VersionId ?? input?.VersionStage ?? ''}`);
  if (input?.VersionId !== undefined && input.VersionStage !== undefined) {
    secret.bothNamed.push(input.VersionId);
  }
  if (input?.VersionId !== undefined) {
    const hidden = secret.hiddenFor[input.VersionId] ?? 0;
    if (hidden > 0) secret.hiddenFor[input.VersionId] = hidden - 1;
    const value = secret.history[input.VersionId];
    if (value === undefined || hidden > 0) {
      throw Object.assign(new Error('no such version'), { name: 'ResourceNotFoundException' });
    }
    return { SecretString: value, VersionId: input.VersionId };
  }
  return {
    SecretString: secret.history[secret.current],
    VersionId: secret.current,
    ...(secret.currentArn !== undefined && { ARN: secret.currentArn }),
  };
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
  });
  return { getAwsClients: () => clients('us-east-1'), setAwsClients: vi.fn(), AwsClients: vi.fn() };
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
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { withRegeneratedSecrets } from '../../../src/deployment/rollback-executor/regenerated-scope.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../../../src/deployment/intrinsic-resolver/dynamic-refs.js';
import {
  beginUnknownSecretWriter,
  forgetAllWrittenSecretVersions,
  forgetSecretsWrittenThrough,
  noteWrittenSecretVersion,
  writtenVersionReadDelays,
} from '../../../src/provisioning/secret-written-versions.js';
import type { ResourceState } from '../../../src/types/state.js';
import { redactForState } from '../../../src/deployment/secret-redaction.js';

const SECRET = 'AWS::SecretsManager::Secret';
const FN = 'AWS::Lambda::Function';
const ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:lag-sec-AbCdEf';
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

function rec(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  extra: Partial<ResourceState> = {}
): ResourceState {
  return {
    physicalId,
    resourceType,
    properties,
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
    ...extra,
  };
}

const secretOp = (): CompletedOperation => ({
  logicalId: 'Sec',
  changeType: 'UPDATE',
  resourceType: SECRET,
  provisionedBy: 'sdk',
  physicalId: ARN,
  previousState: rec(ARN, SECRET, { Name: 'lag-sec', GenerateSecretString: gen(20) }),
  oldResourceRetained: false,
});
const fnPrevious = (): ResourceState =>
  rec('fn', FN, { Environment: { Variables: { PW: REF, PLAIN: 'one' } } }, ['Sec'], {
    referenceProvenance: { [REF]: { region: 'us-east-1', versions: [PRE] } },
  });
const fnOp = (): CompletedOperation => ({
  logicalId: 'Fn',
  changeType: 'UPDATE',
  resourceType: FN,
  provisionedBy: 'sdk',
  physicalId: 'fn',
  previousState: fnPrevious(),
  oldResourceRetained: false,
});
const state = (): Record<string, ResourceState> => ({
  Sec: rec(ARN, SECRET, { Name: 'lag-sec', GenerateSecretString: gen(24) }),
  Fn: rec('fn', FN, { Environment: { Variables: { PW: REF, PLAIN: 'two' } } }, ['Sec'], {
    referenceProvenance: { [REF]: { region: 'us-east-1', versions: [FWD] } },
  }),
});

let sent: Record<string, unknown>;
let ctx: RollbackExecutorContext;
let secretRoute: 'sdk' | 'cc-api';
let readsAfterWrite: string[] | undefined;

beforeEach(() => {
  forgetAllWrittenSecretVersions();
  writtenVersionReadDelays.sleep = async () => {};
  sent = {};
  secretRoute = 'sdk';
  readsAfterWrite = undefined;
  secret.history = { [PRE]: pw('pre-deploy-pw'), [FWD]: pw('forward-pw-24ch') };
  secret.current = FWD;
  secret.hiddenFor = {};
  secret.lookups = [];
  secret.currentArn = undefined;
  secret.bothNamed = [];
  const provider = {
    create: vi.fn(),
    update: vi.fn(
      async (logicalId: string, physicalId: string, _t: string, props: Record<string, unknown>) => {
        sent[logicalId] = props;
        if (logicalId === 'Sec') {
          // AWS generates a new value, but AWSCURRENT keeps serving the old one for a while.
          secret.history[RB] = pw('rollback-pw');
          if (secretRoute === 'sdk') noteWrittenSecretVersion([physicalId], RB);
          else forgetSecretsWrittenThrough(SECRET, [physicalId]);
          readsAfterWrite = secret.lookups;
          secret.lookups = [];
        }
        return { physicalId, wasReplaced: false, attributes: {} };
      }
    ),
    delete: vi.fn(),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
});

afterEach(() => {
  delete writtenVersionReadDelays.sleep;
  forgetAllWrittenSecretVersions();
});

const fnPw = (): unknown =>
  (sent['Fn'] as { Environment: { Variables: { PW: unknown } } } | undefined)?.Environment
    .Variables.PW;
const currentReads = (): string[] =>
  secret.lookups.filter((l) => l === `${ARN}@` || l === `${ARN}@AWSCURRENT`);

describe('a reader resolved right after a rollback regenerates its secret (#9805)', () => {
  it('a completed reader reads the version the revert wrote, never AWSCURRENT', async () => {
    const s = state();
    const result = await replayRollback([secretOp(), fnOp()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(readsAfterWrite).toBeDefined();
    expect(fnPw()).toBe('rollback-pw');
    expect(secret.lookups).toContain(`${ARN}@${RB}`);
    expect(currentReads()).toEqual([]);
    expect(secret.bothNamed).toEqual([]);
    expect(s['Fn']!.referenceProvenance).toEqual({ [REF]: { region: 'us-east-1', versions: [RB] } });
    expect(JSON.stringify(s)).not.toContain('rollback-pw');
  });

  it('a reader whose own update failed reads it too (the integ Phase 3 shape)', async () => {
    const s = state();
    s['Fn'] = fnPrevious();
    const failedFn = { ...fnOp(), attemptedProperties: state()['Fn']!.properties };
    await withRegeneratedSecrets(async () => {
      await replayRollback([secretOp()], s, 'S', ctx);
      await replayFailedOperations([failedFn], s, 'S', ctx);
    });
    expect(fnPw()).toBe('rollback-pw');
    expect(secret.lookups).toContain(`${ARN}@${RB}`);
    expect(currentReads()).toEqual([]);
  });

  it('a failed secret update whose revert regenerates it pins its readers the same way', async () => {
    const s = state();
    const failedSecret = { ...secretOp(), attemptedProperties: s['Sec']!.properties };
    await withRegeneratedSecrets(async () => {
      await replayFailedOperations([failedSecret], s, 'S', ctx);
      await replayRollback([fnOp()], s, 'S', ctx);
    });
    expect(fnPw()).toBe('rollback-pw');
    expect(currentReads()).toEqual([]);
  });

  it('retries a version not yet readable by id, without falling back to AWSCURRENT', async () => {
    secret.hiddenFor[RB] = 3;
    const result = await replayRollback([secretOp(), fnOp()], state(), 'S', ctx);
    expect(result.failures).toBe(0);
    expect(fnPw()).toBe('rollback-pw');
    expect(secret.lookups.filter((l) => l === `${ARN}@${RB}`).length).toBeGreaterThanOrEqual(4);
    expect(currentReads()).toEqual([]);
  });

  it('a version that never becomes readable fails the reader, sending no old value', async () => {
    secret.hiddenFor[RB] = 1000;
    const result = await replayRollback([secretOp(), fnOp()], state(), 'S', ctx);
    expect(result.failures).toBeGreaterThan(0);
    expect(fnPw()).toBeUndefined();
    expect(currentReads()).toEqual([]);
  });

  it('a revert through Cloud Control, which returns no version, reads AWSCURRENT as before', async () => {
    secretRoute = 'cc-api';
    secret.current = RB;
    noteWrittenSecretVersion([ARN], FWD);
    await replayRollback([secretOp(), fnOp()], state(), 'S', ctx);
    expect(fnPw()).toBe('rollback-pw');
    expect(secret.lookups).not.toContain(`${ARN}@${FWD}`);
    expect(currentReads().length).toBeGreaterThan(0);
  });
});

describe('a reference by name or partial ARN reads the version written to that secret (#9805)', () => {
  it.each([
    ['its name', 'lag-sec'],
    ['its partial ARN', 'arn:aws:secretsmanager:us-east-1:123456789012:secret:lag-sec'],
  ])('by %s', async (_label, id) => {
    secret.history[RB] = pw('rollback-pw');
    noteWrittenSecretVersion([ARN], RB);
    const got = await resolveDynamicReferences(
      new IntrinsicFunctionResolver('us-east-1'),
      `{{resolve:secretsmanager:${id}:SecretString:password::}}`,
      { template: { Resources: {} }, resources: {}, recordedSecretValues: new Map() }
    );
    expect(got).toBe('rollback-pw');
    expect(secret.lookups).toEqual([`${id}@${RB}`]);
  });

  it('a name that reaches another account\'s secret reads that secret, once the version proves foreign', async () => {
    noteWrittenSecretVersion([ARN], RB);
    secret.history[RB] = pw('rollback-pw');
    secret.hiddenFor[RB] = 1000;
    secret.currentArn = 'arn:aws:secretsmanager:us-east-1:999999999999:secret:lag-sec-XyZ123';
    const read = (): Promise<string> =>
      resolveDynamicReferences(
        new IntrinsicFunctionResolver('us-east-1'),
        '{{resolve:secretsmanager:lag-sec:SecretString:password::}}',
        { template: { Resources: {} }, resources: {}, recordedSecretValues: new Map() }
      );
    expect(await read()).toBe('forward-pw-24ch');
    expect(secret.lookups.at(-1)).toBe('lag-sec@');
    // The same secret, its version still unreadable: no older value.
    secret.currentArn = ARN;
    await expect(read()).rejects.toThrow(/that cdkd just wrote is still not readable/);
  });

  it('a name cdkd did not write, or only resembles, reads AWSCURRENT', async () => {
    noteWrittenSecretVersion([ARN], RB);
    for (const id of ['lag', 'lag-sec-AbCdEf', 'other']) {
      await resolveDynamicReferences(
        new IntrinsicFunctionResolver('us-east-1'),
        `{{resolve:secretsmanager:${id}:SecretString:password::}}`,
        { template: { Resources: {} }, resources: {}, recordedSecretValues: new Map() }
      );
    }
    expect(secret.lookups).toEqual(['lag@AWSCURRENT', 'lag-sec-AbCdEf@AWSCURRENT', 'other@AWSCURRENT']);
  });
});

describe('a forward deploy reader resolved right after its secret changed (#9805)', () => {
  it('reads the written version, past a value cached before the write', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = () => ({
      template: { Resources: {} },
      resources: {},
      recordedSecretValues: new Map<string, string>(),
    });
    expect(await resolveDynamicReferences(resolver, REF, context())).toBe('forward-pw-24ch');
    secret.history[RB] = pw('rollback-pw');
    noteWrittenSecretVersion([ARN], RB);
    secret.lookups = [];
    expect(await resolveDynamicReferences(resolver, REF, context())).toBe('rollback-pw');
    expect(secret.lookups).toEqual([`${ARN}@${RB}`]);
    expect(secret.bothNamed).toEqual([]);
    // Cached at that version now: no further call.
    expect(await resolveDynamicReferences(resolver, REF, context())).toBe('rollback-pw');
    expect(secret.lookups).toEqual([`${ARN}@${RB}`]);
  });

  it('fails with its own error when the written version never becomes readable', async () => {
    noteWrittenSecretVersion([ARN], RB);
    secret.history[RB] = pw('rollback-pw');
    secret.hiddenFor[RB] = 1000;
    const read = resolveDynamicReferences(new IntrinsicFunctionResolver('us-east-1'), REF, {
      template: { Resources: {} },
      resources: {},
      recordedSecretValues: new Map(),
    });
    await expect(read).rejects.toThrow(/that cdkd just wrote is still not readable/);
    await expect(read).rejects.not.toThrow(/rollback-pw|forward-pw/);
  });

  it('a value cached before a write is not served after a custom resource cleared the version', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const context = () => ({
      template: { Resources: {} },
      resources: {},
      recordedSecretValues: new Map<string, string>(),
    });
    expect(await resolveDynamicReferences(resolver, REF, context())).toBe('forward-pw-24ch');
    secret.history[RB] = pw('rollback-pw');
    noteWrittenSecretVersion([ARN], RB);
    beginUnknownSecretWriter()();
    secret.current = RB;
    expect(await resolveDynamicReferences(resolver, REF, context())).toBe('rollback-pw');
  });

  it('a value cached before a write is not served once the window is over', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      const context = () => ({
        template: { Resources: {} },
        resources: {},
        recordedSecretValues: new Map<string, string>(),
      });
      now.mockReturnValue(1_000_000);
      expect(await resolveDynamicReferences(resolver, REF, context())).toBe('forward-pw-24ch');
      secret.history[RB] = pw('rollback-pw');
      noteWrittenSecretVersion([ARN], RB);
      secret.current = RB;
      now.mockReturnValue(1_000_000 + 61_000);
      expect(await resolveDynamicReferences(resolver, REF, context())).toBe('rollback-pw');
      // A version cdkd never wrote (a rotation) is cached once read after the write.
      secret.history['v-rotated'] = pw('rotated-pw');
      secret.current = 'v-rotated';
      const fresh = new IntrinsicFunctionResolver('us-east-1');
      secret.lookups = [];
      expect(await resolveDynamicReferences(fresh, REF, context())).toBe('rotated-pw');
      expect(await resolveDynamicReferences(fresh, REF, context())).toBe('rotated-pw');
      expect(secret.lookups).toEqual([`${ARN}@AWSCURRENT`]);
    } finally {
      now.mockRestore();
    }
  });

  // The property twin of specs/tla/regenerated-secret `NoOldPassword` under `ById` (RS-lag-prefix).
  it('every read after a write returns the written value, however AWSCURRENT lags', async () => {
    const steps = fc.array(fc.constantFrom('write', 'read', 'settle'), { maxLength: 12 });
    await fc.assert(
      fc.asyncProperty(steps, async (plan) => {
        forgetAllWrittenSecretVersions();
        const resolver = new IntrinsicFunctionResolver('us-east-1');
        secret.history = { v0: pw('pw-0') };
        secret.current = 'v0';
        let latest = 'v0';
        for (const [i, step] of plan.entries()) {
          if (step === 'write') {
            latest = `v${i + 1}`;
            secret.history[latest] = pw(`pw-${i + 1}`);
            noteWrittenSecretVersion([ARN], latest);
          } else if (step === 'settle') secret.current = latest;
          else {
            const got = await resolveDynamicReferences(resolver, REF, {
              template: { Resources: {} },
              resources: {},
              recordedSecretValues: new Map(),
            });
            expect(got).toBe(JSON.parse(secret.history[latest]!).password);
          }
        }
      }),
      { numRuns: 80 }
    );
  });

  it('a sub-floor value read before and after a write in one pass stays out of state', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const secrets = new Map<string, string>();
    const context = { template: { Resources: {} }, resources: {}, recordedSecretValues: secrets };
    secret.history = { [FWD]: pw('x9') };
    secret.current = FWD;
    expect(await resolveDynamicReferences(resolver, REF, context)).toBe('x9');
    secret.history[RB] = pw('y8');
    noteWrittenSecretVersion([ARN], RB);
    expect(await resolveDynamicReferences(resolver, REF, context)).toBe('y8');
    for (const value of ['x9', 'y8']) {
      const persisted = JSON.stringify([
        redactForState(
          { PW: value },
          {
            provenance: 'template-derived',
            secrets,
            source: { PW: REF },
            generation: 'same-generation',
          }
        ),
        redactForState({ PW: value }, { provenance: 'value-scan', secrets }),
      ]);
      expect(persisted).not.toContain(value);
    }
  });

  it('leaves a reference naming its own stage or version alone', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    noteWrittenSecretVersion([ARN], RB);
    secret.history[RB] = pw('rollback-pw');
    const previous = `{{resolve:secretsmanager:${ARN}:SecretString:password::${PRE}}}`;
    expect(
      await resolveDynamicReferences(resolver, previous, {
        template: { Resources: {} },
        resources: {},
        recordedSecretValues: new Map(),
      })
    ).toBe('pre-deploy-pw');
    expect(secret.lookups).toEqual([`${ARN}@${PRE}`]);
  });

  it('pins an explicit AWSCURRENT stage, never another stage', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    noteWrittenSecretVersion([ARN], RB);
    secret.history[RB] = pw('rollback-pw');
    const read = (token: string) =>
      resolveDynamicReferences(resolver, token, {
        template: { Resources: {} },
        resources: {},
        recordedSecretValues: new Map(),
      });
    expect(await read(`{{resolve:secretsmanager:${ARN}:SecretString:password:AWSCURRENT:}}`)).toBe(
      'rollback-pw'
    );
    expect(await read(`{{resolve:secretsmanager:${ARN}:SecretString:password:AWSPREVIOUS:}}`)).toBe(
      'forward-pw-24ch'
    );
    expect(secret.lookups).toEqual([`${ARN}@${RB}`, `${ARN}@AWSPREVIOUS`]);
    expect(secret.bothNamed).toEqual([]);
  });

  it('a written version expires once the read lag is surely over', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      noteWrittenSecretVersion([ARN], RB);
      secret.history[RB] = pw('rollback-pw');
      now.mockReturnValue(1_000_000 + 61_000);
      await resolveDynamicReferences(new IntrinsicFunctionResolver('us-east-1'), REF, {
        template: { Resources: {} },
        resources: {},
        recordedSecretValues: new Map(),
      });
      expect(secret.lookups).toEqual([`${ARN}@AWSCURRENT`]);
    } finally {
      now.mockRestore();
    }
  });
});
