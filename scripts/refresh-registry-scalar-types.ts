/**
 * Capture every resource type's SCALAR property types — each path whose schema
 * admits exactly one of `string` / `integer` / `number` / `boolean` — from the
 * public CloudFormation schema bundle into
 * `tests/fixtures/cfn-registry-scalar-types.json` (go-to-k/cdkd#7896).
 *
 * `scripts/gen-property-scalar-types.ts` renders the committed capture into
 * `src/provisioning/property-scalar-types.generated.ts`, the table
 * `src/provisioning/schema-scalar-coerce.ts` reads to send a template scalar
 * in its schema's type, as CloudFormation does (a number where the schema
 * wants a string, `"5"` where it wants an integer). This script is the only
 * part that needs the network; the weekly `cfn-schema-refresh` workflow runs
 * it beside the create-only, secret-path and unordered-path captures.
 *
 * The paths and the rules deciding which hold come from
 * `refresh-cfn-schemas.mjs`'s `extractPropertyTypes`, the same walk the SDK
 * provider fixtures' `propertyTypes` section is built by: a `$ref`'s siblings
 * are ignored, `oneOf` / `anyOf` arms keep only what every arm agrees on, map
 * values are not followed, and a schema with no `handlers` (a legacy type)
 * yields nothing. A path admitting two types (`integer|string`) is left out:
 * either spelling is accepted there.
 *
 * Each type's rows are stored as a TREE (a property name per key, `[]` for an
 * array's elements, a one-letter kind at a leaf), one type per line, so the
 * capture stays a third of the dotted-path size and a refresh diffs per type.
 *
 * The download and unzip reuse `refresh-cfn-schemas.mjs` (origin pinned, no
 * redirect, size caps).
 */
import { renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  downloadSchemaBundle,
  extractPropertyTypes,
  readSchemaBundle,
} from './refresh-cfn-schemas.mjs';
import { FALLBACK_REGIONS } from './refresh-registry-create-only-paths.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_PATH = resolve(repoRoot, 'tests/fixtures/cfn-registry-scalar-types.json');
const bundleUrl = (region: string): string =>
  `https://schema.cloudformation.${region}.amazonaws.com/CloudformationSchema.zip`;
const BUNDLE_URL = bundleUrl('us-east-1');
/** The create-only snapshot's regions, the one list every capture reads (go-to-k/cdkd#8241). */
export { FALLBACK_REGIONS };
/** Fewer types than this is a truncated or replaced bundle, never a refresh. */
const MIN_TYPES = 1500;

/** The one-letter kind a leaf carries. */
export const SCALAR_KIND_CODES = {
  string: 's',
  integer: 'i',
  number: 'n',
  boolean: 'b',
} as const;
export type ScalarKindCode = (typeof SCALAR_KIND_CODES)[keyof typeof SCALAR_KIND_CODES];

/** A type's rows: a property name (or `[]`) per key, a kind code at each leaf. */
export interface ScalarTypeTree {
  [segment: string]: ScalarTypeTree | ScalarKindCode;
}

/** The array-element key of a tree; no CloudFormation property is named this. */
export const ITEMS_KEY = '[]';

/**
 * Fold dotted `path -> type` rows (the `extractPropertyTypes` spelling:
 * `Rules[].Action.Monetize.PriceMultiplier`) into a tree, keeping only the
 * single-scalar rows. Exported for tests.
 */
export function scalarTypeTree(propertyTypes: Readonly<Record<string, string>>): ScalarTypeTree {
  const root: ScalarTypeTree = {};
  for (const path of Object.keys(propertyTypes).sort()) {
    const type = propertyTypes[path]!;
    if (!Object.hasOwn(SCALAR_KIND_CODES, type)) continue;
    const kind = SCALAR_KIND_CODES[type as keyof typeof SCALAR_KIND_CODES];
    const steps: string[] = [];
    for (const segment of path.split('.')) {
      const name = segment.replace(/(\[\])+$/, '');
      steps.push(name);
      for (let depth = (segment.length - name.length) / 2; depth > 0; depth--) steps.push(ITEMS_KEY);
    }
    let node = root;
    for (const step of steps.slice(0, -1)) {
      const child = node[step];
      // A scalar row never sits above another row: a scalar has no members.
      if (typeof child === 'string') throw new Error(`scalar row above another at ${path}`);
      node = node[step] = child ?? {};
    }
    node[steps[steps.length - 1]!] = kind;
  }
  return root;
}

export interface RegistryScalarTypesSnapshot {
  readonly _comment: readonly string[];
  readonly source: string;
  /** Resource type -> its scalar-type tree; types with no scalar row are left out. */
  readonly types: Readonly<Record<string, ScalarTypeTree>>;
}

/**
 * Every type's scalar tree, us-east-1 first, then each fallback region for a
 * type it lacks.
 */
export function buildSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryScalarTypesSnapshot {
  const types: Record<string, ScalarTypeTree> = {};
  const read = new Set<string>();
  for (const bundle of [entries, ...fallbacks.map(([, b]) => b)]) {
    for (const schemaJson of bundle.values()) {
      const typeName = (JSON.parse(schemaJson) as { typeName?: unknown }).typeName;
      if (typeof typeName !== 'string' || read.has(typeName)) continue;
      read.add(typeName);
      const tree = scalarTypeTree(extractPropertyTypes(schemaJson).propertyTypes);
      if (Object.keys(tree).length > 0) types[typeName] = tree;
    }
  }
  if (read.size < MIN_TYPES) {
    throw new Error(
      `the schema bundles carry ${read.size} types (floor ${MIN_TYPES}) — refusing to write a truncated snapshot`
    );
  }
  const sorted: Record<string, ScalarTypeTree> = {};
  for (const type of Object.keys(types).sort()) sorted[type] = types[type]!;
  return {
    _comment: [
      'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
      `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with a property path whose schema admits`,
      'exactly one scalar type, as a tree: a property name per key, `[]` for array elements, and',
      's / i / n / b (string / integer / number / boolean) at a leaf. Rendered by',
      'scripts/gen-property-scalar-types.ts into src/provisioning/property-scalar-types.generated.ts',
      '(go-to-k/cdkd#7896). Refresh: `vp run gen:cfn-registry-scalar-types` (network).',
    ],
    source: BUNDLE_URL,
    types: sorted,
  };
}

/** One type per line, so a refresh diffs per type. */
export function serializeSnapshot(snapshot: RegistryScalarTypesSnapshot): string {
  const lines = [
    '{',
    `  "_comment": ${JSON.stringify(snapshot._comment)},`,
    `  "source": ${JSON.stringify(snapshot.source)},`,
    '  "types": {',
  ];
  const entries = Object.entries(snapshot.types);
  entries.forEach(([type, tree], i) => {
    lines.push(`    ${JSON.stringify(type)}: ${JSON.stringify(tree)}${i < entries.length - 1 ? ',' : ''}`);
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
  process.stderr.write(
    `registry-scalar-types: wrote ${Object.keys(snapshot.types).length} types\n`
  );
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`registry-scalar-types: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
