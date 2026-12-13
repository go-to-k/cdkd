import { describe, expect, it, vi } from 'vite-plus/test';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import { extractGetAttRefs } from '../../../src/analyzer/diff-calculator/in-place-promotion.js';
import { referencedLogicalIds } from '../../../src/analyzer/refactor-pairing.js';
import { substitutePhase1References } from '../../../src/cli/commands/export/phase1-references.js';
import { deployedPropertiesBlocker } from '../../../src/cli/commands/import/deployed-properties.js';
import { renameReferencesInValue } from '../../../src/state/logical-id-rename.js';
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
        const readsBus = key !== placeholder;
        const properties = { Value: value };
        const template = {
          Resources: {
            Reader: { Type: 'AWS::SSM::Parameter', Properties: properties },
            Source: { Type: 'AWS::SSM::Parameter', Properties: {} },
          },
        };
        expect(extractGetAttRefs(value).has('Bus')).toBe(readsBus);
        expect(referencedLogicalIds(template, 'Reader').has('Bus')).toBe(readsBus);
        const blocker = deployedPropertiesBlocker(properties, properties, template, template);
        expect(blocker !== undefined).toBe(readsBus);
        const exported = substitutePhase1References(
          'Reader',
          properties,
          undefined,
          {},
          (id) => id === 'Bus',
          new Set()
        );
        expect(exported.refusals.length).toBe(readsBus ? 1 : 0);
        const renamed = readsBus ? placeholder.replace('Bus', 'New') : placeholder;
        expect(renameReferencesInValue(value, new Map([['Bus', 'New']]))).toEqual({
          'Fn::Sub': ['${' + renamed + '}', { [key]: { Ref: 'Source' } }],
        });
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

  it('keeps local variables separate from renamed references at their destination', async () => {
    const value = {
      'Fn::Sub': [
        '${Bus}/${Bus.Arn}/${New.Arn}/${Old}/${Other}/${CdkdSub0}/${!Bus.Arn}',
        { Bus: 'local', 'New.Arn': 'bound', Other: 'other', CdkdSub0: 'taken' },
      ],
    };
    const renamed = renameReferencesInValue(
      value,
      new Map([
        ['Bus', 'New'],
        ['Old', 'Other'],
      ])
    );
    const resolver = new IntrinsicFunctionResolver();
    expect(
      await resolver.resolve(renamed, {
        ...context,
        template: {
          Resources: {
            New: context.template!.Resources.Bus!,
            Other: context.template!.Resources.Bus!,
          },
        },
        resources: {
          New: context.resources!.Bus!,
          Other: { ...context.resources!.Bus!, physicalId: 'id' },
        },
      })
    ).toBe('local/the-arn/bound/id/other/taken/${Bus.Arn}');
    expect(new TemplateParser().extractReferences(renamed)).toEqual(new Set(['New', 'Other']));
  });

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
