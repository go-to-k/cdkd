import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { AbandonedResolution } from '../../../src/deployment/intrinsic-function-resolver.js';

const sendMock = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: vi.fn(() => ({ send: sendMock })),
  GetSecretValueCommand: vi.fn((input: unknown) => ({
    __type: 'GetSecretValue',
    input,
  })),
}));
vi.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: vi.fn(() => ({ send: sendMock })),
  GetParameterCommand: vi.fn((input: unknown) => ({
    __type: 'GetParameter',
    input,
  })),
}));

const { IntrinsicFunctionResolver } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);
const { resolveDynamicReferences } = await import(
  '../../../src/deployment/intrinsic-resolver/dynamic-refs.js'
);

const DELETED = '{{resolve:ssm-secure:/deleted/param}}';
const LIVE = '{{resolve:secretsmanager:prod/db:SecretString:password}}';
const LIVE_PLAINTEXT = 'a-real-password-value';

function wireAws(): void {
  sendMock.mockImplementation((cmd: { __type: string; input: Record<string, unknown> }) => {
    if (cmd.__type === 'GetParameter') {
      return Promise.reject(
        Object.assign(new Error('Parameter /deleted/param not found.'), {
          name: 'ParameterNotFound',
        })
      );
    }
    return Promise.resolve({ SecretString: JSON.stringify({ password: LIVE_PLAINTEXT }) });
  });
}

describe('per-token recovery in resolveDynamicReferences (go-to-k/cdkd#3181)', () => {
  beforeEach(() => {
    sendMock.mockReset();
    wireAws();
  });

  it('fetches a token AFTER one that failed, and records the failure', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const recordedSecretValues = new Map<string, string>();
    const abandonedResolutions: AbandonedResolution[] = [];

    const out = await resolveDynamicReferences(resolver, `${DELETED}/${LIVE}`, {
      recordedSecretValues,
      abandonedResolutions,
    } as never);

    expect(
      [...recordedSecretValues.keys()],
      'the live secret after the failing token recorded no needle, so a stored plaintext for it ' +
        'would survive every redaction pass and every re-run (go-to-k/cdkd#3181).'
    ).toContain(LIVE_PLAINTEXT);

    expect(out).toContain(DELETED);
    expect(abandonedResolutions).toHaveLength(1);
    expect(abandonedResolutions[0]!.error).toBeInstanceOf(Error);
    expect(abandonedResolutions[0]!.unit).toBe('token');
  });

  it('records the entry as the log twin PRINTS it, not as the raw token spells it', async () => {
    // Keep plain `ssm`: a secret-assembled `ssm-secure`/`secretsmanager` token is refused before
    // lookup and never recorded.
    const PW = 'pw1';
    const PW_REF = '{{resolve:secretsmanager:app/pw:SecretString:pw}}';
    sendMock.mockImplementation((cmd: { __type: string; input: Record<string, unknown> }) => {
      if (cmd.__type === 'GetParameter') {
        return Promise.reject(
          Object.assign(new Error(`Parameter /deleted/${PW} not found.`), {
            name: 'ParameterNotFound',
          })
        );
      }
      return Promise.resolve({ SecretString: JSON.stringify({ pw: PW }) });
    });
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const abandonedResolutions: AbandonedResolution[] = [];

    await resolver.resolve(
      { 'Fn::Sub': ['{{resolve:ssm:/deleted/${Pw}}}', { Pw: PW_REF }] },
      { recordedSecretValues: new Map<string, string>(), abandonedResolutions } as never
    );

    expect(
      sendMock.mock.calls.map(([cmd]) => (cmd as { __type: string }).__type),
      'the premise: the variable resolved, then the assembled token was looked up and failed'
    ).toEqual(['GetSecretValue', 'GetParameter']);
    expect(abandonedResolutions).toHaveLength(1);
    expect(
      abandonedResolutions[0]!.subject,
      "the entry's 'subject' carries the assembled secret in the clear — an assembled " +
        'reference is exactly the shape that puts a plaintext in the RAW token ' +
        '(go-to-k/cdkd#2827), which is why the field takes the twin-derived text.'
    ).not.toContain(PW);
    expect(
      abandonedResolutions[0]!.message,
      "the entry's 'message' carries the assembled secret in the clear. An SDK rejection " +
        'arrives RAW and echoes the name it was handed, and below MIN_NEEDLE_LENGTH the ' +
        'needle mask cannot see it — so this field needs the twin-derived redaction too.'
    ).not.toContain(PW);
  });

  it('still ABORTS on the before-lookup refusal of a token assembled from a secret (issue #4266)', async () => {
    const PW = 'pw1';
    sendMock.mockImplementation((cmd: { __type: string }) =>
      cmd.__type === 'GetParameter'
        ? Promise.reject(new Error('the assembled name must never be sent'))
        : Promise.resolve({ SecretString: JSON.stringify({ pw: PW }) })
    );
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const abandonedResolutions: AbandonedResolution[] = [];

    const error = await resolver
      .resolve(
        {
          'Fn::Sub': [
            '{{resolve:ssm-secure:/deleted/${Pw}}}',
            { Pw: '{{resolve:secretsmanager:app/pw:SecretString:pw}}' },
          ],
        },
        { recordedSecretValues: new Map<string, string>(), abandonedResolutions } as never
      )
      .then(
        () => undefined,
        (e: unknown) => e
      );

    expect((error as Error).message).toMatch(
      /^Refusing to resolve \{\{resolve:ssm-secure:\/deleted\/\*\*\*\}\}: the reference was assembled from a secret value/
    );
    expect(
      sendMock.mock.calls.map(([cmd]) => (cmd as { __type: string }).__type),
      'the assembled token was looked up: the refusal must come BEFORE its lookup'
    ).toEqual(['GetSecretValue']);
    expect(
      abandonedResolutions,
      'the refusal was RECORDED instead of re-raised, so the walk continued past it'
    ).toHaveLength(0);
  });

  it('still ABORTS on a refusal that arrives through a KEY, not only through a token', async () => {
    sendMock.mockImplementation(() =>
      Promise.resolve({ Parameter: { Type: 'String', Value: 'public-config' } })
    );
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const abandonedResolutions: AbandonedResolution[] = [];

    await expect(
      resolver.resolve(
        { Environment: { Variables: { A: '{{resolve:ssm-secure:/public/p}}', B: LIVE } } },
        { recordedSecretValues: new Map<string, string>(), abandonedResolutions } as never
      )
    ).rejects.toThrow(/ssm-secure spelling is defined for SecureString/);

    expect(
      abandonedResolutions,
      'a deliberate refusal reached through a KEY was RECORDED instead of re-raised, so the ' +
        'walk continued past a decision the resolver took on purpose.'
    ).toHaveLength(0);
  });

  it('redacts a LONGER reference field before a shorter one that prefixes it', async () => {
    // `SHORT` must prefix `LONG` and come earlier in the token, or the redaction ordering is not
    // exercised.
    const SHORT = 'abcd';
    const LONG = 'abcdSECRETTAIL';
    sendMock.mockImplementation((cmd: { __type: string; input: Record<string, unknown> }) => {
      if (cmd.__type === 'GetParameter') {
        return Promise.reject(
          Object.assign(new Error('Parameter not found.'), { name: 'ParameterNotFound' })
        );
      }
      const id = String(cmd.input['SecretId'] ?? '');
      if (id === 'app/short') return Promise.resolve({ SecretString: SHORT });
      if (id === 'app/long') return Promise.resolve({ SecretString: LONG });
      return Promise.reject(
        Object.assign(
          new Error(`Secrets Manager can't find the secret value for staging label: ${LONG}`),
          { name: 'ResourceNotFoundException' }
        )
      );
    });
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const abandonedResolutions: AbandonedResolution[] = [];
    const context = {
      recordedSecretValues: new Map<string, string>(),
      abandonedResolutions,
    } as never;

    // Records both needles in the bag before the failing case.
    await resolveDynamicReferences(resolver,
      '{{resolve:secretsmanager:app/short:SecretString}}/{{resolve:secretsmanager:app/long:SecretString}}',
      context
    );
    await resolveDynamicReferences(resolver,
      `{{resolve:secretsmanager:${SHORT}:SecretString:pw:${LONG}}}`,
      context
    );

    expect(
      sendMock.mock.calls.map(([cmd]) => (cmd as { input: Record<string, unknown> }).input),
      'the premise: the persisted token was LOOKED UP, with both fields in its request'
    ).toMatchObject([
      { SecretId: 'app/short' },
      { SecretId: 'app/long' },
      { SecretId: SHORT, VersionStage: LONG },
    ]);
    expect(
      abandonedResolutions,
      'the assembled reference did not fail, so nothing was recorded and the assertion below ' +
        'would pass for the wrong reason.'
    ).toHaveLength(1);
    const message = abandonedResolutions[0]!.message;
    expect(
      message,
      `a recorded secret survived in the message: ${JSON.stringify(message)}. Under source ` +
        `order the shorter field '${SHORT}' is substituted first, rewriting the head of ` +
        `'${LONG}' so its own replacement matches nothing and its tail is left in the clear.`
    ).not.toContain('SECRETTAIL');
    expect(message).not.toContain(LONG);
  });

  it('keeps the pre-#3181 abort when the caller passes NO bag', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolveDynamicReferences(resolver, `${DELETED}/${LIVE}`, {
        recordedSecretValues: new Map<string, string>(),
      } as never)
    ).rejects.toThrow(/'\/deleted\/param' is missing/);
  });

  it('still ABORTS on an IntrinsicResolutionRefusalError, not just the nameless spellings', async () => {
    sendMock.mockImplementation(() =>
      Promise.resolve({ Parameter: { Type: 'String', Value: 'public-config' } })
    );
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const abandonedResolutions: AbandonedResolution[] = [];

    await expect(
      resolveDynamicReferences(resolver, `{{resolve:ssm-secure:/public/p}}/${LIVE}`, {
        recordedSecretValues: new Map<string, string>(),
        abandonedResolutions,
      } as never)
    ).rejects.toThrow(/ssm-secure spelling is defined for SecureString/);

    expect(
      abandonedResolutions,
      'a deliberate refusal was RECORDED instead of re-raised, so the leaf continued past a ' +
        'decision the resolver took on purpose.'
    ).toHaveLength(0);
  });

  it('still ABORTS on a nameless reference, which is a refusal not a failed fetch', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const abandonedResolutions: AbandonedResolution[] = [];

    await expect(
      resolveDynamicReferences(resolver, `{{resolve:secretsmanager:}}/${LIVE}`, {
        recordedSecretValues: new Map<string, string>(),
        abandonedResolutions,
      } as never)
    ).rejects.toThrow(/SECRET_ID is required/);

    expect(
      abandonedResolutions,
      'the nameless refusal was RECORDED instead of re-raised, so a consumer that relies on it ' +
        'aborting would report success over a broken template.'
    ).toHaveLength(0);
  });

  it('does NOT read a nameless-refusal marker out of a FETCH failure that merely quotes it', async () => {
    sendMock.mockImplementation((cmd: { __type: string }) =>
      cmd.__type === 'GetParameter'
        ? Promise.reject(
            Object.assign(
              new Error("Parameter /app/SECRET_ID is required but was not found."),
              { name: 'ParameterNotFound' }
            )
          )
        : Promise.resolve({ SecretString: JSON.stringify({ password: LIVE_PLAINTEXT }) })
    );
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const recordedSecretValues = new Map<string, string>();
    const abandonedResolutions: AbandonedResolution[] = [];

    await resolveDynamicReferences(resolver,
      `{{resolve:ssm-secure:/app/SECRET_ID is required}}/${LIVE}`,
      { recordedSecretValues, abandonedResolutions } as never
    );

    expect(
      [...recordedSecretValues.keys()],
      'an AWS FETCH failure quoting the marker was treated as a deliberate refusal, so the ' +
        'walk aborted and the live reference after it recorded no needle.'
    ).toContain(LIVE_PLAINTEXT);
    expect(abandonedResolutions).toHaveLength(1);
  });

  it('recovers per KEY, so a failing sibling key no longer abandons a live reference', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const recordedSecretValues = new Map<string, string>();
    const abandonedResolutions: AbandonedResolution[] = [];

    await resolver.resolve(
      { Environment: { Variables: { A: { Ref: 'NoSuchThing' }, B: LIVE } } },
      { recordedSecretValues, abandonedResolutions } as never
    );

    expect(
      [...recordedSecretValues.keys()],
      "the live reference in sibling key 'B' recorded no needle because key 'A' aborted the " +
        'walk, so a stored plaintext for it would survive every redaction pass ' +
        '(go-to-k/cdkd#3218).'
    ).toContain(LIVE_PLAINTEXT);

    expect(abandonedResolutions).toHaveLength(1);
    expect(abandonedResolutions[0]!.unit).toBe('key');
    expect(abandonedResolutions[0]!.subject).toBe('A');
    expect(abandonedResolutions[0]!.carriedDynamicReference).toBe(false);
    expect(abandonedResolutions[0]!.carriedFetchableReference).toBe(false);
  });

  it('a Fn::Sub list refusal still lets a LATER reference record its needle (issue #3809)', async () => {
    for (const value of [
      { 'Fn::Sub': ['${A}${B}', { A: { 'Fn::Split': [',', 'x,y'] }, B: LIVE }] },
      { 'Fn::Sub': `n=\${AWS::NotificationARNs};${LIVE}` },
    ]) {
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      const recordedSecretValues = new Map<string, string>();
      const abandonedResolutions: AbandonedResolution[] = [];
      const error = await resolver
        .resolve(value, { recordedSecretValues, abandonedResolutions } as never)
        .then(
          () => undefined,
          (e: unknown) => e
        );

      expect((error as Error).message).toMatch(/^Fn::Sub: the variable.* resolves to a list/);
      expect((error as Error).message).not.toContain(LIVE_PLAINTEXT);
      expect(
        [...recordedSecretValues.keys()],
        'the reference after the refused list recorded no needle (issue #3809)'
      ).toContain(LIVE_PLAINTEXT);
    }
  });

  it('computes the gate booleans from the unit that actually failed', () => {
    expect.assertions(3);
    return (async (): Promise<void> => {
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      const abandonedResolutions: AbandonedResolution[] = [];
      await resolveDynamicReferences(resolver, `${DELETED}/${LIVE}`, {
        recordedSecretValues: new Map<string, string>(),
        abandonedResolutions,
      } as never);
      expect(abandonedResolutions).toHaveLength(1);
      expect(abandonedResolutions[0]!.carriedDynamicReference).toBe(true);
      expect(abandonedResolutions[0]!.carriedFetchableReference).toBe(true);
    })();
  });

  it("recovers per key in Fn::Sub's variable map too, not only in a property bag", async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const recordedSecretValues = new Map<string, string>();
    const abandonedResolutions: AbandonedResolution[] = [];

    await resolver.resolve(
      { 'Fn::Sub': ['${A}/${B}', { A: { Ref: 'NoSuchThing' }, B: LIVE }] },
      { recordedSecretValues, abandonedResolutions } as never
    );

    expect([...recordedSecretValues.keys()]).toContain(LIVE_PLAINTEXT);
    expect(abandonedResolutions.map((e) => [e.unit, e.subject])).toEqual([['key', 'A']]);
  });

  it('recovers from a token in the MIDDLE, proving the walk RESUMES rather than merely not aborting', async () => {
    const FIRST = '{{resolve:secretsmanager:prod/first:SecretString:password}}';
    const firstPlaintext = 'first-secret-value';
    sendMock.mockImplementation((cmd: { __type: string; input: Record<string, unknown> }) => {
      if (cmd.__type === 'GetParameter') {
        return Promise.reject(
          Object.assign(new Error('Parameter /deleted/param not found.'), {
            name: 'ParameterNotFound',
          })
        );
      }
      return Promise.resolve({
        SecretString: JSON.stringify({
          password: String(cmd.input['SecretId']).includes('first')
            ? firstPlaintext
            : LIVE_PLAINTEXT,
        }),
      });
    });
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const recordedSecretValues = new Map<string, string>();
    const abandonedResolutions: AbandonedResolution[] = [];

    await resolveDynamicReferences(resolver, `${FIRST}/${DELETED}/${LIVE}`, {
      recordedSecretValues,
      abandonedResolutions,
    } as never);

    const keys = [...recordedSecretValues.keys()];
    expect(keys, 'the token BEFORE the failure was not recorded').toContain(firstPlaintext);
    expect(keys, 'the token AFTER the failure was not recorded, so the walk stopped there').toContain(
      LIVE_PLAINTEXT
    );
    expect(abandonedResolutions).toHaveLength(1);
  });

  it('records a needle for a live reference beside a failing one in an ARRAY leaf', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const recordedSecretValues = new Map<string, string>();
    const abandonedResolutions: AbandonedResolution[] = [];

    await resolver.resolve([DELETED, LIVE], {
      recordedSecretValues,
      abandonedResolutions,
    } as never);

    expect([...recordedSecretValues.keys()]).toContain(LIVE_PLAINTEXT);
  });

  it('recovers from a failed fetch on an ARN-FORM token, which names its own region', async () => {
    const ARN =
      '{{resolve:secretsmanager:arn:aws:secretsmanager:eu-west-1:111122223333:secret:gone-AbCdEf:SecretString:password}}';
    sendMock.mockImplementation((cmd: { __type: string; input: Record<string, unknown> }) =>
      String(cmd.input['SecretId'] ?? '').includes('gone')
        ? Promise.reject(
            Object.assign(new Error('Secrets Manager cannot find the specified secret.'), {
              name: 'ResourceNotFoundException',
            })
          )
        : Promise.resolve({ SecretString: JSON.stringify({ password: LIVE_PLAINTEXT }) })
    );
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const recordedSecretValues = new Map<string, string>();
    const abandonedResolutions: AbandonedResolution[] = [];

    await resolveDynamicReferences(resolver, `${ARN}/${LIVE}`, {
      recordedSecretValues,
      abandonedResolutions,
    } as never);

    expect(
      abandonedResolutions,
      "the ARN-form token's failed fetch was not recorded, so the leaf aborted on it."
    ).toHaveLength(1);
    expect([...recordedSecretValues.keys()]).toContain(LIVE_PLAINTEXT);
  });

  it('keeps ABORTING for a region a client cannot safely be built for', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const abandonedResolutions: AbandonedResolution[] = [];

    await expect(
      resolveDynamicReferences(resolver,
        '{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1.evil:111122223333:secret:s}}',
        { recordedSecretValues: new Map<string, string>(), abandonedResolutions } as never
      )
    ).rejects.toThrow(/not a valid AWS region name/);

    expect(
      abandonedResolutions,
      'a hostname-substitution refusal was RECORDED instead of re-raised.'
    ).toHaveLength(0);
  });
});
