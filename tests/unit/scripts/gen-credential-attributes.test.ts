/**
 * `scripts/gen-credential-attributes.ts` (go-to-k/cdkd#7391): the generator
 * fails on an unclassified credential-looking attribute and on a stale row,
 * emits only `credential` rows, and the committed module is fresh against the
 * pinned `@aws-cdk/aws-service-spec`.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import {
  CREDENTIAL_NAME_PATTERN,
  OUT_FILE,
  deriveCredentialAttributes,
  matchedCredentialPaths,
  renderCredentialAttributesModule,
} from '../../../scripts/gen-credential-attributes.ts';
import {
  CREDENTIAL_ATTRIBUTE_CLASSIFICATION,
  type AttributeClassification,
} from '../../../scripts/credential-attribute-classification.ts';
import { loadSpec, type SpecTypeDefinition } from '../../../scripts/gen-getatt-attributes.ts';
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
      if (/\.<(?:map|json)>@/.test(key)) continue;
      const leaf = key.slice(key.lastIndexOf('.') + 1);
      expect(CREDENTIAL_NAME_PATTERN.test(leaf), key).toBe(true);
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
});
