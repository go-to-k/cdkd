/**
 * go-to-k/cdkd#7388: the credential attributes a record holds so that
 * `Fn::GetAtt` can serve them are display needles for `cdkd state show` /
 * `state resources` and `cdkd diff`, judged by the attribute's dotted path.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  credentialAttributeLeavesOf,
  credentialAttributeLeavesOfState,
  displaySecretSegmentsOfState,
  secretSegmentsOfState,
  withSecretPhysicalIdsMaskedInState,
} from '../../../src/provisioning/secret-physical-id.js';

const KEY_SECRET = 'test-only-secret-access-key-value-000001';

const accessKey = {
  physicalId: 'key-id-example-0001',
  resourceType: 'AWS::IAM::AccessKey',
  properties: { UserName: 'u' },
  attributes: { Id: 'key-id-example-0001', SecretAccessKey: KEY_SECRET },
};

describe('credentialAttributeLeavesOf (go-to-k/cdkd#7388)', () => {
  it('returns a credential-named attribute and leaves the public id out', () => {
    expect(credentialAttributeLeavesOf(accessKey)).toEqual([KEY_SECRET]);
  });

  it('judges a nested or dotted attribute by its full path', () => {
    const record = {
      resourceType: 'AWS::RDS::DBInstance',
      attributes: {
        'Endpoint.Address': 'db.example.com',
        MasterUserSecret: {
          SecretArn: 'arn:aws:secretsmanager:us-east-1:1:secret:rds-AbC',
          KmsKeyId: 'key-1',
        },
        'UserPoolClient.ClientSecret': 'client-secret-value-0123456789',
        Nested: { Password: 'nested-password-value', PasswordPolicy: 'strict' },
        ClientSecrets: ['client-secret-in-a-list-0001'],
        SecretArn: ['arn:aws:secretsmanager:us-east-1:1:secret:list-AbC'],
      },
    };
    expect(credentialAttributeLeavesOf(record).sort()).toEqual(
      ['client-secret-value-0123456789', 'nested-password-value', 'client-secret-in-a-list-0001'].sort()
    );
  });

  it('reads a type-declared secret attribute whose name looks harmless', () => {
    const record = {
      resourceType: 'AWS::IVS::StreamKey',
      attributes: { Value: 'sk_us-east-1_streamkeyvalue', Arn: 'arn:aws:ivs:x' },
    };
    expect(credentialAttributeLeavesOf(record)).toEqual(['sk_us-east-1_streamkeyvalue']);
    // Below a type-declared attribute a member counts too, but only from the
    // name-judged floor: it can be any value (go-to-k/cdkd#7391).
    expect(
      credentialAttributeLeavesOf({
        resourceType: 'AWS::IVS::StreamKey',
        attributes: { Value: { Part: ['abcd', 'nested-stream-key-0001'] } },
      })
    ).toEqual(['nested-stream-key-0001']);
  });

  it('skips the mask, short values and malformed containers', () => {
    expect(credentialAttributeLeavesOf({ attributes: { ClientSecret: '***' } })).toEqual([]);
    expect(credentialAttributeLeavesOf({ attributes: { ClientSecret: 'ab' } })).toEqual([]);
    expect(credentialAttributeLeavesOf({ attributes: { SecretEnabled: 'true-ish-15char' } })).toEqual([]);
    // The name floor is 16: exactly 16 counts, 15 does not.
    expect(credentialAttributeLeavesOf({ attributes: { ClientSecret: 'a'.repeat(16) } })).toEqual([
      'a'.repeat(16),
    ]);
    expect(credentialAttributeLeavesOf({ attributes: ['x'] })).toEqual([]);
    expect(credentialAttributeLeavesOf(null)).toEqual([]);
  });

  it('walks resources, orphans and superseded copies of a state', () => {
    const state = {
      resources: { K: accessKey },
      orphans: [{ state: { ...accessKey, attributes: { SecretAccessKey: 'orphaned-key-secret-0001' } } }],
      supersededResources: [
        { state: { ...accessKey, attributes: { SecretAccessKey: 'superseded-key-secret-01' } } },
      ],
    };
    expect(credentialAttributeLeavesOfState(state).sort()).toEqual(
      [KEY_SECRET, 'orphaned-key-secret-0001', 'superseded-key-secret-01'].sort()
    );
  });
});

describe('cdkd state display masks a credential attribute everywhere it was copied', () => {
  it('masks the attribute and a consumer property holding it', () => {
    const state = {
      resources: {
        K: accessKey,
        S: {
          physicalId: 'arn:aws:secretsmanager:us-east-1:1:secret:s',
          resourceType: 'AWS::SecretsManager::Secret',
          properties: { SecretString: KEY_SECRET, Name: 'plain-name' },
          attributes: {},
        },
      },
    };
    expect(displaySecretSegmentsOfState(state)).toContain(KEY_SECRET);
    // `cdkd local` matches credential leaves by its own floors, not as id segments.
    expect(secretSegmentsOfState(state)).not.toContain(KEY_SECRET);
    const shown = withSecretPhysicalIdsMaskedInState(state);
    expect(JSON.stringify(shown)).not.toContain(KEY_SECRET);
    expect(shown.resources.S.properties.Name).toBe('plain-name');
    expect(shown.resources.K.attributes.Id).toBe('key-id-example-0001');
    // The record itself is untouched: `Fn::GetAtt` still reads the value.
    expect(state.resources.K.attributes.SecretAccessKey).toBe(KEY_SECRET);
  });
});
