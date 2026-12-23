/**
 * go-to-k/cdkd#4479: the default-deny trust walk, asked directly. A value the
 * parent's plan moves is previewed as unknown (go-to-k/cdkd#9031), so the tree
 * tests no longer tell whether the walk itself still refuses an untrusted
 * parameter.
 */
import { describe, expect, it } from 'vite-plus/test';
import { trustedResourceNames } from '../../../src/cli/commands/diff-recursive/trust.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::SSM::Parameter';
const names = (resources: Record<string, unknown>, trustedParameters: string[]): string[] => {
  const ids = Object.keys(resources);
  const template = {
    Resources: Object.fromEntries(
      Object.entries(resources).map(([id, Value]) => [id, { Type: TYPE, Properties: { Value } }])
    ),
  } as unknown as CloudFormationTemplate;
  const state = {
    resources: Object.fromEntries(
      ids.map((id) => [id, { physicalId: 'p', resourceType: TYPE, properties: {}, attributes: {} }])
    ),
  } as unknown as StackState;
  const changes = new Map(
    ids.map((id) => [id, { logicalId: id, resourceType: TYPE, changeType: 'NO_CHANGE' }])
  ) as unknown as Map<string, ResourceChange>;
  return [
    ...trustedResourceNames(
      template,
      state,
      changes,
      new Set(trustedParameters),
      new Set(),
      undefined
    ),
  ].sort();
};

describe('trustedResourceNames (#4479)', () => {
  it('trusts a resource reading a parameter only when the parameter is trusted', () => {
    const resources = { Literal: 'v', Reader: { Ref: 'Mode' }, Sub: { 'Fn::Sub': 'x-${Mode}' } };
    expect(names(resources, [])).toEqual(['Literal']);
    expect(names(resources, ['Mode'])).toEqual(['Literal', 'Reader', 'Sub']);
  });

  it('carries the refusal through a resource that reads an untrusted one', () => {
    const resources = { Reader: { Ref: 'Mode' }, Next: { Ref: 'Reader' } };
    expect(names(resources, [])).toEqual([]);
    expect(names(resources, ['Mode'])).toEqual(['Next', 'Reader']);
  });
});
