import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const mockSecretsManagerSend = vi.fn();
const mockSSMSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ec2: { send: vi.fn().mockResolvedValue({ AvailabilityZones: [] }) },
    secretsManager: { send: mockSecretsManagerSend },
    ssm: { send: mockSSMSend },
  }),
}));

describe('IntrinsicFunctionResolver - resolveSub leaves the caller\'s variable map untouched (issue #2739)', () => {
  const SECRET_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:password}}';
  const PLAINTEXT = 's3cr3t-pw';
  const template: CloudFormationTemplate = { Resources: {} };

  function freshContext(): ResolverContext & { recordedSecretValues: Map<string, string> } {
    return { template, resources: {}, recordedSecretValues: new Map<string, string>() };
  }

  beforeEach(() => {
    // resetAccountInfoCache also clears the process-global secret-expression store.
    resetAccountInfoCache();
    mockSecretsManagerSend.mockReset();
    mockSSMSend.mockReset();
    mockSecretsManagerSend.mockResolvedValue({
      SecretString: JSON.stringify({ username: 'admin', password: PLAINTEXT }),
    });
  });

  it('keeps the template object byte-identical across a resolution, and the second resolution with a fresh map still records the secret', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const subValue = { 'Fn::Sub': ['user=${User};pw=${Pw}', { User: 'admin', Pw: SECRET_EXPR }] };
    const before = JSON.stringify(subValue);

    const first = freshContext();
    const firstResult = await resolver.resolve(subValue, first);

    expect(firstResult).toBe(`user=admin;pw=${PLAINTEXT}`);
    expect(JSON.stringify(subValue)).toBe(before);
    expect(first.recordedSecretValues.get(PLAINTEXT)).toBe(SECRET_EXPR);
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);

    const second = freshContext();
    const secondResult = await resolver.resolve(subValue, second);

    expect(secondResult).toBe(`user=admin;pw=${PLAINTEXT}`);
    expect(second.recordedSecretValues.get(PLAINTEXT)).toBe(SECRET_EXPR);
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(subValue)).toBe(before);
  });

  it('does not write a resolved intrinsic back into the variable map either', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const variables: Record<string, unknown> = { Acct: { Ref: 'AWS::AccountId' }, Lit: 'x' };
    const subValue = { 'Fn::Sub': ['${Acct}-${Lit}', variables] };

    const result = await resolver.resolve(subValue, freshContext());

    expect(result).toBe('123456789012-x');
    expect(variables).toEqual({ Acct: { Ref: 'AWS::AccountId' }, Lit: 'x' });
  });

  it('still substitutes a variable named __proto__, which JSON.parse makes an OWN key of the map', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const subValue = JSON.parse('{"Fn::Sub":["value=${__proto__}",{"__proto__":"expected"}]}') as {
      'Fn::Sub': [string, Record<string, unknown>];
    };

    const result = await resolver.resolve(subValue, freshContext());

    expect(result).toBe('value=expected');
  });

  it('no longer substitutes an Object.prototype member for a placeholder the map does not carry', async () => {
    const resolver = new IntrinsicFunctionResolver();
    for (const subValue of [
      { 'Fn::Sub': ['x-${constructor}', { Lit: 'y' }] },
      { 'Fn::Sub': 'x-${constructor}' },
    ]) {
      const result = await resolver.resolve(subValue, freshContext());

      expect(result).not.toContain('native code');
      expect(result).not.toContain('function');
    }
  });

  it('resolves a prototype-member name through the Ref arm when a resource carries it, on both forms', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const context: ResolverContext = {
      template: { Resources: { constructor: { Type: 'AWS::S3::Bucket' } } },
      resources: {
        constructor: { physicalId: 'phys-ctor', resourceType: 'AWS::S3::Bucket', properties: {} },
      },
    };
    for (const subValue of [
      { 'Fn::Sub': ['x-${constructor}', { Lit: 'y' }] },
      { 'Fn::Sub': 'x-${constructor}' },
    ]) {
      expect(await resolver.resolve(subValue, context)).toBe('x-phys-ctor');
    }
  });

  it('substitutes OWN keys of the variable map only: an inherited binding is not a variable, and the Ref arm answers instead', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const inherited = Object.create({ Bound: 'from-the-prototype' }) as Record<string, unknown>;
    const context: ResolverContext = {
      template: { Resources: { Bound: { Type: 'AWS::S3::Bucket' } } },
      resources: {
        Bound: { physicalId: 'phys-bound', resourceType: 'AWS::S3::Bucket', properties: {} },
      },
    };

    expect(await resolver.resolve({ 'Fn::Sub': ['x-${Bound}', inherited] }, context)).toBe(
      'x-phys-bound'
    );
  });

  it('refuses a null or primitive second element unconditionally, non-retryably, and keeps resolving an array one by index', async () => {
    // Keep the placeholder-free and falsy rows: they catch a guard keyed on `${` or on truthiness.
    const resolver = new IntrinsicFunctionResolver();
    const REJECTED_STRING = 'not-an-object-s3cr3t';
    for (const [templateString, second, kind] of [
      ['x-${A}', REJECTED_STRING, 'string'],
      ['x-${A}', 5, 'number'],
      ['x-${A}', null, 'null'],
      ['literal', 5, 'number'],
      ['x-${A}', 0, 'number'],
      ['x-${A}', false, 'boolean'],
      ['x-${A}', '', 'string'],
      ['x-${A}', undefined, 'undefined'],
    ] as const) {
      const attempt = resolver.resolve({ 'Fn::Sub': [templateString, second] } as never, freshContext());
      await expect(attempt).rejects.toThrow(
        `Fn::Sub: the second element must be a variable map, got ${kind}`
      );
      await attempt.catch((err: unknown) => {
        expect(isMarkedNonRetryable(err)).toBe(true);
        // Exact match on purpose: a substring check passes a message that also leaks the rejected
        // value.
        expect((err as Error).message).toBe(
          `Fn::Sub: the second element must be a variable map, got ${kind}`
        );
        expect((err as Error).message).not.toContain(REJECTED_STRING);
      });
    }
    const oneElement = resolver.resolve({ 'Fn::Sub': ['x-${A}'] } as never, freshContext());
    await expect(oneElement).rejects.toThrow(
      'Fn::Sub: the second element must be a variable map, got undefined'
    );
    await oneElement.catch((err: unknown) => {
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect((err as Error).message).toBe(
        'Fn::Sub: the second element must be a variable map, got undefined'
      );
    });
    expect(await resolver.resolve({ 'Fn::Sub': ['x-${0}', ['first']] } as never, freshContext())).toBe(
      'x-first'
    );
    expect(
      await resolver.resolve({ 'Fn::Sub': ['x-${length}', ['first']] } as never, freshContext())
    ).toBe('x-${length}');
  });
});
