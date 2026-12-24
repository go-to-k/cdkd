/**
 * go-to-k/cdkd#9086: only a replacement that a `NoEcho` re-check alone raises may be left out of
 * the question asked before the deploy. Every other cause keeps it there.
 */
import { describe, it, expect } from 'vite-plus/test';
import { recheckOnlyReplacements } from '../../../src/analyzer/recheck-only-replacements.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

const row = (path: string, flags: Partial<PropertyChange> = {}): PropertyChange => ({
  path,
  oldValue: 'a',
  newValue: 'b',
  requiresReplacement: true,
  ...flags,
});
const recheck = { inPlacePropagated: true, noEchoPromoted: true } as const;
const propagated = { replacementPropagated: true } as const;
const update = (
  logicalId: string,
  propertyChanges: PropertyChange[],
  more: Partial<ResourceChange> = {}
): ResourceChange => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: 'AWS::Test::Thing',
  propertyChanges,
  ...more,
});
const template = {
  Resources: {
    A: { Type: 'AWS::Test::Thing', Properties: { Name: { Ref: 'Hidden' }, Other: 'x' } },
    B: { Type: 'AWS::Test::Thing', Properties: { Name: { Ref: 'A' } } },
    C: { Type: 'AWS::Test::Thing', Properties: { Name: { 'Fn::Sub': '${B}-${D}' } } },
    D: { Type: 'AWS::Test::Thing', Properties: { Name: 'd' } },
  },
} as unknown as CloudFormationTemplate;
const find = (changes: ResourceChange[], targets: string[] = [], type = 'AWS::Test::Thing') =>
  recheckOnlyReplacements({
    changes,
    template,
    targets: new Set(targets),
    records: Object.fromEntries(
      changes.map((c) => [c.logicalId, { resourceType: type } as ResourceState])
    ),
  });
const A = update('A', [row('Name', recheck)]);
const B = update('B', [row('Name', propagated)]);
const C = update('C', [row('Name', propagated)]);

describe('recheckOnlyReplacements', () => {
  it('follows readers of readers, and records what each one reads', () => {
    const found = find([A, B, C]);
    expect([...found.keys()]).toEqual(['A', 'B', 'C']);
    expect([...found.get('B')!]).toEqual(['A']);
    expect([...found.get('C')!]).toEqual(['B']);
  });

  it('keeps an edit that updates in place beside the re-check', () => {
    const edited = update('A', [row('Name', recheck), row('Other', { requiresReplacement: false })]);
    expect(find([edited]).has('A')).toBe(true);
  });

  const REFUSED: Array<[string, ResourceChange[], string[]?, string?]> = [
    ['a template edit that replaces', [update('A', [row('Name', recheck), row('Other')])]],
    ['an update policy', [update('A', [row('Name', { ...recheck, updatePolicyReplacement: true })])]],
    ['a provider that cannot update', [update('A', A.propertyChanges!, { providerReplacement: 'x' } as never)]],
    ['a recreate target', [A], ['A']],
    ['another recorded type', [A], [], 'AWS::Test::Old'],
    ['a nested stack', [update('A', A.propertyChanges!, { resourceType: 'AWS::CloudFormation::Stack' })], [], 'AWS::CloudFormation::Stack'],
    ...['AWS::CloudFormation::CustomResource', 'Custom::Thing', 'AWS::Route53::RecordSet'].map(
      (type): [string, ResourceChange[], string[], string] => [
        `${type}, which can be replaced inside an update`,
        [update('A', A.propertyChanges!, { resourceType: type })],
        [],
        type,
      ]
    ),
    ['a propagated row with no replaced upstream', [update('A', [row('Name', propagated)])]],
  ];
  it.each(REFUSED)('refuses %s', (_name, changes, targets, type) => {
    expect(find(changes, targets, type).size).toBe(0);
  });

  it.each([
    ['replaced by an edit', update('D', [row('Name')])],
    ['deleted', update('D', [], { changeType: 'DELETE' })],
    ['created', update('D', [], { changeType: 'CREATE' })],
  ])('refuses a reader that also reads a resource that is %s, and keeps the rest', (_name, d) => {
    expect([...find([A, B, C, d]).keys()]).toEqual(['A', 'B']);
  });

  it('refuses the readers of a refused one', () => {
    expect(find([A, B, C], ['A']).size).toBe(0);
  });
});
