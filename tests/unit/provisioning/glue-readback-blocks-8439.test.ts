import { describe, expect, it } from 'vite-plus/test';
import {
  authenticationConfigurationAsCfn,
  completeLegacyGlueBaseline,
  viewDefinitionAsCfn,
} from '../../../src/provisioning/providers/glue/readback-blocks.js';

// go-to-k/cdkd#8439: the Glue read mappers keep only CloudFormation input
// members, by name, and the legacy-baseline completion applies only to a
// baseline captured before the read mapped the block.

describe('viewDefinitionAsCfn', () => {
  it('keeps the input members and drops the read-only ones', () => {
    expect(
      viewDefinitionAsCfn({
        IsProtected: true,
        IsManaged: false,
        Definer: 'arn:aws:iam::000000000000:role/d',
        ViewVersionId: 0,
        ViewVersionToken: 't',
        SubObjects: [],
        SubObjectVersionIds: [],
        Representations: [
          { Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: 'q', ViewExpandedText: 'q', IsStale: false },
          { Dialect: 'ATHENA', DialectVersion: '3', ViewOriginalText: 'q', ValidationConnection: 'c' },
        ],
      })
    ).toEqual({
      IsProtected: true,
      Definer: 'arn:aws:iam::000000000000:role/d',
      SubObjects: [],
      Representations: [
        { Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: 'q', ViewExpandedText: 'q' },
        { Dialect: 'ATHENA', DialectVersion: '3', ViewOriginalText: 'q', ValidationConnection: 'c' },
      ],
    });
  });

  it('answers undefined for a table holding no view, or an empty block', () => {
    expect(viewDefinitionAsCfn(undefined)).toBeUndefined();
    expect(viewDefinitionAsCfn({})).toBeUndefined();
    expect(viewDefinitionAsCfn({ IsManaged: false, ViewVersionId: 0 })).toBeUndefined();
  });
});

describe('authenticationConfigurationAsCfn', () => {
  it('keeps the readable input members and never a credential or non-CloudFormation member', () => {
    expect(
      authenticationConfigurationAsCfn({
        AuthenticationType: 'OAUTH2',
        SecretArn: 'arn:aws:secretsmanager:us-east-1:000000000000:secret:s',
        KmsKeyArn: 'arn:aws:kms:us-east-1:000000000000:key/k',
        CredentialBrokerProperties: { x: 1 },
        BasicAuthenticationCredentials: { Username: 'u', Password: 'p-should-not-appear' },
        OAuth2Properties: {
          OAuth2GrantType: 'AUTHORIZATION_CODE',
          TokenUrl: 'https://idp.example.com/token',
          TokenUrlParametersMap: { a: 'b' },
          OAuth2ClientApplication: { UserManagedClientApplicationClientId: 'client', Other: 'x' },
          OAuth2Credentials: { AccessToken: 'token-should-not-appear' },
          AuthorizationCodeProperties: { AuthorizationCode: 'code-should-not-appear' },
        },
      })
    ).toEqual({
      AuthenticationType: 'OAUTH2',
      SecretArn: 'arn:aws:secretsmanager:us-east-1:000000000000:secret:s',
      KmsKeyArn: 'arn:aws:kms:us-east-1:000000000000:key/k',
      OAuth2Properties: {
        OAuth2GrantType: 'AUTHORIZATION_CODE',
        TokenUrl: 'https://idp.example.com/token',
        TokenUrlParametersMap: { a: 'b' },
        OAuth2ClientApplication: { UserManagedClientApplicationClientId: 'client' },
      },
    });
  });
});

describe('authenticationConfigurationAsCfn on an incomplete block', () => {
  it('answers undefined for an empty block or one without AuthenticationType', () => {
    expect(authenticationConfigurationAsCfn({})).toBeUndefined();
    expect(authenticationConfigurationAsCfn({ SecretArn: 'arn:s' })).toBeUndefined();
    expect(authenticationConfigurationAsCfn(undefined)).toBeUndefined();
  });
});

describe('completeLegacyGlueBaseline', () => {
  const live = { AuthenticationType: 'BASIC', SecretArn: 'arn:live' };
  const aws = { ConnectionInput: { Name: 'c', AuthenticationConfiguration: live } };
  const properties = {
    ConnectionInput: {
      Name: 'c',
      AuthenticationConfiguration: {
        AuthenticationType: 'BASIC',
        BasicAuthenticationCredentials: { Username: 'u', Password: 'p-should-not-appear' },
      },
    },
  };

  it('completes a legacy baseline from the template over the live block, no credential copied', async () => {
    const baseline = { ConnectionInput: { Name: 'c' } };
    const out = await completeLegacyGlueBaseline('AWS::Glue::Connection', baseline, aws, properties);
    expect(out.aws).toBe(aws);
    expect(out.baseline).toEqual({ ConnectionInput: { Name: 'c', AuthenticationConfiguration: live } });
    expect(JSON.stringify(out.baseline)).not.toContain('p-should-not-appear');
    expect(baseline).toEqual({ ConnectionInput: { Name: 'c' } });
  });

  it('lets a declared member win over the live one, so a live change stays drift', async () => {
    const declared = {
      ConnectionInput: { Name: 'c', AuthenticationConfiguration: { AuthenticationType: 'BASIC', SecretArn: 'arn:declared' } },
    };
    const out = await completeLegacyGlueBaseline('AWS::Glue::Connection', { ConnectionInput: { Name: 'c' } }, aws, declared);
    expect(out.baseline).toEqual({
      ConnectionInput: { Name: 'c', AuthenticationConfiguration: { AuthenticationType: 'BASIC', SecretArn: 'arn:declared' } },
    });
  });

  for (const [label, baseline, props] of [
    ['a current baseline', { ConnectionInput: { Name: 'c', AuthenticationConfiguration: live } }, properties],
    ['a template that declares none', { ConnectionInput: { Name: 'c' } }, { ConnectionInput: { Name: 'c' } }],
    ['a baseline without the container', {}, properties],
  ] as const) {
    it(`returns both inputs by identity for ${label}`, async () => {
      const out = await completeLegacyGlueBaseline('AWS::Glue::Connection', baseline, aws, props);
      expect(out.baseline).toBe(baseline);
      expect(out.aws).toBe(aws);
    });
  }

  for (const [label, value] of [
    ['a dynamic reference', '{{resolve:ssm:/conn/secret-arn}}'],
    ['an embedded dynamic reference', 'arn:{{resolve:ssm:/conn/suffix}}'],
  ] as const) {
    it(`takes the live value where the template holds ${label}`, async () => {
      const declared = {
        ConnectionInput: { Name: 'c', AuthenticationConfiguration: { AuthenticationType: 'BASIC', SecretArn: value } },
      };
      const out = await completeLegacyGlueBaseline(
        'AWS::Glue::Connection',
        { ConnectionInput: { Name: 'c' } },
        aws,
        declared
      );
      expect(out.baseline).toEqual({ ConnectionInput: { Name: 'c', AuthenticationConfiguration: live } });
    });
  }

  it('drops a member where the template holds a reference and the live block none', async () => {
    const declared = {
      ConnectionInput: {
        Name: 'c',
        AuthenticationConfiguration: { AuthenticationType: 'BASIC', KmsKeyArn: '{{resolve:ssm:/k}}' },
      },
    };
    const out = await completeLegacyGlueBaseline('AWS::Glue::Connection', { ConnectionInput: { Name: 'c' } }, aws, declared);
    expect(out.baseline).toEqual({ ConnectionInput: { Name: 'c', AuthenticationConfiguration: live } });
  });

  describe('view representations', () => {
    const ref = '{{resolve:ssm:/view/sql}}';
    const view = (reps: unknown[]) => ({ TableInput: { Name: 'v', ViewDefinition: { Definer: 'd', Representations: reps } } });
    const spark = { Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: 'spark sql' };
    const athena = { Dialect: 'ATHENA', DialectVersion: '3', ViewOriginalText: 'athena sql' };
    const completedReps = async (liveReps: unknown[], declaredReps: unknown[]) => {
      const out = await completeLegacyGlueBaseline(
        'AWS::Glue::Table',
        { TableInput: { Name: 'v' } },
        view(liveReps),
        view(declaredReps)
      );
      return ((out.baseline['TableInput'] as Record<string, unknown>)['ViewDefinition'] as Record<string, unknown>)[
        'Representations'
      ];
    };

    it('pairs by Dialect, not position, when AWS returns another order', async () => {
      expect(
        await completedReps([athena, spark], [{ ...spark, ViewOriginalText: ref }, athena])
      ).toEqual([spark, athena]);
    });

    it('keeps a declared representation the live view lost, without its reference', async () => {
      expect(await completedReps([athena], [{ ...spark, ViewOriginalText: ref }, athena])).toEqual([
        { Dialect: 'SPARK', DialectVersion: '1.0' },
        athena,
      ]);
    });

    it('does not take a representation added out of band into the baseline', async () => {
      expect(await completedReps([spark, athena], [{ ...spark, ViewOriginalText: ref }])).toEqual([spark]);
    });
  });

  it('returns both inputs by identity for another type', async () => {
    const baseline = { DatabaseInput: {} };
    const out = await completeLegacyGlueBaseline('AWS::Glue::Database', baseline, aws, properties);
    expect(out.baseline).toBe(baseline);
  });
});
