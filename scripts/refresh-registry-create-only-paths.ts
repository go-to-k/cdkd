/**
 * Needs the network, so it stays out of gen:all-matrices; the generators and their --check read
 * the committed captures offline.
 */

import { createHash } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  downloadSchemaBundle,
  extractCombinatorNestedRequired,
  extractConditionalCreateOnlyPropertyPaths,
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
import { stackTagTargetFromSchema } from '../src/provisioning/stack-tag-schema.ts';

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
export const HANDLER_TIMEOUTS_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-handler-timeouts.json'
);
export const HANDLERS_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-handlers.json'
);
export const REPLACEMENT_STRATEGIES_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-replacement-strategies.json'
);
export const TAG_SCHEMAS_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-tag-schemas.json'
);
export const CONDITIONAL_CREATE_ONLY_SNAPSHOT_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-conditional-create-only-paths.json'
);
const bundleUrl = (region: string): string =>
  `https://schema.cloudformation.${region}.amazonaws.com/CloudformationSchema.zip`;
const BUNDLE_URL = bundleUrl('us-east-1');
/** Add new regions only at the END, so an already captured type keeps its home region. */
export const FALLBACK_REGIONS = [
  'us-west-2',
  'eu-west-1',
  'eu-central-1',
  'ap-northeast-1',
  'us-east-2',
] as const;
const MIN_TYPES = 1500;

export interface RegistryCapture<T> {
  readonly _comment: readonly string[];
  readonly source: string;
  readonly homeRegions: Readonly<Record<string, string>>;
  readonly types: Readonly<Record<string, T>>;
}

export type RegistryCreateOnlySnapshot = RegistryCapture<readonly (readonly string[])[]>;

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

export function buildConditionalCreateOnlySnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCreateOnlySnapshot {
  return buildCapture(entries, fallbacks, extractConditionalCreateOnlyPropertyPaths, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with its conditionalCreateOnlyProperties`,
    'paths: a change or removal there may replace the resource. A candidate source of',
    'scripts/replacement-gap-population.ts (go-to-k/cdkd#8875).',
    'Refresh: `vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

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

export function extractTopLevelRequiredPaths(schemaJson: string): string[][] {
  const top = (extractDefinitionRequired(schemaJson) as Record<string, string[]>)['#top'] ?? [];
  return top.map((property) => [property]);
}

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
 * Only a property's own `default` counts: one behind a `$ref` is the definition's, which the
 * property may override.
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

export function extractNestedRequiredOrNull(schemaJson: string): Record<string, string[]> | null {
  try {
    return extractNestedRequired(schemaJson);
  } catch {
    return null;
  }
}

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
 * Strip only STRING `description` annotations: a property, definition or dependency NAMED
 * `description` is real schema.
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

export type UnreachedNestedRequired =
  | { combinator: Record<string, string[]>; orphan: Record<string, string[]> }
  | { unmodelled: string };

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
 * Keep schema order (Cloud Control joins composite identifiers in it) and leave pointers unparsed,
 * as each reader parses them like a live schema.
 */
export function extractPrimaryIdentifierPointers(schemaJson: string): string[] {
  const primary = (JSON.parse(schemaJson) as { primaryIdentifier?: unknown }).primaryIdentifier;
  // A non-string member voids the whole list: dropping just it would turn a composite identifier
  // into a shorter one.
  if (!Array.isArray(primary) || !primary.every((p) => typeof p === 'string')) return [];
  return primary as string[];
}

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

/** Only the operations whose handler states a valid `timeoutInMinutes`; `{}` for a type with none. */
export function extractHandlerTimeouts(schemaJson: string): Record<string, number> {
  const handlers = (JSON.parse(schemaJson) as { handlers?: Record<string, { timeoutInMinutes?: unknown }> })
    .handlers;
  const out: Record<string, number> = {};
  for (const operation of ['create', 'update', 'delete']) {
    const minutes = handlers?.[operation]?.timeoutInMinutes;
    if (typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0) {
      out[operation] = minutes;
    }
  }
  return out;
}

export function buildHandlerTimeoutsSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<Record<string, number>> {
  return buildCapture(entries, fallbacks, extractHandlerTimeouts, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with the timeoutInMinutes its create,`,
    'update and delete handlers state ({} for none: the registry default is 120). The source of',
    'HANDLER_TIMEOUT_MINUTES (scripts/gen-handler-timeouts.ts, go-to-k/cdkd#8869). Refresh:',
    '`vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

export function buildHandlersSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<string[]> {
  const handlers = (schemaJson: string): string[] =>
    Object.keys((JSON.parse(schemaJson) as { handlers?: object }).handlers ?? {}).sort();
  return buildCapture(entries, fallbacks, handlers, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with the handlers its schema defines. A type`,
    'with handlers but no `update` is what DescribeType answers as `ProvisioningType: IMMUTABLE`.',
    'Read by scripts/gen-handler-timeouts.ts.',
    'Refresh: `vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

export function buildReplacementStrategiesSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<string | null> {
  const strategy = (schemaJson: string): string | null => {
    const stated = (JSON.parse(schemaJson) as { replacementStrategy?: unknown }).replacementStrategy;
    return typeof stated === 'string' ? stated : null;
  };
  return buildCapture(entries, fallbacks, strategy, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with the replacementStrategy its schema`,
    'states (null for none: create_then_delete). Read by scripts/gen-handler-timeouts.ts.',
    'Refresh: `vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

/** The parts of a schema stackTagTargetFromSchema reads, with every `$ref` inlined. */
export function extractTagSchema(schemaJson: string): Record<string, unknown> {
  type Json = Record<string, unknown>;
  const isObject = (v: unknown): v is Json =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const schema = JSON.parse(schemaJson) as Json;
  const definitions = isObject(schema['definitions']) ? schema['definitions'] : {};
  const deref = (node: unknown): unknown => {
    const name =
      isObject(node) && typeof node['$ref'] === 'string'
        ? /^#\/definitions\/([^/]+)$/.exec(node['$ref'])?.[1]
        : undefined;
    return name === undefined ? node : definitions[name];
  };
  const slim = (node: unknown): unknown => {
    if (!isObject(node)) return node;
    const members = isObject(node['properties']) ? Object.keys(node['properties']).sort() : [];
    return {
      ...(node['type'] !== undefined && { type: node['type'] }),
      ...(members.length > 0 && {
        properties: Object.fromEntries(members.map((member) => [member, {}])),
      }),
      ...(node['items'] !== undefined && { items: slim(deref(node['items'])) }),
      ...(node['required'] !== undefined && { required: node['required'] }),
    };
  };
  const tagging = schema['tagging'];
  const pointer = (isObject(tagging) ? tagging['tagProperty'] : undefined) ?? '/properties/Tags';
  const property =
    typeof pointer === 'string' ? /^\/properties\/([^/]+)$/.exec(pointer)?.[1] : undefined;
  const properties = isObject(schema['properties']) ? schema['properties'] : {};
  const createOnly = schema['createOnlyProperties'];
  const slice: Json = {
    ...(tagging !== undefined && {
      tagging: isObject(tagging)
        ? Object.fromEntries(
            ['taggable', 'tagUpdatable', 'tagProperty']
              .filter((key) => tagging[key] !== undefined)
              .map((key) => [key, tagging[key]])
          )
        : tagging,
    }),
    ...(Array.isArray(createOnly) &&
      createOnly.includes(pointer) && { createOnlyProperties: [pointer] }),
    ...(property !== undefined &&
      Object.hasOwn(properties, property) && {
        properties: { [property]: slim(deref(properties[property])) },
      }),
  };
  const type = schema['typeName'] as string;
  const [full, sliced] = [schema, slice].map((s) =>
    JSON.stringify(stackTagTargetFromSchema(type, s))
  );
  if (full !== sliced) {
    throw new Error(`${type}: its tag slice answers ${sliced}, its schema ${full}`);
  }
  return slice;
}

export function buildTagSchemasSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryCapture<Record<string, unknown>> {
  return buildCapture(entries, fallbacks, extractTagSchema, [
    'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
    `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with the parts of its schema that decide`,
    'how it takes stack tags (its `tagging` block and tag property, `$ref`s inlined). Rendered by',
    'scripts/gen-stack-tag-targets.ts into src/provisioning/stack-tag-snapshot.generated.ts.',
    'Refresh: `vp run gen:cfn-registry-create-only-paths` (network).',
  ]);
}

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
  // Build all before writing any, so a failure leaves none updated.
  const snapshot = buildSnapshot(entries, fallbacks);
  const readOnly = buildReadOnlySnapshot(entries, fallbacks);
  const required = buildTopLevelRequiredSnapshot(entries, fallbacks);
  const captures: ReadonlyArray<readonly [string, RegistryCapture<unknown>]> = [
    [SNAPSHOT_PATH, snapshot],
    [CONDITIONAL_CREATE_ONLY_SNAPSHOT_PATH, buildConditionalCreateOnlySnapshot(entries, fallbacks)],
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
    [HANDLER_TIMEOUTS_SNAPSHOT_PATH, buildHandlerTimeoutsSnapshot(entries, fallbacks)],
    [HANDLERS_SNAPSHOT_PATH, buildHandlersSnapshot(entries, fallbacks)],
    [REPLACEMENT_STRATEGIES_SNAPSHOT_PATH, buildReplacementStrategiesSnapshot(entries, fallbacks)],
    [TAG_SCHEMAS_SNAPSHOT_PATH, buildTagSchemasSnapshot(entries, fallbacks)],
  ];
  for (const [path, capture] of captures) {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, serializeSnapshot(capture));
    renameSync(tmp, path);
  }
  process.stderr.write(
    `registry-create-only-paths: wrote ${Object.keys(snapshot.types).length} types ` +
      `(create-only, conditional create-only, read-only, top-level required and properties, nested required, unreached nested required, closed-object, property-shape, top-level default, top-level deprecated, primary-identifier, handler-timeout, handler, replacement-strategy and tag-schema captures)\n`
  );
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`registry-create-only-paths: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
