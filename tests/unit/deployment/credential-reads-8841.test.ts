/**
 * Which create-only credentials a template reads (go-to-k/cdkd#8841): producer and attribute only,
 * through any intrinsic; the rollback keeps a rotated copy any started reader may hold.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  credentialReadsOf,
  outputsReadingCredentialOf,
  templateReadsCredentialOf,
} from '../../../src/deployment/credential-reads.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const SECRET = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
const READ = { producer: 'Key', attribute: 'SecretAccessKey' };
const template = (properties: Record<string, unknown>, type = 'AWS::SSM::Parameter'): CloudFormationTemplate =>
  ({
    Resources: {
      Key: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u' } },
      Role: { Type: 'AWS::IAM::Role', Properties: {} },
      Reader: { Type: type, Properties: properties },
    },
  }) as unknown as CloudFormationTemplate;

describe('credentialReadsOf', () => {
  it('one read per producer and attribute, however many sites', () => {
    expect(
      credentialReadsOf(template({ Value: SECRET, Env: { K: SECRET }, Tags: [{ Value: SECRET }] }), 'Reader')
    ).toEqual([READ]);
  });

  it('an Fn::If branch the conditions do not take reads nothing; the taken one reads', () => {
    const value = { 'Fn::If': ['C', 'x', SECRET] };
    expect(credentialReadsOf(template({ Value: value }), 'Reader', { conditions: { C: true } })).toEqual([]);
    expect(credentialReadsOf(template({ Value: value }), 'Reader', { conditions: { C: false } })).toEqual([READ]);
  });

  // The resolver dispatches on key presence, so a multi-key intrinsic still resolves and reads.
  it('a multi-key Fn::GetAtt, Fn::Sub or Fn::If reads as the resolver resolves it', () => {
    const extra = { Extra: 'x' };
    expect(credentialReadsOf(template({ Value: { ...SECRET, ...extra } }), 'Reader')).toEqual([READ]);
    expect(
      credentialReadsOf(template({ Value: { 'Fn::Sub': '${Key.SecretAccessKey}', ...extra } }), 'Reader')
    ).toEqual([READ]);
    expect(
      credentialReadsOf(template({ Value: { 'Fn::If': ['C', 'x', SECRET], ...extra } }), 'Reader', {
        conditions: { C: false },
      })
    ).toEqual([READ]);
    expect(
      credentialReadsOf(
        template({ Value: { 'Fn::GetAtt': ['Key', { Ref: 'Attr', ...extra }] } }),
        'Reader',
        { parameters: { Attr: 'SecretAccessKey' } }
      )
    ).toEqual([READ]);
    // A bound non-credential attribute reads nothing, as the resolver reads it.
    expect(
      credentialReadsOf(
        template({ Value: { 'Fn::GetAtt': ['Key', { Ref: 'Attr', ...extra }] } }),
        'Reader',
        { parameters: { Attr: 'Id' } }
      )
    ).toEqual([]);
  });

  // The resolver resolves each variable-map value on its own, whatever the variable is named.
  it.each(['Ref', 'Fn::GetAtt', 'Fn::Sub', 'Fn::If'])(
    'an Fn::Sub variable map with a variable named %s still reads each value',
    (name) => {
      const value = { 'Fn::Sub': ['${X}', { [name]: 'just text', X: SECRET }] };
      expect(credentialReadsOf(template({ Value: value }), 'Reader')).toEqual([READ]);
    }
  );

  it('an Fn::Sub placeholder its variable map shadows reads nothing', () => {
    const value = { 'Fn::Sub': ['${Key.SecretAccessKey}', { 'Key.SecretAccessKey': 'x' }] };
    expect(credentialReadsOf(template({ Value: value }), 'Reader')).toEqual([]);
  });

  it.each([
    ['Fn::GetAtt dotted', { 'Fn::GetAtt': 'Key.SecretAccessKey' }],
    ['Fn::Join', { 'Fn::Join': ['', ['p-', SECRET]] }],
    ['Fn::If', { 'Fn::If': ['C', SECRET, 'x'] }],
    ['Fn::Select', { 'Fn::Select': [0, [SECRET]] }],
    ['Fn::Base64', { 'Fn::Base64': SECRET }],
    ['Fn::Sub map', { 'Fn::Sub': ['${S}', { S: SECRET }] }],
    ['Fn::Sub text', { 'Fn::Sub': 'p-${Key.SecretAccessKey}' }],
    ['a computed attribute name', { 'Fn::GetAtt': ['Key', { Ref: 'AttrName' }] }],
  ])('%s reads the credential', (_label, value) => {
    expect(credentialReadsOf(template({ Value: value }), 'Reader')).toEqual([READ]);
  });

  it('a nested stack reads it through its Parameters', () => {
    expect(
      credentialReadsOf(template({ Parameters: { P: SECRET } }, 'AWS::CloudFormation::Stack'), 'Reader')
    ).toEqual([READ]);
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

describe('outputsReadingCredentialOf', () => {
  it('names an Output reading the credential, skipping one whose Condition is false', () => {
    const t = {
      ...template({}),
      Outputs: {
        Leak: { Value: SECRET },
        Off: { Condition: 'C', Value: SECRET },
        Arn: { Value: { 'Fn::GetAtt': ['Key', 'Arn'] } },
      },
    } as unknown as CloudFormationTemplate;
    expect(outputsReadingCredentialOf(t, 'Key', { conditions: { C: false } })).toEqual(['Leak']);
    expect(outputsReadingCredentialOf(t, 'Key', { conditions: { C: true } })).toEqual(['Leak', 'Off']);
  });
});

describe('templateReadsCredentialOf', () => {
  it('true when any other resource reads the producer; false for none or a non-credential read', () => {
    expect(templateReadsCredentialOf(template({ Value: SECRET }), 'Key')).toBe(true);
    expect(templateReadsCredentialOf(template({ Value: 'x' }), 'Key')).toBe(false);
    expect(templateReadsCredentialOf(template({ Value: { Ref: 'Key' } }), 'Key')).toBe(false);
    expect(templateReadsCredentialOf(undefined, 'Key')).toBe(false);
  });
});
