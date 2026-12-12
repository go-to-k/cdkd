/**
 * Codegen: ship each SDK-provider type's per-path array / object kinds into
 * the runtime (issue #4357).
 *
 * Reads: tests/fixtures/cfn-schemas/*.json — the `propertyShapes` section
 * written by `scripts/refresh-cfn-schemas.mjs` (`extractPropertyShapes`).
 *
 * Also reads (#8099): tests/fixtures/cfn-registry-property-shapes.json, every
 * registry type's kinds (the same parse), and
 * tests/fixtures/cfn-property-shape-measured.json, whether a CREATE change set
 * refused the wrong kind (`scripts/measure-property-shape.ts`), into
 * `CFN_REFUSED_PROPERTY_SHAPES`: the measured-refusing registry types without
 * a schema fixture.
 *
 * Writes: src/provisioning/property-shape.generated.ts
 *
 * The deploy pre-flight (`ProviderRegistry.validateResourceProperties` ->
 * `src/provisioning/property-shape.ts`) refuses a list where the schema wants
 * an object, or the reverse, before any provider runs.
 *
 * A generated module rather than a runtime JSON read for the reason
 * `gen-property-coverage.ts` gives: `package.json` `files` ships only `dist/`.
 *
 * Usage: node --experimental-strip-types scripts/gen-property-shape.ts
 * CI runs it through `vp run gen:all-matrices` and fails on a diff.
 */
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePathTrie } from '../src/provisioning/path-trie.ts';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const OUT_FILE = resolve(repoRoot, 'src/provisioning/property-shape.generated.ts');
const REGISTRY_SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-property-shapes.json');
const MEASURED = resolve(repoRoot, 'tests/fixtures/cfn-property-shape-measured.json');

interface SchemaFixture {
  resourceType?: unknown;
  propertyShapes?: Record<string, unknown>;
}

/**
 * Collect `{ type -> [path, kind][] }`, types and paths sorted. A row whose
 * kind is not `array` / `object` is dropped rather than shipped: the runtime
 * reads every row as a refusal rule.
 */
export function collectPropertyShapes(
  fixtures: readonly SchemaFixture[]
): Array<[string, Array<[string, 'array' | 'object']>]> {
  const out: Array<[string, Array<[string, 'array' | 'object']>]> = [];
  for (const fixture of fixtures) {
    if (typeof fixture.resourceType !== 'string') continue;
    const table = fixture.propertyShapes;
    if (!table || typeof table !== 'object') continue;
    const rows = Object.keys(table)
      .sort()
      .flatMap((path): Array<[string, 'array' | 'object']> => {
        const kind = table[path];
        return kind === 'array' || kind === 'object' ? [[path, kind]] : [];
      });
    if (rows.length > 0) out.push([fixture.resourceType, rows]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Collect `{ type -> [path, kind][] }` from the registry snapshot for each type
 * whose measurement refused the wrong kind at a path the snapshot still gives
 * that kind, leaving out `skip` (the schema-fixture types, whose own table
 * wins) (#8099). Types and paths sorted; a non-`array` / `object` kind dropped.
 */
export function collectRefusedPropertyShapes(
  measured: { types?: unknown },
  snapshot: { types?: unknown },
  skip: ReadonlySet<string>
): Array<[string, Array<[string, 'array' | 'object']>]> {
  const current = (snapshot.types ?? {}) as Record<string, Record<string, unknown>>;
  const types = (measured.types ?? {}) as Record<string, { path?: unknown; expected?: unknown; refused?: unknown }>;
  return collectPropertyShapes(
    Object.entries(types)
      .filter(([type, row]) => {
        const table = current[type];
        return (
          !skip.has(type) &&
          row?.refused === true &&
          typeof row.path === 'string' &&
          table !== undefined &&
          Object.hasOwn(table, row.path) &&
          table[row.path] === row.expected
        );
      })
      .map(([type]) => ({ resourceType: type, propertyShapes: current[type] }))
  );
}

function main(): void {
  const fixtures = readdirSync(FIXTURE_DIR)
    .filter((f) => f.startsWith('AWS-') && f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(FIXTURE_DIR, f), 'utf8')) as SchemaFixture);
  const table = collectPropertyShapes(fixtures);
  if (table.length === 0) {
    throw new Error(
      `No propertyShapes section found in ${FIXTURE_DIR}. ` +
        'Re-capture the fixtures with `vp run gen:cfn-schemas-from-zip` first.'
    );
  }

  const refused = collectRefusedPropertyShapes(
    JSON.parse(readFileSync(MEASURED, 'utf8')) as { types?: unknown },
    JSON.parse(readFileSync(REGISTRY_SNAPSHOT, 'utf8')) as { types?: unknown },
    new Set(table.map(([type]) => type))
  );

  // One JSON STRING per type, parsed on first use: a string literal costs the
  // parser almost nothing, and this module sits in the chunk every command
  // loads, so an object literal per row would be paid on every CLI start.
  const render = (rows: Array<[string, Array<[string, 'array' | 'object']>]>): string =>
    rows
      .map(([type, paths]) => {
        const json = JSON.stringify(Object.fromEntries(paths));
        return `  [${JSON.stringify(type)}, ${JSON.stringify(json)}],`;
      })
      .join('\n');

  const content = `/**
 * AUTO-GENERATED by scripts/gen-property-shape.ts — DO NOT EDIT BY HAND.
 * Sources: the \`propertyShapes\` section of tests/fixtures/cfn-schemas/*.json;
 * tests/fixtures/cfn-registry-property-shapes.json and
 * tests/fixtures/cfn-property-shape-measured.json (CFN_REFUSED_PROPERTY_SHAPES).
 * Regenerate: \`vp run gen:property-shape\`.
 *
 * Per resource type, a JSON object mapping each property PATH (dotted; \`[]\`
 * marks an array's elements) to the JSON kind its schema requires there. Only
 * paths whose schema admits exactly one of \`array\` / \`object\` are listed;
 * the pre-flight refusal in \`property-shape.ts\` parses a type's string on its
 * first lookup. Strings rather than object literals keep this module's import
 * cost off every CLI start.
 */

export const PROPERTY_SHAPES: ReadonlyMap<string, string> = new Map<string, string>([
${render(table)}
]);

/**
 * The same, for each registry type without a schema fixture on which a CREATE
 * change set (never executed) refused the wrong kind (\`expected type:
 * JSONArray\` / \`JSONObject\`, issue #8099), as a path trie (\`path-trie.ts\`).
 */
export const CFN_REFUSED_PROPERTY_SHAPES: ReadonlyMap<string, string> = new Map<string, string>([
${refused.map(([type, paths]) => `  [${JSON.stringify(type)}, ${JSON.stringify(encodePathTrie(paths))}],`).join('\n')}
]);
`;

  const tmp = `${OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, OUT_FILE);
  console.log(
    `Wrote property shapes for ${table.length} types and ${refused.length} measured registry types to ${OUT_FILE}`
  );
}

const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === __filename;
};

if (isMainModule()) {
  main();
}
