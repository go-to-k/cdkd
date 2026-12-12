/**
 * Codegen: ship each SDK-provider type's CLOSED nested objects and their
 * member lists into the runtime (issue #7944).
 *
 * Reads: tests/fixtures/cfn-schemas/*.json — the `closedObjectMembers` section
 * written by `scripts/refresh-cfn-schemas.mjs`
 * (`src/provisioning/closed-object-members.ts`).
 *
 * Also reads (#8099): tests/fixtures/cfn-registry-closed-objects.json, every
 * registry type's closed objects (the same parse), and
 * tests/fixtures/cfn-undeclared-measured.json, the closed paths where a CREATE
 * change set refused an undeclared member
 * (`scripts/measure-undeclared-and-nested-required.ts`), into
 * `CFN_REFUSED_CLOSED_OBJECT_MEMBERS`: the measured refusals of the whole
 * registry, not only of the types with a schema fixture.
 *
 * Writes: src/provisioning/closed-object-members.generated.ts
 *
 * The deploy pre-flight (`src/provisioning/nested-undeclared-properties.ts`)
 * refuses a nested object carrying a member its closed schema object does not
 * list, for the types measured to be enforced, once the live registry schema
 * confirms it.
 *
 * A generated module rather than a runtime JSON read for the reason
 * `gen-property-coverage.ts` gives: `package.json` `files` ships only `dist/`.
 *
 * Usage: node --experimental-strip-types scripts/gen-closed-object-members.ts
 * CI runs it through `vp run gen:all-matrices` and fails on a diff.
 */
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePathTrie } from '../src/provisioning/path-trie.ts';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const OUT_FILE = resolve(repoRoot, 'src/provisioning/closed-object-members.generated.ts');
const REGISTRY_SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-closed-objects.json');
const MEASURED = resolve(repoRoot, 'tests/fixtures/cfn-undeclared-measured.json');

interface SchemaFixture {
  resourceType?: unknown;
  closedObjectMembers?: Record<string, unknown>;
}

/**
 * Collect `{ type -> [path, members][] }`, types, paths and members sorted. A
 * row whose members are not a non-empty string list is dropped: the runtime
 * reads every row as a refusal rule.
 */
export function collectClosedObjectMembers(
  fixtures: readonly SchemaFixture[]
): Array<[string, Array<[string, string[]]>]> {
  const out: Array<[string, Array<[string, string[]]>]> = [];
  for (const fixture of fixtures) {
    if (typeof fixture.resourceType !== 'string') continue;
    const table = fixture.closedObjectMembers;
    if (!table || typeof table !== 'object') continue;
    const rows = Object.keys(table)
      .sort()
      .flatMap((path): Array<[string, string[]]> => {
        const members = table[path];
        if (!Array.isArray(members) || members.length === 0) return [];
        if (!members.every((m) => typeof m === 'string')) return [];
        return [[path, [...(members as string[])].sort()]];
      });
    if (rows.length > 0) out.push([fixture.resourceType, rows]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Collect `{ type -> [path, members][] }` for every closed path of the registry
 * snapshot where the measurement recorded the undeclared member refused
 * (#8099), types, paths and members sorted. A path the snapshot no longer
 * holds, or whose row is malformed, is left out.
 */
export function collectRefusedClosedObjectMembers(
  measured: { types?: unknown },
  snapshot: { types?: unknown }
): Array<[string, Array<[string, string[]]>]> {
  const current = (snapshot.types ?? {}) as Record<string, Record<string, unknown>>;
  const types = (measured.types ?? {}) as Record<string, { nested?: { refused?: unknown } }>;
  const out: Array<[string, Array<[string, string[]]>]> = [];
  for (const [type, row] of Object.entries(types)) {
    const table = current[type];
    const refused = row?.nested?.refused;
    if (!table || !Array.isArray(refused)) continue;
    const rows = refused
      .filter((p): p is string => typeof p === 'string' && Object.hasOwn(table, p))
      .sort()
      .flatMap((path): Array<[string, string[]]> => {
        const members = table[path];
        if (!Array.isArray(members) || members.length === 0) return [];
        if (!members.every((m) => typeof m === 'string')) return [];
        return [[path, [...(members as string[])].sort()]];
      });
    if (rows.length > 0) out.push([type, rows]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

function main(): void {
  const fixtures = readdirSync(FIXTURE_DIR)
    .filter((f) => f.startsWith('AWS-') && f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(FIXTURE_DIR, f), 'utf8')) as SchemaFixture);
  const table = collectClosedObjectMembers(fixtures);
  if (table.length === 0) {
    throw new Error(
      `No closedObjectMembers section found in ${FIXTURE_DIR}. ` +
        'Re-capture the fixtures with `vp run gen:cfn-schemas-from-zip` first.'
    );
  }

  const refused = collectRefusedClosedObjectMembers(
    JSON.parse(readFileSync(MEASURED, 'utf8')) as { types?: unknown },
    JSON.parse(readFileSync(REGISTRY_SNAPSHOT, 'utf8')) as { types?: unknown }
  );

  // One JSON STRING per type, parsed on first use, as in
  // `property-shape.generated.ts`: this module is loaded on every deploy.
  const render = (rows: Array<[string, Array<[string, string[]]>]>): string =>
    rows
      .map(([type, paths]) => {
        const json = JSON.stringify(Object.fromEntries(paths));
        return `  [${JSON.stringify(type)}, ${JSON.stringify(json)}],`;
      })
      .join('\n');

  const content = `/**
 * AUTO-GENERATED by scripts/gen-closed-object-members.ts — DO NOT EDIT BY HAND.
 * Sources: the \`closedObjectMembers\` section of tests/fixtures/cfn-schemas/*.json;
 * tests/fixtures/cfn-registry-closed-objects.json and
 * tests/fixtures/cfn-undeclared-measured.json (CFN_REFUSED_CLOSED_OBJECT_MEMBERS).
 * Regenerate: \`vp run gen:closed-object-members\`.
 *
 * Per resource type, a JSON object mapping each nested property PATH (dotted,
 * array-transparent) whose schema object is CLOSED to the members it may
 * carry (\`closed-object-members.ts\`). What the SCHEMA says, not what
 * CloudFormation enforces: \`nested-undeclared-properties.ts\` reads these only
 * for types measured to be enforced.
 */

export const CLOSED_OBJECT_MEMBERS: ReadonlyMap<string, string> = new Map<string, string>([
${render(table)}
]);

/**
 * Per registry resource type, the closed paths where a CREATE change set
 * refused an undeclared member (\`Unsupported property [X]\`, early
 * validation; nothing executed; issue #8099) with their members, as a path
 * trie (\`path-trie.ts\`): QuickSight's Definition trees repeat long prefixes.
 */
export const CFN_REFUSED_CLOSED_OBJECT_MEMBERS: ReadonlyMap<string, string> = new Map<
  string,
  string
>([
${refused.map(([type, paths]) => `  [${JSON.stringify(type)}, ${JSON.stringify(encodePathTrie(paths))}],`).join('\n')}
]);
`;

  const tmp = `${OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, OUT_FILE);
  console.log(
    `Wrote closed object members for ${table.length} types and measured refusals for ` +
      `${refused.length} registry types to ${OUT_FILE}`
  );
}

const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === __filename;
};

if (isMainModule()) {
  main();
}
