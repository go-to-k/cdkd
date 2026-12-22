import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');
const OUT_FILE = resolve(repoRoot, 'src/provisioning/top-level-required.generated.ts');
const REGISTRY_SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-top-level-required.json');
const MEASURED = resolve(repoRoot, 'tests/fixtures/cfn-top-level-required-measured.json');
const PROPERTIES_SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-top-level-properties.json');
const UNDECLARED_MEASURED = resolve(repoRoot, 'tests/fixtures/cfn-undeclared-measured.json');
const DEFAULTS_SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-top-level-defaults.json');

export function collectTopLevelProperties(snapshot: { types?: unknown }): Array<[string, string[]]> {
  return collectOneSegmentLists(snapshot);
}

export function collectTopLevelDefaults(snapshot: {
  types?: unknown;
}): Array<[string, Record<string, unknown>]> {
  const out: Array<[string, Record<string, unknown>]> = [];
  const types = (snapshot.types ?? {}) as Record<string, unknown>;
  for (const [type, defaults] of Object.entries(types)) {
    if (defaults === null || typeof defaults !== 'object' || Array.isArray(defaults)) continue;
    const row: Record<string, unknown> = {};
    for (const name of Object.keys(defaults).sort()) {
      row[name] = (defaults as Record<string, unknown>)[name];
    }
    if (Object.keys(row).length > 0) out.push([type, row]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

export function collectRefusedUndeclaredTypes(measured: { types?: unknown }): string[] {
  const types = (measured.types ?? {}) as Record<string, { refused?: unknown }>;
  return Object.entries(types)
    .filter(([, row]) => row?.refused === true)
    .map(([type]) => type)
    .sort((a, b) => a.localeCompare(b));
}

export function collectRegistryTopLevelRequired(snapshot: {
  types?: unknown;
}): Array<[string, string[]]> {
  return collectOneSegmentLists(snapshot);
}

function collectOneSegmentLists(snapshot: { types?: unknown }): Array<[string, string[]]> {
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
  const table = collectRegistryTopLevelRequired(
    JSON.parse(readFileSync(REGISTRY_SNAPSHOT, 'utf8')) as { types?: unknown }
  );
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

  const declared = collectTopLevelProperties(
    JSON.parse(readFileSync(PROPERTIES_SNAPSHOT, 'utf8')) as { types?: unknown }
  );
  if (declared.length < 1500) {
    throw new Error(
      `${PROPERTIES_SNAPSHOT} lists properties for ${declared.length} types (floor 1500). ` +
        'Re-capture it with `vp run gen:cfn-registry-create-only-paths`.'
    );
  }
  const refusedUndeclared = collectRefusedUndeclaredTypes(
    JSON.parse(readFileSync(UNDECLARED_MEASURED, 'utf8')) as { types?: unknown }
  );
  const defaults = collectTopLevelDefaults(
    JSON.parse(readFileSync(DEFAULTS_SNAPSHOT, 'utf8')) as { types?: unknown }
  );
  if (defaults.length < 80) {
    throw new Error(
      `${DEFAULTS_SNAPSHOT} lists a top-level default for ${defaults.length} types (floor 80). ` +
        'Re-capture it with `vp run gen:cfn-registry-create-only-paths`.'
    );
  }
  const rows = (entries: Array<[string, string[]]>): string =>
    entries
      .map(([type, members]) => `  [${JSON.stringify(type)}, ${JSON.stringify(members)}],`)
      .join('\n');

  const content = `/**
 * AUTO-GENERATED by scripts/gen-top-level-required.ts — DO NOT EDIT BY HAND.
 * Sources: tests/fixtures/cfn-registry-top-level-required.json (every registry
 * type's top-level \`required\` list), tests/fixtures/cfn-top-level-required-measured.json
 * (the change-set measurement), tests/fixtures/cfn-registry-top-level-properties.json
 * (every registry type's top-level property names) and tests/fixtures/cfn-undeclared-measured.json
 * (the undeclared-key change-set measurement) and tests/fixtures/cfn-registry-top-level-defaults.json
 * (every registry type's top-level schema defaults).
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

/** Per registry resource type, every top-level property its schema declares (read-only ones included). */
export const TOP_LEVEL_PROPERTIES: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
${rows(declared)}
]);

/**
 * The resource types whose CREATE change set refused an undeclared top-level
 * key (\`Unsupported property [X]\`, early validation; nothing executed).
 */
export const CFN_REFUSED_UNDECLARED_TYPES: ReadonlySet<string> = new Set<string>([
${refusedUndeclared.map((t) => `  ${JSON.stringify(t)},`).join('\n')}
]);

/**
 * Per registry resource type, each top-level property's schema \`default\`
 * (go-to-k/cdkd#8171): a recorded value equal to it is one a Cloud Control
 * read model may leave out (\`cc-readback-omitted-removals.ts\`).
 */
export const TOP_LEVEL_DEFAULTS: ReadonlyMap<string, Readonly<Record<string, unknown>>> = new Map<
  string,
  Readonly<Record<string, unknown>>
>([
${defaults.map(([type, row]) => `  [${JSON.stringify(type)}, ${JSON.stringify(row)}],`).join('\n')}
]);
`;

  const tmp = `${OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, OUT_FILE);
  console.log(
    `Wrote top-level required lists for ${table.length} types (${refused.length} measured ` +
      `refused) and property lists for ${declared.length} types (${refusedUndeclared.length} ` +
      `refusing an undeclared key) to ${OUT_FILE}`
  );
}

const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === __filename;
};

if (isMainModule()) {
  main();
}
