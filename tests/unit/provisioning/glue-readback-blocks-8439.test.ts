import { describe, expect, it } from 'vite-plus/test';
import {
  authenticationConfigurationAsCfn,
  viewDefinitionAsCfn,
} from '../../../src/provisioning/providers/glue/readback-blocks.js';

// go-to-k/cdkd#8439: the Glue read mappers keep only CloudFormation input
// members, by name.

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
