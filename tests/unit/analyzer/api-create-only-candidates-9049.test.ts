/**
 * go-to-k/cdkd#9049 (recurrence of #7070): a property AWS sets only at create, which neither the
 * registry schema nor the service spec marks as replacing, was sent as an in-place update. Every
 * such property needs a measured verdict or a line in the unmeasured baseline.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { PROVIDER_REPLACEMENT_PLANNERS } from '../../../src/analyzer/diff-calculator/provider-replacement.js';
import { REPLACEMENT_EVIDENCE } from '../../../src/analyzer/replacement-rules/evidence.js';
import {
  UNMEASURED_DOCS_NOT_SUPPORTED_CANDIDATES,
  UNMEASURED_SPEC_REPLACEMENT_CANDIDATES,
} from '../../../src/analyzer/replacement-rules/evidence-baseline.js';
import {
  API_CREATE_ONLY_BASELINE,
  API_CREATE_ONLY_MEASURED,
  MAX_API_CREATE_ONLY_BASELINE,
  apiCreateOnlyCandidates,
  readApiCreateOnlyBaseline,
} from '../../../scripts/api-create-only-candidates.ts';
import {
  deriveApiCreateOnly,
  type CandidateSources,
  type OperationInput,
} from '../../../scripts/refresh-api-create-only-candidates.ts';

const registry = new ReplacementRulesRegistry();
const candidates = apiCreateOnlyCandidates();

function decided(key: string): boolean {
  const [type, name] = key.split('#') as [string, string];
  return (
    API_CREATE_ONLY_MEASURED.has(key) ||
    registry.isClassified(type, name) ||
    PROVIDER_REPLACEMENT_PLANNERS.get(type)?.properties.includes(name) === true ||
    REPLACEMENT_EVIDENCE.has(key) ||
    UNMEASURED_SPEC_REPLACEMENT_CANDIDATES.has(key) ||
    UNMEASURED_DOCS_NOT_SUPPORTED_CANDIDATES.has(key)
  );
}

describe('properties AWS sets only at create (go-to-k/cdkd#9049)', () => {
  it('replaces a rule group whose Capacity changes, and nothing else on it', () => {
    const replaces = (name: string, from: unknown, to: unknown) =>
      registry.requiresReplacement('AWS::WAFv2::RuleGroup', name, from, to);
    expect(replaces('Capacity', 10, 50)).toBe(true);
    expect(replaces('Description', 'a', 'b')).toBe(false);
    expect(replaces('Rules', [], [{ Name: 'r' }])).toBe(false);
  });

  it('the list names the properties earlier issues found one by one', () => {
    expect(candidates).toEqual(
      expect.arrayContaining([
        'AWS::WAFv2::RuleGroup#Capacity',
        'AWS::EC2::Volume#SnapshotId',
        'AWS::AppSync::GraphQLApi#Visibility',
        'AWS::RDS::DBProxyEndpoint#TargetRole',
      ])
    );
    expect(candidates.length).toBeGreaterThanOrEqual(300);
  });

  it('every candidate has a verdict or is named in the baseline, and the baseline names nothing else', () => {
    expect(
      readApiCreateOnlyBaseline(),
      `measure CloudFormation's outcome, or list it in ${API_CREATE_ONLY_BASELINE}`
    ).toEqual(candidates.filter((key) => !decided(key)).sort());
    expect(readApiCreateOnlyBaseline().length).toBeLessThanOrEqual(MAX_API_CREATE_ONLY_BASELINE);
  });

  it('a property measured in place, or failing on CloudFormation too, has no replacement rule', () => {
    for (const key of API_CREATE_ONLY_MEASURED.keys()) {
      const [type, name] = key.split('#') as [string, string];
      expect(candidates, key).toContain(key);
      expect(registry.requiresReplacement(type, name, 'a', 'b'), key).toBe(false);
    }
  });

  it('derives a property only when create takes it, update does not, and no schema path decides it', () => {
    const input = (...top: string[]): OperationInput => ({ top: new Set(top), deep: new Set(top) });
    const derive = (over: Partial<CandidateSources> = {}) =>
      deriveApiCreateOnly({
        properties: { 'AWS::A::B': [['Size'], ['Name'], ['Kept'], ['Tags']] },
        createOnly: {},
        conditional: {},
        readOnly: {},
        createActions: { 'AWS::A::B': ['a:CreateB'] },
        updateActions: { 'AWS::A::B': ['a:UpdateB', 'a:GetB'] },
        inputs: new Map([
          ['a:createb', input('size', 'name', 'kept', 'tags')],
          ['a:updateb', input('name')],
          ['a:getb', input('kept')],
        ]),
        ...over,
      });
    expect(derive()).toEqual({ 'AWS::A::B': ['Kept', 'Size'] });
    for (const source of ['createOnly', 'conditional', 'readOnly'] as const) {
      expect(derive({ [source]: { 'AWS::A::B': [['Size']] } })).toEqual({ 'AWS::A::B': ['Kept'] });
    }
    // A create-only member leaves the whole property undecided.
    expect(derive({ createOnly: { 'AWS::A::B': [['Size', 'X']] } })).toEqual({
      'AWS::A::B': ['Kept', 'Size'],
    });
    // The update handler's own create call is a replace, not an update.
    expect(derive({ updateActions: { 'AWS::A::B': ['a:CreateB'] } })).toEqual({});
  });
});
