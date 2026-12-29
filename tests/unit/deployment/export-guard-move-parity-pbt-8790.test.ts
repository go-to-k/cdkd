import { UNMEASURED_IN_PLACE_ATTRS } from '../../../src/analyzer/diff-calculator/in-place-cc-derived-attrs.generated.js';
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
  for (const [type, attrs] of Object.entries(UNMEASURED_IN_PLACE_ATTRS)) {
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

/** The recorded `Arn`'s IAM path, or no recorded `Arn`. */
const RECORDED_PATHS = [undefined, '/', '/team/'] as const;

function recordedArnOf(type: string, path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  const kind = type === 'AWS::IAM::Group' ? 'group' : 'user';
  return `arn:aws:iam::123456789012:${kind}${path}up`;
}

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

const isCustom = (type: string): boolean =>
  type.startsWith('Custom::') || type === 'AWS::CloudFormation::CustomResource';

/** Each type with only the attributes of one rare arm, drawn beside the uniform draw. */
const focused = (pick: (type: string, attr: string) => boolean): typeof TYPES =>
  TYPES.map(({ type, attrs, props }) => ({
    type,
    attrs: attrs.filter((attr) => pick(type, attr)),
    props,
  })).filter(({ attrs }) => attrs.length > 0);

const PREFIX_CASES = focused(
  (type, attr) =>
    Object.hasOwn(IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES, type) &&
    IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES[type]!.some((p) => attr.startsWith(p))
);
const MOVE_TEST_CASES = focused((type, attr) => hasAttr(IN_PLACE_UPDATE_ATTR_MOVE_TESTS, type, attr));
const SIBLING_CASES = focused((type, attr) => simpleMoverOf(type, attr) !== undefined);
const CUSTOM_CASES = TYPES.filter(({ type }) => isCustom(type));

function hasAttr(
  table: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  type: string,
  attr: string
): boolean {
  return Object.hasOwn(table, type) && Object.hasOwn(table[type]!, attr);
}

const caseArb = fc
  .oneof(
    { arbitrary: fc.constantFrom(...TYPES), weight: 4 },
    { arbitrary: fc.constantFrom(...PREFIX_CASES), weight: 1 },
    { arbitrary: fc.constantFrom(...MOVE_TEST_CASES), weight: 1 },
    { arbitrary: fc.constantFrom(...SIBLING_CASES), weight: 1 },
    { arbitrary: fc.constantFrom(...CUSTOM_CASES), weight: 1 }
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
      recordedPath: fc.constantFrom(...RECORDED_PATHS),
      withMover: fc.boolean(),
    })
  );

type Case = typeof caseArb extends fc.Arbitrary<infer T> ? T : never;

/** Both sides' verdicts for one generated producer. */
function verdicts({ type, attr, changed, shape, recordedPath, withMover }: Case) {
  const value = valueOf(shape, attr);
  // One row per path, as the diff emits.
  const rows = [...new Map(changed.map((c) => [c.path, c])).values()];
  const changes = new Map<string, ResourceChange>([
    [
      UP,
      {
        logicalId: UP,
        changeType: 'UPDATE',
        resourceType: type,
        propertyChanges: rows.map((c) => ({ ...c, requiresReplacement: false })),
      },
    ],
  ]);
  const recordedArn = recordedArnOf(type, recordedPath);
  // The read attribute's recorded value first: `Arn` must stay the ARN.
  const attributes: Record<string, unknown> =
    recordedArn === undefined ? {} : { [attr]: 'recorded', Arn: recordedArn };
  const template: CloudFormationTemplate = {
    Resources: { [UP]: { Type: type, Properties: {} } },
    Outputs: { Out: { Value: value, Export: { Name: 'Producer:Out' } } },
  };
  const mover = withMover ? simpleMoverOf(type, attr) : undefined;
  if (mover !== undefined) {
    const [moverType, path] = mover;
    template.Resources['Mover'] = { Type: moverType, Properties: { [path]: { Ref: UP } } };
    changes.set('Mover', { logicalId: 'Mover', changeType: 'CREATE', resourceType: moverType });
  }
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
  const guard = outputsDependOnPendingChanges(template, changes, state, {});
  const diff =
    readsInPlaceMovedValue(value, changes, {}, (id) => state.resources[id]?.attributes) ||
    readsSiblingMovedValue(value, changes, template, state);
  return { value, rows, attributes, mover, guard, diff };
}

/** go-to-k/cdkd#7575: a declared path equal to the recorded ARN's moves nothing. */
const IAM_PATH_KEPT: Case[] = (['AWS::IAM::User', 'AWS::IAM::Group'] as const).flatMap((type) =>
  (['getAtt', 'sub'] as const).map((shape) => ({
    type,
    attr: 'Arn',
    changed: [{ path: 'Path', oldValue: undefined, newValue: '/team/' }],
    shape,
    recordedPath: '/team/' as const,
    withMover: false,
  }))
);

describe('export-change guard vs diff: one in-place move rule (go-to-k/cdkd#8790)', () => {
  it('the guard keeps an output exactly when the diff previews it as moving', () => {
    const seen = {
      moved: 0,
      notMoved: 0,
      noEdits: 0,
      customResource: 0,
      afterUpdate: 0,
      prefix: 0,
      movedByProperty: 0,
      movedByPropertyKept: 0,
      keptByRecordedArn: 0,
      siblingMoved: 0,
    };
    fc.assert(
      fc.property(caseArb, (c) => {
        const { rows, attributes, mover, guard, diff } = verdicts(c);
        const read = c.shape === 'ref' ? REF_READ : c.attr;
        const paths = new Set(rows.map((r) => r.path));
        if (diff) seen.moved++;
        else seen.notMoved++;
        if (rows.length === 0) seen.noEdits++;
        if (isCustom(c.type)) {
          seen.customResource++;
        } else if (
          inPlaceMoveVerdict(
            c.type,
            new Set([read]),
            paths,
            (prop) => rows.find((r) => r.path === prop),
            () => attributes
          ) === 'after-update'
        ) {
          seen.afterUpdate++;
        }
        if (
          Object.hasOwn(IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES, c.type) &&
          IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES[c.type]!.some((p) => read.startsWith(p))
        ) {
          seen.prefix++;
        }
        // A named property of the attribute changed: the move test decides.
        const movingProps = hasAttr(IN_PLACE_UPDATE_ATTRS_MOVED_BY, c.type, read)
          ? IN_PLACE_UPDATE_ATTRS_MOVED_BY[c.type]![read]!
          : undefined;
        if (movingProps !== undefined && [...movingProps].some((p) => paths.has(p))) {
          seen.movedByProperty++;
          if (!diff) seen.movedByPropertyKept++;
          const pathRow = rows.find((r) => r.path === 'Path');
          if (
            !diff &&
            c.recordedPath !== undefined &&
            pathRow !== undefined &&
            pathRow.oldValue == null &&
            pathRow.newValue != null
          ) {
            seen.keptByRecordedArn++;
          }
        }
        if (mover !== undefined && diff) seen.siblingMoved++;

        expect({ case: c, read, guard }).toEqual({ case: c, read, guard: diff });
      }),
      { numRuns: 6000, examples: IAM_PATH_KEPT.map((c): [Case] => [c]) }
    );
    // A floor per input class the property claims to cover.
    expect(seen.moved + seen.notMoved).toBe(6000);
    for (const [key, floor] of [
      ['moved', 200],
      ['notMoved', 200],
      ['noEdits', 100],
      ['customResource', 100],
      ['afterUpdate', 100],
      ['prefix', 100],
      ['movedByProperty', 100],
      // About 35 are drawn, give or take 6.
      ['movedByPropertyKept', 8],
      ['keptByRecordedArn', 4],
      ['siblingMoved', 50],
    ] as const) {
      expect({ key, reached: seen[key] >= floor }).toEqual({ key, reached: true });
    }
  });

  it('an IAM path the recorded ARN already carries moves nothing, on both sides (go-to-k/cdkd#7575)', () => {
    for (const c of IAM_PATH_KEPT) {
      const { guard, diff } = verdicts(c);
      expect({ type: c.type, shape: c.shape, guard, diff }).toEqual({
        type: c.type,
        shape: c.shape,
        guard: false,
        diff: false,
      });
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
