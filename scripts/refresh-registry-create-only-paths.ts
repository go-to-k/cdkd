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
 *
 * The same run writes five more captures for the undeclared-property and
 * nested-required pre-flights (go-to-k/cdkd#8099), so they too cover the
 * whole population:
 * - `tests/fixtures/cfn-registry-top-level-properties.json`: every type's
 *   top-level property names (`extractTopLevelProperties`), one-segment paths;
 * - `tests/fixtures/cfn-registry-nested-required.json`: per nested path, the
 *   members its object requires (`extractNestedRequired`), `null` for a
 *   schema the walk refuses to model (a conditional `dependencies` schema);
 * - `tests/fixtures/cfn-registry-unreached-nested-required.json`: the nested
 *   `required` lists reached only through a combinator arm or under an
 *   unreferenced definition (go-to-k/cdkd#8241), so each needs a verdict;
 *   a schema the walk refuses carries its digest instead;
 * - `tests/fixtures/cfn-registry-closed-objects.json`: per CLOSED nested
 *   object path, the members it may carry (`extractClosedObjectMembers`, the
 *   live confirmation's own parse);
 * - `tests/fixtures/cfn-registry-property-shapes.json`: per property path, the
 *   one JSON kind (`array` / `object`) its schema admits
 *   (`extractPropertyShapes`), for the property-shape pre-flight.
 *
 * And `tests/fixtures/cfn-registry-top-level-defaults.json`
 * (go-to-k/cdkd#8171): per type, each top-level property's schema `default`
 * ({@link extractTopLevelDefaults}), the source of TOP_LEVEL_DEFAULTS: a
 * recorded value equal to it is one a read model may leave out.
 *
 * And `tests/fixtures/cfn-registry-top-level-deprecated.json`
 * (go-to-k/cdkd#8696): per type, the top-level properties its schema lists in
 * `deprecatedProperties` ({@link extractTopLevelDeprecated}), the population
 * `cc-read-model-aliases-population.test.ts` classifies.
 *
 * And `tests/fixtures/cfn-registry-primary-identifiers.json`
 * (go-to-k/cdkd#8359): per type, its schema `primaryIdentifier` pointers as
 * published, in schema order ({@link extractPrimaryIdentifierPointers}), the
 * offline answer of a failed or identifier-less `DescribeType` in the export
 * and import identifier lookups.
 */

import { createHash } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  downloadSchemaBundle,
  extractCombinatorNestedRequired,
  extractCreateOnlyPropertyPaths,
  extractDefinitionRequired,
  extractNestedRequired,
  extractOrphanNestedRequired,
  extractPropertyShapes,
  extractReadOnlyPropertyPaths,
  extractTopLevelProperties,
  readSchemaBundle,
} from './refresh-cfn-schemas.mjs';
import { extractClosedObjectMembers } from '../src/provisioning/closed-object-members.ts';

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
export const TOP_LEVEL_PROPERTIES_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-top-level-properties.json'
);
export const NESTED_REQUIRED_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-nested-required.json'
);
export const UNREACHED_NESTED_REQUIRED_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-unreached-nested-required.json'
);
export const PROPERTY_SHAPES_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-property-shapes.json'
);
export const CLOSED_OBJECTS_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-closed-objects.json'
);
export const TOP_LEVEL_DEFAULTS_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-top-level-defaults.json'
);
export const TOP_LEVEL_DEPRECATED_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-top-level-deprecated.json'
);
export const PRIMARY_IDENTIFIERS_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-primary-identifiers.json'
);
const bundleUrl = (region: string): string =>
  `https://schema.cloudformation.${region}.amazonaws.com/CloudformationSchema.zip`;
const BUNDLE_URL = bundleUrl('us-east-1');
/**
 * Regions read, in order, for a type the us-east-1 bundle lacks: a type
 * offered only elsewhere (Device Farm is us-west-2 only) still has a schema.
 * Every registry capture reads this one list. A region joins at the END, so
 * no type already captured changes its home region; `us-east-2` holds
 * `AWS::SSO::TrustedTokenIssuer`, which no region before it offers
 * (go-to-k/cdkd#8241, `registry-spec-completeness-8241.test.ts`).
 */
export const FALLBACK_REGIONS = [
  'us-west-2',
  'eu-west-1',
  'eu-central-1',
  'ap-northeast-1',
  'us-east-2',
] as const;
/** Fewer types than this is a truncated or replaced bundle, never a refresh. */
const MIN_TYPES = 1500;

export interface RegistryCapture<T> {
  readonly _comment: readonly string[];
  readonly source: string;
  /** A type absent from us-east-1 -> the fallback region its schema came from. */
  readonly homeRegions: Readonly<Record<string, string>>;
  /** Resource type -> what the capture extracted from its schema. */
  readonly types: Readonly<Record<string, T>>;
}

/** Resource type -> its create-only paths (segments after `/properties/`). */
export type RegistryCreateOnlySnapshot = RegistryCapture<readonly (readonly string[])[]>;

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

/**
 * The top-level property-name twin of {@link buildSnapshot} (go-to-k/cdkd#8099):
 * every property the schema declares, read-only ones included, one-segment
 * paths. The source of TOP_LEVEL_PROPERTIES (`scripts/gen-top-level-required.ts`).
 */
export function buildTopLevelPropertiesSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCreateOnlySnapshot {
  return buildCapture(
    entries,
    fallbacks,
    (schemaJson) => extractTopLevelProperties(schemaJson).map((p) => [p]),
    [
      'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
      `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with every top-level property its schema`,
      'declares, each a one-segment path. The source of TOP_LEVEL_PROPERTIES',
      '(scripts/gen-top-level-required.ts, go-to-k/cdkd#8099). Refresh:',
      '`vp run gen:cfn-registry-create-only-paths` (network).',
    ]
  );
}

/**
 * A schema's top-level properties that declare a `default`, with it
 * (go-to-k/cdkd#8171). Only a property's own `default` counts: one behind a
 * `$ref` is a definition's, which the property may override.
 */
export function extractTopLevelDefaults(schemaJson: string): Record<string, unknown> {
  const schema = JSON.parse(schemaJson) as { properties?: unknown };
  const out: Record<string, unknown> = {};
  if (schema.properties === null || typeof schema.properties !== 'object') return out;
  const properties = schema.properties as Record<string, unknown>;
  for (const name of Object.keys(properties).sort()) {
    const property = properties[name];
    if (property === null || typeof property !== 'object' || Array.isArray(property)) continue;
    if (Object.hasOwn(property, 'default')) out[name] = (property as { default: unknown }).default;
  }
  return out;
}

/** The top-level `default` twin of {@link buildSnapshot} (go-to-k/cdkd#8171). */
export function buildTopLevelDefaultsSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<Record<string, unknown>> {
  return buildCapture(entries, fallbacks, extractTopLevelDefaults, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with each top-level property's schema`,
    '`default` (extractTopLevelDefaults). The source of TOP_LEVEL_DEFAULTS',
    '(scripts/gen-top-level-required.ts, go-to-k/cdkd#8171). Refresh:',
    '`vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

/**
 * A schema's top-level `deprecatedProperties` (`/properties/<Name>` pointers
 * with no deeper segment), as names, sorted (go-to-k/cdkd#8696).
 */
export function extractTopLevelDeprecated(schemaJson: string): string[] {
  const schema = JSON.parse(schemaJson) as { deprecatedProperties?: unknown };
  if (!Array.isArray(schema.deprecatedProperties)) return [];
  const out = new Set<string>();
  for (const pointer of schema.deprecatedProperties) {
    if (typeof pointer !== 'string') continue;
    const match = /^\/properties\/([^/]+)$/.exec(pointer);
    if (match) out.add(match[1]!);
  }
  return [...out].sort();
}

/** The top-level `deprecatedProperties` twin of {@link buildSnapshot} (go-to-k/cdkd#8696). */
export function buildTopLevelDeprecatedSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<string[]> {
  return buildCapture(entries, fallbacks, extractTopLevelDeprecated, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with the top-level properties its schema`,
    'lists in `deprecatedProperties` (extractTopLevelDeprecated), the population',
    'cc-read-model-aliases-population.test.ts classifies (go-to-k/cdkd#8696). Refresh:',
    '`vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

/**
 * A schema's nested `required` lists ({@link extractNestedRequired}), or `null`
 * when the walk refuses to model the schema (a conditional keyword): such a
 * type is never gated from the registry (go-to-k/cdkd#8099).
 */
export function extractNestedRequiredOrNull(schemaJson: string): Record<string, string[]> | null {
  try {
    return extractNestedRequired(schemaJson);
  } catch {
    return null;
  }
}

/** The nested `required` twin of {@link buildSnapshot} (go-to-k/cdkd#8099). */
export function buildNestedRequiredSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<Record<string, string[]> | null> {
  return buildCapture(entries, fallbacks, extractNestedRequiredOrNull, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with, per nested property path (dotted,`,
    'arrays transparent), the members its object requires (extractNestedRequired); null where',
    'the walk refuses a conditional schema. The source of CFN_REFUSED_NESTED_REQUIRED',
    '(scripts/gen-nested-required.ts, go-to-k/cdkd#8099). Refresh:',
    '`vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

/**
 * The schema with its `description` annotations dropped, digested: a change
 * that can alter what the schema requires changes it, a reworded description
 * does not. Only a STRING `description` is an annotation; a property, a
 * definition or a `dependencies` entry NAMED `description` holds a schema or
 * a list, and is kept.
 */
export function schemaDigest(schemaJson: string): string {
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (node === null || typeof node !== 'object') return node;
    return Object.fromEntries(
      Object.entries(node)
        .filter(([key, value]) => !(key === 'description' && typeof value === 'string'))
        .map(([key, value]) => [key, strip(value)])
    );
  };
  return createHash('sha256').update(JSON.stringify(strip(JSON.parse(schemaJson)))).digest('hex').slice(0, 16);
}

/** One type's row of the unreached nested-required capture (go-to-k/cdkd#8241). */
export type UnreachedNestedRequired =
  | { combinator: Record<string, string[]>; orphan: Record<string, string[]> }
  | { unmodelled: string };

/**
 * The nested `required` lists a schema reaches only through a combinator arm
 * ({@link extractCombinatorNestedRequired}) or under a definition no property
 * reaches ({@link extractOrphanNestedRequired}) (go-to-k/cdkd#7953, #8241).
 * A conditional schema the walk refuses to model is recorded as
 * `{ unmodelled: <schemaDigest> }`, so a change to it still changes the
 * capture; any other failure throws, so the refresh fails instead of hiding
 * the rows.
 */
export function extractUnreachedNestedRequired(schemaJson: string): UnreachedNestedRequired {
  try {
    return {
      combinator: extractCombinatorNestedRequired(schemaJson),
      orphan: extractOrphanNestedRequired(schemaJson),
    };
  } catch (error) {
    if (/a conditional this capture does not model/.test((error as Error).message)) {
      return { unmodelled: schemaDigest(schemaJson) };
    }
    throw error;
  }
}

/** The combinator / orphan nested `required` twin of {@link buildSnapshot} (go-to-k/cdkd#8241). */
export function buildUnreachedNestedRequiredSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<UnreachedNestedRequired> {
  return buildCapture(entries, fallbacks, extractUnreachedNestedRequired, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with the nested \`required\` lists its schema`,
    'reaches only through a oneOf / anyOf arm or an allOf member (combinator) or under a definition',
    'no property reaches (orphan, keyed <Definition>.<path>); {unmodelled: <schema digest>} where',
    'the walk refuses a conditional schema. Every row needs a verdict or a line in',
    'scripts/preflight-unmeasured-baseline.txt (preflight-verdict-population-8241.test.ts,',
    'go-to-k/cdkd#8241). Refresh: `vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

/** The closed nested object twin of {@link buildSnapshot} (go-to-k/cdkd#8099). */
export function buildClosedObjectsSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<Record<string, string[]>> {
  return buildCapture(
    entries,
    fallbacks,
    (schemaJson) => extractClosedObjectMembers(JSON.parse(schemaJson)) ?? {},
    [
      'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
      `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with, per CLOSED nested object path`,
      '(dotted, arrays transparent), the members it may carry (extractClosedObjectMembers). The',
      'source of CFN_REFUSED_CLOSED_OBJECT_MEMBERS (scripts/gen-closed-object-members.ts,',
      'go-to-k/cdkd#8099). Refresh: `vp run gen:cfn-registry-create-only-paths` (network).',
    ]
  );
}

/**
 * A schema's `primaryIdentifier` JSON pointers exactly as published, in schema
 * order (Cloud Control joins a composite identifier in that order), `[]` when
 * the schema declares none. Not parsed: each reader applies the parse it
 * applies to a live `DescribeType` schema, so the snapshot cannot answer what
 * the live schema would not (go-to-k/cdkd#8359).
 */
export function extractPrimaryIdentifierPointers(schemaJson: string): string[] {
  const primary = (JSON.parse(schemaJson) as { primaryIdentifier?: unknown }).primaryIdentifier;
  // A non-string member makes the whole list unusable, as the live parse
  // treats it: dropping it would turn a composite into a shorter identifier.
  if (!Array.isArray(primary) || !primary.every((p) => typeof p === 'string')) return [];
  return primary as string[];
}

/** The primary-identifier twin of {@link buildSnapshot} (go-to-k/cdkd#8359). */
export function buildPrimaryIdentifiersSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<readonly string[]> {
  return buildCapture(entries, fallbacks, extractPrimaryIdentifierPointers, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with its primaryIdentifier pointers as`,
    'published, in schema order ([] for none). The source of PRIMARY_IDENTIFIER_SNAPSHOT',
    "(scripts/gen-property-coverage.ts), the offline answer of the export and import identifier",
    'lookups when DescribeType fails or returns no identifier (go-to-k/cdkd#8359). Refresh:',
    '`vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

/** The property-shape twin of {@link buildSnapshot} (go-to-k/cdkd#8099). */
export function buildPropertyShapesSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<Record<string, string>> {
  return buildCapture(entries, fallbacks, extractPropertyShapes, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with, per property path (dotted, \`[]\` for`,
    'an array element), the one JSON kind its schema admits (extractPropertyShapes). The source of',
    'CFN_REFUSED_PROPERTY_SHAPES (scripts/gen-property-shape.ts, go-to-k/cdkd#8099). Refresh:',
    '`vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

function buildCapture<T>(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]>,
  extract: (schemaJson: string) => T,
  comment: readonly string[]
): RegistryCapture<T> {
  const types: Record<string, T> = {};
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
  const sorted: Record<string, T> = {};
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
export function serializeSnapshot(snapshot: RegistryCapture<unknown>): string {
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
  const captures: ReadonlyArray<readonly [string, RegistryCapture<unknown>]> = [
    [SNAPSHOT_PATH, snapshot],
    [READ_ONLY_SNAPSHOT_PATH, readOnly],
    [TOP_LEVEL_REQUIRED_SNAPSHOT_PATH, required],
    [TOP_LEVEL_PROPERTIES_SNAPSHOT_PATH, buildTopLevelPropertiesSnapshot(entries, fallbacks)],
    [NESTED_REQUIRED_SNAPSHOT_PATH, buildNestedRequiredSnapshot(entries, fallbacks)],
    [UNREACHED_NESTED_REQUIRED_SNAPSHOT_PATH, buildUnreachedNestedRequiredSnapshot(entries, fallbacks)],
    [CLOSED_OBJECTS_SNAPSHOT_PATH, buildClosedObjectsSnapshot(entries, fallbacks)],
    [PROPERTY_SHAPES_SNAPSHOT_PATH, buildPropertyShapesSnapshot(entries, fallbacks)],
    [TOP_LEVEL_DEFAULTS_SNAPSHOT_PATH, buildTopLevelDefaultsSnapshot(entries, fallbacks)],
    [TOP_LEVEL_DEPRECATED_SNAPSHOT_PATH, buildTopLevelDeprecatedSnapshot(entries, fallbacks)],
    [PRIMARY_IDENTIFIERS_SNAPSHOT_PATH, buildPrimaryIdentifiersSnapshot(entries, fallbacks)],
  ];
  for (const [path, capture] of captures) {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, serializeSnapshot(capture));
    renameSync(tmp, path);
  }
  process.stderr.write(
    `registry-create-only-paths: wrote ${Object.keys(snapshot.types).length} types ` +
      `(create-only, read-only, top-level required and properties, nested required, unreached nested required, closed-object, property-shape, top-level default, top-level deprecated and primary-identifier captures)\n`
  );
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`registry-create-only-paths: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
