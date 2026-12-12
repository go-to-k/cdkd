/**
 * Capture every resource type's optional, writable, top-level name-like
 * string properties from the public CloudFormation schema bundle into
 * `tests/fixtures/cfn-registry-optional-names.json` (go-to-k/cdkd#8086,
 * refreshed daily since go-to-k/cdkd#8095).
 *
 * The rows are every name a Cloud Control handler may generate itself when the
 * template leaves it out, plus the references that share the suffix.
 * `tests/unit/provisioning/cc-handler-name-first-letter-8086.test.ts` decides
 * each one, so a type a refresh adds fails that test until someone decides
 * whether its handler may pick a digit-first name, and
 * `tests/unit/provisioning/cc-handler-un-named-create-8071.test.ts` until a
 * live un-named create of it is recorded.
 *
 * us-east-1 only, unlike the create-only capture: the population the test's
 * frozen baseline was cut from is that bundle's, and a fallback region's
 * types (Device Farm, GameLift Streams, ...) are not in it.
 *
 * The download and unzip reuse `refresh-cfn-schemas.mjs` (origin pinned, no
 * redirect, size caps). The output keeps the capture's first, hand-run
 * format (sorted keys, one-space indent, non-ASCII escaped), so a refresh
 * diffs per row.
 */
import { renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadSchemaBundle, readSchemaBundle } from './refresh-cfn-schemas.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_PATH = resolve(repoRoot, 'tests/fixtures/cfn-registry-optional-names.json');
const BUNDLE_URL = 'https://schema.cloudformation.us-east-1.amazonaws.com/CloudformationSchema.zip';
/** Fewer types than this is a truncated or replaced bundle, never a refresh. */
const MIN_TYPES = 1500;

/** A top-level property whose name ends this way may be a name the handler generates. */
export const NAME_SUFFIX = /(?:Name|Identifier|Id)$/;
/** A pattern whose first character class admits letters only (`^[a-zA-Z]`, `[a-z]`, `^[a-zA-z]`). */
export const LETTER_FIRST_PATTERN = /^\^?\[(?:a-z|A-Z|A-z)+\]/;
/**
 * A description REQUIRING a letter first. "can only begin with a letter" (DMS
 * ReplicationInstance `ResourceIdentifier`, an ARN suffix) is left out, as the
 * first capture left it out.
 */
export const LETTER_FIRST_DESCRIPTION =
  /\b(?:must|should) (?:begin|start) with a letter|\bstarting with a letter|\bfirst character must be a letter/i;

export interface OptionalNameRow {
  readonly property: string;
  readonly pattern?: string;
  readonly maxLength?: number;
  readonly letterFirstBySchema?: true;
}

export interface OptionalNamesSnapshot {
  readonly _about: readonly string[];
  readonly types: Readonly<Record<string, readonly OptionalNameRow[]>>;
}

interface PropertySchema {
  readonly type?: unknown;
  readonly $ref?: unknown;
  readonly pattern?: unknown;
  readonly maxLength?: unknown;
  readonly description?: unknown;
}

/**
 * One schema's rows, in the schema's property order: top-level, not
 * `required`, not `readOnlyProperties`, `type: "string"`, no `$ref`, named
 * `*Name` / `*Identifier` / `*Id`.
 */
export function extractOptionalNames(schemaJson: string): OptionalNameRow[] {
  const schema = JSON.parse(schemaJson) as {
    properties?: Record<string, PropertySchema>;
    required?: unknown;
    readOnlyProperties?: unknown;
  };
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const readOnly = new Set(
    (Array.isArray(schema.readOnlyProperties) ? schema.readOnlyProperties : [])
      .filter((p): p is string => typeof p === 'string' && /^\/properties\/[^/]+$/.test(p))
      .map((p) => p.slice('/properties/'.length))
  );
  const rows: OptionalNameRow[] = [];
  for (const [property, prop] of Object.entries(schema.properties ?? {})) {
    if (!NAME_SUFFIX.test(property) || required.has(property) || readOnly.has(property)) continue;
    if (prop.$ref !== undefined || prop.type !== 'string') continue;
    const pattern = typeof prop.pattern === 'string' ? prop.pattern : undefined;
    const description = typeof prop.description === 'string' ? prop.description : '';
    const letterFirst =
      (pattern !== undefined && LETTER_FIRST_PATTERN.test(pattern)) ||
      LETTER_FIRST_DESCRIPTION.test(description);
    rows.push({
      property,
      ...(pattern !== undefined ? { pattern } : {}),
      ...(typeof prop.maxLength === 'number' ? { maxLength: prop.maxLength } : {}),
      ...(letterFirst ? { letterFirstBySchema: true as const } : {}),
    });
  }
  return rows;
}

/** Every type with at least one row, sorted by type name. */
export function buildSnapshot(entries: ReadonlyMap<string, string>): OptionalNamesSnapshot {
  const types: Record<string, OptionalNameRow[]> = {};
  const read = new Set<string>();
  for (const schemaJson of entries.values()) {
    const typeName = (JSON.parse(schemaJson) as { typeName?: unknown }).typeName;
    if (typeof typeName !== 'string' || read.has(typeName)) continue;
    read.add(typeName);
    const rows = extractOptionalNames(schemaJson);
    if (rows.length > 0) types[typeName] = rows;
  }
  if (read.size < MIN_TYPES) {
    throw new Error(
      `the us-east-1 schema bundle carries ${read.size} types (floor ${MIN_TYPES}) — refusing to write a truncated snapshot`
    );
  }
  const sorted: Record<string, OptionalNameRow[]> = {};
  for (const type of Object.keys(types).sort()) sorted[type] = types[type]!;
  return {
    _about: [
      "Every resource type in AWS's public CloudFormation registry schema bundle",
      `(${BUNDLE_URL}, us-east-1 only)`,
      'with a top-level, optional (not `required`), writable (not `readOnlyProperties`), string',
      'property named *Name / *Identifier / *Id (no $ref): every name a Cloud Control handler may',
      'generate itself when the template leaves it out, plus the references that share the suffix.',
      'pattern / maxLength are the schema\'s; letterFirstBySchema marks a pattern starting with a',
      'letter class, or a description requiring a letter first. Read by',
      'tests/unit/provisioning/cc-handler-name-first-letter-8086.test.ts (go-to-k/cdkd#8086).',
      'Refresh: `vp run gen:cfn-registry-optional-names` (network), run daily by',
      '.github/workflows/cfn-schema-refresh.yml (go-to-k/cdkd#8095). Each new row a refresh adds',
      'fails that test until decided.',
    ],
    types: sorted,
  };
}

/** Recursively sort object keys, so the output does not depend on insertion order. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/** Sorted keys, one-space indent, every non-ASCII character as `\uXXXX`. */
export function serializeSnapshot(snapshot: OptionalNamesSnapshot): string {
  return `${JSON.stringify(sortKeys(snapshot), null, 1).replace(
    /[\u0080-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  )}\n`;
}

async function main(): Promise<void> {
  const snapshot = buildSnapshot(readSchemaBundle(await downloadSchemaBundle(BUNDLE_URL)));
  const tmp = `${SNAPSHOT_PATH}.tmp`;
  writeFileSync(tmp, serializeSnapshot(snapshot));
  renameSync(tmp, SNAPSHOT_PATH);
  process.stderr.write(
    `registry-optional-names: wrote ${Object.keys(snapshot.types).length} types\n`
  );
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`registry-optional-names: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
