import { describe, expect, it, vi } from 'vite-plus/test';
import {
  envHasCrossStackIntrinsic,
  envHasIntrinsicValue,
} from '../../../src/cli/commands/local-invoke.js';
import {
  substituteEnvVarsFromStateAsync,
  type CrossStackResolver,
  type SubstitutionContext,
} from '../../../src/local/state-resolver.js';

describe('envHasCrossStackIntrinsic', () => {
  it('returns false on undefined', () => {
    expect(envHasCrossStackIntrinsic(undefined)).toBe(false);
  });

  it('returns false on an empty env map', () => {
    expect(envHasCrossStackIntrinsic({})).toBe(false);
  });

  it('returns false on a fully-literal env map', () => {
    expect(envHasCrossStackIntrinsic({ A: 'a', B: 42, C: true })).toBe(false);
  });

  it('returns true when ANY value is Fn::ImportValue', () => {
    expect(
      envHasCrossStackIntrinsic({
        LITERAL: 'a',
        OTHER_BUCKET: { 'Fn::ImportValue': 'ProducerStack-BucketName' },
      })
    ).toBe(true);
  });

  it('returns true when ANY value is Fn::GetStackOutput', () => {
    expect(
      envHasCrossStackIntrinsic({
        URL: {
          'Fn::GetStackOutput': {
            StackName: 'Other',
            OutputName: 'ApiUrl',
          },
        },
      })
    ).toBe(true);
  });

  it('returns false for non-cross-stack intrinsics (Ref / Fn::GetAtt / Fn::Sub / Fn::Join)', () => {
    expect(envHasCrossStackIntrinsic({ A: { Ref: 'MyTable' } })).toBe(false);
    expect(envHasCrossStackIntrinsic({ A: { 'Fn::GetAtt': ['MyTable', 'Arn'] } })).toBe(false);
    expect(envHasCrossStackIntrinsic({ A: { 'Fn::Sub': 'https://${AWS::Region}' } })).toBe(false);
    expect(
      envHasCrossStackIntrinsic({ A: { 'Fn::Join': [':', ['a', { Ref: 'AWS::Region' }]] } })
    ).toBe(false);
  });

  it('returns true for a cross-stack intrinsic nested in Fn::Join / Fn::Sub (go-to-k/cdkd#6270)', () => {
    expect(
      envHasCrossStackIntrinsic({
        BURIED: { 'Fn::Join': [':', [{ 'Fn::ImportValue': 'Other' }]] },
      })
    ).toBe(true);
    expect(
      envHasCrossStackIntrinsic({
        SUB: { 'Fn::Sub': ['s3://${B}', { B: { 'Fn::GetStackOutput': { StackName: 'P', OutputName: 'B' } } }] },
      })
    ).toBe(true);
  });

  it('returns false for null / non-object env values (defensive)', () => {
    expect(
      envHasCrossStackIntrinsic({ A: null as unknown as undefined, B: 'literal' })
    ).toBe(false);
  });

  it('co-orthogonal with envHasIntrinsicValue: same-stack intrinsic triggers only the broader predicate', () => {
    const env = { A: { Ref: 'MyTable' } };
    expect(envHasIntrinsicValue(env)).toBe(true);
    expect(envHasCrossStackIntrinsic(env)).toBe(false);
  });

  it('co-orthogonal with envHasIntrinsicValue: cross-stack intrinsic triggers both predicates', () => {
    const env = { BUCKET: { 'Fn::ImportValue': 'OtherStack-Bucket' } };
    expect(envHasIntrinsicValue(env)).toBe(true);
    expect(envHasCrossStackIntrinsic(env)).toBe(true);
  });
});

function makeResolver(impl: Partial<CrossStackResolver> = {}): CrossStackResolver {
  return {
    resolveImport: vi.fn().mockResolvedValue(undefined),
    resolveGetStackOutput: vi.fn().mockResolvedValue(undefined),
    ...impl,
  };
}

describe('substituteEnvVarsFromStateAsync — cross-stack wiring used by --from-state', () => {
  it('resolves an Fn::ImportValue env var via the cross-stack resolver', async () => {
    const resolver = makeResolver({
      resolveImport: vi.fn().mockResolvedValue('producer-bucket-12345'),
    });
    const context: SubstitutionContext = {
      resources: {},
      crossStackResolver: resolver,
      consumerRegion: 'us-east-1',
    };

    const { env, audit } = await substituteEnvVarsFromStateAsync(
      { OTHER_BUCKET: { 'Fn::ImportValue': 'ProducerStack-BucketName' } },
      context
    );

    expect(env).toEqual({ OTHER_BUCKET: 'producer-bucket-12345' });
    expect(audit.resolvedKeys).toEqual(['OTHER_BUCKET']);
    expect(audit.unresolved).toEqual([]);
    expect(resolver.resolveImport).toHaveBeenCalledWith('ProducerStack-BucketName');
  });

  it('resolves an Fn::GetStackOutput env var via the cross-stack resolver', async () => {
    const resolver = makeResolver({
      resolveGetStackOutput: vi.fn().mockResolvedValue('https://api.example.com'),
    });
    const context: SubstitutionContext = {
      resources: {},
      crossStackResolver: resolver,
      consumerRegion: 'us-east-1',
    };

    const { env, audit } = await substituteEnvVarsFromStateAsync(
      {
        API_URL: {
          'Fn::GetStackOutput': { StackName: 'OtherStack', OutputName: 'ApiUrl' },
        },
      },
      context
    );

    expect(env).toEqual({ API_URL: 'https://api.example.com' });
    expect(audit.resolvedKeys).toEqual(['API_URL']);
    expect(audit.unresolved).toEqual([]);
    expect(resolver.resolveGetStackOutput).toHaveBeenCalledWith(
      'OtherStack',
      'us-east-1',
      'ApiUrl'
    );
  });

  it('drops a cross-stack env var with an audit entry when the resolver returns undefined', async () => {
    const resolver = makeResolver({
      resolveImport: vi.fn().mockResolvedValue(undefined),
    });
    const context: SubstitutionContext = {
      resources: {},
      crossStackResolver: resolver,
      consumerRegion: 'us-east-1',
    };

    const { env, audit } = await substituteEnvVarsFromStateAsync(
      {
        LITERAL: 'kept',
        DROPPED: { 'Fn::ImportValue': 'NotDeployedYet' },
      },
      context
    );

    expect(env).toEqual({ LITERAL: 'kept' });
    expect(audit.resolvedKeys).toEqual([]);
    expect(audit.unresolved).toHaveLength(1);
    expect(audit.unresolved[0]!.key).toBe('DROPPED');
    expect(audit.unresolved[0]!.reason).toContain('NotDeployedYet');
  });

  it('passes through a resolver-thrown error as an audit entry without aborting the pass, with the message WITHHELD', async () => {
    // A canary, not a plausible message: a generic string could match wording the audit reason
    // legitimately has.
    const CANARY = 'CANARY-S3-DENIED-8f2b';
    const resolver = makeResolver({
      resolveImport: vi.fn().mockRejectedValue(new Error(CANARY)),
    });
    const context: SubstitutionContext = {
      resources: {},
      crossStackResolver: resolver,
      consumerRegion: 'us-east-1',
    };

    const { env, audit } = await substituteEnvVarsFromStateAsync(
      {
        OTHER_BUCKET: { 'Fn::ImportValue': 'OtherStack-Bucket' },
        LITERAL_A: 'preserved',
      },
      context
    );

    expect(env).toEqual({ LITERAL_A: 'preserved' });
    expect(audit.unresolved).toHaveLength(1);
    expect(audit.unresolved[0]!.key).toBe('OTHER_BUCKET');

    const reason = audit.unresolved[0]!.reason;
    expect(reason).toContain('OtherStack-Bucket');
    expect(reason).toContain('lookup failed');
    expect(reason).not.toContain(CANARY);
    expect(reason).toContain(`${CANARY.length}-character message withheld`);
    expect(reason).toContain('--verbose');
  });

  it('cross-region: Fn::GetStackOutput with explicit Region resolves cross-region', async () => {
    const resolveGetStackOutput = vi
      .fn<
        (stack: string, region: string, output: string) => Promise<string | undefined>
      >()
      .mockImplementation(async (_stack, region, _out) => {
        return region === 'us-west-2' ? 'west-value' : undefined;
      });
    const resolver = makeResolver({ resolveGetStackOutput });
    const context: SubstitutionContext = {
      resources: {},
      crossStackResolver: resolver,
      consumerRegion: 'us-east-1',
    };

    const { env, audit } = await substituteEnvVarsFromStateAsync(
      {
        CROSS_REGION: {
          'Fn::GetStackOutput': {
            StackName: 'WestStack',
            OutputName: 'WestOut',
            Region: 'us-west-2',
          },
        },
      },
      context
    );

    expect(env).toEqual({ CROSS_REGION: 'west-value' });
    expect(audit.resolvedKeys).toEqual(['CROSS_REGION']);
    expect(resolveGetStackOutput).toHaveBeenCalledWith('WestStack', 'us-west-2', 'WestOut');
  });

  it('Fn::ImportValue without a crossStackResolver on context surfaces a clear audit reason', async () => {
    const context: SubstitutionContext = { resources: {} };

    const { env, audit } = await substituteEnvVarsFromStateAsync(
      { B: { 'Fn::ImportValue': 'AnyExport' } },
      context
    );

    expect(env).toEqual({});
    expect(audit.unresolved).toHaveLength(1);
    expect(audit.unresolved[0]!.reason).toContain('no cross-stack resolver supplied');
  });
});
