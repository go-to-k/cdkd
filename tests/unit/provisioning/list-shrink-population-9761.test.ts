/**
 * go-to-k/cdkd#9761, #9774: every write-only list on a type Cloud Control updates, at any depth, has
 * a verdict for an entry taken out of it: a removal step, a review, or a warning to the user.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { hasNoCloudControlHandlers } from '../../../src/provisioning/unsupported-types.js';
import {
  LIST_ENTRY_REMOVALS,
  removeDroppedListEntries,
} from '../../../src/provisioning/cloud-control/list-entry-removals.js';
import {
  REPLACED_WHOLE,
  REQUEST_ONLY_LISTS,
  REVIEWED_LIST_SHRINKS,
  UNREVIEWED_LIST_SHRINKS,
} from '../../../src/provisioning/cloud-control/list-shrink-verdicts.js';

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(resolve(__dirname, '../../fixtures', name), 'utf8')) as T;
const { updateActions } = fixture<{ updateActions: Record<string, unknown[]> }>(
  'cfn-update-handler-actions.json'
);
const { types: shapesByType, homeRegions } = fixture<{
  types: Record<string, Record<string, string>>;
  homeRegions: Record<string, string>;
}>('cfn-registry-property-shapes.json');
type Members = string | { [key: string]: Members };
const { types: membersByType } = fixture<{ types: Record<string, Members> }>(
  'cfn-registry-scalar-types.json'
);

/** The handler data covers us-east-1 only, so a type found elsewhere counts as updatable. */
const isUpdatable = (type: string) =>
  !hasNoCloudControlHandlers(type) &&
  ((updateActions[type]?.length ?? 0) > 0 ||
    (updateActions[type] === undefined && homeRegions[type] !== undefined));

const startsWith = (path: readonly string[], prefix: readonly string[]) =>
  prefix.length <= path.length && prefix.every((segment, i) => path[i] === segment);

/** Every list of a type: `*` steps through a list, `{}` through the values of a map. */
function listPaths(type: string): string[] {
  const kinds = new Map(
    Object.entries(shapesByType[type] ?? {}).map(([p, kind]) => [p.replaceAll('[]', '.*'), kind])
  );
  const found = new Set([...kinds].filter(([, kind]) => kind === 'array').map(([path]) => path));
  const walk = (node: Members, path: readonly string[]): void => {
    if (typeof node === 'string') return;
    for (const [key, child] of Object.entries(node)) {
      // A schema can put `items` on an object, which stays a map.
      if (key === '[]' && kinds.get(path.join('.')) !== 'object') found.add(path.join('.'));
      walk(child, [...path, key === '[]' ? '*' : key]);
    }
  };
  walk(membersByType[type] ?? {}, []);
  return [...found];
}

/** Every list at or below a write-only path that an in-place update can change. */
function writeOnlyLists(type: string, writeOnly: readonly (readonly string[])[]): string[] {
  const createOnly = CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [];
  return listPaths(type)
    .map((path) => path.split('.'))
    .filter((path) => writeOnly.some((w) => w.length > 0 && startsWith(path, w)))
    .filter((path) => !createOnly.some((c) => startsWith(path, c)))
    .map((path) => `${type} ${path.join('.')}`);
}

const population = [...WRITE_ONLY_PATHS_SNAPSHOT]
  .filter(([type]) => isUpdatable(type))
  .flatMap(([type, paths]) => writeOnlyLists(type, paths))
  .sort();
const isTopLevel = (row: string) => !row.includes('.');

const rows = (table: ReadonlyMap<string, readonly string[]>) =>
  [...table].flatMap(([type, keys]) => keys.map((key) => `${type} ${key}`));
const steps = rows(new Map([...LIST_ENTRY_REMOVALS].map(([t, r]) => [t, r.properties])));
const unreviewed = rows(UNREVIEWED_LIST_SHRINKS);
const reviewed = Object.keys(REVIEWED_LIST_SHRINKS);
const documents = Object.keys(REPLACED_WHOLE);
const decided = [...steps, ...reviewed, ...REQUEST_ONLY_LISTS, ...unreviewed];

/** A list inside an entry: changing it changes the entry, which the outer list's row handles. */
const insideAnEntryOf = (row: string, tables: readonly string[]) =>
  tables.some((outer) => row === `${outer}.*` || row.startsWith(`${outer}.*.`));
const isDecided = (row: string) =>
  decided.includes(row) ||
  insideAnEntryOf(row, [...REQUEST_ONLY_LISTS, ...unreviewed]) ||
  documents.some((document) => row.startsWith(`${document}.`));

describe('entries taken out of a write-only list (#9761, #9774)', () => {
  it('knows the shape of every type with a write-only property', () => {
    const unknown = [...WRITE_ONLY_PATHS_SNAPSHOT]
      .filter(([type, paths]) => paths.length > 0 && shapesByType[type] === undefined)
      .map(([type]) => type);
    expect(unknown).toEqual([]);
  });

  it('sees the measured lists, so the population is not vacuous', () => {
    expect(population.filter(isTopLevel).length).toBeGreaterThanOrEqual(55);
    expect(population.filter((row) => !isTopLevel(row)).length).toBeGreaterThanOrEqual(1_500);
    expect(population).toEqual(
      expect.arrayContaining([
        'AWS::RAM::ResourceShare ResourceArns',
        'AWS::PaymentCryptography::Key ReplicationRegions',
        'AWS::CloudFormation::StackSet StackInstancesGroup',
        'AWS::ECS::ExpressGatewayService NetworkConfiguration.Subnets',
        'AWS::Lex::Bot BotLocales',
        'AWS::Synthetics::Canary Replicas.*.Tags',
        'AWS::DeviceFarm::TestGridProject VpcConfig.SecurityGroupIds',
        'AWS::QuickSight::Assignment Identities.{}',
        'AWS::ECS::Service VolumeConfigurations',
        'AWS::CloudFormation::StackSet StackInstancesGroup.*.Regions',
        'AWS::SageMaker::Cluster InstanceGroups.*.DeploymentConfig.AutoRollbackConfiguration',
      ])
    );
  });

  it('gives each list a verdict, and each row a list', () => {
    expect(
      population.filter((row) => !isDecided(row)),
      'measure what CloudFormation and cdkd do with an entry taken out, then add a LIST_ENTRY_REMOVALS step or a review; never add it to UNREVIEWED_LIST_SHRINKS unmeasured without saying so in the PR'
    ).toEqual([]);
    // A step may be keyed by a list AWS reads back whose entries hold the write-only one.
    const holdsOne = (row: string) =>
      steps.includes(row) && population.some((path) => path.startsWith(`${row}.*.`));
    expect(decided.filter((row) => !population.includes(row) && !holdsOne(row))).toEqual([]);
    expect(decided.length).toBe(new Set(decided).size);
    expect(
      documents.filter((document) => !population.some((row) => row.startsWith(`${document}.`)))
    ).toEqual([]);
  });

  it('gives no list two verdicts', () => {
    expect(
      decided.filter(
        (row) =>
          documents.some((document) => row.startsWith(`${document}.`)) ||
          insideAnEntryOf(row, [...REQUEST_ONLY_LISTS, ...unreviewed])
      )
    ).toEqual([]);
  });

  it('warns for every unreviewed list when an entry leaves it', async () => {
    const holding = (path: string, entries: unknown[]): Record<string, unknown> =>
      path
        .split('.')
        .reduceRight<unknown>((v, s) => (s === '*' ? [v] : { [s === '{}' ? 'KEY' : s]: v }), entries) as never;
    for (const [type, paths] of UNREVIEWED_LIST_SHRINKS) {
      for (const path of paths) {
        const warnings: string[] = [];
        const update = (before: unknown[], after: unknown[]) =>
          removeDroppedListEntries(type, holding(path, before), holding(path, after), {
            cloudControl: { send: vi.fn() } as never,
            logicalId: 'R',
            physicalId: 'id',
            context: undefined,
            result: { physicalId: 'id', wasReplaced: false },
            region: async () => 'us-east-1',
            warn: (message) => warnings.push(message),
          });
        await update(['a'], ['a', 'b']);
        expect(warnings).toEqual([]);
        await update(['a', 'b'], ['a']);
        expect(warnings.filter((w) => w.includes(`out of ${path},`))).toHaveLength(1);
      }
    }
  });

  it('the unreviewed lists only shrink', () => {
    expect(unreviewed.length).toBe(66);
  });
});
