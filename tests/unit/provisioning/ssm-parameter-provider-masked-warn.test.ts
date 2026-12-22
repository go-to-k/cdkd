import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, warnSpy, debugSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  warnSpy: vi.fn(),
  debugSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ssm: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    sts: { send: () => Promise.resolve({ Account: '111122223333' }) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: debugSpy,
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: debugSpy,
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { SSMParameterProvider } from '../../../src/provisioning/providers/ssm-parameter-provider.js';
import { createSecretMasker, SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';
import {
  hasRedactedCause,
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';

const RESOURCE_TYPE = 'AWS::SSM::Parameter';
const SECRET_NAME = '/app/secret-parameter-name';

function bagOf(...values: string[]): RecordedSecretValues {
  return new Map(values.map((v) => [v, `{{resolve:secretsmanager:${v}}}`]));
}

const maskSecrets = createSecretMasker(bagOf(SECRET_NAME));

function allLines(): string {
  return [...warnSpy.mock.calls, ...debugSpy.mock.calls].map((c) => String(c[0])).join('\n');
}

describe('SSMParameterProvider masked log sinks (issue #2176)', () => {
  let provider: SSMParameterProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new SSMParameterProvider();
  });

  it('masks the Name across EVERY create() line, not just the one under test', async () => {
    mockSend.mockResolvedValue({});

    await provider.create(
      'MyParam',
      RESOURCE_TYPE,
      { Name: SECRET_NAME, Type: 'String', Value: 'v' },
      { maskSecrets }
    );

    expect(allLines()).not.toContain(SECRET_NAME);
    expect(allLines()).toContain(SECRET_MASK);
  });

  it('masks the Name across EVERY update() line — the sites that had drifted', async () => {
    mockSend.mockResolvedValue({ Parameter: { Version: 2 } });

    await provider.update(
      'MyParam',
      SECRET_NAME,
      RESOURCE_TYPE,
      { Name: SECRET_NAME, Type: 'String', Value: 'v2', Tags: [{ Key: 'k', Value: 'v' }] },
      { Name: SECRET_NAME, Type: 'String', Value: 'v1' },
      { maskSecrets }
    );

    expect(allLines()).not.toContain(SECRET_NAME);
    expect(allLines()).toContain(SECRET_MASK);
  });

  it('leaves a NON-secret Name alone — negative control', async () => {
    mockSend.mockResolvedValue({});

    await provider.create(
      'MyParam',
      RESOURCE_TYPE,
      { Name: '/app/ordinary-name', Type: 'String', Value: 'v' },
      { maskSecrets }
    );

    expect(allLines()).toContain('/app/ordinary-name');
  });

  it('behaves exactly as before when no context is supplied — the back-compatible default', async () => {
    mockSend.mockResolvedValue({});

    await provider.create('MyParam', RESOURCE_TYPE, {
      Name: SECRET_NAME,
      Type: 'String',
      Value: 'v',
    });

    expect(allLines()).toContain(SECRET_NAME);
  });
});

describe('a masked failure still classifies as retryable (issue #4244)', () => {
  const TRANSIENT = 'Key arn:aws:kms:us-east-1:111122223333:key/abcd does not exist';
  /** 'exist' is recorded as a secret so that masking cuts the retry wording `does not exist`. */
  const retryMasker = createSecretMasker(bagOf('exist'));
  const retryable = (error: Error): boolean =>
    isRetryableTransientError(error, retryClassificationText(error));
  const failing = (message: string): Error =>
    Object.assign(new Error(message), {
      name: 'InvalidKeyId',
      $fault: 'client',
      $metadata: { httpStatusCode: 400 },
    });

  const SITES = [
    {
      site: 'create()',
      run: (masker: (t: string) => string) =>
        new SSMParameterProvider().create(
          'MyParam',
          RESOURCE_TYPE,
          { Name: '/app/plain', Type: 'String', Value: 'v' },
          { maskSecrets: masker }
        ),
    },
    {
      site: 'update()',
      run: (masker: (t: string) => string) =>
        new SSMParameterProvider().update(
          'MyParam',
          '/app/plain',
          RESOURCE_TYPE,
          { Name: '/app/plain', Type: 'String', Value: 'v2' },
          { Name: '/app/plain', Type: 'String', Value: 'v1' },
          { maskSecrets: masker }
        ),
    },
  ] as const;

  async function failureOf(run: () => Promise<unknown>): Promise<Error> {
    return run().then(
      () => {
        throw new Error('expected the operation to reject');
      },
      (e: unknown) => e as Error
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(SITES)('$site: the stamp keeps it retryable', async ({ run }) => {
    mockSend.mockRejectedValue(failing(TRANSIENT));
    const failure = await failureOf(() => run(retryMasker));
    expect(failure.message).not.toContain('does not exist');
    expect(isRetryableTransientError(failure, failure.message)).toBe(false);
    expect(hasRedactedCause(failure)).toBe(true);
    expect(retryable(failure)).toBe(true);
  });

  it.each(SITES)('$site: a failure the mask left unchanged is not stamped', async ({ run }) => {
    // Must be a non-AWS-authored error: AWS-authored ones are always stamped.
    mockSend.mockRejectedValue(new Error('Bad request parameter'));
    const failure = await failureOf(() => run(retryMasker));
    expect(failure.message).toContain('Bad request parameter');
    expect(hasRedactedCause(failure)).toBe(false);
    expect(retryable(failure)).toBe(false);
  });
});
