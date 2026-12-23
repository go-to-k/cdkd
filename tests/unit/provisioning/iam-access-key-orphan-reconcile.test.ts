import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const { mockSend, warnSpy, debugSpy, infoSpy, errorSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  warnSpy: vi.fn(),
  debugSpy: vi.fn(),
  infoSpy: vi.fn(),
  errorSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: debugSpy,
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: debugSpy,
      info: infoSpy,
      warn: warnSpy,
      error: errorSpy,
    }),
  };
});

import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { noteHeldAccessKey, withStackAccessKeys } from '../../../src/deployment/stack-access-keys.js';
import { markReplayFollowedAmbiguous } from '../../../src/provisioning/providers/ambiguous-create.js';

const transient500 = (): Error =>
  Object.assign(new Error('We encountered an internal error. Please try again.'), {
    name: 'InternalError',
    $metadata: { httpStatusCode: 500 },
  });

/** CreateAccessKey has no idempotency token, so a replay really mints a second key. */
class FakeIam {
  readonly keys = new Map<string, Date>();
  private nextId = 1;
  loseNextCreateResponse = false;
  /**
   * An SDK replay inside one `send`: two keys minted, `attempts: 2`, marked as following an
   * ambiguous attempt.
   */
  replayNextCreate = false;
  /** An SDK retry after a throttle: one key exists, `attempts: 2`, no ambiguous-attempt mark. */
  throttleNextCreate = false;
  failDelete = false;
  failList = false;
  /**
   * Microtask yields let an unlocked sibling create finish inside this one; no timers, so a locked
   * run still terminates.
   */
  yieldsInsideCreate = 0;
  readonly yieldsByCreateIndex = new Map<number, number>();
  readonly createSpans: string[] = [];

  private async createAccessKey(userName: string): Promise<unknown> {
    const callIndex = this.nextId;
    this.createSpans.push(`enter:${userName}:${callIndex}`);
    const accessKeyId = `AKIA${String(this.nextId++).padStart(4, '0')}`;
    this.keys.set(accessKeyId, new Date());
    const yields = this.yieldsByCreateIndex.get(callIndex) ?? this.yieldsInsideCreate;
    for (let i = 0; i < yields; i++) {
      await Promise.resolve();
    }
    this.createSpans.push(`exit:${accessKeyId}`);
    if (this.loseNextCreateResponse) {
      this.loseNextCreateResponse = false;
      throw transient500();
    }
    if (this.replayNextCreate) {
      this.replayNextCreate = false;
      const replayedId = `AKIA${String(this.nextId++).padStart(4, '0')}`;
      this.keys.set(replayedId, new Date());
      const output = {
        AccessKey: { AccessKeyId: replayedId, SecretAccessKey: `secret-${replayedId}` },
        $metadata: { attempts: 2 },
      };
      markReplayFollowedAmbiguous(output);
      return output;
    }
    if (this.throttleNextCreate) {
      this.throttleNextCreate = false;
      return {
        AccessKey: { AccessKeyId: accessKeyId, SecretAccessKey: `secret-${accessKeyId}` },
        $metadata: { attempts: 2 },
      };
    }
    return {
      AccessKey: { AccessKeyId: accessKeyId, SecretAccessKey: `secret-${accessKeyId}` },
      $metadata: { attempts: 1 },
    };
  }

  send = (command: { constructor: { name: string }; input: Record<string, unknown> }): unknown => {
    const input = command.input;
    switch (command.constructor.name) {
      case 'ListAccessKeysCommand': {
        if (this.failList) {
          return Promise.reject(new Error('AccessDenied: iam:ListAccessKeys'));
        }
        return Promise.resolve({
          AccessKeyMetadata: [...this.keys].map(([AccessKeyId, CreateDate]) => ({
            AccessKeyId,
            CreateDate,
          })),
        });
      }
      case 'CreateAccessKeyCommand':
        return this.createAccessKey(String(input['UserName']));
      case 'DeleteAccessKeyCommand': {
        if (this.failDelete) {
          return Promise.reject(new Error('AccessDenied: iam:DeleteAccessKey'));
        }
        this.keys.delete(command.input['AccessKeyId'] as string);
        return Promise.resolve({});
      }
      default:
        return Promise.resolve({});
    }
  };
}

/**
 * Advancing the faked clock keeps attempt start and key `CreateDate` ordering realistic across
 * retries.
 */
const advancingSleep = (ms: number): Promise<void> => {
  vi.setSystemTime(Date.now() + Math.max(ms, 1000));
  return Promise.resolve();
};

describe('IAMAccessKeyProvider orphaned-key reconcile (issue #2039)', () => {
  let provider: IAMAccessKeyProvider;
  let aws: FakeIam;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    aws = new FakeIam();
    mockSend.mockReset();
    mockSend.mockImplementation(aws.send);
    for (const spy of [warnSpy, debugSpy, infoSpy, errorSpy]) spy.mockReset();
    provider = new IAMAccessKeyProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Another process may have minted a key no response names: never deleted, only reported.
  it('leaves the key a lost response minted in place, naming its delete command', async () => {
    aws.loseNextCreateResponse = true;

    const result = await withRetry(
      () => provider.create('Key', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
      'Key',
      { sleep: advancingSleep }
    );

    expect([...aws.keys.keys()].sort()).toEqual(['AKIA0001', result.physicalId].sort());
    const warnings = warnSpy.mock.calls.map(([m]) => String(m)).join('\n');
    expect(warnings).toContain('cannot prove this attempt created it');
    expect(warnings).toContain('aws iam delete-access-key --user-name ci-user --access-key-id AKIA0001');
    expect(mockSend.mock.calls.some(([c]) => c.constructor.name === 'DeleteAccessKeyCommand')).toBe(false);
  });

  it('names the orphan it leaves in place so the operator can audit it', async () => {
    aws.loseNextCreateResponse = true;

    await withRetry(
      () => provider.create('Key', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
      'Key',
      { sleep: advancingSleep }
    );

    expect(warnSpy.mock.calls.map(([m]) => String(m)).join('\n')).toContain('AKIA0001');
  });

  it('never deletes a key the user already held', async () => {
    aws.keys.set('AKIA-PRE-EXISTING', new Date(Date.now() - 86_400_000));
    aws.loseNextCreateResponse = true;

    const result = await withRetry(
      () => provider.create('Key', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
      'Key',
      { sleep: advancingSleep }
    );

    expect([...aws.keys.keys()].sort()).toEqual(
      ['AKIA-PRE-EXISTING', 'AKIA0001', result.physicalId].sort()
    );
  });

  it('degrades to the pre-fix behaviour, without failing, when ListAccessKeys is denied', async () => {
    aws.failList = true;
    aws.loseNextCreateResponse = true;

    const result = await withRetry(
      () => provider.create('Key', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
      'Key',
      { sleep: advancingSleep }
    );

    expect(result.physicalId).toBeDefined();
    expect(aws.keys.size).toBe(2);
  });

  it('does not delete a SIBLING resource key when its own attempt fails concurrently', async () => {
    aws.yieldsInsideCreate = 20;
    aws.loseNextCreateResponse = true;

    const keyA = withRetry(
      () => provider.create('KeyA', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
      'KeyA',
      { sleep: advancingSleep }
    );
    const keyB = provider.create('KeyB', 'AWS::IAM::AccessKey', { UserName: 'ci-user' });
    const [resultA, resultB] = await Promise.all([keyA, keyB]);

    expect(aws.keys.has(resultA.physicalId)).toBe(true);
    expect(aws.keys.has(resultB.physicalId)).toBe(true);
    expect(mockSend.mock.calls.some(([c]) => c.constructor.name === 'DeleteAccessKeyCommand')).toBe(false);
  });

  it('does not delete a sibling key that is still IN FLIGHT when its reconcile runs', async () => {
    aws.loseNextCreateResponse = true;
    aws.yieldsByCreateIndex.set(1, 0);
    aws.yieldsByCreateIndex.set(2, 30);

    const keyA = withRetry(
      () => provider.create('KeyA', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
      'KeyA',
      { sleep: advancingSleep }
    );
    const keyB = provider.create('KeyB', 'AWS::IAM::AccessKey', { UserName: 'ci-user' });
    const [resultA, resultB] = await Promise.all([keyA, keyB]);

    expect(aws.keys.has(resultA.physicalId)).toBe(true);
    expect(aws.keys.has(resultB.physicalId)).toBe(true);
    expect(mockSend.mock.calls.some(([c]) => c.constructor.name === 'DeleteAccessKeyCommand')).toBe(false);
  });

  it('never deletes a key cdkd itself created, even when the baseline read missed it', async () => {
    const owned = await provider.create('KeyA', 'AWS::IAM::AccessKey', { UserName: 'ci-user' });

    let hideOwnedKey = true;
    aws.loseNextCreateResponse = true;
    mockSend.mockImplementation(
      (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (command.constructor.name === 'ListAccessKeysCommand' && hideOwnedKey) {
          hideOwnedKey = false;
          const hidden = new Map(aws.keys);
          hidden.delete(owned.physicalId);
          return Promise.resolve({
            AccessKeyMetadata: [...hidden].map(([AccessKeyId, CreateDate]) => ({
              AccessKeyId,
              CreateDate,
            })),
          });
        }
        return aws.send(command as never);
      }
    );

    await withRetry(
      () => provider.create('KeyB', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
      'KeyB',
      { sleep: advancingSleep }
    );

    expect(aws.keys.has(owned.physicalId)).toBe(true);
  });

  it('serializes concurrent creates on the same user', async () => {
    aws.yieldsInsideCreate = 20;

    await Promise.all([
      provider.create('KeyA', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
      provider.create('KeyB', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
    ]);

    expect(aws.createSpans).toHaveLength(4);
    expect(aws.createSpans[0]).toMatch(/^enter:/);
    expect(aws.createSpans[1]).toMatch(/^exit:/);
    expect(aws.createSpans[2]).toMatch(/^enter:/);
    expect(aws.createSpans[3]).toMatch(/^exit:/);
  });

  it('runs creates for DIFFERENT users concurrently', async () => {
    aws.yieldsInsideCreate = 20;

    await Promise.all([
      provider.create('KeyA', 'AWS::IAM::AccessKey', { UserName: 'user-one' }),
      provider.create('KeyB', 'AWS::IAM::AccessKey', { UserName: 'user-two' }),
    ]);

    expect(aws.createSpans[0]).toMatch(/^enter:/);
    expect(aws.createSpans[1]).toMatch(/^enter:/);
  });

  it('leaves a key it cannot attribute to this attempt, and says so', async () => {
    aws.loseNextCreateResponse = true;
    const planted = 'AKIA-OUT-OF-BAND';
    mockSend.mockImplementation((command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (command.constructor.name === 'ListAccessKeysCommand' && aws.keys.size > 0) {
        aws.keys.set(planted, new Date(Date.now() - 3_600_000));
      }
      return aws.send(command as never);
    });

    await withRetry(
      () => provider.create('Key', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
      'Key',
      { sleep: advancingSleep }
    );

    expect(aws.keys.has(planted)).toBe(true);
    const warnings = warnSpy.mock.calls.map(([m]) => String(m)).join('\n');
    expect(warnings).toContain('cannot attribute it to this attempt');
    expect(warnings).not.toContain(`${planted} was minted`);
  });

  it('re-baselines after a successful create instead of reusing a stale snapshot', async () => {
    const first = await provider.create('Key', 'AWS::IAM::AccessKey', { UserName: 'ci-user' });

    aws.loseNextCreateResponse = true;
    const second = await withRetry(
      () => provider.create('Key', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
      'Key',
      { sleep: advancingSleep }
    );

    expect([...aws.keys.keys()].sort()).toEqual(
      [first.physicalId, 'AKIA0002', second.physicalId].sort()
    );
  });

  describe('a CreateAccessKey the SDK replayed inside its send (issue #4687)', () => {
    const create = () =>
      withRetry(
        () => provider.create('Key', 'AWS::IAM::AccessKey', { UserName: 'ci-user' }),
        'Key',
        { sleep: advancingSleep }
      );
    const warnings = (): string => warnSpy.mock.calls.map(([m]) => String(m)).join('\n');
    const calls = (): string[] =>
      mockSend.mock.calls.map(([c]) => (c as { constructor: { name: string } }).constructor.name);

    it('reports the key the lost first attempt may have minted and keeps the one the replay returned', async () => {
      aws.replayNextCreate = true;

      const result = await create();

      expect(result.physicalId).toBe('AKIA0002');
      expect([...aws.keys.keys()].sort()).toEqual(['AKIA0001', 'AKIA0002']);
      expect(calls()).toEqual([
        'ListAccessKeysCommand',
        'CreateAccessKeyCommand',
        'ListAccessKeysCommand',
      ]);
      expect(warnings()).toContain('the AWS SDK sent CreateAccessKey again');
      expect(warnings()).toContain('aws iam delete-access-key --user-name ci-user --access-key-id AKIA0001');
    });

    it('never deletes a minted key the operating stack records as its own', async () => {
      aws.replayNextCreate = true;
      const result = await withStackAccessKeys(false, () => {
        noteHeldAccessKey('AKIA0001');
        return create();
      });
      expect(result.physicalId).toBe('AKIA0002');
      expect([...aws.keys.keys()].sort()).toEqual(['AKIA0001', 'AKIA0002']);
      expect(calls()).not.toContain('DeleteAccessKeyCommand');
    });

    it('never logs the returned key\'s secret nor the deleted key\'s, on any channel', async () => {
      aws.replayNextCreate = true;

      const result = await create();

      expect(aws.keys.has('AKIA0001')).toBe(true);
      const everything = [debugSpy, infoSpy, warnSpy, errorSpy]
        .flatMap((spy) => spy.mock.calls.flat())
        .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
        .join('\n');
      expect(everything).toContain('AKIA0001');
      expect(result.attributes?.['SecretAccessKey']).toBe('secret-AKIA0002');
      expect(result.noEchoAttributeNames).toEqual(['SecretAccessKey']);
      expect(everything).not.toContain('secret-AKIA0002');
      expect(everything).not.toContain('secret-AKIA0001');
      expect(everything).not.toContain('secret-');
    });

    it('a replay after a THROTTLE deletes nothing and makes no extra call', async () => {
      mockSend.mockImplementation(
        (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (command.constructor.name === 'CreateAccessKeyCommand') {
            aws.keys.set('AKIA-OTHER-PROCESS', new Date());
          }
          return aws.send(command as never);
        }
      );
      aws.throttleNextCreate = true;

      const result = await create();

      expect(result.physicalId).toBe('AKIA0001');
      expect(calls()).toEqual(['ListAccessKeysCommand', 'CreateAccessKeyCommand']);
      expect([...aws.keys.keys()].sort()).toEqual(['AKIA-OTHER-PROCESS', 'AKIA0001']);
      expect(warnings()).toBe('');
    });

    it('never deletes a key the user already held, nor one dated before the attempt', async () => {
      aws.keys.set('AKIA-PRE-EXISTING', new Date(Date.now() - 86_400_000));
      const planted = 'AKIA-OUT-OF-BAND';
      mockSend.mockImplementation(
        (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (command.constructor.name === 'ListAccessKeysCommand' && aws.keys.size > 1) {
            aws.keys.set(planted, new Date(Date.now() - 3_600_000));
          }
          return aws.send(command as never);
        }
      );
      aws.replayNextCreate = true;

      const result = await create();

      expect([...aws.keys.keys()].sort()).toEqual(
        ['AKIA-PRE-EXISTING', 'AKIA0001', planted, result.physicalId].sort()
      );
      expect(warnings()).toContain('cannot attribute it to this attempt');
      expect(warnings()).toContain(
        `aws iam delete-access-key --user-name ci-user --access-key-id ${planted}`
      );
    });

    it('a single-attempt create reads the key list once (the baseline) and deletes nothing', async () => {
      const result = await create();

      expect(calls()).toEqual(['ListAccessKeysCommand', 'CreateAccessKeyCommand']);
      expect([...aws.keys.keys()]).toEqual([result.physicalId]);
    });

    it('a failed delete warns with the command and still returns the recorded key', async () => {
      aws.replayNextCreate = true;
      aws.failDelete = true;

      const result = await create();

      expect(result.physicalId).toBe('AKIA0002');
      expect(aws.keys.has('AKIA0001')).toBe(true);
      expect(warnings()).toContain(
        'aws iam delete-access-key --user-name ci-user --access-key-id AKIA0001'
      );
    });

    it('a failed ListAccessKeys after the replay warns and still returns the recorded key', async () => {
      mockSend.mockImplementation(
        (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (command.constructor.name === 'ListAccessKeysCommand' && aws.keys.size > 0) {
            return Promise.reject(new Error('AccessDenied: iam:ListAccessKeys'));
          }
          return aws.send(command as never);
        }
      );
      aws.replayNextCreate = true;

      const result = await create();

      expect(result.physicalId).toBe('AKIA0002');
      expect(calls()).not.toContain('DeleteAccessKeyCommand');
      expect(warnings()).toContain('Could not list existing access keys for user ci-user');
    });
  });
});
