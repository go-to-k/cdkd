import { renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FREE_KEY,
  downloadSchemaBundle,
  extractFreeKeyTypes,
  extractOpenObjects,
  extractPropertyTypes,
  readSchemaBundle,
} from './refresh-cfn-schemas.mjs';
import { FALLBACK_REGIONS } from './refresh-registry-create-only-paths.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_PATH = resolve(repoRoot, 'tests/fixtures/cfn-registry-scalar-types.json');
const bundleUrl = (region: string): string =>
  `https://schema.cloudformation.${region}.amazonaws.com/CloudformationSchema.zip`;
const BUNDLE_URL = bundleUrl('us-east-1');
export { FALLBACK_REGIONS };
const MIN_TYPES = 1500;

export const SCALAR_KIND_CODES = {
  string: 's',
  integer: 'i',
  number: 'n',
  boolean: 'b',
} as const;
export type ScalarKindCode = (typeof SCALAR_KIND_CODES)[keyof typeof SCALAR_KIND_CODES];

export interface ScalarTypeTree {
  [segment: string]: ScalarTypeTree | ScalarKindCode;
}

export const ITEMS_KEY = '[]';
export { FREE_KEY };

export function scalarTypeTree(propertyTypes: Readonly<Record<string, string>>): ScalarTypeTree {
  const root: ScalarTypeTree = {};
  for (const path of Object.keys(propertyTypes).sort()) {
    const type = propertyTypes[path]!;
    const named = type === 'named';
    if (!named && !Object.hasOwn(SCALAR_KIND_CODES, type)) continue;
    const kind = named ? {} : SCALAR_KIND_CODES[type as keyof typeof SCALAR_KIND_CODES];
    const steps: string[] = [];
    for (const segment of path.split('.')) {
      const name = segment.replace(/(\[\])+$/, '');
      steps.push(name);
      for (let depth = (segment.length - name.length) / 2; depth > 0; depth--) steps.push(ITEMS_KEY);
    }
    let node = root;
    for (const step of steps.slice(0, -1)) {
      const child = node[step];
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
  readonly types: Readonly<Record<string, ScalarTypeTree>>;
  readonly openObjects: Readonly<Record<string, readonly string[]>>;
}

export function buildSnapshot(
  entries: ReadonlyMap<string, string>,
  fallbacks: ReadonlyArray<readonly [region: string, entries: ReadonlyMap<string, string>]> = []
): RegistryScalarTypesSnapshot {
  const types: Record<string, ScalarTypeTree> = {};
  const open: Record<string, string[]> = {};
  const read = new Set<string>();
  for (const bundle of [entries, ...fallbacks.map(([, b]) => b)]) {
    for (const schemaJson of bundle.values()) {
      const typeName = (JSON.parse(schemaJson) as { typeName?: unknown }).typeName;
      if (typeof typeName !== 'string' || read.has(typeName)) continue;
      read.add(typeName);
      const tree = scalarTypeTree({
        ...extractPropertyTypes(schemaJson).propertyTypes,
        ...extractFreeKeyTypes(schemaJson),
      });
      if (Object.keys(tree).length > 0) types[typeName] = tree;
      const objects = extractOpenObjects(schemaJson);
      if (objects.length > 0) open[typeName] = objects;
    }
  }
  if (read.size < MIN_TYPES) {
    throw new Error(
      `the schema bundles carry ${read.size} types (floor ${MIN_TYPES}) — refusing to write a truncated snapshot`
    );
  }
  const sorted: Record<string, ScalarTypeTree> = {};
  for (const type of Object.keys(types).sort()) sorted[type] = types[type]!;
  const openObjects = Object.fromEntries(Object.entries(open).sort(([a], [b]) => (a < b ? -1 : 1)));
  return {
    _comment: [
      'Every resource type in the public CloudFormation registry schema bundle (us-east-1, then',
      `${FALLBACK_REGIONS.join(', ')} for a type it lacks) with a property path whose schema admits`,
      'exactly one scalar type, as a tree: a property name per key, `[]` for array elements, `{}`',
      'for a key of a map the schema does not name, and s / i / n / b (string / integer / number /',
      'boolean) at a leaf; `openObjects` lists the paths that admit an object whose members the',
      'schema does not type. Rendered by',
      'scripts/gen-property-scalar-types.ts into src/provisioning/property-scalar-types.generated.ts',
      '(go-to-k/cdkd#7896). Refresh: `vp run gen:cfn-registry-scalar-types` (network).',
    ],
    source: BUNDLE_URL,
    types: sorted,
    openObjects,
  };
}

export function serializeSnapshot(snapshot: RegistryScalarTypesSnapshot): string {
  const lines = [
    '{',
    `  "_comment": ${JSON.stringify(snapshot._comment)},`,
    `  "source": ${JSON.stringify(snapshot.source)},`,
    '  "types": {',
  ];
  const rows = (record: Readonly<Record<string, unknown>>): void => {
    const entries = Object.entries(record);
    entries.forEach(([type, value], i) => {
      lines.push(
        `    ${JSON.stringify(type)}: ${JSON.stringify(value)}${i < entries.length - 1 ? ',' : ''}`
      );
    });
  };
  rows(snapshot.types);
  lines.push('  },', '  "openObjects": {');
  rows(snapshot.openObjects);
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
