import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const logLines: string[] = [];
vi.mock('../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void => void logLines.push(`${level} ${args.map(String).join(' ')}`);
  const fake = {
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    setLevel: (): void => {},
    child: (): unknown => fake,
  };
  return { getLogger: () => fake };
});

const sendMock = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: vi.fn(() => ({ send: sendMock })),
  GetSecretValueCommand: vi.fn((input: unknown) => ({ __type: 'GetSecretValue', input })),
}));
vi.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: vi.fn(() => ({ send: sendMock })),
  GetParameterCommand: vi.fn((input: unknown) => ({ __type: 'GetParameter', input })),
}));

const { IntrinsicFunctionResolver } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);
const { resolveDynamicReferences } = await import(
  '../../../src/deployment/intrinsic-resolver/dynamic-refs.js'
);

const DEAD = '{{resolve:ssm-secure:/deleted/param}}';
const LIVE = '{{resolve:secretsmanager:prod/db:SecretString:password}}';
/** Below `MIN_NEEDLE_LENGTH` on purpose: only the log twin's position mask can keep it out of logs. */
const SUB_FLOOR_PLAINTEXT = 'pw1';

describe('recovery keeps secrets out of logs and keeps the twin pairing (go-to-k/cdkd#3181)', () => {
  beforeEach(() => {
    logLines.length = 0;
    sendMock.mockReset();
    sendMock.mockImplementation((cmd: { __type: string }) =>
      cmd.__type === 'GetParameter'
        ? Promise.reject(
            Object.assign(new Error('Parameter /deleted/param not found.'), {
              name: 'ParameterNotFound',
            })
          )
        : Promise.resolve({ SecretString: JSON.stringify({ password: SUB_FLOOR_PLAINTEXT }) })
    );
  });

  it('writes no resolved plaintext into a log line after a recovered sibling', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const recordedSecretValues = new Map<string, string>();
    const abandonedResolutions: unknown[] = [];

    const out = await resolveDynamicReferences(resolver, `${DEAD}/${LIVE}`, {
      recordedSecretValues,
      abandonedResolutions,
    } as never);

    expect(abandonedResolutions, 'the first token was not recorded').toHaveLength(1);
    expect(
      out,
      'the second token was not substituted, so no log line could have carried its plaintext ' +
        'and the assertion below would pass for the wrong reason.'
    ).toContain(SUB_FLOOR_PLAINTEXT);
    expect(logLines.length, 'the resolver emitted no log lines at all').toBeGreaterThan(0);

    const leaked = logLines.filter((line) => line.includes(SUB_FLOOR_PLAINTEXT));
    expect(
      leaked,
      `${leaked.length} resolver log line(s) carry the plaintext of the reference resolved AFTER ` +
        `a recovered one: ${JSON.stringify(leaked)}. It is below MIN_NEEDLE_LENGTH, so the needle ` +
        `mask cannot see it — only the log twin's position mask can, and a recovery that shifted ` +
        `the token/twin pairing by one would mask the wrong span (go-to-k/cdkd#3100).`
    ).toEqual([]);
  });

  it("pairs the skipped token with its OWN twin, not a neighbour's", async () => {
    // Three tokens with the middle one failing: a twin index shift by one is invisible at the
    // edges of two.
    const FIRST = '{{resolve:secretsmanager:prod/first:SecretString:password}}';
    sendMock.mockImplementation((cmd: { __type: string; input: Record<string, unknown> }) =>
      cmd.__type === 'GetParameter'
        ? Promise.reject(
            Object.assign(new Error('Parameter /deleted/param not found.'), {
              name: 'ParameterNotFound',
            })
          )
        : Promise.resolve({
            SecretString: JSON.stringify({
              password: String(cmd.input['SecretId']).includes('first')
                ? 'ab2'
                : SUB_FLOOR_PLAINTEXT,
            }),
          })
    );
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const abandonedResolutions: Array<{ subject: string }> = [];

    const out = await resolveDynamicReferences(resolver, `${FIRST}/${DEAD}/${LIVE}`, {
      recordedSecretValues: new Map<string, string>(),
      abandonedResolutions,
    } as never);

    expect(out).toContain(SUB_FLOOR_PLAINTEXT);
    expect(out).toContain('ab2');
    expect(abandonedResolutions).toHaveLength(1);

    const subject = abandonedResolutions[0]!.subject;
    expect(
      subject,
      `the recorded entry describes a token other than the one that failed: got ` +
        `'${subject}'. It is derived from the token's PAIRED twin, so this is what a shifted ` +
        `token/twin index correspondence looks like from outside (go-to-k/cdkd#3100).`
    ).toContain('/deleted/param');
    expect(
      subject,
      "the recorded entry was built from a NEIGHBOUR token's twin - the pairing is off by one."
    ).not.toContain('prod/db');
  });

  it('masks a secret resolved after a failed sibling KEY, not only after a failed token', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const abandonedResolutions: Array<{ unit: string; subject: string }> = [];

    const out = (await resolver.resolve(
      { Environment: { Variables: { A: { Ref: 'NoSuchThing' }, B: LIVE } } },
      { recordedSecretValues: new Map<string, string>(), abandonedResolutions } as never
    )) as { Environment: { Variables: Record<string, unknown> } };

    expect(abandonedResolutions.map((e) => [e.unit, e.subject])).toEqual([['key', 'A']]);
    expect(String(out.Environment.Variables['B'])).toContain(SUB_FLOOR_PLAINTEXT);

    const leaked = logLines.filter((line) => line.includes(SUB_FLOOR_PLAINTEXT));
    expect(
      leaked,
      `${leaked.length} resolver log line(s) carry the plaintext of the reference resolved after ` +
        `a failed sibling KEY: ${JSON.stringify(leaked)}.`
    ).toEqual([]);
  });
});
