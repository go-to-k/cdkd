import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

// Module-level spies: `getLogger()` is called per resolver instance, so a fresh object per call
// hides the warns.
const {
  mockLoggerWarn,
  mockLoggerDebug,
  mockLoggerInfo,
  mockLoggerError,
  mockSecretsManagerSend,
  mockSsmSend,
} = vi.hoisted(() => ({
  mockLoggerWarn: vi.fn(),
  mockLoggerDebug: vi.fn(),
  mockLoggerInfo: vi.fn(),
  mockLoggerError: vi.fn(),
  mockSecretsManagerSend: vi.fn(),
  mockSsmSend: vi.fn(),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: mockLoggerDebug,
    info: mockLoggerInfo,
    warn: mockLoggerWarn,
    error: mockLoggerError,
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ec2: { send: vi.fn().mockResolvedValue({ AvailabilityZones: [] }) },
    secretsManager: { send: mockSecretsManagerSend },
    ssm: { send: mockSsmSend },
  }),
}));

/** Long enough to clear the redaction needle-length floor. */
const PASSWORD = 'pw-2748-never-logged';
const SECRET_ID = 'cdkd-2748-secret';

const PW_REF = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}`;

const SSM_ASSEMBLED_BODY = '{{resolve:ssm:/probe/${Pw}}}';

const SSM_NOT_FOUND = "Dynamic reference: SSM parameter '/probe/***' not found or has no value";

beforeEach(() => {
  vi.clearAllMocks();
  mockSecretsManagerSend.mockResolvedValue({
    SecretString: JSON.stringify({ password: PASSWORD }),
  });
  mockSsmSend.mockResolvedValue({});
});

/**
 * Built fresh per case: `resolveSub` resolves the variable map in place, which would leak the
 * password into later cases.
 */
function leakingTemplate(body: string = SSM_ASSEMBLED_BODY): CloudFormationTemplate {
  return {
    Resources: {},
    Conditions: {
      Leak: {
        'Fn::Equals': [
          {
            'Fn::Sub': [body, { Pw: PW_REF }],
          },
          'never-equal',
        ],
      },
    },
  } as unknown as CloudFormationTemplate;
}

function ctx(template: CloudFormationTemplate, overrides: Partial<ResolverContext> = {}): ResolverContext {
  return {
    template,
    resources: {},
    recordedSecretValues: new Map() as RecordedSecretValues,
    ...overrides,
  } as ResolverContext;
}

function allLogLines(): string {
  const spies = [mockLoggerWarn, mockLoggerInfo, mockLoggerError, mockLoggerDebug];
  return spies
    .flatMap((spy) => (spy.mock.calls as unknown[][]).map((call) => call.map(String).join(' ')))
    .join('\n');
}

function conditionWarns(): string[] {
  return (mockLoggerWarn.mock.calls as unknown[][])
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith('Failed to evaluate condition '));
}

describe('evaluateConditions masks the resolver error it renders (issue #2748)', () => {
  it('masks a plaintext the same pass resolved, on the exact warn line', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const template = leakingTemplate();
    const context = ctx(template);

    const conditions = await resolver.evaluateConditions(context);

    expect(conditionWarns()).toHaveLength(1);
    expect(context.recordedSecretValues?.has(PASSWORD)).toBe(true);

    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);
    expect(mockSsmSend).toHaveBeenCalledTimes(1);

    expect(conditionWarns()[0]).toBe(`Failed to evaluate condition Leak: ${SSM_NOT_FOUND}, assuming false`);
    expect(allLogLines()).not.toContain(PASSWORD);
    expect(conditions['Leak']).toBe(false);
  });

  it('renders the issue #4266 refusal of a secretsmanager reference assembled from the password, masked', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const template = leakingTemplate(`{{resolve:secretsmanager:${SECRET_ID}:SecretString:\${Pw}}}`);
    const context = ctx(template);

    const conditions = await resolver.evaluateConditions(context);

    expect(conditionWarns()).toHaveLength(1);
    expect(context.recordedSecretValues?.has(PASSWORD)).toBe(true);
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);
    expect(conditionWarns()[0]).toBe(
      `Failed to evaluate condition Leak: Refusing to resolve {{resolve:secretsmanager:${SECRET_ID}:SecretString:***}}: ` +
        'the reference was assembled from a secret value and resolves to a secret, so recording it would write ' +
        'that value into state inside the reference. Build the reference name from non-secret values., assuming false'
    );
    expect(allLogLines()).not.toContain(PASSWORD);
    expect(conditions['Leak']).toBe(false);
  });

  it('masks a plaintext that is only in the INHERITED bag', async () => {
    const inheritedOnly = 'inherited-2748-plaintext';
    const resolver = new IntrinsicFunctionResolver();
    const template = {
      Resources: {},
      Conditions: {
        Inherited: {
          'Fn::Equals': [
            {
              'Fn::Sub': [SSM_ASSEMBLED_BODY, { Pw: inheritedOnly }],
            },
            'never-equal',
          ],
        },
      },
    } as unknown as CloudFormationTemplate;

    const context = ctx(template, {
      inheritedSecrets: new Map([[inheritedOnly, '{{resolve:ssm-secure:/parent/param}}']]) as RecordedSecretValues,
    });

    const conditions = await resolver.evaluateConditions(context);

    expect(conditionWarns()).toHaveLength(1);
    expect(context.recordedSecretValues?.size).toBe(0);
    expect(mockSecretsManagerSend).not.toHaveBeenCalled();
    expect(mockSsmSend).toHaveBeenCalledTimes(1);
    expect(conditionWarns()[0]).toBe(`Failed to evaluate condition Inherited: ${SSM_NOT_FOUND}, assuming false`);
    expect(allLogLines()).not.toContain(inheritedOnly);
    expect(conditions['Inherited']).toBe(false);
  });

  it('leaves a message that names nothing recorded exactly as it was', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const template = {
      Resources: {},
      Conditions: {
        Cycle: { 'Fn::Not': [{ Condition: 'Cycle' }] },
      },
    } as unknown as CloudFormationTemplate;
    const context = ctx(template, {
      recordedSecretValues: new Map([[PASSWORD, PW_REF]]) as RecordedSecretValues,
    });

    const conditions = await resolver.evaluateConditions(context);

    expect(conditionWarns()).toHaveLength(1);
    expect(conditionWarns()[0]).toBe(
      'Failed to evaluate condition Cycle: Circular condition reference detected involving condition "Cycle", assuming false'
    );
    expect(conditionWarns()[0]).not.toContain('***');
    expect(conditions['Cycle']).toBe(false);
  });

  it('masks even when the CALLER brought no bag at all', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const template = leakingTemplate();
    const context = { template, resources: {} } as ResolverContext;

    const conditions = await resolver.evaluateConditions(context);

    expect(conditionWarns()).toHaveLength(1);
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);
    expect(mockSsmSend).toHaveBeenCalledTimes(1);
    expect(conditionWarns()[0]).toBe(`Failed to evaluate condition Leak: ${SSM_NOT_FOUND}, assuming false`);
    expect(allLogLines()).not.toContain(PASSWORD);
    expect((context as { recordedSecretValues?: unknown }).recordedSecretValues).toBeUndefined();
    expect(conditions['Leak']).toBe(false);
  });

  it('the private bag is what masks a NEEDLE-only plaintext for a caller that brought none', async () => {
    // The second token carries the password as literal text, so only the recorded needle in the
    // private bag can mask it.
    const resolver = new IntrinsicFunctionResolver();
    const template = {
      Resources: {},
      Conditions: {
        Carrying: {
          'Fn::Equals': [`${PW_REF}|{{resolve:ssm:/probe/${PASSWORD}}}`, 'never-equal'],
        },
      },
    } as unknown as CloudFormationTemplate;
    const context = { template, resources: {} } as ResolverContext;

    const conditions = await resolver.evaluateConditions(context);

    expect(conditionWarns()).toHaveLength(1);
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);
    expect(mockSsmSend).toHaveBeenCalledTimes(1);
    expect(conditionWarns()[0]).toBe(`Failed to evaluate condition Carrying: ${SSM_NOT_FOUND}, assuming false`);
    expect(allLogLines()).not.toContain(PASSWORD);
    expect((context as { recordedSecretValues?: unknown }).recordedSecretValues).toBeUndefined();
    expect(conditions['Carrying']).toBe(false);
  });

  it('keeps the INHERITED bag when the caller brought only that one', async () => {
    const inheritedOnly = 'inherited-only-2748-plaintext';
    const resolver = new IntrinsicFunctionResolver();
    const template = {
      Resources: {},
      Conditions: {
        InheritedOnly: {
          'Fn::Equals': [
            {
              'Fn::Sub': [SSM_ASSEMBLED_BODY, { Pw: inheritedOnly }],
            },
            'never-equal',
          ],
        },
      },
    } as unknown as CloudFormationTemplate;

    const context = {
      template,
      resources: {},
      inheritedSecrets: new Map([
        [inheritedOnly, '{{resolve:ssm-secure:/parent/param}}'],
      ]) as RecordedSecretValues,
    } as ResolverContext;

    const conditions = await resolver.evaluateConditions(context);

    expect(conditionWarns()).toHaveLength(1);
    expect(mockSecretsManagerSend).not.toHaveBeenCalled();
    expect(mockSsmSend).toHaveBeenCalledTimes(1);
    expect(conditionWarns()[0]).toBe(`Failed to evaluate condition InheritedOnly: ${SSM_NOT_FOUND}, assuming false`);
    expect(allLogLines()).not.toContain(inheritedOnly);
    expect((context as { recordedSecretValues?: unknown }).recordedSecretValues).toBeUndefined();
    expect(conditions['InheritedOnly']).toBe(false);
  });

  it('masks a non-Error thrown value too', async () => {
    const resolver = new IntrinsicFunctionResolver();
    mockSecretsManagerSend.mockRejectedValue(`raw rejection naming ${PASSWORD}`);
    const template = leakingTemplate();
    const context = ctx(template, {
      recordedSecretValues: new Map([[PASSWORD, PW_REF]]) as RecordedSecretValues,
    });

    const conditions = await resolver.evaluateConditions(context);

    expect(conditionWarns()).toHaveLength(1);
    expect(conditionWarns()[0]).toBe(
      'Failed to evaluate condition Leak: raw rejection naming ***, assuming false'
    );
    expect(allLogLines()).not.toContain(PASSWORD);
    expect(conditions['Leak']).toBe(false);
  });
});
