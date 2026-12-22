/**
 * The positions a reader's template reads a create-only credential at
 * (go-to-k/cdkd#8841): a bare `Fn::GetAtt` reached through plain objects and
 * arrays has a path; one inside any other intrinsic has none (composite).
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  credentialReadsField,
  credentialReadsOf,
  journaledCredentialReads,
  templateReadsCredentialOf,
} from '../../../src/deployment/credential-reads.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const SECRET = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
const template = (properties: Record<string, unknown>): CloudFormationTemplate =>
  ({
    Resources: {
      Key: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u' } },
      Role: { Type: 'AWS::IAM::Role', Properties: {} },
      Reader: { Type: 'AWS::SSM::Parameter', Properties: properties },
    },
  }) as unknown as CloudFormationTemplate;

describe('credentialReadsOf', () => {
  it('a bare GetAtt has its path, through objects and arrays', () => {
    expect(credentialReadsOf(template({ Value: SECRET, Tags: [{ Value: SECRET }] }), 'Reader')).toEqual([
      { producer: 'Key', attribute: 'SecretAccessKey', path: ['Value'] },
      { producer: 'Key', attribute: 'SecretAccessKey', path: ['Tags', 0, 'Value'] },
    ]);
  });

  it('the dotted GetAtt form reads the same', () => {
    expect(credentialReadsOf(template({ Value: { 'Fn::GetAtt': 'Key.SecretAccessKey' } }), 'Reader')).toEqual([
      { producer: 'Key', attribute: 'SecretAccessKey', path: ['Value'] },
    ]);
  });

  it.each([
    ['Fn::Join', { 'Fn::Join': ['', ['p-', SECRET]] }],
    ['Fn::If', { 'Fn::If': ['C', SECRET, 'x'] }],
    ['Fn::Select', { 'Fn::Select': [0, [SECRET]] }],
    ['Fn::Base64', { 'Fn::Base64': SECRET }],
    ['Fn::Sub map', { 'Fn::Sub': ['${S}', { S: SECRET }] }],
    ['Fn::Sub text', { 'Fn::Sub': 'p-${Key.SecretAccessKey}' }],
  ])('inside %s the read has no path (composite)', (_label, value) => {
    expect(credentialReadsOf(template({ Value: value }), 'Reader')).toEqual([
      { producer: 'Key', attribute: 'SecretAccessKey' },
    ]);
  });

  it('a computed attribute name counts every credential attribute, composite', () => {
    const value = { 'Fn::GetAtt': ['Key', { Ref: 'AttrName' }] };
    expect(credentialReadsOf(template({ Value: value }), 'Reader')).toEqual([
      { producer: 'Key', attribute: 'SecretAccessKey', path: ['Value'] },
    ]);
  });

  it('a non-credential attribute, a non-credential producer and a Ref read nothing', () => {
    expect(
      credentialReadsOf(
        template({
          A: { 'Fn::GetAtt': ['Key', 'Arn'] },
          B: { 'Fn::GetAtt': ['Role', 'Arn'] },
          C: { Ref: 'Key' },
          D: { 'Fn::Sub': '${Key}-${Role.Arn}' },
        }),
        'Reader'
      )
    ).toEqual([]);
  });

  it('a resource absent from the template is undefined; one without Properties is empty', () => {
    const t = template({});
    expect(credentialReadsOf(t, 'Missing')).toBeUndefined();
    expect(credentialReadsOf(undefined, 'Reader')).toBeUndefined();
    expect(credentialReadsOf(t, 'Role')).toEqual([]);
  });
});

describe('templateReadsCredentialOf / credentialReadsField', () => {
  it('true only when another resource reads the producer credential', () => {
    expect(templateReadsCredentialOf(template({ Value: SECRET }), 'Key')).toBe(true);
    expect(templateReadsCredentialOf(template({ Value: { 'Fn::GetAtt': ['Key', 'Arn'] } }), 'Key')).toBe(false);
    expect(templateReadsCredentialOf(template({ Value: SECRET }), 'Role')).toBe(false);
    expect(templateReadsCredentialOf(undefined, 'Key')).toBe(false);
  });

  it('the field is present (even empty) exactly when the template has the resource', () => {
    expect(credentialReadsField(template({}), 'Reader')).toEqual({ credentialReads: [] });
    expect(credentialReadsField(template({}), 'Missing')).toEqual({});
  });
});

describe('journaledCredentialReads', () => {
  it('reads a well-formed field', () => {
    const reads = [
      { producer: 'Key', attribute: 'SecretAccessKey', path: ['Value', 0] },
      { producer: 'Key', attribute: 'SecretAccessKey' },
    ];
    expect(journaledCredentialReads({ credentialReads: reads })).toEqual(reads);
    expect(journaledCredentialReads({ credentialReads: [] })).toEqual([]);
  });

  it.each([
    ['absent', undefined],
    ['not an array', { producer: 'Key' }],
    ['a null entry', [null]],
    ['no producer', [{ attribute: 'SecretAccessKey' }]],
    ['a numeric attribute', [{ producer: 'Key', attribute: 1 }]],
    ['a path of objects', [{ producer: 'Key', attribute: 'SecretAccessKey', path: [{}] }]],
    ['a string path', [{ producer: 'Key', attribute: 'SecretAccessKey', path: 'Value' }]],
  ])('%s is unknown (undefined)', (_label, field) => {
    expect(journaledCredentialReads({ credentialReads: field })).toBeUndefined();
  });
});
