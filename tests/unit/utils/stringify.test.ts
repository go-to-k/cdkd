import { describe, it, expect } from 'vite-plus/test';
import {
  isSecretValuedAttribute,
  stringifyValue,
  stringifyAttributeForLog,
} from '../../../src/utils/stringify.js';

describe('stringifyAttributeForLog', () => {
  it('redacts credential-bearing attribute names (issue #1323)', () => {
    expect(stringifyAttributeForLog('SecretAccessKey', 'wJalrXUtnFEMI/K7MDENG')).toBe(
      '<redacted>'
    );
    expect(stringifyAttributeForLog('MasterUserPassword', 'hunter2')).toBe('<redacted>');
    expect(stringifyAttributeForLog('SecretString', 's3cr3t')).toBe('<redacted>');
  });

  it('renders non-sensitive attribute values verbatim', () => {
    expect(stringifyAttributeForLog('Arn', 'arn:aws:iam::1:user/x')).toBe('arn:aws:iam::1:user/x');
    expect(stringifyAttributeForLog('Endpoint.Port', 3306)).toBe('3306');
  });

  it('does not redact identifier attributes that merely mention "secret"', () => {
    expect(stringifyAttributeForLog('SecretArn', 'arn:aws:secretsmanager:us-east-1:1:secret/x')).toBe(
      'arn:aws:secretsmanager:us-east-1:1:secret/x'
    );
    expect(stringifyAttributeForLog('MasterUserSecret.SecretArn', 'arn:aws:...')).toBe(
      'arn:aws:...'
    );
  });
});

describe('stringifyValue', () => {
  it('renders primitives and objects stably', () => {
    expect(stringifyValue('s')).toBe('s');
    expect(stringifyValue(1)).toBe('1');
    expect(stringifyValue(null)).toBe('null');
    expect(stringifyValue({ a: 1 })).toBe('{"a":1}');
    expect(stringifyValue(undefined)).toBe('undefined');
  });
});

describe('isSecretValuedAttribute (go-to-k/cdkd#7391: the generated table)', () => {
  it('names a credential the name rule cannot see', () => {
    expect(isSecretValuedAttribute('AWS::IVS::IngestConfiguration', 'StreamKey')).toBe(true);
    expect(isSecretValuedAttribute('AWS::ManagedBlockchain::Accessor', 'BillingToken')).toBe(true);
    // The rows the hand list held keep their verdict.
    expect(isSecretValuedAttribute('AWS::AppSync::ApiKey', 'ApiKey')).toBe(true);
    expect(isSecretValuedAttribute('AWS::AppSync::ApiKey', 'ApiKeyId')).toBe(true);
    expect(
      isSecretValuedAttribute('AWS::EC2::IpamExternalResourceVerificationToken', 'TokenValue')
    ).toBe(true);
    expect(isSecretValuedAttribute('AWS::IVS::StreamKey', 'Value')).toBe(true);
  });

  it('matches a credential path, its container and anything nested under it', () => {
    const type = 'AWS::SecurityAgent::TargetDomain';
    expect(isSecretValuedAttribute(type, 'VerificationDetails.DnsTxt.Token')).toBe(true);
    expect(isSecretValuedAttribute(type, 'VerificationDetails')).toBe(true);
    expect(isSecretValuedAttribute('AWS::IVS::StreamKey', 'Value.Nested')).toBe(true);
    // A sibling sharing only a name prefix is not a container.
    expect(isSecretValuedAttribute('AWS::IVS::StreamKey', 'Val')).toBe(false);
    expect(isSecretValuedAttribute('AWS::IVS::StreamKey', 'ValueX')).toBe(false);
  });

  it('is false for ordinary attributes, unknown types and prototype keys', () => {
    expect(isSecretValuedAttribute('AWS::IVS::StreamKey', 'Arn')).toBe(false);
    expect(isSecretValuedAttribute('AWS::ApiGateway::ApiKey', 'APIKeyId')).toBe(false);
    expect(isSecretValuedAttribute('Custom::Thing', 'ClientSecret')).toBe(false);
    expect(isSecretValuedAttribute('constructor', 'name')).toBe(false);
    expect(isSecretValuedAttribute(undefined, 'StreamKey')).toBe(false);
  });
});
