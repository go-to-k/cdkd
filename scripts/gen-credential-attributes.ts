import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describeValueShape,
  loadSpec,
  type SpecResource,
  type SpecTypeDefinition,
} from './gen-getatt-attributes.ts';
import {
  CREDENTIAL_ATTRIBUTE_CLASSIFICATION,
  type AttributeClassification,
} from './credential-attribute-classification.ts';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');
export const OUT_FILE = resolve(repoRoot, 'src/utils/credential-attributes.generated.ts');
const SPEC_PACKAGE = '@aws-cdk/aws-service-spec';
const PRINT_WIDTH = 100;

/**
 * Broad on purpose: a `not` row costs one line, while a narrow pattern lets a credential through
 * unseen.
 */
export const CREDENTIAL_NAME_PATTERN =
  /pass|secret|token|key|cred|value|private|auth|cert|signature|connection/i;

/** `(?<!sec)uri` keeps `SecurityGroup*` out. */
export const URL_NAME_PATTERN = /url|(?<!sec)uri|webhook/i;

/**
 * `otp` matches only as a word: case-insensitive, it hits `SnapshotPolicy`, `SpotPrice`,
 * `IoTPolicy` and the like.
 */
export const ONE_TIME_CODE_NAME_PATTERN =
  /[Aa]ctivation|ACTIVATION|[Pp]asscode|PASSCODE|(?:O(?:tp|TP)|[TH](?:otp|OTP)|^[th]?otp)(?![a-z])|(?:^|_)[th]?otp(?:_|$)/;

/** Require `code`: `registration` alone names ARNs, ids and states. */
export const ENROLLMENT_CODE_NAME_PATTERN = /(?:registration|enrol{1,2}ment|pairing)_?code/i;

/**
 * Narrow on purpose: bare "secret" / "sensitive" / "credential" mostly describe the resource, not
 * the value.
 */
export const CREDENTIAL_DOC_PATTERN =
  /\bas (?:an? )?(?:credential|secret|password|sensitive|confidential)s?\b|\b(?:is|are) (?:an? )?(?:secret|sensitive|confidential)\b|\b(?:kept|keep (?:it|them|(?:this|the|your) (?:\w+ )?\w+)) (?:secret|confidential)\b/i;

export function needsCredentialReview(path: string, documentation?: string): boolean {
  const leaf = path.slice(path.lastIndexOf('.') + 1);
  return (
    CREDENTIAL_NAME_PATTERN.test(leaf) ||
    URL_NAME_PATTERN.test(leaf) ||
    ONE_TIME_CODE_NAME_PATTERN.test(leaf) ||
    ENROLLMENT_CODE_NAME_PATTERN.test(leaf) ||
    (documentation !== undefined && CREDENTIAL_DOC_PATTERN.test(documentation))
  );
}

export interface DeriveCredentialOptions {
  classification?: ReadonlyMap<string, AttributeClassification>;
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>;
  baseline?: ReadonlySet<string>;
}

interface SpecAttributePath {
  key: string;
  documentation: string | undefined;
  opaque: boolean;
}

function walkAttributePaths(
  resources: Iterable<SpecResource>,
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>
): { paths: SpecAttributePath[]; unresolved: string[] } {
  const paths: SpecAttributePath[] = [];
  const unresolved: string[] = [];
  for (const resource of resources) {
    const type = resource.cloudFormationType;
    if (typeof type !== 'string') continue;
    const attributes = resource.attributes;
    if (attributes === null || typeof attributes !== 'object' || Array.isArray(attributes)) {
      continue;
    }
    for (const [name, entry] of Object.entries(attributes as Record<string, unknown>)) {
      const shape = describeValueShape(
        (entry as { type?: unknown } | undefined)?.type,
        typeDefinitions,
        name
      );
      for (const ref of shape.unresolved) unresolved.push(`${type}.${name} ($ref ${ref})`);
      const attributeDoc = (entry as { documentation?: unknown } | undefined)?.documentation;
      const docs = new Map(shape.memberDocs);
      if (typeof attributeDoc === 'string') docs.set(name, attributeDoc);
      for (const path of [name, ...shape.members]) {
        paths.push({ key: `${type}.${path}`, documentation: docs.get(path), opaque: false });
      }
      for (const opaque of shape.opaque) {
        paths.push({ key: `${type}.${opaque}`, documentation: undefined, opaque: true });
      }
    }
  }
  return { paths, unresolved: unresolved.sort() };
}

export function matchedCredentialPaths(
  resources: Iterable<SpecResource>,
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>
): { matched: string[]; unresolved: string[] } {
  const { paths, unresolved } = walkAttributePaths(resources, typeDefinitions);
  const matched = new Set<string>();
  for (const { key, documentation, opaque } of paths) {
    if (opaque || needsCredentialReview(key.slice(key.indexOf('.') + 1), documentation)) {
      matched.add(key);
    }
  }
  return { matched: [...matched].sort(), unresolved };
}

export function allAttributePaths(
  resources: Iterable<SpecResource>,
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>
): string[] {
  return [...new Set(walkAttributePaths(resources, typeDefinitions).paths.map((p) => p.key))].sort();
}

/** Shrink-only: the writer drops lines and never adds one. */
export const BASELINE_FILE = resolve(
  repoRoot,
  'scripts/credential-attribute-unreviewed-baseline.txt'
);
const BASELINE_HEADER = [
  '# GENERATED by scripts/gen-credential-attributes.ts (go-to-k/cdkd#7838). Never add a line.',
  '# Attribute paths no one has classified, frozen when the ratchet landed. Regenerating only',
  '# removes lines; a path a spec bump adds needs a row in',
  "# scripts/credential-attribute-classification.ts saying 'credential' or 'not', and why.",
];

export function parseBaseline(text: string): Set<string> {
  const keys = new Set<string>();
  let type: string | undefined;
  let typePaths = 0;
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  lines.forEach((line, index) => {
    const where = `credential-attribute baseline line ${index + 1}`;
    if (line.startsWith('#')) return;
    if (line.startsWith('  ')) {
      const path = line.slice(2);
      if (type === undefined || !/^\S+$/.test(path)) throw new Error(`${where}: malformed path`);
      keys.add(`${type}.${path}`);
      typePaths++;
      return;
    }
    if (!/^[A-Za-z0-9]+(?:::[A-Za-z0-9]+)+$/.test(line)) throw new Error(`${where}: malformed type`);
    if (type !== undefined && typePaths === 0) throw new Error(`${where}: ${type} has no paths`);
    type = line;
    typePaths = 0;
  });
  if (type !== undefined && typePaths === 0) throw new Error(`${type} has no paths in the baseline`);
  return keys;
}

export function renderBaseline(keys: Iterable<string>): string {
  const byType = new Map<string, string[]>();
  for (const key of [...new Set(keys)].sort()) {
    const { type, path } = splitKey(key);
    if (!/^\S+$/.test(path)) throw new Error(`${key}: a baseline path cannot hold whitespace`);
    let paths = byType.get(type);
    if (!paths) byType.set(type, (paths = []));
    paths.push(path);
  }
  const lines = [...BASELINE_HEADER];
  for (const [type, paths] of byType) lines.push(type, ...paths.map((path) => `  ${path}`));
  return `${lines.join('\n')}\n`;
}

export function reconcileBaseline(
  allPaths: readonly string[],
  classification: ReadonlyMap<string, AttributeClassification>,
  baseline: ReadonlySet<string>
): { stale: string[]; kept: string[] } {
  const unreviewed = new Set(allPaths.filter((key) => !classification.has(key)));
  const stale: string[] = [];
  const kept: string[] = [];
  for (const key of [...baseline].sort()) (unreviewed.has(key) ? kept : stale).push(key);
  return { stale, kept };
}

function splitKey(key: string): { type: string; path: string } {
  const dot = key.indexOf('.');
  return { type: key.slice(0, dot), path: key.slice(dot + 1) };
}

export function deriveCredentialAttributes(
  specResources: Iterable<SpecResource>,
  options: DeriveCredentialOptions
): Map<string, string[]> {
  const resources = [...specResources];
  const classification = options.classification ?? CREDENTIAL_ATTRIBUTE_CLASSIFICATION;
  const { matched, unresolved } = matchedCredentialPaths(resources, options.typeDefinitions);
  const matchedSet = new Set(matched);
  const all = allAttributePaths(resources, options.typeDefinitions);
  const problems: string[] = [];
  const table = new Map<string, Set<string>>();
  for (const key of all) {
    const row = classification.get(key);
    if (!row) {
      if (matchedSet.has(key)) {
        problems.push(
          `${key} reads like it may hold a credential: add a CREDENTIAL_ATTRIBUTE_CLASSIFICATION ` +
            "row (scripts/credential-attribute-classification.ts) saying 'credential' or 'not', and why"
        );
      } else if (options.baseline && !options.baseline.has(key)) {
        problems.push(
          `${key} is an attribute path no one has reviewed: add a CREDENTIAL_ATTRIBUTE_CLASSIFICATION ` +
            "row (scripts/credential-attribute-classification.ts) saying 'credential' or 'not', and why"
        );
      }
      continue;
    }
    if (row.verdict !== 'credential') continue;
    const { type, path } = splitKey(key);
    if (path.includes('{}')) {
      problems.push(`${key} is a credential reached through a map value, which no path can name`);
      continue;
    }
    let paths = table.get(type);
    if (!paths) {
      paths = new Set();
      table.set(type, paths);
    }
    paths.add(path.replace(/^<(?:map|json)>@/, '').replace(/\[\]/g, ''));
  }
  const allSet = new Set(all);
  for (const key of [...classification.keys()].filter((k) => !allSet.has(k)).sort()) {
    problems.push(
      `CREDENTIAL_ATTRIBUTE_CLASSIFICATION row ${key} no longer names a spec attribute`
    );
  }
  for (const entry of unresolved) {
    problems.push(`${entry} has no type definition, so its members were not checked`);
  }
  if (problems.length > 0) {
    throw new Error(`gen-credential-attributes:\n  ${problems.join('\n  ')}`);
  }
  const sorted = new Map<string, string[]>();
  for (const type of [...table.keys()].sort()) sorted.set(type, [...table.get(type)!].sort());
  return sorted;
}

function quote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export function renderCredentialAttributesModule(
  table: ReadonlyMap<string, readonly string[]>,
  specVersion: string
): string {
  const lines: string[] = [
    `// GENERATED by scripts/gen-credential-attributes.ts from ${SPEC_PACKAGE} ${specVersion}. Do not edit.`,
    '// Regenerate with `vp run gen:credential-attributes`.',
    '',
    '/**',
    ' * Per resource type, the `Fn::GetAtt` attribute paths whose value is a',
    ' * credential, from the reviewed classification in',
    ' * `scripts/credential-attribute-classification.ts` (go-to-k/cdkd#7391).',
    ' * Read through `isSecretValuedAttribute` in `stringify.ts`.',
    ' */',
    'export const CREDENTIAL_GETATT_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {',
  ];
  for (const [type, paths] of table) {
    const single = `  ${quote(type)}: [${paths.map(quote).join(', ')}],`;
    if (single.length <= PRINT_WIDTH) {
      lines.push(single);
    } else {
      lines.push(`  ${quote(type)}: [`);
      for (const path of paths) lines.push(`    ${quote(path)},`);
      lines.push('  ],');
    }
  }
  lines.push('};', '');
  return lines.join('\n');
}

function readOrEmpty(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return '';
  }
}

function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

export function generate(
  spec: {
    resources: readonly SpecResource[];
    typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>;
    version: string;
  },
  baselineText: string,
  classification: ReadonlyMap<string, AttributeClassification> = CREDENTIAL_ATTRIBUTE_CLASSIFICATION
): {
  table: Map<string, string[]>;
  rendered: string;
  renderedBaseline: string;
  stale: string[];
  kept: string[];
} {
  const { resources, typeDefinitions, version } = spec;
  const baseline = parseBaseline(baselineText);
  const table = deriveCredentialAttributes(resources, { classification, typeDefinitions, baseline });
  if (table.size === 0) throw new Error(`${SPEC_PACKAGE} ${version}: derived an empty table`);
  const { stale, kept } = reconcileBaseline(
    allAttributePaths(resources, typeDefinitions),
    classification,
    baseline
  );
  return {
    table,
    rendered: renderCredentialAttributesModule(table, version),
    renderedBaseline: renderBaseline(kept),
    stale,
    kept,
  };
}

function main(): void {
  // A missing baseline must fail: rebuilding it from the spec would freeze newly added paths as
  // accepted.
  const spec = loadSpec();
  const { version } = spec;
  const { table, rendered, renderedBaseline, stale, kept } = generate(
    spec,
    readFileSync(BASELINE_FILE, 'utf8')
  );
  if (process.argv.includes('--check')) {
    const problems: string[] = [];
    if (readOrEmpty(OUT_FILE) !== rendered) {
      problems.push(`${OUT_FILE} is stale against ${SPEC_PACKAGE} ${version}.`);
    }
    for (const key of stale) {
      problems.push(
        `${BASELINE_FILE} lists ${key}, which the spec no longer yields or a row now classifies.`
      );
    }
    if (stale.length === 0 && readOrEmpty(BASELINE_FILE) !== renderedBaseline) {
      problems.push(`${BASELINE_FILE} is not in the generated form.`);
    }
    if (problems.length > 0) {
      process.stderr.write(
        `${problems.join('\n')}\nRun \`vp run gen:credential-attributes\` and commit the result.\n`
      );
      process.exit(1);
    }
    process.stdout.write(
      `credential-attributes: up to date (${table.size} types, ${kept.length} unreviewed paths in the baseline)\n`
    );
    return;
  }
  writeAtomic(OUT_FILE, rendered);
  writeAtomic(BASELINE_FILE, renderedBaseline);
  process.stdout.write(
    `credential-attributes: wrote ${table.size} types to ${OUT_FILE}; ` +
      `${kept.length} unreviewed paths in the baseline (${stale.length} dropped)\n`
  );
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename) {
  main();
}
