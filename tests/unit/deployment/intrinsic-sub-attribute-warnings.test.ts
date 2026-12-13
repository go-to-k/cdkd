import { describe, expect, it, vi } from 'vite-plus/test';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';

const context: ResolverContext = {
  template: { Resources: { Bus: { Type: 'AWS::Events::EventBus', Properties: {} } } },
  resources: {
    Bus: {
      resourceType: 'AWS::Events::EventBus',
      physicalId: 'bus',
      properties: {},
      attributes: { Arn: 'the-arn' },
    },
  },
};

describe('Fn::Sub attribute lookup (#8225)', () => {
  for (const placeholder of ['Bus', 'Bus.Arn', 'Bus.Nested.Arn']) {
    for (const key of ['Bus', 'Bus.Arn', 'Bus.Nested.Arn']) {
      it(`only an exact binding of ${placeholder} by ${key} suppresses the target`, () => {
        const value = {
          'Fn::Sub': ['${' + placeholder + '}', { [key]: { Ref: 'Source' } }],
        };
        expect(new TemplateParser().extractReferences(value)).toEqual(
          new Set(key === placeholder ? ['Source'] : ['Source', 'Bus'])
        );
      });
    }
  }

  it.each(['${Bus.Arn}', ['${Bus.Arn}', {}]].map((sub) => ({ sub })))(
    'resolves $sub without a missing Ref warning',
    async ({ sub }) => {
      const resolver = new IntrinsicFunctionResolver();
      const warn = vi.spyOn(resolver.logger, 'warn');
      expect(await resolver.resolve({ 'Fn::Sub': sub }, context)).toBe('the-arn');
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it('keeps explicit substitutions ahead of attribute lookup', async () => {
    const resolver = new IntrinsicFunctionResolver();
    expect(
      await resolver.resolve({ 'Fn::Sub': ['${Bus.Arn}', { 'Bus.Arn': 'override' }] }, context)
    ).toBe('override');
  });

  it('still warns on a missing dotted Ref outside Sub', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const warn = vi.spyOn(resolver.logger, 'warn');
    await expect(resolver.resolve({ Ref: 'Absent.Arn' }, context)).rejects.toThrow(
      'Ref Absent.Arn not found'
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ref Absent.Arn not found'));
  });
});
