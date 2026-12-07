/**
 * `scripts/gen-credential-attributes.ts` (go-to-k/cdkd#7391): the generator
 * fails on an unclassified credential-looking attribute and on a stale row,
 * emits only `credential` rows, and the committed module is fresh against the
 * pinned `@aws-cdk/aws-service-spec`.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import {
  CREDENTIAL_DOC_PATTERN,
  OUT_FILE,
  deriveCredentialAttributes,
  matchedCredentialPaths,
  renderCredentialAttributesModule,
} from '../../../scripts/gen-credential-attributes.ts';
import {
  CREDENTIAL_ATTRIBUTE_CLASSIFICATION,
  type AttributeClassification,
} from '../../../scripts/credential-attribute-classification.ts';
import {
  loadSpec,
  type SpecTypeDefinition,
} from '../../../scripts/gen-getatt-attributes.ts';
import { CREDENTIAL_GETATT_ATTRIBUTES } from '../../../src/utils/credential-attributes.generated.js';

const str = { type: { type: 'string' } };
const noStructs = new Map<string, SpecTypeDefinition>();
const credential = (reason = 'r'): AttributeClassification => ({ verdict: 'credential', reason });
const not = (reason = 'r'): AttributeClassification => ({ verdict: 'not', reason });

describe('deriveCredentialAttributes', () => {
  it('throws on a credential-looking attribute with no classification row', () => {
    expect(() =>
      deriveCredentialAttributes(
        [{ cloudFormationType: 'AWS::X::Y', attributes: { Arn: str, StreamKey: str } }],
        { classification: new Map(), typeDefinitions: noStructs }
      )
    ).toThrow(/AWS::X::Y\.StreamKey reads like it may hold a credential/);
  });

  it('demands a row for a URL-named path, not for a SecurityGroup name (go-to-k/cdkd#7823)', () => {
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: { WebhookUrl: str, RepositoryUri: str, SecurityGroupIds: str },
    };
    expect(() =>
      deriveCredentialAttributes([resource], {
        classification: new Map([['AWS::X::Y.RepositoryUri', not()]]),
        typeDefinitions: noStructs,
      })
    ).toThrow(/AWS::X::Y\.WebhookUrl reads like it may hold a credential/);
    expect(matchedCredentialPaths([resource], noStructs).matched).toEqual([
      'AWS::X::Y.RepositoryUri',
      'AWS::X::Y.WebhookUrl',
    ]);
  });

  it('demands a row for an activation code, passcode or OTP name, not for a name that only spells "otp" across words (go-to-k/cdkd#7829)', () => {
    // Each matches only this arm (no `key`, `secret`, `url`, ... in them).
    const named = [
      'ActivationCode',
      'DevicePasscode',
      'OtpSeed',
      'MfaOTP',
      'otpSeed',
      'Otp',
      'TotpSeed',
      'TotpCode',
      'MfaTotp',
      'HotpCounter',
      'MfaTOTP',
      'totpCode',
      'user_otp',
      'mfa_totp_seed',
      'otp',
    ];
    // Names the real spec carries (or could): `otp` inside them is not a word.
    const across = [
      'SnapshotPolicyId',
      'SpotPrice',
      'RootPrefix',
      'IoTPolicy',
      'PingSlotPeriod',
      'HotplugEnabled',
      'user_hotpath',
      'Hotpot',
    ];
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: Object.fromEntries([...named, ...across].map((n) => [n, str])),
    };
    expect(matchedCredentialPaths([resource], noStructs).matched).toEqual(
      named.map((n) => `AWS::X::Y.${n}`).sort()
    );
    expect(() =>
      deriveCredentialAttributes([resource], {
        classification: new Map(named.filter((n) => n !== 'OtpSeed').map((n) => [`AWS::X::Y.${n}`, not()])),
        typeDefinitions: noStructs,
      })
    ).toThrow(/AWS::X::Y\.OtpSeed reads like it may hold a credential/);
  });

  it('demands a row for a registration, enrollment or pairing code, not for other registration names (go-to-k/cdkd#7829)', () => {
    const named = [
      'RegistrationCode',
      'EnrollmentCode',
      'EnrolmentCode',
      'PairingCode',
      'DevicePairingCode',
      'pairing_code',
    ];
    const other = ['RegistrationArn', 'RegistrationState', 'RegistrationId', 'PairingMode'];
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: Object.fromEntries([...named, ...other].map((n) => [n, str])),
    };
    expect(matchedCredentialPaths([resource], noStructs).matched).toEqual(
      named.map((n) => `AWS::X::Y.${n}`).sort()
    );
  });

  it.each([
    'Treat this value as sensitive.',
    'The code must be kept secret.',
    'Keep the token confidential.',
    'Keep it secret.',
    'Keep this value secret.',
    'Keep your activation code secret.',
    'Treat it as confidential.',
    'The code is confidential.',
  ])('demands a row for a member documented "%s" (go-to-k/cdkd#7829)', (documentation) => {
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: { Address: { type: { type: 'string' }, documentation } },
    };
    expect(matchedCredentialPaths([resource], noStructs).matched).toEqual(['AWS::X::Y.Address']);
  });

  it.each([
    'The ARN of the secret.',
    'Follows the format us-east-2a (case-sensitive).',
    'The status of automated sensitive data discovery for the account.',
    'The secret is kept in Secrets Manager.',
    'Keep track of the secret rotation.',
    'Confidential computing is enabled.',
  ])('does not demand a row for a member documented "%s"', (documentation) => {
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: { Address: { type: { type: 'string' }, documentation } },
    };
    expect(matchedCredentialPaths([resource], noStructs).matched).toEqual([]);
  });

  it('demands a row for a member its documentation calls a credential, whatever its name (go-to-k/cdkd#7823)', () => {
    const typeDefinitions = new Map<string, SpecTypeDefinition>([
      [
        '1',
        {
          $id: '1',
          properties: {
            Ingest: { type: { type: 'string' }, documentation: 'Treat the address as a credential.' },
            Region: { type: { type: 'string' }, documentation: 'The Region of the secret.' },
          },
        },
      ],
    ]);
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: {
        Details: { type: { type: 'ref', reference: { $ref: '1' } } },
        Address: { type: { type: 'string' }, documentation: 'This value is sensitive.' },
      },
    };
    expect(matchedCredentialPaths([resource], typeDefinitions).matched).toEqual([
      'AWS::X::Y.Address',
      'AWS::X::Y.Details.Ingest',
    ]);
    const table = deriveCredentialAttributes([resource], {
      classification: new Map([
        ['AWS::X::Y.Address', not()],
        ['AWS::X::Y.Details.Ingest', credential()],
      ]),
      typeDefinitions,
    });
    expect([...table]).toEqual([['AWS::X::Y', ['Details.Ingest']]]);
  });

  it('throws on a row the spec no longer yields', () => {
    expect(() =>
      deriveCredentialAttributes([{ cloudFormationType: 'AWS::X::Y', attributes: { Arn: str } }], {
        classification: new Map([['AWS::X::Y.StreamKey', credential()]]),
        typeDefinitions: noStructs,
      })
    ).toThrow(/row AWS::X::Y\.StreamKey no longer names a spec attribute/);
  });

  it('emits only credential rows, member paths included, with array steps dropped', () => {
    const typeDefinitions = new Map<string, SpecTypeDefinition>([
      ['1', { $id: '1', properties: { Token: str, TokenArn: str } }],
    ]);
    const table = deriveCredentialAttributes(
      [
        {
          cloudFormationType: 'AWS::X::Y',
          attributes: {
            Arn: str,
            KeyArn: str,
            Value: str,
            Details: {
              type: { type: 'array', element: { type: 'ref', reference: { $ref: '1' } } },
            },
          },
        },
      ],
      {
        classification: new Map([
          ['AWS::X::Y.KeyArn', not()],
          ['AWS::X::Y.Value', credential()],
          ['AWS::X::Y.Details[].Token', credential()],
          ['AWS::X::Y.Details[].TokenArn', not()],
        ]),
        typeDefinitions,
      }
    );
    expect([...table]).toEqual([['AWS::X::Y', ['Details.Token', 'Value']]]);
  });

  it('gates a free-form map / json value whatever its name, and emits it whole', () => {
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: {
        Outputs: { type: { type: 'map', element: { type: 'string' } } },
        Data: { type: { type: 'json' } },
      },
    };
    expect(() =>
      deriveCredentialAttributes([resource], {
        classification: new Map([['AWS::X::Y.<json>@Data', not()]]),
        typeDefinitions: noStructs,
      })
    ).toThrow(/AWS::X::Y\.<map>@Outputs reads like it may hold a credential/);
    const table = deriveCredentialAttributes([resource], {
      classification: new Map([
        ['AWS::X::Y.<map>@Outputs', credential()],
        ['AWS::X::Y.<json>@Data', not()],
      ]),
      typeDefinitions: noStructs,
    });
    expect([...table]).toEqual([['AWS::X::Y', ['Outputs']]]);
  });

  it('throws on a struct reference with no type definition', () => {
    expect(() =>
      deriveCredentialAttributes(
        [
          {
            cloudFormationType: 'AWS::X::Y',
            attributes: { Details: { type: { type: 'ref', reference: { $ref: '9' } } } },
          },
        ],
        { classification: new Map(), typeDefinitions: noStructs }
      )
    ).toThrow(/AWS::X::Y\.Details \(\$ref 9\) has no type definition/);
  });

  it('throws on a credential reached through a map value', () => {
    const typeDefinitions = new Map<string, SpecTypeDefinition>([
      ['1', { $id: '1', properties: { Token: str } }],
    ]);
    expect(() =>
      deriveCredentialAttributes(
        [
          {
            cloudFormationType: 'AWS::X::Y',
            attributes: {
              Things: {
                type: { type: 'map', element: { type: 'ref', reference: { $ref: '1' } } },
              },
            },
          },
        ],
        { classification: new Map([['AWS::X::Y.Things{}.Token', credential()]]), typeDefinitions }
      )
    ).toThrow(/reached through a map value/);
  });
});

describe('the reviewed classification', () => {
  it('covers exactly what the installed spec matches, each row with a reason', () => {
    const { resources, typeDefinitions } = loadSpec();
    const { matched } = matchedCredentialPaths(resources, typeDefinitions);
    expect([...CREDENTIAL_ATTRIBUTE_CLASSIFICATION.keys()].sort()).toEqual(matched);
    for (const [key, row] of CREDENTIAL_ATTRIBUTE_CLASSIFICATION) {
      expect(row.reason.trim(), key).not.toBe('');
    }
  });
});

describe('committed credential-attributes.generated.ts', () => {
  it('equals a fresh generation from the installed spec (the `--check` predicate)', () => {
    const { resources, typeDefinitions, version } = loadSpec();
    const rendered = renderCredentialAttributesModule(
      deriveCredentialAttributes(resources, { typeDefinitions }),
      version
    );
    expect(readFileSync(OUT_FILE, 'utf8')).toBe(rendered);
  });

  it('carries the credentials the hand list held and the ones #7391 measured', () => {
    // Anchors, not a count: an empty or truncated table re-opens #7391.
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::AppSync::ApiKey']).toEqual(['ApiKey', 'ApiKeyId']);
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::EC2::IpamExternalResourceVerificationToken']).toEqual(
      ['TokenValue']
    );
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::IVS::StreamKey']).toEqual(['Value']);
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::IVS::IngestConfiguration']).toEqual(['StreamKey']);
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::ManagedBlockchain::Accessor']).toEqual([
      'BillingToken',
    ]);
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::IAM::AccessKey']).toEqual(['SecretAccessKey']);
  });

  it('carries the secret-bearing webhook URLs #7823 found', () => {
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::Amplify::Webhook']).toEqual(['WebhookUrl']);
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::EventsV2::EventSource']).toEqual([
      'Details.WebhookDetails.WebhookUrl',
    ]);
  });

  it('carries the WorkSpaces Thin Client activation code #7829 found', () => {
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::WorkSpacesThinClient::Environment']).toEqual([
      'ActivationCode',
    ]);
  });

  it("the documentation arm sees the spec's own credential note on the EventsV2 webhook URL", () => {
    // Pins the arm to real spec text: the same entry under a name no name
    // pattern matches still demands a row, so a reworded note or a lost
    // documentation read fails here instead of the arm going blind.
    const { resources, typeDefinitions } = loadSpec();
    const source = resources.find((r) => r.cloudFormationType === 'AWS::EventsV2::EventSource');
    const entry = (source?.attributes as Record<string, { documentation?: unknown }> | undefined)?.[
      'Details.WebhookDetails.WebhookUrl'
    ];
    expect(typeof entry?.documentation).toBe('string');
    expect(CREDENTIAL_DOC_PATTERN.test(entry!.documentation as string)).toBe(true);
    const renamed = { cloudFormationType: 'AWS::X::Y', attributes: { Address: entry } };
    expect(matchedCredentialPaths([renamed], typeDefinitions).matched).toEqual([
      'AWS::X::Y.Address',
    ]);
  });
});
