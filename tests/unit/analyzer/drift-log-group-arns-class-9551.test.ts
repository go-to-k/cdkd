import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { LOG_GROUP_ARN_PATHS } from '../../../src/analyzer/drift-log-group-arns.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import { namedSchemaTree } from '../_named-schema-tree.js';

/**
 * go-to-k/cdkd#9551: a log group's `Arn` ends in `:*`, and some services read it back without.
 * The population is every schema path that takes one, so a type a schema refresh adds fails here
 * until it has its row.
 */
type Bag = Record<string, unknown>;

const GROUP = 'arn:aws:logs:us-east-1:1:log-group:/a/b';
const OTHERS = [`${GROUP}c`, `${GROUP}:log-stream:x`, `${GROUP}:*:*`, 'arn:aws:s3:::a', '', '*'];

function stringLeaves(tree: unknown, path: string[] = []): string[][] {
  if (tree === 's') return [path];
  if (typeof tree !== 'object' || tree === null) return [];
  return Object.entries(tree).flatMap(([key, child]) =>
    stringLeaves(child, [...path, key === '[]' ? '*' : key])
  );
}

function takesLogGroupArn(type: string, path: readonly string[]): boolean {
  const leaf = path.filter((segment) => segment !== '*').at(-1) ?? '';
  return (
    /LogGroup(Arn|Identifier)|LogDestination(Configs|s)?$|^AuditDestinationARN$/.test(leaf) ||
    /LogConfiguration\.Destination$|^EventTargets\.\*\.Arn$/.test(path.join('.')) ||
    (/Destination(Resource)?Arn$/.test(leaf) && `${type}.${path.join('.')}`.includes('Log'))
  );
}

/** Types that take one but have no registry schema in the generated table. */
const NO_SCHEMA = [
  'AWS::FSx::FileSystem LustreConfiguration.LogConfiguration.Destination',
  'AWS::FSx::FileSystem WindowsConfiguration.AuditLogConfiguration.AuditLogDestination',
  'AWS::FSx::FileSystem WindowsConfiguration.FsrmConfiguration.EventLogDestination',
];

/** Below a map, which a row cannot name yet: how the service returns these is not measured. */
const BELOW_A_MAP = [
  'AWS::Elasticsearch::Domain LogPublishingOptions.{}.CloudWatchLogsLogGroupArn',
  'AWS::OpenSearchService::Domain LogPublishingOptions.{}.CloudWatchLogsLogGroupArn',
];

const nest = (path: readonly string[], value: unknown): Bag =>
  path.reduceRight<unknown>(
    (inner, key) => (key === '*' ? [inner] : { [key]: inner }),
    value
  ) as Bag;

function drifted(type: string, state: Bag, aws: Bag): boolean {
  const [template, snapshot] = [false, true].map(
    (unionWalkObjects) =>
      calculateResourceDrift(state, aws, {
        resourceType: type,
        unionWalkObjects,
        declaredProperties: state,
      }).length > 0
  );
  expect(template, 'the template baseline agrees with the snapshot').toBe(snapshot);
  return template!;
}

const rows = Object.entries(LOG_GROUP_ARN_PATHS).flatMap(([type, paths]) =>
  paths.map((path) => ({ type, path }))
);

describe('a log group ARN with and without its closing `:*`', () => {
  it('has a row for every schema path that takes one, and no other', () => {
    const population = [...PROPERTY_SCALAR_TYPES].flatMap(([type, tree]) =>
      stringLeaves(namedSchemaTree(JSON.parse(tree)))
        .filter((path) => takesLogGroupArn(type, path))
        .map((path) => `${type} ${path.join('.')}`)
    );
    expect(population.length).toBeGreaterThan(30);
    for (const path of NO_SCHEMA) {
      expect(PROPERTY_SCALAR_TYPES.has(path.split(' ')[0]!), path).toBe(false);
      population.push(path);
    }
    expect([...rows.map(({ type, path }) => `${type} ${path.join('.')}`), ...BELOW_A_MAP].sort()).toEqual(
      population.sort()
    );
  });

  it.each(rows)('$type $path', ({ type, path }) => {
    const bag = (value: string): Bag => nest(path, value);
    expect(drifted(type, bag(`${GROUP}:*`), bag(GROUP))).toBe(false);
    expect(drifted(type, bag(GROUP), bag(`${GROUP}:*`))).toBe(false);
    expect(drifted(type, bag(GROUP), bag(GROUP))).toBe(false);
    for (const other of OTHERS) {
      expect(drifted(type, bag(`${GROUP}:*`), bag(other)), other).toBe(true);
    }
  });

  it.each([
    ['AWS::Lambda::Permission', ['SourceArn']],
    ['AWS::SSM::Parameter', ['Value']],
    ['AWS::Lambda::Function', ['Environment', 'Variables', 'LogGroupArn']],
    ['AWS::IAM::ManagedPolicy', ['PolicyDocument', 'Statement', '*', 'Resource']],
  ])('still reports %s %j, where `:*` is part of the value', (type, path) => {
    expect(drifted(type, nest(path, `${GROUP}:*`), nest(path, GROUP))).toBe(true);
  });
});
