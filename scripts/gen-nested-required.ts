/**
 * Codegen: ship each SDK-provider type's nested `required` lists into the
 * runtime (issue #1802).
 *
 * Reads: tests/fixtures/cfn-schemas/*.json — the `nestedRequired`,
 * `combinatorNestedRequired` and `orphanNestedRequired` sections written by
 * `scripts/refresh-cfn-schemas.mjs` (`extractNestedRequired` and its two
 * siblings, issue #7953).
 *
 * Also reads (#8099): tests/fixtures/cfn-registry-nested-required.json, every
 * registry type's nested `required` lists, and
 * tests/fixtures/cfn-nested-required-measured.json, the members a CREATE
 * change set named as missing per path
 * (`scripts/measure-undeclared-and-nested-required.ts`), into
 * `CFN_REFUSED_NESTED_REQUIRED`: the measured refusals of the whole registry,
 * not only of the types with a schema fixture.
 * For measured combinator paths outside those fixtures (#8330), also read
 * cfn-preflight-paths-measured.json and cfn-registry-unreached-nested-required.json.
 *
 * Writes: src/provisioning/nested-required.generated.ts
 *
 * The deploy pre-flight (`ProviderRegistry.validateResourceProperties` ->
 * `src/provisioning/nested-required.ts`) refuses a nested block that is
 * PRESENT but lacks a member its schema definition requires — only for the
 * types that module lists as measured to be enforced by CloudFormation. The
 * table carries every captured type; the filter lives beside the refusal.
 *
 * A generated module rather than a runtime JSON read for the reason
 * `gen-property-coverage.ts` gives: `package.json` `files` ships only `dist/`.
 *
 * Usage: node --experimental-strip-types scripts/gen-nested-required.ts
 * CI runs it through `vp run gen:all-matrices` and fails on a diff.
 */
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePathTrie } from '../src/provisioning/path-trie.ts';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const OUT_FILE = resolve(repoRoot, 'src/provisioning/nested-required.generated.ts');
const REGISTRY_SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-nested-required.json');
const MEASURED = resolve(repoRoot, 'tests/fixtures/cfn-nested-required-measured.json');
const SUPPLEMENT = resolve(repoRoot, 'tests/fixtures/cfn-preflight-paths-measured.json');
const UNREACHED = resolve(repoRoot, 'tests/fixtures/cfn-registry-unreached-nested-required.json');

type Section = 'nestedRequired' | 'combinatorNestedRequired' | 'orphanNestedRequired';

type SchemaFixture = { resourceType?: unknown } & Partial<Record<Section, Record<string, string[]>>>;

/** One generated table per fixture section, in this order. */
const TABLES: ReadonlyArray<{ section: Section; name: string; doc: string }> = [
  {
    section: 'nestedRequired',
    name: 'NESTED_REQUIRED',
    doc: `Per resource type, each nested property PATH (dotted, arrays transparent)
 * mapped to the members its schema definition lists as \`required\`. What the
 * SCHEMA says, not what CloudFormation enforces: the pre-flight refusal in
 * \`nested-required.ts\` reads it only for types measured to be enforced.`,
  },
  {
    section: 'combinatorNestedRequired',
    name: 'NESTED_REQUIRED_IN_COMBINATORS',
    doc: `The same, for the lists reached only through a \`oneOf\` / \`anyOf\` arm or an
 * \`allOf\` member (issue #7953). The pre-flight reads a path of it only once
 * that path is measured (\`CFN_ENFORCED_COMBINATOR_PATHS\`).`,
  },
  {
    section: 'orphanNestedRequired',
    name: 'NESTED_REQUIRED_IN_ORPHANS',
    doc: `The same, under a schema definition no property reaches, keyed
 * \`<Definition>.<path>\` (issue #7953). The pre-flight reads a path of it only
 * once that path is measured (\`CFN_ENFORCED_ORPHAN_PATHS\`).`,
  },
];

/** Collect `{ type -> { path -> required members } }` of one section, types and paths sorted. */
export function collectNestedRequired(
  fixtures: readonly SchemaFixture[],
  section: Section = 'nestedRequired'
): Array<[string, Array<[string, string[]]>]> {
  const out: Array<[string, Array<[string, string[]]>]> = [];
  for (const fixture of fixtures) {
    if (typeof fixture.resourceType !== 'string') continue;
    const table = fixture[section];
    if (!table || typeof table !== 'object') continue;
    const paths = Object.keys(table)
      .sort()
      .map((path): [string, string[]] => [path, [...(table[path] ?? [])].sort()])
      .filter(([, members]) => members.length > 0);
    if (paths.length > 0) out.push([fixture.resourceType, paths]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Collect `{ type -> { path -> refused members } }` from the measurement
 * (#8099): per path, the members a change set named as missing, kept only
 * where the measured `required` list is still the registry snapshot's list
 * for that path, and only members of that list. Paths and types with no
 * refusal are left out.
 */
export function collectRefusedNestedRequired(
  measured: { types?: unknown },
  snapshot: { types?: unknown }
): Array<[string, Array<[string, string[]]>]> {
  const current = (snapshot.types ?? {}) as Record<string, Record<string, string[]> | null>;
  const types = (measured.types ?? {}) as Record<
    string,
    { paths?: Record<string, { required?: unknown; refused?: unknown }> }
  >;
  const out: Array<[string, Array<[string, string[]]>]> = [];
  for (const [type, row] of Object.entries(types)) {
    const lists = current[type];
    if (!row?.paths || !lists) continue;
    const paths: Array<[string, string[]]> = [];
    for (const [path, cell] of Object.entries(row.paths)) {
      const list = Object.hasOwn(lists, path) ? lists[path]! : undefined;
      if (!list || !Array.isArray(cell.required) || !Array.isArray(cell.refused)) continue;
      if (JSON.stringify([...cell.required].sort()) !== JSON.stringify([...list].sort())) continue;
      const refused = (cell.refused as unknown[])
        .filter((m): m is string => typeof m === 'string' && list.includes(m))
        .sort();
      if (refused.length > 0) paths.push([path, refused]);
    }
    if (paths.length > 0) out.push([type, paths.sort(([a], [b]) => a.localeCompare(b))]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

/** Add only measured refusals missing from the individual schema fixtures. */
export function addMeasuredCombinators(
  fixtures: SchemaFixture[],
  measured: Record<string, { combinators?: Record<string, { required: string[]; refused: boolean }> }>,
  snapshot: Record<string, { combinator?: Record<string, string[]> }>
): void {
  for (const [resourceType, row] of Object.entries(measured)) {
    if (!row.combinators) continue;
    let fixture = fixtures.find((candidate) => candidate.resourceType === resourceType);
    for (const [path, { required, refused }] of Object.entries(row.combinators)) {
      if (refused !== true) continue;
      const members = snapshot[resourceType]?.combinator?.[path];
      if (!members?.length || JSON.stringify([...members].sort()) !== JSON.stringify(required)) {
        throw new Error(`${resourceType} ${path}: required members changed, re-measure this combinator`);
      }
      if (!fixture) {
        fixture = { resourceType };
        fixtures.push(fixture);
      }
      const paths = (fixture.combinatorNestedRequired ??= {});
      if (!Object.hasOwn(paths, path)) paths[path] = members;
    }
  }
}

function main(): void {
  const fixtures = readdirSync(FIXTURE_DIR)
    .filter((f) => f.startsWith('AWS-') && f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(FIXTURE_DIR, f), 'utf8')) as SchemaFixture);
  addMeasuredCombinators(
    fixtures,
    JSON.parse(readFileSync(SUPPLEMENT, 'utf8')).types,
    JSON.parse(readFileSync(UNREACHED, 'utf8')).types
  );
  const tables = TABLES.map((t) => ({ ...t, rows: collectNestedRequired(fixtures, t.section) }));
  // Only the direct table is never legitimately empty. The combinator and
  // orphan tables hold a handful of types and may empty on a schema change; a
  // measured path losing its row fails `nested-required-enforced-paths.test.ts`.
  if (tables[0]!.rows.length === 0) {
    throw new Error(
      `No nestedRequired section found in ${FIXTURE_DIR}. ` +
        'Re-capture the fixtures with `vp run gen:cfn-schemas-from-zip` first.'
    );
  }

  const snapshot = JSON.parse(readFileSync(REGISTRY_SNAPSHOT, 'utf8')) as { types?: unknown };
  // A floor, so a truncated or emptied snapshot fails here instead of
  // silently disabling the check (1,4xx types listed a nested path, 2026-12).
  const listed = Object.values((snapshot.types ?? {}) as Record<string, unknown>).filter(
    (row) => row !== null && typeof row === 'object' && Object.keys(row).length > 0
  ).length;
  if (listed < 1200) {
    throw new Error(
      `${REGISTRY_SNAPSHOT} lists a nested required path for ${listed} types (floor 1200). ` +
        'Re-capture it with `vp run gen:cfn-registry-create-only-paths`.'
    );
  }
  const refused = collectRefusedNestedRequired(
    JSON.parse(readFileSync(MEASURED, 'utf8')) as { types?: unknown },
    snapshot
  );

  const render = (rows: Array<[string, Array<[string, string[]]>]>): string =>
    rows
      .map(([type, paths]) => {
        const lines = paths
          .map(([path, members]) => `      [${JSON.stringify(path)}, ${JSON.stringify(members)}],`)
          .join('\n');
        return `  [\n    ${JSON.stringify(type)},\n    new Map<string, readonly string[]>([\n${lines}\n    ]),\n  ],`;
      })
      .join('\n');

  const content = `/**
 * AUTO-GENERATED by scripts/gen-nested-required.ts — DO NOT EDIT BY HAND.
 * Sources: the \`nestedRequired\`, \`combinatorNestedRequired\` and
 * \`orphanNestedRequired\` sections of tests/fixtures/cfn-schemas/*.json;
 * tests/fixtures/cfn-preflight-paths-measured.json and
 * tests/fixtures/cfn-registry-unreached-nested-required.json (combinators);
 * tests/fixtures/cfn-registry-nested-required.json and
 * tests/fixtures/cfn-nested-required-measured.json (CFN_REFUSED_NESTED_REQUIRED).
 * Regenerate: \`vp run gen:nested-required\`.
 */
${tables
  .map(
    ({ name, doc, rows }) => `
/**
 * ${doc}
 */
export const ${name}: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>> = new Map<
  string,
  ReadonlyMap<string, readonly string[]>
>([
${render(rows)}
]);
`
  )
  .join('')}
/**
 * Per registry resource type, each nested path whose required members a CREATE
 * change set named as missing (\`Required property [X] not found\`, early
 * validation; nothing executed), mapped to the members it named (issue #8099),
 * as a path trie (\`path-trie.ts\`); read through \`refusedNestedRequired\`.
 */
export const CFN_REFUSED_NESTED_REQUIRED: ReadonlyMap<string, string> = new Map<string, string>([
${refused.map(([type, paths]) => `  [${JSON.stringify(type)}, ${JSON.stringify(encodePathTrie(paths))}],`).join('\n')}
]);
`;

  const tmp = `${OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, OUT_FILE);
  console.log(
    `Wrote nested required lists for ${tables[0]!.rows.length} types and measured refusals ` +
      `for ${refused.length} registry types to ${OUT_FILE}`
  );
}

const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === __filename;
};

if (isMainModule()) {
  main();
}
