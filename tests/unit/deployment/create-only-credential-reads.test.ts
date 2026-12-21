import { describe, it, expect } from 'vite-plus/test';
import {
  findCreateOnlyCredentialReads,
  renderCreateOnlyCredentialReads,
} from '../../../src/deployment/create-only-credential-reads.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const KEY_TYPE = 'AWS::IAM::AccessKey';
const PARAM_TYPE = 'AWS::SSM::Parameter';

function keyRecord(attributes?: Record<string, unknown>): ResourceState {
  return {
    physicalId: 'AKIAEXAMPLE',
    resourceType: KEY_TYPE,
    properties: { UserName: 'u' },
    ...(attributes ? { attributes } : {}),
  } as ResourceState;
}

const MASKED = (): ResourceState => keyRecord({ SecretAccessKey: '***', Id: 'AKIAEXAMPLE' });

function consumerChange(changeType: 'CREATE' | 'UPDATE' | 'NO_CHANGE' = 'CREATE'): ResourceChange {
  return {
    logicalId: 'Param',
    changeType,
    resourceType: PARAM_TYPE,
  } as ResourceChange;
}

function keyChange(
  changeType: ResourceChange['changeType'],
  extra: Partial<ResourceChange> = {}
): ResourceChange {
  return {
    logicalId: 'Key',
    changeType,
    resourceType: KEY_TYPE,
    ...extra,
  } as ResourceChange;
}

function templateWith(value: unknown, keyType = KEY_TYPE): CloudFormationTemplate {
  return {
    Resources: {
      Key: { Type: keyType, Properties: { UserName: 'u' } },
      Param: {
        Type: PARAM_TYPE,
        Properties: { Name: '/p', Type: 'String', Value: value },
      },
    },
  };
}

function find(opts: {
  value: unknown;
  record?: ResourceState | undefined;
  consumer?: ResourceChange;
  producer?: ResourceChange;
  keyType?: string;
}): ReturnType<typeof findCreateOnlyCredentialReads> {
  const changes = new Map<string, ResourceChange>([['Param', opts.consumer ?? consumerChange()]]);
  if (opts.producer) changes.set('Key', opts.producer);
  const resources: Record<string, ResourceState> = {};
  const record = 'record' in opts ? opts.record : MASKED();
  if (record) resources['Key'] = record;
  return findCreateOnlyCredentialReads({
    changes,
    resources,
    template: templateWith(opts.value, opts.keyType),
  });
}

const OBJ = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
const EXPECTED = [
  {
    consumer: 'Param',
    producer: 'Key',
    producerType: KEY_TYPE,
    attribute: 'SecretAccessKey',
  },
];

describe('findCreateOnlyCredentialReads (go-to-k/cdkd#8832)', () => {
  it('reports an object-form Fn::GetAtt of a masked record', () => {
    expect(find({ value: OBJ })).toEqual(EXPECTED);
  });

  it('reports a string-form GetAtt "Key.SecretAccessKey"', () => {
    expect(find({ value: { 'Fn::GetAtt': 'Key.SecretAccessKey' } })).toEqual(EXPECTED);
  });

  it('reports a read inside Fn::Sub ${Key.SecretAccessKey}', () => {
    expect(find({ value: { 'Fn::Sub': 'k=${Key.SecretAccessKey}' } })).toEqual(EXPECTED);
  });

  it('reports a read nested in a Fn::Join', () => {
    expect(find({ value: { 'Fn::Join': ['', ['k=', OBJ]] } })).toEqual(EXPECTED);
  });

  it('reports one entry for a repeated read', () => {
    expect(find({ value: { 'Fn::Join': ['', [OBJ, OBJ]] } })).toEqual(EXPECTED);
  });

  it('does not report a read under Fn::If', () => {
    expect(find({ value: { 'Fn::If': ['Cond', OBJ, 'x'] } })).toEqual([]);
  });

  it('does not report when the producer is CREATEd in the plan', () => {
    expect(find({ value: OBJ, producer: keyChange('CREATE') })).toEqual([]);
  });

  it('does not report when the producer is replaced (requiresReplacement)', () => {
    expect(
      find({
        value: OBJ,
        producer: keyChange('UPDATE', {
          propertyChanges: [
            {
              path: 'Serial',
              oldValue: 1,
              newValue: 2,
              requiresReplacement: true,
            },
          ],
        }),
      })
    ).toEqual([]);
  });

  it('does not report when the producer changes Type', () => {
    expect(
      find({
        value: OBJ,
        producer: keyChange('UPDATE', { resourceType: 'AWS::IAM::Role' }),
      })
    ).toEqual([]);
  });

  it('still reports when the producer is an in-place UPDATE without replacement', () => {
    expect(
      find({
        value: OBJ,
        producer: keyChange('UPDATE', {
          propertyChanges: [
            {
              path: 'Status',
              oldValue: 'Active',
              newValue: 'Inactive',
              requiresReplacement: false,
            },
          ],
        }),
      })
    ).toEqual(EXPECTED);
  });

  it('does not report a record still holding the plaintext', () => {
    expect(
      find({
        value: OBJ,
        record: keyRecord({ SecretAccessKey: 'A'.repeat(40) }),
      })
    ).toEqual([]);
  });

  it('reports a record without the attribute (an imported key)', () => {
    expect(find({ value: OBJ, record: keyRecord({ Id: 'AKIAEXAMPLE' }) })).toEqual(EXPECTED);
    expect(find({ value: OBJ, record: keyRecord() })).toEqual(EXPECTED);
  });

  it('does not report a consumer that is NO_CHANGE', () => {
    expect(find({ value: OBJ, consumer: consumerChange('NO_CHANGE') })).toEqual([]);
  });

  it('reports an UPDATE consumer', () => {
    expect(find({ value: OBJ, consumer: consumerChange('UPDATE') })).toEqual(EXPECTED);
  });

  it('does not report a non-credential attribute (Key.Id)', () => {
    expect(find({ value: { 'Fn::GetAtt': ['Key', 'Id'] } })).toEqual([]);
    expect(find({ value: { 'Fn::Sub': '${Key.Id}' } })).toEqual([]);
  });

  it('does not report when the producer has no record', () => {
    expect(find({ value: OBJ, record: undefined })).toEqual([]);
  });

  it('takes the producer type from the template, over the record', () => {
    // Template says the producer is no longer an AccessKey: not a credential read.
    expect(find({ value: OBJ, keyType: 'AWS::SSM::Parameter' })).toEqual([]);
  });

  it('falls back to the record type when the producer left the template', () => {
    const changes = new Map<string, ResourceChange>([['Param', consumerChange()]]);
    const template: CloudFormationTemplate = {
      Resources: {
        Param: { Type: PARAM_TYPE, Properties: { Value: OBJ } },
      },
    };
    expect(
      findCreateOnlyCredentialReads({
        changes,
        resources: { Key: MASKED() },
        template,
      })
    ).toEqual(EXPECTED);
  });
});

describe('renderCreateOnlyCredentialReads (go-to-k/cdkd#8832)', () => {
  it('names consumer, producer, attribute and the Serial remedy', () => {
    const text = renderCreateOnlyCredentialReads(EXPECTED);
    expect(text).toContain('Param');
    expect(text).toContain('Key.SecretAccessKey');
    expect(text).toContain(KEY_TYPE);
    expect(text).toContain('Serial');
  });
});
