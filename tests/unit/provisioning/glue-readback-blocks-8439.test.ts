import { describe, expect, it } from 'vite-plus/test';
import {
  authenticationConfigurationAsCfn,
  connectionRevertRefusal,
  withoutConnectionCredentials,
  withoutEmptyPhysicalRequirements,
} from '../../../src/provisioning/providers/glue/readback-blocks.js';

// go-to-k/cdkd#8439: the connection's authentication read keeps only
// CloudFormation input members, its credentials are never compared or sent
// back, and a revert AWS would refuse or cdkd cannot vouch for is refused.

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
        OAuth2ClientApplication: { UserManagedClientApplicationClientId: 'client' },
      },
    });
  });

  it('never reads TokenUrlParametersMap, whose values can carry a client secret', () => {
    expect(
      authenticationConfigurationAsCfn({
        AuthenticationType: 'OAUTH2',
        OAuth2Properties: { TokenUrlParametersMap: { client_secret: 'param-secret-should-not-appear' } },
      })
    ).toEqual({ AuthenticationType: 'OAUTH2' });
  });

  it('reads the OAuth2 client application when no sibling is set', () => {
    expect(
      authenticationConfigurationAsCfn({
        AuthenticationType: 'OAUTH2',
        OAuth2Properties: { OAuth2ClientApplication: { AWSManagedClientApplicationReference: 'ref' } },
      })
    ).toEqual({
      AuthenticationType: 'OAUTH2',
      OAuth2Properties: { OAuth2ClientApplication: { AWSManagedClientApplicationReference: 'ref' } },
    });
  });

  it('answers undefined for no block, an empty one, or one without AuthenticationType', () => {
    expect(authenticationConfigurationAsCfn(undefined)).toBeUndefined();
    expect(authenticationConfigurationAsCfn({})).toBeUndefined();
    expect(authenticationConfigurationAsCfn({ SecretArn: 'arn:s' })).toBeUndefined();
  });
});

describe('withoutConnectionCredentials', () => {
  it('drops every credential member and keeps the rest, never mutating its input', () => {
    const bag = {
      ConnectionInput: {
        Name: 'c',
        AuthenticationConfiguration: {
          AuthenticationType: 'OAUTH2',
          BasicAuthenticationCredentials: { Username: 'u', Password: 'p' },
          CustomAuthenticationCredentials: { k: 'v' },
          OAuth2Properties: {
            TokenUrl: 'https://t',
            AuthorizationCodeProperties: { AuthorizationCode: 'c' },
            OAuth2Credentials: { AccessToken: 'a' },
          },
        },
      },
      Tags: [],
    };
    const before = structuredClone(bag);
    expect(withoutConnectionCredentials(bag)).toEqual({
      ConnectionInput: {
        Name: 'c',
        AuthenticationConfiguration: { AuthenticationType: 'OAUTH2', OAuth2Properties: { TokenUrl: 'https://t' } },
      },
      Tags: [],
    });
    expect(bag).toEqual(before);
  });

  it('drops TokenUrlParametersMap, and an OAuth2 container it empties', () => {
    expect(
      withoutConnectionCredentials({
        ConnectionInput: {
          AuthenticationConfiguration: {
            AuthenticationType: 'OAUTH2',
            OAuth2Properties: { TokenUrlParametersMap: { a: 'b' }, OAuth2Credentials: { AccessToken: 'x' } },
          },
        },
      })
    ).toEqual({ ConnectionInput: { AuthenticationConfiguration: { AuthenticationType: 'OAUTH2' } } });
  });

  it('returns a bag holding no credential by identity', () => {
    for (const bag of [
      {},
      { ConnectionInput: { Name: 'c' } },
      { ConnectionInput: { AuthenticationConfiguration: { AuthenticationType: 'BASIC', SecretArn: 's' } } },
    ]) {
      expect(withoutConnectionCredentials(bag)).toBe(bag);
    }
  });
});

describe('connectionRevertRefusal', () => {
  const auth = (type: string) => ({ AuthenticationConfiguration: { AuthenticationType: type, SecretArn: 's' } });

  it('allows a BASIC block and a connection holding none', () => {
    expect(connectionRevertRefusal(auth('BASIC'), auth('BASIC'))).toBeUndefined();
    expect(connectionRevertRefusal({ Name: 'c' }, { Name: 'c' })).toBeUndefined();
  });

  it('refuses omitting a block the live connection holds', () => {
    expect(connectionRevertRefusal({ Name: 'c' }, auth('BASIC'))).toContain('which AWS refuses to update without');
  });

  it('refuses any other authentication type, on either side, naming cdkd deploy', () => {
    for (const type of ['OAUTH2', 'CUSTOM', 'IAM']) {
      expect(connectionRevertRefusal(auth(type), auth(type))).toContain("'cdkd deploy'");
      expect(connectionRevertRefusal(auth('BASIC'), auth(type))).toContain(`the live one is ${type}`);
      expect(connectionRevertRefusal(auth(type), auth('BASIC'))).toContain(`the desired one is ${type}`);
    }
  });

  it('refuses a BASIC block naming no SecretArn', () => {
    expect(
      connectionRevertRefusal({ AuthenticationConfiguration: { AuthenticationType: 'BASIC' } }, auth('BASIC'))
    ).toContain('names no SecretArn');
  });
});

describe('withoutEmptyPhysicalRequirements', () => {
  it('drops an empty block, never mutating its input', () => {
    const bag = { ConnectionInput: { Name: 'c', PhysicalConnectionRequirements: {} }, Tags: [] };
    expect(withoutEmptyPhysicalRequirements(bag)).toEqual({ ConnectionInput: { Name: 'c' }, Tags: [] });
    expect(bag.ConnectionInput.PhysicalConnectionRequirements).toEqual({});
  });

  it('keeps a block holding a member, and returns a bag without one by identity', () => {
    const held = { ConnectionInput: { PhysicalConnectionRequirements: { SubnetId: 'subnet-1' } } };
    expect(withoutEmptyPhysicalRequirements(held)).toBe(held);
    const none = { ConnectionInput: { Name: 'c' } };
    expect(withoutEmptyPhysicalRequirements(none)).toBe(none);
  });
});
