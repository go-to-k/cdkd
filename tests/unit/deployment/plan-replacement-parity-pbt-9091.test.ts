/**
 * go-to-k/cdkd#9091: the plan and the deploy decide by separate rules whether a
 * property replaces its resource. Whatever way the value is built, a move the
 * deploy's own comparison replaces for must be announced by the diff. For a property
 * AWS never returns, nothing is announced where no visible part can move.
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { resolvedCreateOnlyMove } from '../../../src/analyzer/diff-calculator/resolved-create-only-move.js';
import type { DiffScalarConversion } from '../../../src/deployment/scalar-coerce.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const PARAMETER = 'AWS::SSM::Parameter';
const LT = 'AWS::EC2::LaunchTemplate';
const HIDDEN = '***';

/** What a leaf reads: its template, and what it resolves to before and after the deploy. */
interface Leaf {
  readonly value: unknown;
  readonly before: string;
  readonly after: string;
}
const LEAVES: Record<string, Leaf> = {
  literal: { value: 'lit', before: 'lit', after: 'lit' },
  unchanged: { value: { 'Fn::GetAtt': ['Still', 'Value'] }, before: 's', after: 's' },
  publicParameter: { value: { Ref: 'Public' }, before: 'pub', after: 'pub' },
  updated: { value: { 'Fn::GetAtt': ['Up', 'LatestVersionNumber'] }, before: '1', after: '2' },
  replaced: { value: { Ref: 'Replaced' }, before: 'old', after: 'new' },
  hidden: { value: { Ref: 'Hidden' }, before: HIDDEN, after: HIDDEN },
  echo: { value: { 'Fn::GetAtt': ['Holder', 'Value'] }, before: HIDDEN, after: HIDDEN },
};

/** A record holds a string with a hidden part as one mask. */
const joined = (parts: readonly string[], glue: string): string =>
  parts.includes(HIDDEN) ? HIDDEN : parts.join(glue);

const leaf = fc.constantFrom(...Object.values(LEAVES));
const string = fc.oneof(
  { weight: 3, arbitrary: leaf },
  fc.array(leaf, { minLength: 1, maxLength: 3 }).map((parts): Leaf => ({
    value: { 'Fn::Join': ['-', parts.map((p) => p.value)] },
    before: joined(parts.map((p) => p.before), '-'),
    after: joined(parts.map((p) => p.after), '-'),
  })),
  fc.tuple(leaf, leaf, fc.boolean()).map(([a, b, unused]): Leaf => ({
    value: { 'Fn::Sub': [unused ? '${a}' : '${a}/${b}', { a: a.value, b: b.value }] },
    before: joined(unused ? [a.before] : [a.before, b.before], '/'),
    after: joined(unused ? [a.after] : [a.after, b.after], '/'),
  }))
);
const chosen = fc.oneof(
  { weight: 2, arbitrary: string },
  fc.tuple(string, string, fc.boolean()).map(([a, b, use]): Leaf => ({
    value: { 'Fn::If': [use ? 'Yes' : 'No', a.value, b.value] },
    before: (use ? a : b).before,
    after: (use ? a : b).after,
  })),
  fc
    .tuple(fc.array(string, { minLength: 1, maxLength: 3 }), fc.nat({ max: 2 }))
    .map(([items, at]): Leaf => {
      const index = at % items.length;
      return {
        value: { 'Fn::Select': [index, items.map((item) => item.value)] },
        before: items[index]!.before,
        after: items[index]!.after,
      };
    })
);

/** One property of each kind the two sides treat differently. */
const PROPERTIES = [
  { type: 'AWS::EC2::Instance', path: ['LaunchTemplate'], members: ['LaunchTemplateName', 'Version'], writeOnly: true },
  { type: 'AWS::DataSync::LocationS3', path: ['S3BucketArn'], members: undefined, writeOnly: true },
  { type: 'AWS::EC2::EIPAssociation', path: ['InstanceId'], members: undefined, writeOnly: false },
  { type: 'AWS::KinesisFirehose::DeliveryStream', path: ['KinesisStreamSourceConfiguration'], members: ['KinesisStreamARN', 'RoleARN'], writeOnly: true },
] as const;

const recordOf = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>,
  attributes: Record<string, unknown> = {}
) => ({ resourceType, physicalId, properties, attributes });

async function announced(
  type: string,
  key: string,
  value: unknown,
  before: unknown,
  resolved: ReadonlyMap<string, unknown>
): Promise<boolean> {
  const state = {
    version: 1,
    stackName: 'S',
    outputs: {},
    lastModified: 0,
    resources: {
      Up: recordOf(LT, 'lt', { LaunchTemplateData: { E: 1 } }, { LatestVersionNumber: '1' }),
      Replaced: recordOf(PARAMETER, 'old', { Name: 'a', Value: 'v' }),
      Still: recordOf(PARAMETER, 'still', { Name: 'c', Value: 's' }, { Value: 's' }),
      Holder: recordOf(PARAMETER, 'holder', { Name: 'h', Value: HIDDEN }, { Value: HIDDEN }),
      R: recordOf(type, 'r', { [key]: before }),
    },
  } as unknown as StackState;
  const template = {
    Parameters: { Hidden: { Type: 'String', NoEcho: true }, Public: { Type: 'String' } },
    Resources: {
      Up: { Type: LT, Properties: { LaunchTemplateData: { E: 2 } } },
      Replaced: { Type: PARAMETER, Properties: { Name: 'b', Value: 'v' } },
      Still: { Type: PARAMETER, Properties: { Name: 'c', Value: 's' } },
      Holder: { Type: PARAMETER, Properties: { Name: 'h', Value: { Ref: 'Hidden' } } },
      R: { Type: type, Properties: { [key]: value } },
    },
  } as unknown as CloudFormationTemplate;
  const changes = await new DiffCalculator().calculateDiff(
    state,
    template,
    async (asked: unknown) => {
      const walk = (v: unknown): unknown => {
        if (v === null || typeof v !== 'object') return v;
        if (Array.isArray(v)) return v.map(walk);
        const known = resolved.get(JSON.stringify(v));
        if (known !== undefined) return known;
        return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, walk(item)]));
      };
      return walk(asked);
    },
    undefined,
    undefined,
    new Set(['Hidden']),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { conditions: { Yes: true, No: false } } as unknown as DiffScalarConversion
  );
  return (
    changes
      .get('R')
      ?.propertyChanges?.some(
        (pc) => pc.path === key && pc.requiresReplacement && pc.noEchoPromoted !== true
      ) === true
  );
}

const rules = new DiffCalculator().replacementRules;

function deployReplaces(type: string, key: string, before: unknown, after: unknown): boolean {
  return (
    resolvedCreateOnlyMove({
      rules,
      resourceType: type,
      key,
      current: before,
      desired: after,
      siblings: { oldProperties: { [key]: before }, newProperties: { [key]: after } },
      createOnlyPaths: CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [],
      updatePolicy: undefined,
    }).verdict === 'replace'
  );
}

describe('the plan announces every replacement the deploy makes (go-to-k/cdkd#9091)', () => {
  it.each(PROPERTIES)('$type $path', async ({ type, path, members, writeOnly }) => {
    const seen = { replaced: 0, kept: 0 };
    await fc.assert(
      fc.asyncProperty(chosen, chosen, async (first, second) => {
        const build = (of: (part: Leaf) => unknown): unknown =>
          members === undefined
            ? of(first)
            : { [members[0]]: of(first), [members[1]]: of(second) };
        const before = build((part) => part.before);
        const after = build((part) => part.after);
        // The diff resolves against the state before the deploy.
        const resolved = new Map<string, unknown>([
          [JSON.stringify(first.value), first.before],
          [JSON.stringify(second.value), second.before],
          [JSON.stringify({ Ref: 'Hidden' }), HIDDEN],
        ]);
        const replaces = deployReplaces(type, path[0], before, after);
        seen[replaces ? 'replaced' : 'kept']++;
        const value = build((part) => part.value);
        const says = await announced(type, path[0], value, before, resolved);
        // Below a replaced producer a hidden part is replaced for too: no readback can confirm it.
        const readsReplaced = JSON.stringify(value).includes('"Replaced"');
        if (replaces) expect(says).toBe(true);
        else if (writeOnly && !readsReplaced) expect(says).toBe(false);
      }),
      { numRuns: 400 }
    );
    expect(seen.replaced).toBeGreaterThan(50);
    expect(seen.kept).toBeGreaterThan(50);
  }, 120_000);
});
