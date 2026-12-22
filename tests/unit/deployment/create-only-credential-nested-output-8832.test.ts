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
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

// go-to-k/cdkd#8832: a parent resource created to read a nested stack's output
// the row holds only as `***` (the child's access key secret) is refused at
// plan, before anything is created, and told to rotate the key in the child.
// Resolved through the REAL resolver, as the deploy's plan check does.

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
