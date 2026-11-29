/**
 * Capture every resource type's UNORDERED array property paths — the arrays its
 * registry schema marks `"insertionOrder": false` — from the public
 * CloudFormation schema bundle into
 * `tests/fixtures/cfn-registry-unordered-paths.json` (go-to-k/cdkd#7271).
 *
 * `scripts/gen-unordered-paths.ts` renders the committed capture into
 * `src/provisioning/unordered-paths-snapshot.generated.ts`, the answer
 * `CloudControlProvider.getDriftUnorderedPaths` gives, so a Cloud Control
 * routed record compares such a list as a set on both drift sides with no
 * `DescribeType` call added to drift. This script is the only part that needs
 * the network; the weekly `cfn-schema-refresh` workflow runs it beside the
 * create-only and secret-path captures.
 *
 * What counts as unordered is the schema's own word, read the way
 * CloudFormation drift detection reads it: an array is unordered only when its
 * schema says `insertionOrder: false`. An array marked `true`, or with no
 * `insertionOrder` at all (the registry default is `true`), stays positional,
 * and so does a path that any one declaration (a `oneOf` branch, a second
 * `$ref`) leaves ordered.
 *
 * A path is captured only where the drift normalizer
 * (`canonicalizeUnorderedArraysAtPaths`, `src/analyzer/drift-normalize.ts`)
 * can name it: dotted property names, array elements transparent. Three shapes
 * it cannot name are left positional and only counted:
 * - an array whose element is itself an array (the walk passes a nested array
 *   through untouched, and the inner list shares the outer list's path);
 * - an array under a map value (`patternProperties` / an object
 *   `additionalProperties`): the path would carry the user's map key;
 * - a property name outside `[A-Za-z0-9_]`, which a dotted path cannot carry.
 *
 * The download and unzip reuse `refresh-cfn-schemas.mjs` (origin pinned, no
 * redirect, size caps).
 */
import { renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadSchemaBundle, readSchemaBundle } from './refresh-cfn-schemas.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_PATH = resolve(repoRoot, 'tests/fixtures/cfn-registry-unordered-paths.json');
const bundleUrl = (region: string): string =>
  `https://schema.cloudformation.${region}.amazonaws.com/CloudformationSchema.zip`;
const BUNDLE_URL = bundleUrl('us-east-1');
/** The create-only snapshot's regions, in its order, for a type us-east-1 lacks. */
export const FALLBACK_REGIONS = ['us-west-2', 'eu-west-1', 'eu-central-1', 'ap-northeast-1'] as const;
/** Fewer types than this is a truncated or replaced bundle, never a refresh. */
const MIN_TYPES = 1500;
/** Deeper than any registry schema nests a property; a cyclic `$ref` stops here. */
const MAX_DEPTH = 10;

/** A plain property name: the only segment the drift path spelling can carry. */
const NAMEABLE_SEGMENT = /^[A-Za-z0-9_]+$/;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What one schema yields: the unordered paths, and the counted shapes left positional. */
export interface UnorderedPathsOfSchema {
  /** Segment paths after `/properties/`, array elements transparent, sorted. */
  readonly unordered: string[][];
  /** `insertionOrder: false` arrays the normalizer cannot name (see the header). */
  readonly inexpressible: number;
}

function comparePaths(a: readonly string[], b: readonly string[]): number {
  return a.join('/').localeCompare(b.join('/'));
}

/**
 * Every array path of `schema` marked `insertionOrder: false`, through `$ref`
 * definitions, objects, array items and `oneOf` / `anyOf` / `allOf` branches.
 */
export function unorderedArrayPaths(schema: Json): UnorderedPathsOfSchema {
  const definitions = isObject(schema['definitions']) ? schema['definitions'] : {};
  /** Path id -> every declaration's `insertionOrder === false` at that path. */
  const declared = new Map<string, { path: string[]; unordered: boolean }>();
  let inexpressible = 0;

  /**
   * A node with its `$ref` chain followed to its end. `insertionOrder` is the
   * first one the chain declares: a property's own keyword wins over the
   * definition it references.
   */
  const deref = (
    node: unknown,
    refs: ReadonlySet<string>
  ): { node: Json; refs: Set<string>; insertionOrder: unknown } | undefined => {
    let at: unknown = node;
    let seen = new Set(refs);
    let insertionOrder: unknown;
    for (;;) {
      if (!isObject(at)) return undefined;
      if (insertionOrder === undefined && Object.hasOwn(at, 'insertionOrder'))
        insertionOrder = at['insertionOrder'];
      const ref = at['$ref'];
      if (typeof ref !== 'string') return { node: at, refs: seen, insertionOrder };
      const name = ref.startsWith('#/definitions/') ? ref.slice('#/definitions/'.length) : undefined;
      if (name === undefined || seen.has(name) || !isObject(definitions[name])) return undefined;
      seen = new Set([...seen, name]);
      at = definitions[name];
    }
  };
  type Resolved = NonNullable<ReturnType<typeof deref>>;
  /** A node and each combinator branch of it, dereferenced (a branch inherits the node's keyword). */
  const branches = (at: Resolved): Resolved[] => {
    const out = [at];
    for (const combinator of ['oneOf', 'anyOf', 'allOf']) {
      const list = at.node[combinator];
      if (!Array.isArray(list)) continue;
      for (const branch of list) {
        const d = deref(branch, at.refs);
        if (d !== undefined)
          out.push(d.insertionOrder === undefined ? { ...d, insertionOrder: at.insertionOrder } : d);
      }
    }
    return out;
  };
  const isArrayNode = (node: Json): boolean => node['type'] === 'array' || 'items' in node;
  const record = (path: string[], unordered: boolean): void => {
    // A segment the dotted spelling cannot carry (not a plain property name)
    // leaves the list positional, counted, rather than failing the render.
    if (!path.every((segment) => NAMEABLE_SEGMENT.test(segment))) {
      if (unordered) inexpressible++;
      return;
    }
    const id = JSON.stringify(path);
    const prior = declared.get(id);
    // Unordered only when EVERY declaration says so.
    declared.set(id, { path, unordered: (prior?.unordered ?? true) && unordered });
  };
  /**
   * The schema at `path`. `mapped` is true beneath a map value, where nothing
   * is nameable; there an unordered array is only counted.
   */
  const visit = (raw: unknown, path: string[], refs: ReadonlySet<string>, mapped: boolean): void => {
    if (path.length > MAX_DEPTH) return;
    const at = deref(raw, refs);
    if (at === undefined) return;
    for (const b of branches(at)) {
      if (isArrayNode(b.node)) {
        const unordered = b.insertionOrder === false;
        if (mapped) {
          if (unordered) inexpressible++;
        } else {
          record(path, unordered);
        }
        const items = deref(b.node['items'], b.refs);
        if (items === undefined) continue;
        if (branches(items).some((i) => isArrayNode(i.node))) {
          // An array of arrays: neither list is nameable (header).
          if (unordered && !mapped) {
            record(path, false);
            inexpressible++;
          }
          countNested(items);
          continue;
        }
        // Elements inherit the array's path.
        visitObject(items, path, mapped);
      } else {
        visitObject(b, path, mapped);
      }
    }
  };
  /** Count every `insertionOrder: false` array beneath an array-of-arrays element. */
  const countNested = (at: Resolved, depth = 0): void => {
    if (depth > MAX_DEPTH) return;
    for (const b of branches(at)) {
      if (isArrayNode(b.node)) {
        if (b.insertionOrder === false) inexpressible++;
        const items = deref(b.node['items'], b.refs);
        if (items !== undefined) countNested(items, depth + 1);
      }
      for (const raw of propertySchemas(b.node)) {
        const child = deref(raw, b.refs);
        if (child !== undefined) countNested(child, depth + 1);
      }
    }
  };
  const propertySchemas = (node: Json): unknown[] => [
    ...(isObject(node['properties']) ? Object.values(node['properties']) : []),
    ...(isObject(node['patternProperties']) ? Object.values(node['patternProperties']) : []),
    ...(isObject(node['additionalProperties']) ? [node['additionalProperties']] : []),
  ];
  const visitObject = (at: Resolved, path: string[], mapped: boolean): void => {
    for (const b of branches(at)) {
      const properties = b.node['properties'];
      if (isObject(properties)) {
        for (const [key, raw] of Object.entries(properties)) visit(raw, [...path, key], b.refs, mapped);
      }
      // A map's value sits under the user's key: nothing beneath is nameable.
      const values = [
        ...(isObject(b.node['patternProperties']) ? Object.values(b.node['patternProperties']) : []),
        ...(isObject(b.node['additionalProperties']) ? [b.node['additionalProperties']] : []),
      ];
      for (const value of values) visit(value, [...path, '<key>'], b.refs, true);
    }
  };

  visitObject({ node: schema, refs: new Set(), insertionOrder: undefined }, [], false);
  const unordered = [...declared.values()]
    .filter((d) => d.unordered && d.path.length > 0)
    .map((d) => d.path)
    .sort(comparePaths);
  return { unordered, inexpressible };
}

export interface RegistryUnorderedPathsSnapshot {
  readonly _comment: readonly string[];
  readonly source: string;
  readonly homeRegions: Readonly<Record<string, string>>;
  /** `insertionOrder: false` arrays the normalizer cannot name, summed over every type. */
  readonly inexpressible: number;
  /** Resource type -> its unordered array paths; types with none are left out. */
  readonly types: Readonly<Record<string, readonly (readonly string[])[]>>;
}

export function buildSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryUnorderedPathsSnapshot {
  const types: Record<string, string[][]> = {};
  const read = new Set<string>();
  const homeRegions: Record<string, string> = {};
  let inexpressible = 0;
  const readBundle = (bundle: ReadonlyMap<string, string>, region?: string): void => {
    for (const schemaJson of bundle.values()) {
      const schema = JSON.parse(schemaJson) as Json;
      const typeName = schema['typeName'];
      if (typeof typeName !== 'string' || read.has(typeName)) continue;
      read.add(typeName);
      const paths = unorderedArrayPaths(schema);
      inexpressible += paths.inexpressible;
      if (paths.unordered.length === 0) continue;
      types[typeName] = paths.unordered;
      if (region !== undefined) homeRegions[typeName] = region;
    }
  };
  readBundle(entries);
  if (read.size < MIN_TYPES) {
    throw new Error(
      `the us-east-1 schema bundle carries ${read.size} types (floor ${MIN_TYPES}) — refusing to write a truncated snapshot`
    );
  }
  for (const [region, bundle] of fallbacks) readBundle(bundle, region);
  const sorted: Record<string, string[][]> = {};
  for (const type of Object.keys(types).sort()) sorted[type] = types[type]!;
  const sortedHome: Record<string, string> = {};
  for (const type of Object.keys(homeRegions).sort()) sortedHome[type] = homeRegions[type]!;
  return {
    _comment: [
      'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
      `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with an array property marked`,
      '`insertionOrder: false`, with those paths (segments after `/properties/`, array elements',
      'transparent). Rendered by scripts/gen-unordered-paths.ts into',
      'src/provisioning/unordered-paths-snapshot.generated.ts (go-to-k/cdkd#7271).',
      'Refresh: `vp run gen:cfn-registry-unordered-paths` (network).',
    ],
    source: BUNDLE_URL,
    homeRegions: sortedHome,
    inexpressible,
    types: sorted,
  };
}

/** One type per line, so a refresh diffs per type. */
export function serializeSnapshot(snapshot: RegistryUnorderedPathsSnapshot): string {
  const lines = [
    '{',
    `  "_comment": ${JSON.stringify(snapshot._comment)},`,
    `  "source": ${JSON.stringify(snapshot.source)},`,
    `  "homeRegions": ${JSON.stringify(snapshot.homeRegions)},`,
    `  "inexpressible": ${JSON.stringify(snapshot.inexpressible)},`,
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
  const snapshot = buildSnapshot(entries, fallbacks);
  const tmp = `${SNAPSHOT_PATH}.tmp`;
  writeFileSync(tmp, serializeSnapshot(snapshot));
  renameSync(tmp, SNAPSHOT_PATH);
  const paths = Object.values(snapshot.types).reduce((n, p) => n + p.length, 0);
  process.stderr.write(
    `registry-unordered-paths: wrote ${Object.keys(snapshot.types).length} types, ${paths} paths ` +
      `(${snapshot.inexpressible} unordered arrays left positional: unnameable)\n`
  );
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`registry-unordered-paths: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
