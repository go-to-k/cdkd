import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import { outputsDependOnPendingChanges } from '../../../src/deployment/export-change-guard.js';
import {
  inPlaceMoveVerdict,
  readsInPlaceMovedValue,
} from '../../../src/analyzer/diff-calculator/in-place-promotion.js';
import {
  SIBLING_MOVED_ATTRS,
  readsSiblingMovedValue,
} from '../../../src/analyzer/diff-calculator/sibling-moved-attrs.js';
import {
  HAND_IN_PLACE_UPDATE_REVISION_ATTRS,
  IN_PLACE_UPDATE_ATTRS_MOVED_BY,
  IN_PLACE_UPDATE_ATTR_MOVE_TESTS,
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
 *
 * Values are drawn from the per-attribute move tests' domains (an IAM path
 * kept or moved against the recorded ARN, a principal list's length, a
 * stream specification) so their "kept" branch is reached, and the record's
 * attributes are wired through on both sides. A bug INSIDE the shared rule
 * moves both sides together: the per-arm unit tests own that.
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

/** Old and new values from the move tests' domains, `undefined` for an absent side. */
const VALUES: unknown[] = [
  undefined,
  '/',
  '/team/',
  'old',
  'new',
  ['r1'],
  ['r1', 'r2'],
  { StreamEnabled: true, StreamViewType: 'NEW_IMAGE' },
  { StreamEnabled: true, StreamViewType: 'KEYS_ONLY' },
  { StreamEnabled: false },
];

/** A recorded `Arn` at the root path or under `/team/`, or none. */
const RECORDED_ARNS = [
  undefined,
  'arn:aws:iam::123456789012:user/up',
  'arn:aws:iam::123456789012:user/team/up',
];

/** The rare arms' types, drawn more often than a uniform draw over every table type would. */
const RARE_TYPES = TYPES.filter(
  ({ type }) =>
    Object.hasOwn(IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES, type) ||
    Object.hasOwn(IN_PLACE_UPDATE_ATTR_MOVE_TESTS, type) ||
    Object.hasOwn(SIBLING_MOVED_ATTRS, type) ||
    type.startsWith('Custom::') ||
    type === 'AWS::CloudFormation::CustomResource'
);

const caseArb = fc
  .oneof(
    { arbitrary: fc.constantFrom(...TYPES), weight: 3 },
    { arbitrary: fc.constantFrom(...RARE_TYPES), weight: 1 }
  )
  .chain(({ type, attrs, props }) =>
    fc.record({
      type: fc.constant(type),
      attr: fc.constantFrom(...attrs),
      changed: fc.array(
        fc.record({
          path: fc.constantFrom(...props),
          oldValue: fc.constantFrom(...VALUES),
          newValue: fc.constantFrom(...VALUES),
        }),
        { maxLength: 3 }
      ),
      shape: fc.constantFrom(...SHAPES),
      recordedArn: fc.constantFrom(...RECORDED_ARNS),
    })
  );

type Case = typeof caseArb extends fc.Arbitrary<infer T> ? T : never;

const hasAttr = (
  table: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  type: string,
  attr: string
): boolean => Object.hasOwn(table, type) && Object.hasOwn(table[type]!, attr);

describe('export-change guard vs diff: one in-place move rule (go-to-k/cdkd#8790)', () => {
  it('the guard keeps an output exactly when the diff previews it as moving', () => {
    const seen = {
      compared: 0,
      moved: 0,
      notMoved: 0,
      noEdits: 0,
      customResource: 0,
      afterUpdate: 0,
      prefix: 0,
      movedByProperty: 0,
      movedByPropertyKept: 0,
      siblingMoved: 0,
    };
    fc.assert(
      fc.property(caseArb, ({ type, attr, changed, shape, recordedArn }) => {
        const value = valueOf(shape, attr);
        // One row per path, as the diff emits.
        const rows = [...new Map(changed.map((c) => [c.path, c])).values()];
        const change: ResourceChange = {
          logicalId: UP,
          changeType: 'UPDATE',
          resourceType: type,
          propertyChanges: rows.map((c) => ({ ...c, requiresReplacement: false })),
        };
        const changes = new Map([[UP, change]]);
        const attributes: Record<string, unknown> =
          recordedArn === undefined ? {} : { Arn: recordedArn, [attr]: 'recorded' };
        const state = {
          version: 2,
          stackName: 'Producer',
          region: 'us-east-1',
          resources: {
            [UP]: {
              physicalId: 'up-id',
              resourceType: type,
              properties: Object.fromEntries(rows.map((c) => [c.path, c.oldValue])),
              attributes,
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

        const read = shape === 'ref' ? REF_READ : attr;
        seen.compared++;
        if (diff) seen.moved++;
        else seen.notMoved++;
        if (rows.length === 0) seen.noEdits++;
        if (type.startsWith('Custom::') || type === 'AWS::CloudFormation::CustomResource') {
          seen.customResource++;
        } else if (
          inPlaceMoveVerdict(
            type,
            new Set([read]),
            new Set(rows.map((c) => c.path)),
            (prop) => rows.find((c) => c.path === prop),
            () => attributes
          ) === 'after-update'
        ) {
          seen.afterUpdate++;
        }
        if (
          Object.hasOwn(IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES, type) &&
          IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES[type]!.some((p) => read.startsWith(p))
        ) {
          seen.prefix++;
        }
        if (hasAttr(IN_PLACE_UPDATE_ATTRS_MOVED_BY, type, read) && rows.length > 0) {
          seen.movedByProperty++;
          if (hasAttr(IN_PLACE_UPDATE_ATTR_MOVE_TESTS, type, read) && !diff) {
            seen.movedByPropertyKept++;
          }
        }
        if (hasAttr(SIBLING_MOVED_ATTRS, type, read)) seen.siblingMoved++;

        expect({ type, attr: read, rows, shape, recordedArn, guard }).toEqual({
          type,
          attr: read,
          rows,
          shape,
          recordedArn,
          guard: diff,
        });
      }),
      {
        numRuns: 6000,
        // go-to-k/cdkd#7575: a newly declared path equal to the one the
        // recorded ARN carries moves nothing, which only the record's
        // attributes can tell; too rare for the random draw to reach.
        examples: (['AWS::IAM::User', 'AWS::IAM::Group'] as const).flatMap((type) =>
          (['getAtt', 'sub'] as const).map((shape): [Case] => [
            {
              type,
              attr: 'Arn',
              changed: [{ path: 'Path', oldValue: undefined, newValue: '/team/' }],
              shape,
              recordedArn: `arn:aws:iam::123456789012:${type === 'AWS::IAM::User' ? 'user' : 'group'}/team/up`,
            },
          ])
        ),
      }
    );
    // A floor per input class the property claims to cover.
    expect(seen.compared).toBe(6000);
    expect(seen.moved).toBeGreaterThan(200);
    expect(seen.notMoved).toBeGreaterThan(200);
    expect(seen.noEdits).toBeGreaterThan(100);
    for (const key of [
      'customResource',
      'afterUpdate',
      'prefix',
      'movedByProperty',
      'movedByPropertyKept',
      'siblingMoved',
    ] as const) {
      expect({ key, count: seen[key] > 10 }).toEqual({ key, count: true });
    }
  });

  it('an S3 metadata table read with MetadataConfiguration absent on both sides does not throw', () => {
    for (const attr of [
      'MetadataConfiguration.InventoryTableConfiguration.TableArn',
      'MetadataConfiguration.AnnotationTableConfiguration.TableArn',
    ]) {
      expect(
        inPlaceMoveVerdict(
          'AWS::S3::Bucket',
          new Set([attr]),
          new Set(['MetadataConfiguration']),
          () => ({ oldValue: undefined, newValue: null })
        )
      ).toBe('unchanged');
    }
  });
});
