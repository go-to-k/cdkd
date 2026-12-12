/**
 * Codegen: ship every registry type's top-level `required` list into the
 * runtime (issues #7571, #8082).
 *
 * Reads:
 * - tests/fixtures/cfn-registry-top-level-required.json — every type of the
 *   public registry schema bundle with its top-level `required` list, written
 *   by `scripts/refresh-registry-create-only-paths.ts` (#8082). Until #8082
 *   the list came from the 154 schema fixtures, so every other type (the
 *   Cloud Control population included) was never checked.
 * - tests/fixtures/cfn-top-level-required-measured.json — per type, the
 *   required properties a CREATE change set of `Properties: {}` named as
 *   missing (`scripts/measure-top-level-required.ts`, #8082).
 * - tests/fixtures/cfn-schemas/*.json — `properties`, every top-level
 *   property the schema declares (#7573).
 *
 * Writes: src/provisioning/top-level-required.generated.ts
 *
 * The deploy pre-flight (`ProviderRegistry.validateResourceProperties` ->
 * `src/provisioning/top-level-required.ts`) refuses a resource that lacks a
 * property its schema lists as top-level `required` — only for the types that
 * module lists as measured to be enforced by CloudFormation. The table carries
 * every captured type; the filter lives beside the refusal, as in
 * `gen-nested-required.ts`.
 *
 * Usage: node --experimental-strip-types scripts/gen-top-level-required.ts
 * CI runs it through `vp run gen:all-matrices` and fails on a diff.
 */
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const OUT_FILE = resolve(repoRoot, 'src/provisioning/top-level-required.generated.ts');
const REGISTRY_SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-top-level-required.json');
const MEASURED = resolve(repoRoot, 'tests/fixtures/cfn-top-level-required-measured.json');

interface SchemaFixture {
  resourceType?: unknown;
  properties?: unknown;
}

/**
 * Collect `[type, every top-level property the schema declares]`, types and
 * members sorted (issue #7573): the undeclared-property pre-flight in
 * `src/provisioning/undeclared-properties.ts` reads it. A fixture with no
 * `properties` list is left out (never checked), never written as empty.
 */
export function collectTopLevelProperties(
  fixtures: readonly SchemaFixture[]
): Array<[string, string[]]> {
  const out: Array<[string, string[]]> = [];
  for (const fixture of fixtures) {
    if (typeof fixture.resourceType !== 'string' || !Array.isArray(fixture.properties)) continue;
    const members = fixture.properties.filter((m): m is string => typeof m === 'string').sort();
    if (members.length > 0) out.push([fixture.resourceType, members]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Collect `[type, required top-level properties]` from the registry snapshot
 * (`types`: type -> one-segment paths), types and members sorted; a type
 * listing nothing is left out (#8082).
 */
export function collectRegistryTopLevelRequired(snapshot: {
  types?: unknown;
}): Array<[string, string[]]> {
  const out: Array<[string, string[]]> = [];
  const types = (snapshot.types ?? {}) as Record<string, unknown>;
  for (const [type, paths] of Object.entries(types)) {
    if (!Array.isArray(paths)) continue;
    const members = paths
      .filter((p): p is [string] => Array.isArray(p) && p.length === 1 && typeof p[0] === 'string')
      .map((p) => p[0])
      .sort();
    if (members.length > 0) out.push([type, members]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Collect `[type, required properties a change set refused missing]` from the
 * measurement, kept only where the property is still in the type's current
 * `required` list (#8082). A type with no refusal is left out.
 */
export function collectRefusedTopLevelRequired(
  measured: { types?: unknown },
  required: ReadonlyMap<string, readonly string[]>
): Array<[string, string[]]> {
  const out: Array<[string, string[]]> = [];
  const types = (measured.types ?? {}) as Record<string, { refused?: unknown }>;
  for (const [type, row] of Object.entries(types)) {
    const listed = new Set(required.get(type) ?? []);
    const refused = Array.isArray(row?.refused) ? row.refused : [];
    const members = refused
      .filter((m): m is string => typeof m === 'string' && listed.has(m))
      .sort();
    if (members.length > 0) out.push([type, members]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

function main(): void {
  const fixtures = readdirSync(FIXTURE_DIR)
    .filter((f) => f.startsWith('AWS-') && f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(FIXTURE_DIR, f), 'utf8')) as SchemaFixture);
  const table = collectRegistryTopLevelRequired(
    JSON.parse(readFileSync(REGISTRY_SNAPSHOT, 'utf8')) as { types?: unknown }
  );
  // A floor, so a truncated or emptied snapshot fails here instead of
  // silently disabling the check (1,702 types listed a requirement, 2026-12).
  if (table.length < 1500) {
    throw new Error(
      `${REGISTRY_SNAPSHOT} lists a top-level required property for ${table.length} types ` +
        '(floor 1500). Re-capture it with `vp run gen:cfn-registry-create-only-paths`.'
    );
  }
  const refused = collectRefusedTopLevelRequired(
    JSON.parse(readFileSync(MEASURED, 'utf8')) as { types?: unknown },
    new Map(table)
  );

  const declared = collectTopLevelProperties(fixtures);
  const rows = (entries: Array<[string, string[]]>): string =>
    entries
      .map(([type, members]) => `  [${JSON.stringify(type)}, ${JSON.stringify(members)}],`)
      .join('\n');

  const content = `/**
 * AUTO-GENERATED by scripts/gen-top-level-required.ts — DO NOT EDIT BY HAND.
 * Sources: tests/fixtures/cfn-registry-top-level-required.json (every registry
 * type's top-level \`required\` list), tests/fixtures/cfn-top-level-required-measured.json
 * (the change-set measurement), and \`properties\` of tests/fixtures/cfn-schemas/*.json.
 * Regenerate: \`vp run gen:top-level-required\`.
 *
 * TOP_LEVEL_REQUIRED and TOP_LEVEL_PROPERTIES are what the SCHEMA says, not
 * what CloudFormation enforces: the pre-flight refusals in
 * \`top-level-required.ts\` and \`undeclared-properties.ts\` read them only for
 * types measured to be enforced.
 */

/** Per resource type of the registry, the top-level properties its schema lists as \`required\`. */
export const TOP_LEVEL_REQUIRED: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
${rows(table)}
]);

/**
 * Per resource type, the required top-level properties a CREATE change set
 * with \`Properties: {}\` named as missing (\`Required property [X] not found\`,
 * early validation), each still in the type's TOP_LEVEL_REQUIRED list.
 */
export const CFN_REFUSED_TOP_LEVEL_REQUIRED: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
${rows(refused)}
]);

/** Per resource type, every top-level property its schema declares (read-only ones included). */
export const TOP_LEVEL_PROPERTIES: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
${rows(declared)}
]);
`;

  const tmp = `${OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, OUT_FILE);
  console.log(
    `Wrote top-level required lists for ${table.length} types (${refused.length} measured ` +
      `refused) and property lists for ${declared.length} types to ${OUT_FILE}`
  );
}

const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === __filename;
};

if (isMainModule()) {
  main();
}
