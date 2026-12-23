import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type RedactedAttributeRead,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  findMaskedCrossStackReads,
  renderMaskedCrossStackReads,
} from '../../../src/deployment/create-only-credential-reads.js';
import { refuseRedactedAttributeReads } from '../../../src/deployment/deploy-engine/masking.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

const STACK_TYPE = 'AWS::CloudFormation::Stack';
const PARAM_TYPE = 'AWS::SSM::Parameter';
const READ = { 'Fn::GetAtt': ['Child', 'Outputs.KeySecret'] };

const template: CloudFormationTemplate = {
  Resources: {
    Child: { Type: STACK_TYPE, Properties: { TemplateURL: 'https://example.invalid/t.json' } },
    Reader: { Type: PARAM_TYPE, Properties: { Type: 'String', Value: READ } },
  },
};

const childRow = (secret: unknown): ResourceState => ({
  physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/child/1',
  resourceType: STACK_TYPE,
  properties: {},
  attributes: { 'Outputs.KeySecret': secret },
  dependencies: [],
});

describe('a new reader of a masked nested stack output (go-to-k/cdkd#8832)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver('us-east-1');
    resetAccountInfoCache();
  });

  async function find(
    secret: unknown,
    changes: Array<[string, ResourceChange['changeType']]>
  ): Promise<Awaited<ReturnType<typeof findMaskedCrossStackReads>>> {
    const resources = { Child: childRow(secret) };
    return findMaskedCrossStackReads({
      changes: new Map(
        changes.map(([id, changeType]) => [
          id,
          {
            logicalId: id,
            changeType,
            resourceType: id === 'Child' ? STACK_TYPE : PARAM_TYPE,
          } as ResourceChange,
        ])
      ),
      template,
      resolve: (node, reads: RedactedAttributeRead[]) =>
        resolver.resolve(node, {
          template,
          resources,
          redactedAttributeReads: reads,
          recordedSecretValues: new Map(),
        } as ResolverContext),
    });
  }

  it('refuses the create while the nested row does not run', async () => {
    const found = await find('***', [
      ['Child', 'NO_CHANGE'],
      ['Reader', 'CREATE'],
    ]);
    expect(found).toEqual([expect.objectContaining({ consumer: 'Reader', nestedRow: 'Child' })]);
    const text = renderMaskedCrossStackReads(found);
    expect(text).toContain('Serial property inside the nested stack');
    expect(text).not.toContain('--all');
  });

  it('refuses a ${Row.Outputs.Key} placeholder of Fn::Sub too', async () => {
    const sub = { 'Fn::Sub': 'pre-${Child.Outputs.KeySecret}' };
    const original = template.Resources!['Reader']!.Properties!['Value'];
    template.Resources!['Reader']!.Properties!['Value'] = sub;
    try {
      const found = await find('***', [
        ['Child', 'NO_CHANGE'],
        ['Reader', 'CREATE'],
      ]);
      expect(found).toEqual([expect.objectContaining({ consumer: 'Reader', nestedRow: 'Child' })]);
    } finally {
      template.Resources!['Reader']!.Properties!['Value'] = original;
    }
  });

  // The resolver dispatches on key presence: an extra key does not hide the read.
  it.each([
    ['Fn::GetAtt', { ...READ, Extra: 'x' }],
    ['Fn::Sub', { 'Fn::Sub': 'pre-${Child.Outputs.KeySecret}', Extra: 'x' }],
  ])('refuses a multi-key %s read too', async (_name, value) => {
    const original = template.Resources!['Reader']!.Properties!['Value'];
    template.Resources!['Reader']!.Properties!['Value'] = value;
    try {
      const found = await find('***', [
        ['Child', 'NO_CHANGE'],
        ['Reader', 'CREATE'],
      ]);
      expect(found).toEqual([expect.objectContaining({ consumer: 'Reader', nestedRow: 'Child' })]);
    } finally {
      template.Resources!['Reader']!.Properties!['Value'] = original;
    }
  });

  it.each([
    ['Ref beside another', { Ref: 'just text', X: READ }],
    ['Ref alone, holding the read', { Ref: READ }],
    ['Fn::GetAtt, holding the read in a list', { 'Fn::GetAtt': ['x', READ] }],
  ])('refuses a read in an Fn::Sub variable map with a variable named %s', async (_l, map) => {
    const value = { 'Fn::Sub': ['${X}${Ref}', map] };
    const original = template.Resources!['Reader']!.Properties!['Value'];
    template.Resources!['Reader']!.Properties!['Value'] = value;
    try {
      const found = await find('***', [
        ['Child', 'NO_CHANGE'],
        ['Reader', 'CREATE'],
      ]);
      expect(found).toEqual([expect.objectContaining({ consumer: 'Reader', nestedRow: 'Child' })]);
    } finally {
      template.Resources!['Reader']!.Properties!['Value'] = original;
    }
  });

  it('leaves the create alone when the nested row runs in this deploy (its child supplies the value)', async () => {
    expect(
      await find('***', [
        ['Child', 'UPDATE'],
        ['Reader', 'CREATE'],
      ])
    ).toEqual([]);
  });

  it('leaves an UPDATE of the reader to the provision (a speculative promotion may skip it)', async () => {
    expect(
      await find('***', [
        ['Child', 'NO_CHANGE'],
        ['Reader', 'UPDATE'],
      ])
    ).toEqual([]);
  });

  it('finds nothing for an output the row holds in the clear', async () => {
    expect(
      await find('public-value', [
        ['Child', 'NO_CHANGE'],
        ['Reader', 'CREATE'],
      ])
    ).toEqual([]);
  });
});

describe('the provision refusal of an UPDATE reading a masked nested output (go-to-k/cdkd#8832)', () => {
  beforeEach(() => resetAccountInfoCache());

  it('names the nested remedy, not the custom-resource causes', async () => {
    const reads: RedactedAttributeRead[] = [];
    const context = {
      template,
      resources: { Child: childRow('***') },
      redactedAttributeReads: reads,
      recordedSecretValues: new Map(),
    } as ResolverContext;
    await new IntrinsicFunctionResolver('us-east-1').resolve(READ, context);
    expect(reads).toHaveLength(1);
    let message = '';
    try {
      refuseRedactedAttributeReads('Reader', PARAM_TYPE, context);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Serial property inside the nested stack');
    expect(message).not.toContain('four ways');
  });
});
