/**
 * go-to-k/cdkd#6591: a rollback whose secret revert REGENERATES the value
 * (`GenerateSecretString` changed) restores a reader of that secret with the
 * value the secret holds after its revert, as CloudFormation does. Reverse
 * completion order reverted the reader first, at the version its record
 * pinned (#4852), leaving it a password the secret no longer holds.
 */
import fc from 'fast-check';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const secret = vi.hoisted(() => ({
  value: '',
  version: '',
  history: {} as Record<string, string>,
  lookups: [] as string[],
}));
const answer = vi.hoisted(() => async (command?: unknown): Promise<unknown> => {
  const input = (command as { input?: { SecretId?: string; VersionId?: string } } | undefined)
    ?.input;
  secret.lookups.push(`${String(input?.SecretId)}@${input?.VersionId ?? ''}`);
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
import { planRollback } from '../../../src/deployment/rollback-executor/plan.js';
import { resolveReplayProps } from '../../../src/deployment/rollback-executor/replay-props.js';
import { ReplayResolvers } from '../../../src/deployment/rollback-executor/replay-secrets.js';
import {
  attemptUsesCompletedCreate,
  regeneratedSecretAddresses,
  revertRegeneratesSecret,
  secretsManagerTokenSecretId,
} from '../../../src/deployment/rollback-executor/regenerated-secrets.js';
import {
  noteRegeneratedSecrets,
  regeneratedRevision,
  regeneratedSecretsSoFar,
  withRegeneratedSecrets,
} from '../../../src/deployment/rollback-executor/regenerated-scope.js';
import { warnOfFailedReadersBehind } from '../../../src/deployment/rollback-executor/readers-behind.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const SECRET = 'AWS::SecretsManager::Secret';
const FN = 'AWS::Lambda::Function';
const ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:hunt-sec-AbCdEf';
const REF = `{{resolve:secretsmanager:${ARN}:SecretString:password::}}`;
const PRE = 'a1b2c3d4-0000-1111-2222-000000000001'; // before the deploy
const FWD = 'a1b2c3d4-0000-1111-2222-000000000002'; // the failed deploy's
const RB = 'a1b2c3d4-0000-1111-2222-000000000003'; // the rollback's

const pw = (p: string): string => JSON.stringify({ username: 'u', password: p });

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

const gen = (length: number): Record<string, unknown> => ({
  SecretStringTemplate: '{"username":"u"}',
  GenerateStringKey: 'password',
  PasswordLength: length,
});

const secretOp = (previousLength = 20): CompletedOperation => ({
  logicalId: 'Sec',
  changeType: 'UPDATE',
  resourceType: SECRET,
  provisionedBy: 'sdk',
  physicalId: ARN,
  previousState: rec(ARN, SECRET, { Name: 'hunt-sec', GenerateSecretString: gen(previousLength) }),
  oldResourceRetained: false,
});
const fnOp = (): CompletedOperation => ({
  logicalId: 'Fn',
  changeType: 'UPDATE',
  resourceType: FN,
  provisionedBy: 'sdk',
  physicalId: 'fn',
  previousState: rec('fn', FN, { Environment: { Variables: { PW: REF, PLAIN: 'one' } } }, ['Sec'], {
    referenceProvenance: { [REF]: { region: 'us-east-1', versions: [PRE] } },
  }),
  oldResourceRetained: false,
});
const state = (): Record<string, ResourceState> => ({
  Sec: rec(ARN, SECRET, { Name: 'hunt-sec', GenerateSecretString: gen(24) }),
  Fn: rec('fn', FN, { Environment: { Variables: { PW: REF, PLAIN: 'two' } } }, ['Sec'], {
    referenceProvenance: { [REF]: { region: 'us-east-1', versions: [FWD] } },
  }),
});

describe('rollback of a regenerated secret (#6591)', () => {
  let calls: string[];
  let sent: Record<string, unknown>;
  let ctx: RollbackExecutorContext;
  let failSecret: boolean;
  let onSecretUpdate: (() => void) | undefined;

  beforeEach(() => {
    calls = [];
    sent = {};
    failSecret = false;
    onSecretUpdate = undefined;
    secret.history = { [PRE]: pw('pre-deploy-pw'), [FWD]: pw('forward-pw-24ch') };
    secret.value = pw('forward-pw-24ch');
    secret.version = FWD;
    secret.lookups = [];
    const provider = {
      create: vi.fn(),
      update: vi.fn(
        async (logicalId: string, physicalId: string, _t: string, props: Record<string, unknown>) => {
          calls.push(`update ${logicalId}`);
          if (logicalId === 'Sec' && failSecret) throw new Error('AccessDeniedException');
          sent[logicalId] = props;
          // Reverting GenerateSecretString makes AWS generate a new value.
          if (logicalId === 'Sec' && onSecretUpdate) onSecretUpdate();
          else if (logicalId === 'Sec') {
            secret.history[RB] = pw('rollback-pw');
            secret.value = pw('rollback-pw');
            secret.version = RB;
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

  const fnPw = (): unknown =>
    (sent['Fn'] as { Environment: { Variables: { PW: unknown } } } | undefined)?.Environment
      .Variables.PW;

  it('reverts the secret first and restores the reader with the regenerated value', async () => {
    const s = state();
    // Completion order: the secret, then the function that reads it.
    const result = await replayRollback([secretOp(), fnOp()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual(['update Sec', 'update Fn']);
    expect(fnPw()).toBe('rollback-pw');
    // The restored record keeps the token, never the plaintext.
    expect(JSON.stringify(s['Fn'])).not.toContain('rollback-pw');
    expect(s['Fn']!.properties['Environment']).toEqual({
      Variables: { PW: REF, PLAIN: 'one' },
    });
    // Naming the pre-deploy version would make a later rollback send the old value.
    expect(s['Fn']!.referenceProvenance).toEqual({ [REF]: { region: 'us-east-1', versions: [RB] } });
  });

  it('a token read before the secret reverted does not answer the reader from cache', async () => {
    const s = state();
    // A resource naming the secret by a literal ARN: no dependency, no pin, so
    // it reverts first (completed last) and reads the forward value.
    const paramOp: CompletedOperation = {
      logicalId: 'Param',
      changeType: 'UPDATE',
      resourceType: 'AWS::SSM::Parameter',
      provisionedBy: 'sdk',
      physicalId: '/p',
      previousState: rec('/p', 'AWS::SSM::Parameter', { Value: REF, Description: 'one' }),
      oldResourceRetained: false,
    };
    s['Param'] = rec('/p', 'AWS::SSM::Parameter', { Value: REF, Description: 'two' });
    const result = await replayRollback([secretOp(), fnOp(), paramOp], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual(['update Param', 'update Sec', 'update Fn']);
    expect((sent['Param'] as { Value: unknown }).Value).toBe('forward-pw-24ch');
    expect(fnPw()).toBe('rollback-pw');
  });

  it('nor when an earlier deploy of the same rollback regenerated that secret already (#9096)', async () => {
    await withRegeneratedSecrets(async () => {
      const resolvers = new ReplayResolvers('us-east-1');
      const before = resolvers.primary;
      expect(resolvers.primary).toBe(before);
      noteRegeneratedSecrets([ARN]);
      expect(resolvers.primary).not.toBe(before);
    }, [ARN, 'hunt-sec']);
  });

  it('an interrupt during the last step still reports the re-create it left out', async () => {
    const s = state();
    const op = secretOp();
    let ran = false;
    const { attemptedProperties: _none, ...fn } = { ...fnOp(), attemptedProperties: {} };
    const late = { ...fn, attemptedProperties: {}, oldDeletedBeforeCreate: true as const };
    const result = await replayRollback([op], s, 'S', ctx, {
      isInterrupted: () => s['Sec']!.properties['GenerateSecretString'] !== undefined && calls.length > 0,
      lateFailedOps: {
        ops: [late],
        run: async () => {
          ran = true;
          return { interrupted: false, movedUpstreams: [], reverted: [] };
        },
      },
    });
    expect(ran).toBe(false);
    expect(result.interrupted).toBe(true);
  });

  // The property twin of specs/tla/regenerated-secret `NoOldPassword`.
  it('no restore after a regeneration sends an old value, over kept deploys and interrupts', async () => {
    const uuid = (n: number): string => `a1b2c3d4-0000-1111-2222-${String(n).padStart(12, '0')}`;
    const deploys = fc.array(
      fc.record({ secret: fc.boolean(), reader: fc.boolean(), interruptAfter: fc.boolean() }),
      { minLength: 1, maxLength: 4 }
    );
    await fc.assert(
      fc.asyncProperty(deploys, async (plan) => {
        let version = 0;
        const generate = (): void => {
          version++;
          secret.history[uuid(version)] = pw(`pw-${version}`);
          secret.value = pw(`pw-${version}`);
          secret.version = uuid(version);
        };
        generate();
        const secretRec = (length: number): ResourceState =>
          rec(ARN, SECRET, { Name: 'hunt-sec', GenerateSecretString: gen(length) });
        const fnRec = (plain: number, v: number): ResourceState =>
          rec('fn', FN, { Environment: { Variables: { PW: REF, PLAIN: `${plain}` } } }, ['Sec'], {
            referenceProvenance: { [REF]: { region: 'us-east-1', versions: [uuid(v)] } },
          });
        const s: Record<string, ResourceState> = { Sec: secretRec(20), Fn: fnRec(0, 1) };
        const segments = plan.map((deploy, i) => {
          const ops: CompletedOperation[] = [];
          if (deploy.secret) {
            const next = secretRec(21 + i);
            ops.push({ ...secretOp(), previousState: s['Sec']!, properties: next.properties });
            s['Sec'] = next;
            generate();
          }
          if (deploy.reader) {
            const next = fnRec(i + 1, version);
            ops.push({ ...fnOp(), previousState: s['Fn']!, properties: next.properties });
            s['Fn'] = next;
          }
          return ops;
        });
        let carried: string[] = [];
        let regenerated = false;
        onSecretUpdate = generate;
        for (let i = segments.length - 1; i >= 0; ) {
          // One process: it ends at an interrupt, and only the journal's set outlives it.
          carried = await withRegeneratedSecrets(async () => {
            for (let stop = false; i >= 0 && !stop; i--) {
              delete sent['Fn'];
              await replayRollback(segments[i]!, s, 'S', ctx);
              regenerated ||= plan[i]!.secret;
              if (regenerated && sent['Fn'] !== undefined) expect(fnPw()).toBe(`pw-${version}`);
              stop = plan[i]!.interruptAfter;
            }
            return [...regeneratedSecretsSoFar()];
          }, carried);
        }
      }),
      { numRuns: 60 }
    );
  });

  it('keeps the pinned pre-deploy value when the secret revert does not regenerate', async () => {
    const s = state();
    // GenerateSecretString unchanged (a Description-only update): the record
    // pin is what the reader held.
    s['Sec'] = rec(ARN, SECRET, {
      Name: 'hunt-sec',
      Description: 'v2',
      GenerateSecretString: gen(20),
    });
    const op = secretOp(20);
    const result = await replayRollback([op, fnOp()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    // Dependencies first (#7377), the reader still at its pin.
    expect(calls).toEqual(['update Sec', 'update Fn']);
    expect(fnPw()).toBe('pre-deploy-pw');
    expect(s['Fn']!.referenceProvenance?.[REF]?.versions).toEqual([PRE]);
  });

  it('an older segment, whose record names the version before that, gets the current value too (#9096)', async () => {
    const s = state();
    await withRegeneratedSecrets(async () => {
      await replayRollback([secretOp(), fnOp()], s, 'S', ctx);
      s['Fn'] = {
        ...s['Fn']!,
        properties: { Environment: { Variables: { PW: REF, PLAIN: 'zero' } } },
      };
      await replayRollback([fnOp()], s, 'S', ctx);
    });
    expect(fnPw()).toBe('rollback-pw');
    expect(s['Fn']!.referenceProvenance?.[REF]?.versions).toEqual([RB]);
  });

  it('a failed secret update whose revert regenerates it passes that on (#9096)', async () => {
    const s = state();
    const op = secretOp();
    const failed = { ...op, attemptedProperties: s['Sec']!.properties };
    await withRegeneratedSecrets(async () => {
      await replayFailedOperations([failed], s, 'S', ctx);
      await replayRollback([fnOp()], s, 'S', ctx);
    });
    expect(fnPw()).toBe('rollback-pw');
  });

  it('a failed secret update reverts before a failed reader, whatever their order (#9096)', async () => {
    const s = state();
    const failedOf = (op: CompletedOperation, attemptedProperties: Record<string, unknown>) => ({
      ...op,
      attemptedProperties,
    });
    const ops = [
      failedOf(secretOp(), s['Sec']!.properties),
      failedOf(fnOp(), s['Fn']!.properties),
    ];
    s['Fn'] = fnOp().previousState!;
    await withRegeneratedSecrets(() => replayFailedOperations(ops, s, 'S', ctx));
    expect(calls).toEqual(['update Sec', 'update Fn']);
    expect(fnPw()).toBe('rollback-pw');
  });

  it('a failed secret revert leaves the reader at its pinned value', async () => {
    const s = state();
    failSecret = true;
    const result = await replayRollback([secretOp(), fnOp()], s, 'S', ctx);
    expect(result.failures).toBe(1);
    expect(calls).toEqual(['update Sec', 'update Fn']);
    expect(fnPw()).toBe('pre-deploy-pw');
  });

  it('a re-run that restores the secret after an earlier run restored the reader says so (#9124)', async () => {
    const s = state();
    const op = secretOp();
    op.properties = { Name: 'hunt-sec', GenerateSecretString: gen(24) };
    const warned = (): string[] =>
      (ctx.logger.warn as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes('Fn was not restored after a secret'));
    failSecret = true;
    await replayRollback([op, fnOp()], s, 'S', ctx);
    expect(fnPw()).toBe('pre-deploy-pw');
    expect(warned()).toEqual([]);
    failSecret = false;
    expect((await replayRollback([op, fnOp()], s, 'S', ctx)).failures).toBe(0);
    expect(warned()).toHaveLength(1);
    expect(warned()[0]).toContain('cdkd drift S --revert');
    // Both are back now, so another run has nothing to say.
    await replayRollback([op, fnOp()], s, 'S', ctx);
    expect(warned()).toHaveLength(1);
  });

  it('names a failed reader reverted before a nested stack regenerated its secret (#9124)', async () => {
    const byName = '{{resolve:secretsmanager:hunt-sec:SecretString:password::}}';
    const reader = (region?: string): Record<string, ResourceState> => ({
      Fn: rec('fn', FN, { Pw: byName }, ['Nested'], {
        ...(region !== undefined && { referenceProvenance: { [byName]: { region } } }),
      }),
    });
    const failed = { ...fnOp(), attemptedProperties: {} } as FailedOperation;
    const warned = async (
      region: string | undefined,
      regenerate: boolean,
      restoredAfter = false
    ): Promise<string[]> => {
      const warn = ctx.logger.warn as ReturnType<typeof vi.fn>;
      warn.mockClear();
      await withRegeneratedSecrets(async () => {
        if (regenerate) await replayRollback([secretOp()], state(), 'S~Nested', ctx);
        const restoredAt = restoredAfter ? regeneratedRevision() : 0;
        warnOfFailedReadersBehind([failed], reader(region), 'S', ctx, restoredAt);
      }, ['hunt-sec']);
      return warn.mock.calls.map((c) => String(c[0]));
    };
    const said = await warned(undefined, true);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('Fn was not restored after a secret it reads');
    expect(said[0]).toContain('cdkd drift S --revert');
    expect(await warned('us-east-1', true)).toHaveLength(1);
    // Another region's secret of that name, and one an earlier run regenerated.
    expect(await warned('eu-west-1', true)).toEqual([]);
    expect(await warned(undefined, false)).toEqual([]);
    // Reverted after the secret, by the same pass or in an older segment.
    expect(await warned(undefined, true, true)).toEqual([]);
  });

  it('warns when a blocked move keeps the reader before the secret', async () => {
    const s = state();
    // A standalone inline policy between them: nothing moves past one (#4821),
    // so the reader stays ahead of the secret. (An in-place op depending on the
    // reader no longer blocks it: it moves along after it, #7377.)
    const inlineOp: CompletedOperation = {
      logicalId: 'Inline',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::RolePolicy',
      provisionedBy: 'sdk',
      physicalId: 'inline',
      previousState: rec('inline', 'AWS::IAM::RolePolicy', { Description: 'one' }),
      oldResourceRetained: false,
    };
    s['Inline'] = rec('inline', 'AWS::IAM::RolePolicy', { Description: 'two' });
    // Completion order Sec, Inline, Fn: reversed, the policy sits between them.
    const result = await replayRollback([secretOp(), inlineOp, fnOp()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual(['update Fn', 'update Inline', 'update Sec']);
    expect(fnPw()).toBe('pre-deploy-pw');
    const warned = (ctx.logger.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warned.some((m) => m.includes('before secret Sec') && m.includes("cdkd drift S --revert"))).toBe(true);
  });

  it('does not warn for a blocked op that names the secret without reading its value', async () => {
    const s = state();
    const mk = (id: string, props: Record<string, unknown>, deps: string[]): CompletedOperation => ({
      logicalId: id,
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Policy',
      provisionedBy: 'sdk',
      physicalId: id,
      previousState: rec(id, 'AWS::IAM::Policy', props, deps),
      oldResourceRetained: false,
    });
    const policy = mk('Pol', { Resource: ARN, V: 1 }, ['Sec']);
    // A standalone inline policy between them blocks every move (#4821), so
    // Pol stays ahead of the secret.
    const dependent: CompletedOperation = {
      ...mk('Dep', { V: 1 }, []),
      resourceType: 'AWS::IAM::RolePolicy',
      previousState: rec('Dep', 'AWS::IAM::RolePolicy', { V: 1 }),
    };
    s['Pol'] = rec('Pol', 'AWS::IAM::Policy', { Resource: ARN, V: 2 }, ['Sec']);
    s['Dep'] = rec('Dep', 'AWS::IAM::RolePolicy', { V: 2 });
    await replayRollback([secretOp(), dependent, policy], s, 'S', ctx);
    expect(calls).toEqual(['update Pol', 'update Dep', 'update Sec']);
    const warned = (ctx.logger.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warned.some((m) => m.includes('before secret'))).toBe(false);
  });

  it('does not warn when the reader is moved after the secret', async () => {
    await replayRollback([secretOp(), fnOp()], state(), 'S', ctx);
    const warned = (ctx.logger.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warned.some((m) => m.includes('before secret'))).toBe(false);
  });

  it('a resumed rollback restores the reader at the current value after the secret already reverted (#6597)', async () => {
    const s = state();
    // An earlier replay already restored the secret (AWS regenerated it), then
    // stopped before the reader: the secret's record is its old one again.
    s['Sec'] = rec(ARN, SECRET, { Name: 'hunt-sec', GenerateSecretString: gen(20) });
    secret.history[RB] = pw('rollback-pw');
    secret.value = pw('rollback-pw');
    secret.version = RB;
    const op = secretOp();
    op.properties = { Name: 'hunt-sec', GenerateSecretString: gen(24) };
    const result = await replayRollback([op, fnOp()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    // The secret's revert is a no-op now; the reader still follows it.
    expect(calls).not.toContain('update Sec');
    expect(fnPw()).toBe('rollback-pw');
  });

  it('the dry-run plan lists the same order', () => {
    const plan = planRollback([secretOp(), fnOp()], state());
    expect(plan.map((item) => item.op.logicalId)).toEqual(['Sec', 'Fn']);
  });
});

// go-to-k/cdkd#7556: the reader's place now comes from the one replay order
// (`orderReplaySteps`), which puts every write after what its old record
// names; these were `orderAfterRegeneratedSecrets`'s own cases. Each takes
// the step-1 order the old pass received (reverse completion order).
describe('a reader of a regenerated secret in the replay order (#6591, #7556)', () => {
  const order = (stepOne: CompletedOperation[], s: Record<string, ResourceState>): string[] =>
    planRollback([...stepOne].reverse(), s).map((item) => item.op.logicalId);

  it('moves a reader after the regenerated secret', () => {
    expect(order([fnOp(), secretOp()], state())).toEqual(['Sec', 'Fn']);
  });

  it('orders a reader after the secret it names even when nothing regenerates', () => {
    const s = state();
    s['Sec'] = rec(ARN, SECRET, { GenerateSecretString: gen(20), Description: 'new' });
    expect(order([fnOp(), secretOp(20)], s)).toEqual(['Sec', 'Fn']);
  });

  it('moves a reader and the op depending on it after the secret, in dependency order', () => {
    // Before #7556 the reader stayed ahead of the secret (the alias, which
    // depends on it, blocked the move) and kept the pre-deploy value.
    const dependent: CompletedOperation = {
      logicalId: 'Alias',
      changeType: 'UPDATE',
      resourceType: 'AWS::Lambda::Alias',
      provisionedBy: 'sdk',
      physicalId: 'alias',
      previousState: rec('alias', 'AWS::Lambda::Alias', {}, ['Fn']),
      oldResourceRetained: false,
    };
    const s = state();
    s['Alias'] = rec('alias', 'AWS::Lambda::Alias', { v: 2 }, ['Fn']);
    expect(order([fnOp(), dependent, secretOp()], s)).toEqual(['Sec', 'Fn', 'Alias']);
  });

  it('moves a reader past an in-place dependency of its own, and past a replacement it names', () => {
    const role = (physicalId: string): CompletedOperation => ({
      logicalId: 'Role',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Role',
      provisionedBy: 'sdk',
      physicalId,
      previousState: rec('role', 'AWS::IAM::Role', {}),
      oldResourceRetained: false,
    });
    const reader = fnOp();
    reader.previousState = { ...reader.previousState!, dependencies: ['Sec', 'Role'] };
    const inPlace = state();
    inPlace['Role'] = rec('role', 'AWS::IAM::Role', { v: 2 });
    expect(order([reader, role('role'), secretOp()], inPlace)).toEqual(['Role', 'Sec', 'Fn']);
    // The replaced role's old copy is re-created ahead of the reader that
    // names it; its new copy, which the reader's current record does not
    // name, is deleted after.
    const replaced = state();
    replaced['Role'] = rec('role-2', 'AWS::IAM::Role', {});
    expect(order([reader, role('role-2'), secretOp()], replaced)).toEqual(['Role', 'Sec', 'Fn']);
  });
});

describe('revertRegeneratesSecret (#6591)', () => {
  it('is true only for an in-place secret update whose GenerateSecretString changed', () => {
    expect(revertRegeneratesSecret(secretOp(), state())).toBe(true);
    expect(revertRegeneratesSecret(fnOp(), state())).toBe(false);
    const literal = secretOp();
    literal.previousState = rec(ARN, SECRET, { SecretString: 'x' });
    expect(revertRegeneratesSecret(literal, state())).toBe(false);
    const replaced = secretOp();
    replaced.previousState = rec(`${ARN}-old`, SECRET, { GenerateSecretString: gen(20) });
    expect(revertRegeneratesSecret(replaced, state())).toBe(false);
  });

  it('names the secret by its ARN, its partial ARN and recorded Name', () => {
    expect([...regeneratedSecretAddresses(secretOp())]).toEqual([
      ARN,
      'arn:aws:secretsmanager:us-east-1:123456789012:secret:hunt-sec',
      'hunt-sec',
    ]);
  });
});

describe('secretsManagerTokenSecretId (#6591)', () => {
  it.each([
    [REF, ARN],
    ['{{resolve:secretsmanager:my-secret:SecretString:password::}}', 'my-secret'],
    ['{{resolve:secretsmanager:my-secret:SecretString}}', 'my-secret'],
    ['{{resolve:secretsmanager:my-secret}}', 'my-secret'],
    [`{{resolve:secretsmanager:${ARN}:SecretBinary}}`, ARN],
    ['{{resolve:ssm:/p}}', undefined],
  ])('%s -> %s', (token, id) => {
    expect(secretsManagerTokenSecretId(token)).toBe(id);
  });
});

describe('the pin skip by recorded Name (#6591)', () => {
  const NAMED = '{{resolve:secretsmanager:hunt-sec:SecretString:password::}}';
  beforeEach(() => {
    secret.history = { [PRE]: pw('pre-deploy-pw') };
    secret.value = pw('current-pw');
    secret.version = RB;
  });
  const replayNamed = async (region: string): Promise<unknown> => {
    const record = rec('fn', FN, { PW: NAMED }, [], {
      referenceProvenance: { [NAMED]: { region, versions: [PRE] } },
    });
    const resolved = await resolveReplayProps(
      record.properties,
      withRegeneratedSecrets(() => new ReplayResolvers('us-east-1'), ['hunt-sec']),
      new Map(),
      { region: 'us-east-1' } as never,
      'Fn',
      record
    );
    return resolved?.['PW'];
  };

  it('resolves the current value for a name token recorded in the stack region', async () => {
    expect(await replayNamed('us-east-1')).toBe('current-pw');
  });

  it('keeps the pin for a name token recorded in another region', async () => {
    expect(await replayNamed('eu-west-1')).toBe('pre-deploy-pw');
  });
});

describe('attemptUsesCompletedCreate (#6597)', () => {
  const created: CompletedOperation = {
    logicalId: 'Sg',
    changeType: 'CREATE',
    resourceType: 'AWS::EC2::SecurityGroup',
    provisionedBy: 'sdk',
    physicalId: 'sg-0123456789abcdef0',
  };
  it('is true when the attempted bag names a resource a completed CREATE made', () => {
    expect(
      attemptUsesCompletedCreate({ VpcConfig: { SecurityGroupIds: ['sg-0123456789abcdef0'] } }, [created])
    ).toBe(true);
  });
  it('is false otherwise, and for an UPDATE id or no bag', () => {
    expect(attemptUsesCompletedCreate({ VpcConfig: {} }, [created])).toBe(false);
    expect(attemptUsesCompletedCreate(undefined, [created])).toBe(false);
    expect(
      attemptUsesCompletedCreate({ Role: 'fn' }, [{ ...fnOp(), physicalId: 'fn' }])
    ).toBe(false);
  });
});
