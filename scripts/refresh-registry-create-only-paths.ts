/**
 * Capture every resource type's registry-schema `createOnlyProperties` PATHS
 * from the public CloudFormation schema bundle into
 * `tests/fixtures/cfn-registry-create-only-paths.json` (go-to-k/cdkd#7070).
 *
 * The committed snapshot is the "schema says mutable" side of
 * `scripts/spec-replacement-candidates.ts`: the spec rows it calls a
 * replacement are candidates only where this snapshot leaves the path
 * mutable. Taking it from a committed file keeps `gen:spec-replacement-properties`
 * and its `--check` OFFLINE; this script is the only part that needs the
 * network, and it is deliberately outside `gen:all-matrices`.
 *
 * The download and unzip reuse `refresh-cfn-schemas.mjs` (origin pinned, no
 * redirect, size caps), and the path parse is the live resolver's own
 * (`extractCreateOnlyPropertyPaths`), so the snapshot cannot spell a path the
 * runtime would not.
 *
 * The same download also writes every type's `readOnlyProperties` paths to
 * `tests/fixtures/cfn-registry-read-only-paths.json` (go-to-k/cdkd#8009),
 * through the live read-only resolver's parse (`extractReadOnlyPropertyPaths`).
 * One run writes both, so the two captures always hold the same type set.
 *
 * The same run writes every type's top-level `required` list to
 * `tests/fixtures/cfn-registry-top-level-required.json` (go-to-k/cdkd#8082),
 * through the fixture capture's parse (`extractDefinitionRequired`), each
 * property as a one-segment path: `scripts/gen-top-level-required.ts` reads
 * it so the top-level required pre-flight covers the whole population, not
 * only the types with a schema fixture.
 */

import { renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  downloadSchemaBundle,
  extractCreateOnlyPropertyPaths,
  extractDefinitionRequired,
  extractReadOnlyPropertyPaths,
  readSchemaBundle,
} from './refresh-cfn-schemas.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_PATH = resolve(repoRoot, 'tests/fixtures/cfn-registry-create-only-paths.json');
export const READ_ONLY_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-read-only-paths.json'
);
export const TOP_LEVEL_REQUIRED_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-top-level-required.json'
);
const bundleUrl = (region: string): string =>
  `https://schema.cloudformation.${region}.amazonaws.com/CloudformationSchema.zip`;
const BUNDLE_URL = bundleUrl('us-east-1');
/**
 * Regions read, in order, for a type the us-east-1 bundle lacks: a type
 * offered only elsewhere (Device Farm is us-west-2 only) still has a schema.
 */
export const FALLBACK_REGIONS = ['us-west-2', 'eu-west-1', 'eu-central-1', 'ap-northeast-1'] as const;
/** Fewer types than this is a truncated or replaced bundle, never a refresh. */
const MIN_TYPES = 1500;

export interface RegistryCreateOnlySnapshot {
  readonly _comment: readonly string[];
  readonly source: string;
  /** A type absent from us-east-1 -> the fallback region its schema came from. */
  readonly homeRegions: Readonly<Record<string, string>>;
  /** Resource type -> its create-only paths (segments after `/properties/`). */
  readonly types: Readonly<Record<string, readonly (readonly string[])[]>>;
}

/**
 * Build the snapshot from bundle entries (entry name -> schema JSON): the
 * us-east-1 bundle first, then each fallback region's for the types it lacks.
 */
export function buildSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCreateOnlySnapshot {
  return buildCapture(entries, fallbacks, extractCreateOnlyPropertyPaths, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with its createOnlyProperties paths.`,
    'Read OFFLINE by scripts/spec-replacement-candidates.ts (go-to-k/cdkd#7070), and as the',
    'type list of scripts/gen-property-coverage.ts\'s write-only snapshot (go-to-k/cdkd#7253)',
    'and the source of its create-only snapshot (go-to-k/cdkd#8007).',
    'Refresh: `vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

/**
 * The read-only twin of {@link buildSnapshot} (go-to-k/cdkd#8009): the same
 * bundles, read the same way, so its type set is the create-only capture's.
 */
export function buildReadOnlySnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCreateOnlySnapshot {
  return buildCapture(entries, fallbacks, extractReadOnlyPropertyPaths, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with its readOnlyProperties paths.`,
    'The source of scripts/gen-property-coverage.ts\'s read-only snapshot, the answer of a',
    'failed DescribeType lookup in getReadOnlyPropertyPaths (go-to-k/cdkd#8009).',
    'Refresh: `vp run gen:cfn-registry-create-only-paths` (network), which writes both captures.',
  ]);
}

/** A schema's top-level `required` list, one one-segment path per property, sorted. */
export function extractTopLevelRequiredPaths(schemaJson: string): string[][] {
  const top = (extractDefinitionRequired(schemaJson) as Record<string, string[]>)['#top'] ?? [];
  return top.map((property) => [property]);
}

/**
 * The top-level `required` twin of {@link buildSnapshot} (go-to-k/cdkd#8082):
 * the same bundles, read the same way, so its type set is the create-only
 * capture's. A type whose schema lists nothing holds `[]`.
 */
export function buildTopLevelRequiredSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCreateOnlySnapshot {
  return buildCapture(entries, fallbacks, extractTopLevelRequiredPaths, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with its top-level required properties,`,
    'each a one-segment path. The source of TOP_LEVEL_REQUIRED (scripts/gen-top-level-required.ts,',
    'go-to-k/cdkd#8082). Refresh: `vp run gen:cfn-registry-create-only-paths` (network), which',
    'writes this capture beside the create-only and read-only ones.',
  ]);
}

function buildCapture(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]>,
  extract: (schemaJson: string) => string[][],
  comment: readonly string[]
): RegistryCreateOnlySnapshot {
  const types: Record<string, string[][]> = {};
  const homeRegions: Record<string, string> = {};
  const read = (bundle: ReadonlyMap<string, string>, region?: string): void => {
    for (const schemaJson of bundle.values()) {
      const typeName = (JSON.parse(schemaJson) as { typeName?: unknown }).typeName;
      if (typeof typeName !== 'string' || typeName in types) continue;
      types[typeName] = extract(schemaJson);
      if (region !== undefined) homeRegions[typeName] = region;
    }
  };
  read(entries);
  if (Object.keys(types).length < MIN_TYPES) {
    throw new Error(
      `the us-east-1 schema bundle carries ${Object.keys(types).length} types (floor ${MIN_TYPES}) — refusing to write a truncated snapshot`
    );
  }
  for (const [region, bundle] of fallbacks) read(bundle, region);
  const sorted: Record<string, string[][]> = {};
  for (const type of Object.keys(types).sort()) sorted[type] = types[type]!;
  const sortedHome: Record<string, string> = {};
  for (const type of Object.keys(homeRegions).sort()) sortedHome[type] = homeRegions[type]!;
  return {
    _comment: comment,
    source: BUNDLE_URL,
    homeRegions: sortedHome,
    types: sorted,
  };
}

/** One type per line, so a refresh diffs per type. */
export function serializeSnapshot(snapshot: RegistryCreateOnlySnapshot): string {
  const lines = [
    '{',
    `  "_comment": ${JSON.stringify(snapshot._comment)},`,
    `  "source": ${JSON.stringify(snapshot.source)},`,
    `  "homeRegions": ${JSON.stringify(snapshot.homeRegions)},`,
    '  "types": {',
  ];
  const entries = Object.entries(snapshot.types);
  entries.forEach(([type, paths], i) => {
    lines.push(`    ${JSON.stringify(type)}: ${JSON.stringify(paths)}${i < entries.length - 1 ? ',' : ''}`);
  });
  lines.push('  }', '}', '');
  return lines.join('\n');
}

async function main(): Promise<void> {
  const entries = readSchemaBundle(await downloadSchemaBundle(BUNDLE_URL));
  const fallbacks: Array<readonly [string, ReadonlyMap<string, string>]> = [];
  for (const region of FALLBACK_REGIONS) {
    fallbacks.push([region, readSchemaBundle(await downloadSchemaBundle(bundleUrl(region)))]);
  }
  // All built before any is written, so a failure leaves none updated.
  const snapshot = buildSnapshot(entries, fallbacks);
  const readOnly = buildReadOnlySnapshot(entries, fallbacks);
  const required = buildTopLevelRequiredSnapshot(entries, fallbacks);
  for (const [path, capture] of [
    [SNAPSHOT_PATH, snapshot],
    [READ_ONLY_SNAPSHOT_PATH, readOnly],
    [TOP_LEVEL_REQUIRED_SNAPSHOT_PATH, required],
  ] as const) {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, serializeSnapshot(capture));
    renameSync(tmp, path);
  }
  process.stderr.write(
    `registry-create-only-paths: wrote ${Object.keys(snapshot.types).length} types ` +
      `(create-only, read-only and top-level required captures)\n`
  );
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`registry-create-only-paths: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
