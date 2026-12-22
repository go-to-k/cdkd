import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: {
      send: vi.fn().mockResolvedValue({
        Account: '123456789012',
        Arn: 'arn:aws:iam::123456789012:user/test',
      }),
    },
    ec2: { send: vi.fn() },
  }),
}));

describe('Fn::Sub over an unbound template Parameter (issue #2285)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    warnSpy.mockClear();
  });

  /**
   * Nothing in Resources may be named Stage, or the resource arm refuses on its own and the cases
   * prove nothing.
   */
  const unboundTemplate: CloudFormationTemplate = {
    Parameters: { Stage: { Type: 'String' } },
    Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
  } as unknown as CloudFormationTemplate;

  const defaultedTemplate: CloudFormationTemplate = {
    Parameters: { Stage: { Type: 'String', Default: 'dev' } },
    Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
  } as unknown as CloudFormationTemplate;

  const ctx = (template: CloudFormationTemplate, parameters?: Record<string, unknown>) =>
    ({
      template,
      resources: {},
      ...(parameters && { parameters }),
    }) as ResolverContext;

  const outcome = async (
    value: unknown,
    context: ResolverContext
  ): Promise<{ value: unknown; error?: undefined } | { value?: undefined; error: unknown }> => {
    try {
      return { value: await resolver.resolve(value, context) };
    } catch (error) {
      return { error };
    }
  };

  it('refuses instead of shipping the literal ${Stage} into a resolved property', async () => {
    const result = await outcome(
      { 'Fn::Sub': 'arn:aws:s3:::my-app-${Stage}-assets' },
      ctx(unboundTemplate)
    );
    expect(result.value).toBeUndefined();
    expect(result.error).toBeInstanceOf(Error);
    expect((result.error as Error).message).toBe('Ref Stage not found');
    expect(isMarkedNonRetryable(result.error as Error)).toBe(true);
  });

  it('does not emit the keep-placeholder warning for the refused placeholder', async () => {
    await outcome({ 'Fn::Sub': 'stage=${Stage}' }, ctx(unboundTemplate));
    const kept = warnSpy.mock.calls.filter((c) => String(c[0]).includes('keeping placeholder'));
    expect(kept).toEqual([]);
  });

  it('refuses the dotted spelling whose HEAD segment names the unbound parameter', async () => {
    const result = await outcome({ 'Fn::Sub': 'v=${Stage.Value}' }, ctx(unboundTemplate));
    expect(result.value).toBeUndefined();
    expect((result.error as Error).message).toContain('Stage');
  });

  it('still resolves a parameter that IS bound', async () => {
    const result = await outcome(
      { 'Fn::Sub': 'arn:aws:s3:::my-app-${Stage}-assets' },
      ctx(unboundTemplate, { Stage: 'prod' })
    );
    expect(result.value).toBe('arn:aws:s3:::my-app-prod-assets');
  });

  it('still keeps the placeholder for a dotted head whose parameter IS bound', async () => {
    // Must be dotted: a bound bare ${Stage} resolves and never reaches the refusal predicate.
    const result = await outcome(
      { 'Fn::Sub': 'v=${Stage.Value}' },
      ctx(unboundTemplate, { Stage: 'prod' })
    );
    expect(result.value).toBe('v=${Stage.Value}');
  });

  it('refuses a dotted head whose parameter KEY is present with an UNDEFINED value', async () => {
    // Must be dotted: a bare ${Stage} bound to undefined resolves to it and never reaches the
    // refusal predicate.
    const result = await outcome(
      { 'Fn::Sub': 'v=${Stage.Value}' },
      ctx(unboundTemplate, { Stage: undefined })
    );
    expect(result.value).toBeUndefined();
    expect((result.error as Error).message).toContain('Stage');
  });

  it('still keeps the placeholder for a DECLARED parameter carrying a Default the caller never merged', async () => {
    const result = await outcome({ 'Fn::Sub': 'stage=${Stage}' }, ctx(defaultedTemplate));
    expect(result.value).toBe('stage=${Stage}');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('keeping placeholder'));
  });

  it('still keeps a ${...} in ordinary text that names nothing the template declares', async () => {
    const result = await outcome(
      { 'Fn::Sub': 'echo ${some_shell_var} and ${config.value}' },
      ctx(unboundTemplate)
    );
    expect(result.value).toBe('echo ${some_shell_var} and ${config.value}');
  });

  it('still resolves the 2-arg form whose variable map supplies the value', async () => {
    const result = await outcome(
      { 'Fn::Sub': ['stage=${Stage}', { Stage: 'staging' }] },
      ctx(unboundTemplate)
    );
    expect(result.value).toBe('stage=staging');
  });

  it('still emits the escaped ${!Stage} literally', async () => {
    const result = await outcome({ 'Fn::Sub': 'literal=${!Stage}' }, ctx(unboundTemplate));
    expect(result.value).toBe('literal=${Stage}');
  });

  it('stays EXEMPT under bestEffort (cdkd diff / cdkd scrub)', async () => {
    const context = ctx(unboundTemplate);
    context.bestEffort = true;
    const result = await outcome({ 'Fn::Sub': 'stage=${Stage}' }, context);
    expect(result.value).toBe('stage=${Stage}');
  });

  describe('resolveParameters agrees with the Fn::Sub refusal on the population', () => {
    it('rejects the unbound parameter', async () => {
      await expect(resolver.resolveParameters(unboundTemplate)).rejects.toThrow(
        'Parameter Stage is required but no value was provided and no default exists'
      );
    });

    it('rejects a key present with an undefined value (a key is not a binding)', async () => {
      await expect(
        resolver.resolveParameters(unboundTemplate, {
          Stage: undefined as unknown as string,
        })
      ).rejects.toThrow('Parameter Stage is required');
    });

    it('accepts the Default-carrying parameter the Fn::Sub arm also tolerates', async () => {
      await expect(resolver.resolveParameters(defaultedTemplate)).resolves.toEqual({
        Stage: 'dev',
      });
    });

    it('accepts a bound parameter', async () => {
      await expect(resolver.resolveParameters(unboundTemplate, { Stage: 'prod' })).resolves.toEqual(
        { Stage: 'prod' }
      );
    });
  });
});
