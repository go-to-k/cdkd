import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { ARRAY_ELEMENT_FILLED_DEFAULTS } from '../../../src/analyzer/drift-array-element-members.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

/**
 * Lists with the element shape of a list that has rows, and no row of their own. A row needs a
 * read of a deployed resource, so each stays compared as AWS returns it until one is made.
 */
const NOT_MEASURED: Readonly<Record<string, string>> = {
  'AWS::EMR::Cluster Instances.MasterInstanceGroup.AutoScalingPolicy.Rules.*':
    'EMR refuses an automatic scaling policy on the primary instance group',
  'AWS::MediaPackage::PackagingConfiguration CmafPackage.HlsManifests.*':
    'only an HlsPackage configuration was read back',
  'AWS::NetworkFirewall::Firewall SubnetMappings.*':
    'only the subnets under VpcEndpoint (a proxy firewall) were read back',
};

/** The capture stops where a WAF statement nests another, so these lists have no shape in it. */
const CUT_AT_RECURSION: ReadonlySet<string> = new Set([
  'AWS::WAFv2::WebACL Rules.*.Statement.AndStatement.Statements.*',
  'AWS::WAFv2::WebACL Rules.*.Statement.OrStatement.Statements.*',
]);

type Tree = string | { [segment: string]: Tree };
const { types } = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-registry-scalar-types.json', import.meta.url), 'utf8')
) as { types: Record<string, Tree> };

const canonical = (tree: Tree): string =>
  typeof tree === 'string'
    ? tree
    : `{${Object.keys(tree).sort().map((key) => `${key}:${canonical(tree[key]!)}`).join(',')}}`;

/** Every list of `tree` as its path, `*` for an element, with the shape of its element. */
function listsOf(tree: Tree, path: readonly string[] = []): Array<[string, string]> {
  if (typeof tree === 'string') return [];
  return Object.entries(tree).flatMap(([segment, child]) => {
    const at = [...path, segment === '[]' ? '*' : segment];
    const nested = listsOf(child, at);
    return segment === '[]' && typeof child !== 'string'
      ? [[at.join('.'), canonical(child)] as [string, string], ...nested]
      : nested;
  });
}

/** `<type> <list>` of each list that lacks a row a list of the same element shape has. */
function listsWithoutRow(
  table: Readonly<Record<string, ReadonlyArray<{ readonly path: readonly string[] }>>>
): string[] {
  const missing = new Set<string>();
  for (const [type, rows] of Object.entries(table)) {
    const lists = listsOf(types[type]!);
    const known = new Set(rows.map((row) => row.path.join('.')));
    for (const { path } of rows) {
      path.forEach((segment, i) => {
        if (segment !== '*') return;
        const own = path.slice(0, i + 1).join('.');
        if (CUT_AT_RECURSION.has(`${type} ${own}`)) return;
        const shape = lists.find(([list]) => list === own)?.[1];
        expect(shape, `${type} ${own} is a list of the schema`).toBeDefined();
        for (const [list, other] of lists) {
          if (list === own || other !== shape) continue;
          if (!known.has([list, ...path.slice(i + 1)].join('.'))) missing.add(`${type} ${list}`);
        }
      });
    }
  }
  return [...missing].sort();
}

describe('a filled default of one list holds for the lists that share its element shape', () => {
  it('every such list has the row, or is listed as not measured', () => {
    expect(listsWithoutRow(ARRAY_ELEMENT_FILLED_DEFAULTS)).toEqual(Object.keys(NOT_MEASURED).sort());
  });

  it('finds the twin of each list once its rows are removed', () => {
    const TYPE = 'AWS::CloudWatch::MetricStream';
    for (const list of ['IncludeFilters', 'ExcludeFilters']) {
      const rows = ARRAY_ELEMENT_FILLED_DEFAULTS[TYPE]!.filter(({ path }) => path[0] !== list);
      expect(listsWithoutRow({ [TYPE]: rows })).toEqual([`${TYPE} ${list}.*`]);
    }
  });
});

describe.each(['IncludeFilters', 'ExcludeFilters'])('the %s of a metric stream', (list) => {
  const drifted = (
    declared: Array<Record<string, unknown>>,
    aws: Array<Record<string, unknown>>
  ): boolean =>
    calculateResourceDrift({ [list]: declared }, { [list]: aws }, {
      resourceType: 'AWS::CloudWatch::MetricStream',
      declaredProperties: { [list]: declared },
    }).length > 0;
  const ec2 = { Namespace: 'AWS/EC2' };
  const s3 = { Namespace: 'AWS/S3', MetricNames: ['BucketSizeBytes'] };

  it.each<[string, Array<Record<string, unknown>>, Array<Record<string, unknown>>, boolean]>([
    ['the empty list AWS fills in', [ec2], [{ ...ec2, MetricNames: [] }], false],
    ['a filled list beside a declared one', [ec2, s3], [{ ...ec2, MetricNames: [] }, s3], false],
    ['names added to a filter without any', [ec2], [{ ...ec2, MetricNames: ['CPU'] }], true],
    ['other names', [s3], [{ ...s3, MetricNames: ['NumberOfObjects'] }], true],
    ['declared names removed', [s3], [{ ...s3, MetricNames: [] }], true],
    [
      'declared names removed beside a filled list',
      [ec2, s3],
      [{ ...ec2, MetricNames: [] }, { ...s3, MetricNames: [] }],
      true,
    ],
    ['another namespace', [ec2], [{ Namespace: 'AWS/ELB', MetricNames: [] }], true],
  ])('%s', (_, declared, aws, expected) => {
    expect(drifted(declared, aws)).toBe(expected);
  });
});
