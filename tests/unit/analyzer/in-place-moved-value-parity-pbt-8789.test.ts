import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';

/**
 * go-to-k/cdkd#8789 (recurrence of #6796): which values an in-place update
 * may move was decided twice — the same-stack promotion
 * (`promoteInPlaceAttributeDependents`) and the cross-stack producer preview —
 * and the preview's copy missed every in-place arm. Both now ask
 * `readsInPlaceMovedValue`'s rule. This property holds them together over the
 * class's input space: for any upstream type, read attribute (or `Ref`),
 * set of changed properties and value shape, a stack output reading the value
 * is previewed as moving exactly when a same-stack reader of it is promoted.
 *
 * DescribeType is refused for every type but the reader's; no AWS call is made.
 */
const mockCloudFormationSend = vi.fn((command: { input?: { TypeName?: string } }) => {
  if (command.input?.TypeName === 'AWS::Test::Reader') {
    return Promise.resolve({
      Schema: JSON.stringify({ createOnlyProperties: ['/properties/Value'] }),
    });
  }
  return Promise.reject(
    Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
      name: 'AccessDeniedException',
      $metadata: { httpStatusCode: 403, requestId: 'test-request-id' },
    })
  );
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: mockCloudFormationSend } }),
}));

import { UNMEASURED_IN_PLACE_ATTRS } from '../../../src/analyzer/diff-calculator/in-place-cc-derived-attrs.generated.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { previewProducerValues } from '../../../src/analyzer/cross-stack-preview.js';
import { readsInPlaceMovedValue } from '../../../src/analyzer/diff-calculator/in-place-promotion.js';
import {
  SIBLING_MOVED_ATTRS,
  readsSiblingMovedValue,
} from '../../../src/analyzer/diff-calculator/sibling-moved-attrs.js';
import {
  IN_PLACE_UPDATE_ATTRS_MOVED_BY,
  IN_PLACE_UPDATE_DERIVED_ATTRS,
  REF_READ,
} from '../../../src/analyzer/diff-calculator/shared.js';
import type { StackState } from '../../../src/types/state.js';

const UP = 'Up';

/** Each upstream type with the attributes and properties worth reading and changing. */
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
  for (const [type, attrs] of Object.entries(UNMEASURED_IN_PLACE_ATTRS)) {
    for (const attr of attrs) entry(type).attrs.add(attr);
  }
  for (const [type, byAttr] of Object.entries(IN_PLACE_UPDATE_ATTRS_MOVED_BY)) {
    for (const [attr, props] of Object.entries(byAttr)) {
      entry(type).attrs.add(attr);
      for (const prop of props) entry(type).props.add(prop);
    }
  }
  // An attribute a SIBLING moves (go-to-k/cdkd#8032's table).
  for (const [type, byAttr] of Object.entries(SIBLING_MOVED_ATTRS)) {
    for (const attr of Object.keys(byAttr)) entry(type).attrs.add(attr);
  }
  for (const type of ['AWS::SSM::Parameter', 'AWS::DynamoDB::Table', 'Custom::Thing', 'AWS::CloudFormation::CustomResource']) {
    entry(type);
  }
  return [...byType].map(([type, e]) => ({ type, attrs: [...e.attrs], props: [...e.props] }));
})();

/**
 * The mover of `type`'s `attr` that names its owner by a top-level property
 * (an Elastic IP association's `InstanceId`), as `[moverType, property]`.
 */
function simpleMoverOf(type: string, attr: string): [string, string] | undefined {
  const movers = Object.hasOwn(SIBLING_MOVED_ATTRS, type)
    ? SIBLING_MOVED_ATTRS[type]![attr]
    : undefined;
  const mover = movers?.find(
    (m) =>
      m.viaOwnerPath === undefined &&
      m.applies === undefined &&
      m.paths.length === 1 &&
      !m.paths[0]!.includes('.')
  );
  return mover ? [mover.moverType, mover.paths[0]!] : undefined;
}

const SIBLING_CASES: [string, string][] = Object.entries(SIBLING_MOVED_ATTRS).flatMap(
  ([type, byAttr]) =>
    Object.keys(byAttr)
      .filter((attr) => simpleMoverOf(type, attr) !== undefined)
      .map((attr): [string, string] => [type, attr])
);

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

const resolverFor =
  (state: StackState) =>
  async (value: unknown): Promise<unknown> => {
    const attrOf = (id: string, attr: string): unknown => {
      const v = state.resources[id]?.attributes?.[attr];
      if (v === undefined) throw new Error(`GetAtt ${id}.${attr} not found`);
      return v;
    };
    const resolve = async (v: unknown): Promise<unknown> => {
      if (v === null || typeof v !== 'object') return v;
      if (Array.isArray(v)) return Promise.all(v.map((item) => resolve(item)));
      const obj = v as Record<string, unknown>;
      if ('Ref' in obj && Object.keys(obj).length === 1) {
        return state.resources[obj['Ref'] as string]?.physicalId ?? obj['Ref'];
      }
      if ('Fn::GetAtt' in obj && Object.keys(obj).length === 1) {
        const ga = obj['Fn::GetAtt'];
        const [id, attr] = (
          typeof ga === 'string' ? [ga.slice(0, ga.indexOf('.')), ga.slice(ga.indexOf('.') + 1)] : ga
        ) as [string, string];
        return attrOf(id, attr);
      }
      if ('Fn::Join' in obj && Object.keys(obj).length === 1) {
        const [sep, parts] = obj['Fn::Join'] as [string, unknown];
        return ((await resolve(parts)) as unknown[]).join(sep);
      }
      if ('Fn::Sub' in obj && Object.keys(obj).length === 1) {
        return (obj['Fn::Sub'] as string).replace(/\$\{([^.}]+)(?:\.([^}]+))?\}/g, (_m, id, attr) =>
          String(attr === undefined ? state.resources[id]?.physicalId : attrOf(id, attr))
        );
      }
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(obj)) out[k] = await resolve(val);
      return out;
    };
    return resolve(value);
  };

describe('readsInPlaceMovedValue agrees with the same-stack in-place promotion (go-to-k/cdkd#8789)', () => {
  it('an output is previewed as moving exactly when a same-stack reader of its value is promoted', async () => {
    let compared = 0;
    let moved = 0;
    let movedBySibling = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constantFrom(...TYPES).chain((t) =>
            fc.record({
              type: fc.constant(t.type),
              attr: fc.constantFrom(...t.attrs),
              changed: fc.subarray(t.props),
              mover: fc.boolean(),
              shape: fc.constantFrom(...SHAPES),
            })
          ),
          // Weighted toward an attribute a sibling mover names, which the
          // uniform draw above rarely reaches.
          fc.constantFrom(...SIBLING_CASES).chain(([type, attr]) =>
            fc.record({
              type: fc.constant(type),
              attr: fc.constant(attr),
              changed: fc.subarray(TYPES.find((t) => t.type === type)!.props),
              mover: fc.boolean(),
              shape: fc.constantFrom(...SHAPES),
            })
          )
        ),
        async ({ type, attr, changed, shape, mover }) => {
          const moverOf = mover ? simpleMoverOf(type, attr) : undefined;
          // Something must change: the upstream, or a sibling mover is created.
          fc.pre(changed.length > 0 || moverOf !== undefined);
          const value = valueOf(shape, attr);
          const props = TYPES.find((t) => t.type === type)!.props;
          const attributes: Record<string, unknown> = {};
          for (const t of TYPES.find((x) => x.type === type)!.attrs) {
            if (t !== REF_READ) attributes[t] = `a-${t}`;
          }
          const state = {
            version: 1,
            stackName: 'TestStack',
            outputs: {},
            lastModified: 0,
            resources: {
              [UP]: {
                physicalId: 'up-1',
                resourceType: type,
                properties: Object.fromEntries(props.map((p) => [p, `o-${p}`])),
                attributes,
              },
            },
          } as unknown as StackState;
          const recordedValue = await resolverFor(state)(value);
          (state.resources as Record<string, unknown>)['Reader'] = {
            physicalId: 'reader-1',
            resourceType: 'AWS::Test::Reader',
            properties: { Value: recordedValue },
          };
          const template = {
            Resources: {
              [UP]: {
                Type: type,
                Properties: Object.fromEntries(
                  props.map((p) => [p, changed.includes(p) ? `n-${p}` : `o-${p}`])
                ),
              },
              Reader: { Type: 'AWS::Test::Reader', Properties: { Value: value } },
              ...(moverOf && {
                Mover: { Type: moverOf[0], Properties: { [moverOf[1]]: { Ref: UP } } },
              }),
            },
            Outputs: { Out: { Value: value, Export: { Name: 'p-out' } } },
          };
          const changes = await new DiffCalculator().calculateDiff(
            state,
            template,
            resolverFor(state)
          );
          const upstream = changes.get(UP);
          // A replaced upstream is the preview's other arm (`renewed`).
          fc.pre(!(upstream?.propertyChanges ?? []).some((pc) => pc.requiresReplacement));
          const promoted =
            changes
              .get('Reader')
              ?.propertyChanges?.some((pc) => pc.path === 'Value' && pc.inPlacePropagated === true) ===
            true;
          compared++;
          if (promoted) moved++;
          if (moverOf) movedBySibling++;
          const recordedAttributesOf = (id: string) => state.resources[id]?.attributes;
          expect(
            readsInPlaceMovedValue(value, changes, undefined, recordedAttributesOf) ||
              readsSiblingMovedValue(value, changes, template, state)
          ).toBe(promoted);
          // The preview itself, over the same changes: an output reading the
          // value answers unknown exactly when the reader was promoted.
          const preview = previewProducerValues({
            stackName: 'Producer',
            template,
            changes,
            desiredOutputs: { Out: recordedValue },
            storedOutputs: { Out: recordedValue, 'p-out': recordedValue },
            exportNameOf: new Map([['Out', 'p-out']]),
            holdsSecret: () => false,
            state,
          });
          expect(preview.exports.get('p-out')?.kind === 'unknown').toBe(promoted);
        }
      ),
      { numRuns: 300 }
    );
    // The space reaches both verdicts, so the property is not vacuous.
    expect(compared).toBeGreaterThan(100);
    expect(moved).toBeGreaterThan(10);
    expect(compared - moved).toBeGreaterThan(10);
    expect(movedBySibling).toBeGreaterThan(5);
  }, 120_000);
});
