import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import { outputsDependOnPendingChanges } from '../../../src/deployment/export-change-guard.js';
import { readsInPlaceMovedValue } from '../../../src/analyzer/diff-calculator/in-place-promotion.js';
import {
  SIBLING_MOVED_ATTRS,
  readsSiblingMovedValue,
} from '../../../src/analyzer/diff-calculator/sibling-moved-attrs.js';
import {
  HAND_IN_PLACE_UPDATE_REVISION_ATTRS,
  IN_PLACE_UPDATE_ATTRS_MOVED_BY,
  IN_PLACE_UPDATE_DERIVED_ATTRS,
  IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES,
  REF_READ,
} from '../../../src/analyzer/diff-calculator/shared.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8790: "may this in-place update move an exported value?" is
 * asked by the deploy's export-change guard (`outputsDependOnPendingChanges`)
 * and by `cdkd diff` (`readsInPlaceMovedValue`, plus the sibling movers the
 * preview adds, #8789). Both now call one rule, `inPlaceMoveVerdict`; this
 * property holds their wrappers together over every table type, read
 * attribute (or `Ref`), set of changed properties and value shape: the guard
 * refuses to skip an output exactly when the diff previews it as moving.
 *
 * A disagreement is a bug in either direction: the guard skipping what the
 * diff moves deploys a consumer against a stale export, and the diff missing
 * what the guard moves hides a deploy's refusal (#8789).
 */

const UP = 'Up';

const TYPES: { type: string; attrs: string[]; props: string[] }[] = (() => {
  const byType = new Map<string, { attrs: Set<string>; props: Set<string> }>();
  const entry = (type: string) => {
    let e = byType.get(type);
    if (!e) {
      e = { attrs: new Set(['Arn', 'Value', REF_READ]), props: new Set(['Value', 'Description']) };
      byType.set(type, e);
    }
    return e;
  };
  for (const [type, attrs] of Object.entries(IN_PLACE_UPDATE_DERIVED_ATTRS)) {
    for (const attr of attrs) entry(type).attrs.add(attr);
  }
  for (const [type, prefixes] of Object.entries(IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES)) {
    for (const prefix of prefixes) entry(type).attrs.add(`${prefix}Key`);
  }
  for (const [type, attrs] of Object.entries(HAND_IN_PLACE_UPDATE_REVISION_ATTRS)) {
    for (const attr of attrs) entry(type).attrs.add(attr);
  }
  for (const [type, byAttr] of Object.entries(IN_PLACE_UPDATE_ATTRS_MOVED_BY)) {
    for (const [attr, props] of Object.entries(byAttr)) {
      entry(type).attrs.add(attr);
      for (const prop of props) entry(type).props.add(prop);
    }
  }
  for (const [type, byAttr] of Object.entries(SIBLING_MOVED_ATTRS)) {
    for (const attr of Object.keys(byAttr)) entry(type).attrs.add(attr);
  }
  for (const type of [
    'AWS::SSM::Parameter',
    'AWS::DynamoDB::Table',
    'Custom::Thing',
    'AWS::CloudFormation::CustomResource',
  ]) {
    entry(type);
  }
  return [...byType].map(([type, e]) => ({ type, attrs: [...e.attrs], props: [...e.props] }));
})();

const SHAPES = ['getAtt', 'getAttString', 'join', 'sub', 'ref'] as const;

function valueOf(shape: (typeof SHAPES)[number], attr: string): unknown {
  if (attr === REF_READ || shape === 'ref') {
    return shape === 'sub' ? { 'Fn::Sub': `\${${UP}}-y` } : { Ref: UP };
  }
  switch (shape) {
    case 'getAtt':
      return { 'Fn::GetAtt': [UP, attr] };
    case 'getAttString':
      return { 'Fn::GetAtt': `${UP}.${attr}` };
    case 'join':
      return { 'Fn::Join': ['', [{ 'Fn::GetAtt': [UP, attr] }, '-x']] };
    case 'sub':
      return { 'Fn::Sub': `\${${UP}.${attr}}-y` };
  }
}

const caseArb = fc
  .constantFrom(...TYPES)
  .chain(({ type, attrs, props }) =>
    fc.record({
      type: fc.constant(type),
      attr: fc.constantFrom(...attrs),
      changed: fc.subarray(props, { minLength: 1 }),
      shape: fc.constantFrom(...SHAPES),
      recorded: fc.boolean(),
    })
  );

describe('export-change guard vs diff: one in-place move rule (go-to-k/cdkd#8790)', () => {
  it('the guard keeps an output exactly when the diff previews it as moving', () => {
    let compared = 0;
    let moved = 0;
    let notMoved = 0;
    fc.assert(
      fc.property(caseArb, ({ type, attr, changed, shape, recorded }) => {
        const value = valueOf(shape, attr);
        const change: ResourceChange = {
          logicalId: UP,
          changeType: 'UPDATE',
          resourceType: type,
          propertyChanges: changed.map((path) => ({
            path,
            oldValue: 'old',
            newValue: 'new',
            requiresReplacement: false,
          })),
        };
        const changes = new Map([[UP, change]]);
        const state = {
          version: 2,
          stackName: 'Producer',
          region: 'us-east-1',
          resources: {
            [UP]: {
              physicalId: 'up-id',
              resourceType: type,
              properties: Object.fromEntries(changed.map((p) => [p, 'old'])),
              attributes: recorded
                ? { Arn: 'arn:aws:x:us-east-1:123456789012:up', [attr]: 'recorded' }
                : {},
            },
          },
          outputs: {},
          lastModified: 0,
        } as unknown as StackState;
        const template: CloudFormationTemplate = {
          Resources: { [UP]: { Type: type, Properties: {} } },
          Outputs: { Out: { Value: value, Export: { Name: 'Producer:Out' } } },
        };

        const guard = outputsDependOnPendingChanges(template, changes, state, {});
        const diff =
          readsInPlaceMovedValue(value, changes, {}, (id) => state.resources[id]?.attributes) ||
          readsSiblingMovedValue(value, changes, template, state);
        compared++;
        if (diff) moved++;
        else notMoved++;
        expect({ type, attr, changed, shape, guard }).toEqual({
          type,
          attr,
          changed,
          shape,
          guard: diff,
        });
      }),
      { numRuns: 3000 }
    );
    expect(compared).toBeGreaterThan(1000);
    expect(moved).toBeGreaterThan(100);
    expect(notMoved).toBeGreaterThan(100);
  });
});
