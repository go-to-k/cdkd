import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const SECRET_ID = 'cdkd-import-mask-probe';
const PASSWORD = 'Zk7pQw2mVx';
const SHORT_SECRET_ID = 'cdkd-import-mask-short';
const SHORT_PASSWORD = 'ab3';
/** Own secret and plaintext, so another case's needle cannot satisfy the AccessDenied case. */
const DENIED_SECRET_ID = 'cdkd-import-mask-denied';
const DENIED_PASSWORD = 'Qr4tYu8iOp';
const DENIED_PARAMETER = `/app/${DENIED_PASSWORD}`;

const sent = vi.hoisted(() => ({ secretIds: [] as string[], parameterNames: [] as string[] }));
const NEIGHBOUR_LITERAL = `queue-${PASSWORD}`;

const warnSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: debugSpy,
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(command: {
      input?: { SecretId?: string };
      constructor: { name: string };
    }): Promise<unknown> {
      if (command.constructor.name !== 'GetSecretValueCommand') {
        throw new Error(`unexpected Secrets Manager command ${command.constructor.name}`);
      }
      sent.secretIds.push(String(command.input?.SecretId));
      if (command.input?.SecretId === SHORT_SECRET_ID) {
        return { SecretString: JSON.stringify({ password: SHORT_PASSWORD }) };
      }
      if (command.input?.SecretId === DENIED_SECRET_ID) {
        return { SecretString: JSON.stringify({ password: DENIED_PASSWORD }) };
      }
      if (command.input?.SecretId !== SECRET_ID) {
        const notFound = new Error("Secrets Manager can't find the specified secret.");
        notFound.name = 'ResourceNotFoundException';
        throw notFound;
      }
      return { SecretString: JSON.stringify({ username: 'cdkd-user', password: PASSWORD }) };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});

vi.mock('@aws-sdk/client-ssm', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSSMClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(command: {
      input?: { Name?: string };
      constructor: { name: string };
    }): Promise<unknown> {
      if (command.constructor.name !== 'GetParameterCommand') {
        throw new Error(`unexpected SSM command ${command.constructor.name}`);
      }
      const name = String(command.input?.Name);
      sent.parameterNames.push(name);
      // Throw a string, not an Error: the resolver does not mask non-Errors, so only import.ts's
      // own mask covers it.
      if (name === DENIED_PARAMETER) {
        throw (
          `AccessDeniedException: User: arn:aws:iam::123456789012:user/cdkd is not authorized ` +
          `to perform: ssm:GetParameter on resource: ${name} because no identity-based policy ` +
          `allows the ssm:GetParameter action`
        );
      }
      return { Parameter: {} };
    }
    destroy(): void {}
  }
  return { ...actual, SSMClient: FakeSSMClient };
});

const { resolveImportedProperties } = await import('../../../src/cli/commands/import.js');
const { getLogger } = await import('../../../src/utils/logger.js');

const ref = (jsonKey: string): string =>
  `{{resolve:secretsmanager:${SECRET_ID}:SecretString:${jsonKey}}}`;

const ECHOING_PROPERTY = {
  'Fn::Sub': [
    `{{resolve:secretsmanager:${SECRET_ID}:SecretString:\${Pw}}}`,
    { Pw: ref('password') },
  ],
};

const ID_ASSEMBLED_PROPERTY = {
  'Fn::Sub': [`{{resolve:secretsmanager:\${Pw}:SecretString:password}}`, { Pw: ref('password') }],
};

const NAME_ASSEMBLED_DENIED_PROPERTY = {
  'Fn::Sub': [
    '{{resolve:ssm:/app/${Pw}}}',
    { Pw: `{{resolve:secretsmanager:${DENIED_SECRET_ID}:SecretString:password}}` },
  ],
};

/**
 * Must be `ssm`: a `secretsmanager` name assembled from a secret is refused before lookup and
 * never reaches this throw.
 */
const SHORT_WHOLE_SEGMENT_PROPERTY = {
  'Fn::Sub': [
    '{{resolve:ssm:${Pw}}}',
    { Pw: `{{resolve:secretsmanager:${SHORT_SECRET_ID}:SecretString:password}}` },
  ],
};

const SHORT_SUPERSTRING_PROPERTY = {
  'Fn::Sub': [
    '{{resolve:ssm:key-${Pw}}}',
    { Pw: `{{resolve:secretsmanager:${SHORT_SECRET_ID}:SecretString:password}}` },
  ],
};

function makeState(
  properties: Record<string, unknown>,
  otherProperties?: Record<string, unknown>
): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'import-mask-stack',
    region: 'us-east-1',
    resources: {
      Res: {
        physicalId: 'res-phys',
        resourceType: 'AWS::SQS::Queue',
        properties,
      },
      ...(otherProperties && {
        Other: {
          physicalId: 'other-phys',
          resourceType: 'AWS::SQS::Queue',
          properties: otherProperties,
        },
      }),
    },
    outputs: {},
    lastModified: 0,
  } satisfies StackState;
}

const TEMPLATE: CloudFormationTemplate = {
  Resources: {
    Res: { Type: 'AWS::SQS::Queue', Properties: {} },
    Other: { Type: 'AWS::SQS::Queue', Properties: {} },
  },
};

function warnedText(): string {
  return warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
}

function debugText(): string {
  return debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
}

const REFUSAL =
  /Refusing to resolve \{\{resolve:secretsmanager:[^}]*\}\}: the reference was assembled from a secret value/;

async function runWalk(
  properties: Record<string, unknown>,
  otherProperties?: Record<string, unknown>
): Promise<StackState> {
  const state = makeState(properties, otherProperties);
  await resolveImportedProperties(
    state,
    TEMPLATE,
    'us-east-1',
    // No fixture does a cross-stack read; one added here would warn, not throw, so it must assert
    // the resolved value.
    undefined as never,
    getLogger()
  );
  return state;
}

describe('cdkd import masks the resolver error text it logs (issue #2803)', () => {
  beforeEach(() => {
    warnSpy.mockClear();
    debugSpy.mockClear();
    sent.secretIds.length = 0;
    sent.parameterNames.length = 0;
  });

  it('the resolver reaches this throw AND masks it at the source — the premise, restated by issues #2827 and #4266', async () => {
    const { IntrinsicFunctionResolver } = await import(
      '../../../src/deployment/intrinsic-function-resolver.js'
    );
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const thrown = await resolver
      .resolve(ECHOING_PROPERTY, {
        template: TEMPLATE,
        resources: {},
        recordedSecretValues: new Map<string, string>(),
      } as never)
      .then(
        () => undefined,
        (reason: unknown) => reason
      );

    expect(thrown, 'the assembled reference must be refused, or there is no message').toBeInstanceOf(
      Error
    );
    expect(
      (thrown as Error).message,
      'the shape reaches the issue #4266 refusal — otherwise every case below is vacuous'
    ).toMatch(REFUSAL);
    expect(
      (thrown as Error).message,
      'the token is named, with only the needle masked inside it'
    ).toContain(`{{resolve:secretsmanager:${SECRET_ID}:SecretString:***}}`);
    expect(
      (thrown as Error).message,
      'and it is masked at the throw, so the plaintext never leaves the resolver'
    ).not.toContain(PASSWORD);
    expect(
      sent.secretIds,
      'ONE lookup, for the variable: the assembled reference was refused before its own'
    ).toEqual([SECRET_ID]);
  });

  it('the warn carries the mask, not the plaintext, and masks only the NEEDLE', async () => {
    await runWalk({ Password: ECHOING_PROPERTY });

    const text = warnedText();
    expect(text, 'the failure is still reported').toContain('Failed to resolve intrinsics');
    expect(text, 'the plaintext must not reach the terminal').not.toContain(PASSWORD);
    expect(text, 'and it is masked rather than dropped').toContain('***');
    // The expected literal must sit inside the masked message, or masking the whole message would
    // still pass.
    expect(text, 'the surrounding diagnosis inside the masked segment survives').toContain(
      `{{resolve:secretsmanager:${SECRET_ID}:SecretString:***}}: the reference was assembled from a secret value`
    );
    expect(debugText(), 'the plaintext must not reach the debug log').not.toContain(PASSWORD);
    expect(sent.secretIds, 'the assembled reference was never looked up').toEqual([SECRET_ID]);
    expect(text, 'the resource id is still named').toContain('Res');
    expect(text, 'the resource type is still named').toContain('AWS::SQS::Queue');
    expect(text, 'the remedy sentence survives').toContain(
      "remove this resource from state with cdkd orphan '<StackPath/Path/To/Resource>'"
    );
  });

  it('the resource keeps its raw intrinsic, so masking did not change the walk', async () => {
    const state = await runWalk({ Password: ECHOING_PROPERTY });

    expect(
      state.resources['Res']?.properties['Password'],
      'a failed resolution leaves the original shape in state'
    ).toEqual(ECHOING_PROPERTY);
  });

  it('a failure with NO secret recorded is reported verbatim', async () => {
    await runWalk({ QueueName: { Ref: 'NoSuchResource' } });

    const text = warnedText();
    expect(text, 'the failure is reported').toContain('Failed to resolve intrinsics');
    expect(text, 'the resolver names the missing resource').toContain('NoSuchResource');
    expect(text, 'with nothing recorded there is nothing to mask').not.toContain('***');
  });

  it('the SECRET-ID position is refused before its lookup, so the plaintext is neither printed nor SENT', async () => {
    await runWalk({ Password: ID_ASSEMBLED_PROPERTY });

    const text = warnedText();
    expect(text, 'the failure is reported').toContain('Failed to resolve intrinsics');
    expect(text, 'as the issue #4266 refusal').toMatch(REFUSAL);
    expect(text, 'the plaintext must not reach the terminal').not.toContain(PASSWORD);
    expect(text, 'masked, not dropped').toContain('{{resolve:secretsmanager:***:SecretString:password}}');
    expect(sent.secretIds, 'the plaintext was never sent as a SecretId').toEqual([SECRET_ID]);
  });

  it('per-resource bags do not bleed: one resource failing does not mask another', async () => {
    const state = await runWalk({ Password: ECHOING_PROPERTY }, { QueueName: NEIGHBOUR_LITERAL });

    expect(
      state.resources['Other']?.properties['QueueName'],
      "resource B's literal is not rewritten by resource A's needle"
    ).toBe(NEIGHBOUR_LITERAL);
  });

  it('CLOSED by issue #2827: a sub-floor plaintext that IS the whole segment is masked', async () => {
    await runWalk({ Password: SHORT_WHOLE_SEGMENT_PROPERTY });

    const text = warnedText();
    expect(text, 'the failure is reported').toContain('Failed to resolve intrinsics');
    expect(text, 'the sub-floor plaintext no longer prints').not.toContain(SHORT_PASSWORD);
    expect(text, 'masked at the after-lookup throw, not dropped').toContain(
      "SSM parameter '***' not found or has no value"
    );
    expect(sent.parameterNames, 'the premise: the plain ssm lookup ran').toEqual([SHORT_PASSWORD]);
  });

  it('CLOSED by issue #3150: a sub-floor plaintext INSIDE a longer segment is masked', async () => {
    await runWalk({ Password: SHORT_SUPERSTRING_PROPERTY });

    const text = warnedText();
    expect(text, 'the failure is reported').toContain('Failed to resolve intrinsics');
    expect(text, 'the sub-floor plaintext no longer prints').not.toContain(SHORT_PASSWORD);
    expect(text, 'masked at its position, not dropped').toContain(
      "SSM parameter 'key-***' not found or has no value"
    );
    expect(sent.parameterNames, 'the premise: the plain ssm lookup ran').toEqual([
      `key-${SHORT_PASSWORD}`,
    ]);
  });

  it("import.ts's OWN mask still discriminates: an AWS error the resolver never built is masked here", async () => {
    await runWalk({ Password: NAME_ASSEMBLED_DENIED_PROPERTY });

    const text = warnedText();
    expect(text, 'the failure is reported').toContain('Failed to resolve intrinsics');
    expect(text, 'the AWS wording survives, so the mask is not a blanket').toContain(
      'is not authorized to perform: ssm:GetParameter on resource: /app/***'
    );
    expect(text, 'the plaintext must not reach the terminal').not.toContain(DENIED_PASSWORD);
    expect(sent.parameterNames, 'the premise: the lookup ran and was refused').toEqual([
      DENIED_PARAMETER,
    ]);
  });
});
