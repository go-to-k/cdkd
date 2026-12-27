import { describe, expect, it } from 'vite-plus/test';
import type { MaskedInputSources } from '../../../src/deployment/masked-property-fingerprints/input-walk.js';
import { nestedOutputTexts } from '../../../src/deployment/nested-output-reads.js';
import type { ResourceState } from '../../../src/types/state.js';

const REF = '{{resolve:secretsmanager:app:SecretString:long::}}';
const TEXT = `x-${REF}`;

/** Nested stack A gives `x-${Y}`, and Y is a parameter that holds a reference. */
const sources = {
  template: {
    Parameters: { Y: { Type: 'String' }, Other: { Type: 'String' } },
    Resources: {
      A: { Type: 'AWS::CloudFormation::Stack', Properties: { Parameters: { Y: { Ref: 'Y' } } } },
    },
  },
  resources: { A: { resourceType: 'AWS::CloudFormation::Stack' } },
  parameterInput: (name: string) => ({ kind: 'value', value: name === 'Y' ? REF : 'plain' }),
  childTemplate: () => ({
    identity: 'A',
    template: {
      Parameters: { Y: { Type: 'String' } },
      Resources: {},
      Outputs: { O: { Value: { 'Fn::Sub': 'x-${Y}' } } },
    },
  }),
} as unknown as MaskedInputSources;

const recorded = (text: string): Record<string, ResourceState> => ({
  A: { resourceType: 'AWS::CloudFormation::Stack', attributes: { 'Outputs.O': text } } as never,
});
const read = (
  untrimmed: Record<string, unknown> | undefined,
  text: string,
  masked?: string
): unknown =>
  nestedOutputTexts(
    sources,
    { Y: REF, Other: 'plain' },
    untrimmed,
    recorded(text),
    masked === undefined ? undefined : new Map([['A', new Map([['Outputs.O', masked]])]])
  )('A', 'Outputs.O');

describe('the text a masked nested output is written from, beside a trimmed parameter', () => {
  it('is given where no parameter it reads was trimmed', () => {
    expect(read(undefined, '***')).toBe(TEXT);
    expect(read({ Y: REF, Other: 'plain\n' }, '***')).toBe(TEXT);
  });

  it('keeps the whitespace the record shows', () => {
    expect(read({ Y: `${REF}\n`, Other: 'plain' }, `${TEXT}\n`)).toBe(`${TEXT}\n`);
    expect(read({ Y: `${REF}\n`, Other: 'plain' }, '***', `${TEXT}\n`)).toBe(`${TEXT}\n`);
  });

  it('is not given where the record does not show which text AWS holds', () => {
    expect(read({ Y: `${REF}\n`, Other: 'plain' }, '***')).toBeUndefined();
    expect(read({ Y: `${REF}\n`, Other: 'plain' }, '***', 'x-plain-secret-value\n')).toBeUndefined();
  });
});
