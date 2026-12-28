/**
 * go-to-k/cdkd#8846: every NESTED member a resource's block can gain outside cdkd has a measured
 * `drift --revert` verdict (`src/provisioning/nested-unset-revert-verdicts.ts`) or is counted in
 * the shrink-only baseline. Each baseline line is `<route> <Type> <count> <digest>` of the type's
 * unmeasured paths, so a schema refresh that adds a member fails here naming the type.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { NESTED_UNSET_REVERT_VERDICTS } from '../../../src/provisioning/nested-unset-revert-verdicts.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import { namedSchemaTreeAboveMaps } from '../_named-schema-tree.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';

const BASELINE_FILE = 'scripts/nested-unset-revert-unmeasured-baseline.txt';
/** Lower it with each measurement; a schema refresh that adds members argues its raise in review. */
const UNMEASURED_MEMBERS = 30_261;

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

/**
 * A `[]` segment is a list's element, as in the schema tree. The write-only list describes the
 * Cloud Control read; an SDK provider reads some of those members.
 */
function nestedMembers(type: string, tree: string, route: 'cc-api' | 'sdk'): string[] {
  const snapshots = [
    READ_ONLY_PATHS_SNAPSHOT,
    ...(route === 'cc-api' ? [WRITE_ONLY_PATHS_SNAPSHOT] : []),
  ];
  const unreadable = new Set(
    snapshots.flatMap((snapshot) =>
      (snapshot.get(type) ?? []).map((path) => path.join('.').replaceAll('*', '[]'))
    )
  );
  const out: string[] = [];
  const walk = (node: Record<string, unknown>, path: string[]): void => {
    for (const [segment, child] of Object.entries(node)) {
      const at = [...path, segment];
      if (unreadable.has(at.join('.'))) continue;
      if (at.length > 1 && segment !== '[]') out.push(at.join('.'));
      if (typeof child === 'object' && child !== null) walk(child as Record<string, unknown>, at);
    }
  };
  // Members below a map are left out: none is measured yet, and the baseline does not count them.
  walk(namedSchemaTreeAboveMaps(JSON.parse(tree) as Record<string, unknown>), []);
  return out;
}

function population(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [type, tree] of PROPERTY_SCALAR_TYPES) {
    const members = nestedMembers(type, tree, 'cc-api');
    if (members.length > 0) out.set(`cc-api ${type}`, members);
    if (!registry.getRegisteredTypes().includes(type)) continue;
    if (registry.getProviderType(type) !== 'sdk') continue;
    if (typeof registry.getProvider(type).readCurrentState !== 'function') continue;
    const sdk = nestedMembers(type, tree, 'sdk');
    if (sdk.length > 0) out.set(`sdk ${type}`, sdk);
  }
  return out;
}

const schemaPath = (path: string): string => path.replace(/\[[^\].]+\]/g, '[]');
/** A map's keys are the user's own, so the schema names none of them. */
const isMapKeyRow = (path: string): boolean => path.split('.').includes('*');
/** Whole maps and members the generated scalar tree does not carry. */
const OUTSIDE_THE_TREE: ReadonlySet<string> = new Set([
  'cc-api AWS::Backup::BackupPlan BackupPlan.BackupPlanRule.[].RecoveryPointTags',
  'sdk AWS::ApiGateway::Method Integration.TlsConfig',
  'sdk AWS::DynamoDB::GlobalTable Replicas.[Region].ResourcePolicy',
  'sdk AWS::ApiGateway::Stage CanarySetting.StageVariableOverrides',
  'sdk AWS::Lambda::Function Environment.Variables',
  'sdk AWS::KinesisFirehose::DeliveryStream ExtendedS3DestinationConfiguration.DataFormatConversionConfiguration.InputFormatConfiguration.Deserializer.OpenXJsonSerDe.ColumnToJsonKeyMappings',
  'sdk AWS::FSx::FileSystem LustreConfiguration.DataCompressionType',
  'sdk AWS::FSx::FileSystem LustreConfiguration.AutoImportPolicy',
  'sdk AWS::FSx::FileSystem OpenZFSConfiguration.CopyTagsToBackups',
  'sdk AWS::FSx::FileSystem LustreConfiguration.WeeklyMaintenanceStartTime',
  'sdk AWS::FSx::FileSystem LustreConfiguration.LogConfiguration.Destination',
  'sdk AWS::FSx::FileSystem OpenZFSConfiguration.CopyTagsToVolumes',
  'sdk AWS::FSx::FileSystem OpenZFSConfiguration.WeeklyMaintenanceStartTime',
  'sdk AWS::FSx::FileSystem LustreConfiguration.AutomaticBackupRetentionDays',
  'sdk AWS::FSx::FileSystem LustreConfiguration.DailyAutomaticBackupStartTime',
]);

const POPULATION = population();
const ROWS = (['cc-api', 'sdk'] as const).flatMap((route) =>
  [...NESTED_UNSET_REVERT_VERDICTS[route]].flatMap(([type, rows]) =>
    Object.entries(rows).map(([path, verdict]) => ({ row: `${route} ${type}`, path, verdict }))
  )
);

function unmeasuredLines(): { lines: string[]; total: number } {
  const measured = new Set(ROWS.map(({ row, path }) => `${row} ${schemaPath(path)}`));
  let total = 0;
  const lines: string[] = [];
  for (const [row, members] of POPULATION) {
    const left = members.filter((path) => !measured.has(`${row} ${path}`)).sort();
    if (left.length === 0) continue;
    total += left.length;
    const digest = createHash('sha256').update(left.join('\n')).digest('hex').slice(0, 16);
    lines.push(`${row} ${left.length} ${digest}`);
  }
  return { lines: lines.sort(), total };
}

describe('the nested unset-member revert population (#8846)', () => {
  it('covers both routes (floors)', () => {
    const count = (route: string): number =>
      [...POPULATION].filter(([row]) => row.startsWith(`${route} `)).flatMap(([, m]) => m).length;
    expect(count('cc-api')).toBeGreaterThan(20_000);
    expect(count('sdk')).toBeGreaterThan(2_000);
    expect(POPULATION.get('sdk AWS::ECS::Service')).toContain('DeploymentConfiguration.Alarms');
    expect(POPULATION.get('sdk AWS::AutoScaling::AutoScalingGroup')).toContain(
      'LifecycleHookSpecificationList.[].NotificationTargetARN'
    );
  });

  it('every nested member has a verdict or is counted in the baseline', () => {
    const recorded = new Set(
      readFileSync(join(resolve(__dirname, '../../..'), BASELINE_FILE), 'utf8')
        .split('\n')
        .filter((line) => line !== '' && !line.startsWith('#'))
    );
    const { lines, total } = unmeasuredLines();
    const current = new Set(lines);
    expect(
      {
        add: lines.filter((line) => !recorded.has(line)),
        remove: [...recorded].filter((line) => !current.has(line)),
      },
      `a nested member was added, removed or measured: measure a new one, or edit ${BASELINE_FILE}`
    ).toEqual({ add: [], remove: [] });
    expect(total).toBe(UNMEASURED_MEMBERS);
  });

  it('every measured row names a member of the population', () => {
    const unknown = ROWS.filter(
      ({ row, path }) => !isMapKeyRow(path) && !POPULATION.get(row)?.includes(schemaPath(path))
    ).map(({ row, path }) => `${row} ${path}`);
    expect(unknown.filter((row) => !OUTSIDE_THE_TREE.has(row))).toEqual([]);
    expect([...OUTSIDE_THE_TREE].filter((row) => !unknown.includes(row))).toEqual([]);
  });

  it('every measured row carries its date, and an irreversible one says why', () => {
    for (const { row, path, verdict } of ROWS) {
      expect(verdict.measuredOn, `${row} ${path}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(verdict.evidence, `${row} ${path}`).not.toBe('');
      if (verdict.verdict === 'irreversible') expect(verdict.reason.length).toBeGreaterThan(20);
    }
  });
});
