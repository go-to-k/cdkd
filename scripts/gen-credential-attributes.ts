/**
 * Codegen: the `Fn::GetAtt` attribute paths whose VALUE is a credential, per
 * resource type (go-to-k/cdkd#7391).
 *
 * `isSecretValuedAttribute` (`src/utils/stringify.ts`) reads the generated
 * table, so every reader that masks or refuses to reuse a credential (cdkd
 * diff / state display, `cdkd local`, a signal receiver's Metadata, the orphan
 * rewriter) sees an attribute the name rule `isSensitiveAttributeName` cannot
 * (an IVS `StreamKey`, an AppSync `ApiKey`, a Managed Blockchain
 * `BillingToken`).
 *
 * SOURCE: `@aws-cdk/aws-service-spec` (the pinned devDependency
 * `gen-getatt-attributes.ts` reads). Every attribute path whose last name
 * segment matches {@link CREDENTIAL_NAME_PATTERN}, {@link URL_NAME_PATTERN},
 * {@link ONE_TIME_CODE_NAME_PATTERN} or {@link ENROLLMENT_CODE_NAME_PATTERN}
 * (the attribute name, and each struct member of its value), or whose spec
 * documentation matches {@link CREDENTIAL_DOC_PATTERN}, and every free-form
 * map / json value,
 * must carry a reviewed row in
 * `CREDENTIAL_ATTRIBUTE_CLASSIFICATION`; the run THROWS on a path with no row
 * and on a row the spec no longer yields. Every other path needs a row too,
 * unless the frozen baseline ({@link BASELINE_FILE}, go-to-k/cdkd#7838) lists
 * it. CI runs the writer through `gen:all-matrices`, so a spec bump that adds
 * any attribute path fails the build until a human classifies it, and a
 * baseline line the writer dropped fails it until committed.
 *
 * Only the `credential` rows reach the generated module, with `[]` steps
 * dropped: a recorded attribute path does not spell an array index.
 *
 * Usage:
 *   node --experimental-strip-types scripts/gen-credential-attributes.ts          # write the module
 *   node --experimental-strip-types scripts/gen-credential-attributes.ts --check  # fail if it is stale
 */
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
 * A name segment that MAY name a credential. Broad on purpose: every match
 * needs a human row, and a `not` row costs one line, while a narrow pattern
 * lets a credential through unseen. The union of `SECRET_NAME_PATTERN`
 * (`gen-getatt-attributes.ts`) and the terms #7391 lists.
 */
export const CREDENTIAL_NAME_PATTERN =
  /pass|secret|token|key|cred|value|private|auth|cert|signature|connection/i;

/**
 * A name segment for a URL, which may carry its secret in the query or path:
 * an Amplify `WebhookUrl` (`?id=…&token=…`), an EventBridge event source's
 * `WebhookUrl`, a pending OAuth consent link (go-to-k/cdkd#7823). Most such
 * URLs are plain endpoints, so most rows say `not`; a URL is still reviewed
 * one by one, since nothing in the name tells the two apart. `uri` not after
 * `sec` keeps `SecurityGroup*` out.
 */
export const URL_NAME_PATTERN = /url|(?<!sec)uri|webhook/i;

/**
 * A name segment for a one-time code: a WorkSpaces Thin Client
 * `ActivationCode` registers a device to the environment (go-to-k/cdkd#7829).
 * Every match needs a row, like the other name arms. `otp` (and `totp` /
 * `hotp`) is matched only as a word: `Otp` / `OTP`, `Totp` / `Hotp` /
 * `TOTP`, a leading lowercase `otp` / `totp` / `hotp`, none followed by a
 * lowercase letter, or a snake_case `_otp_` segment. A case-insensitive `otp`
 * runs across word boundaries in `SnapshotPolicy`, `SpotPrice`, `RootPrefix`,
 * `IoTPolicy` and every other name in the spec that contains it, none of
 * them a code.
 */
export const ONE_TIME_CODE_NAME_PATTERN =
  /[Aa]ctivation|ACTIVATION|[Pp]asscode|PASSCODE|(?:O(?:tp|TP)|[TH](?:otp|OTP)|^[th]?otp)(?![a-z])|(?:^|_)[th]?otp(?:_|$)/;

/**
 * A name segment for a code that enrolls or pairs a client or device: a
 * registration, enrollment or pairing code (go-to-k/cdkd#7829). Only with
 * `code` after it: `registration` alone names ARNs, ids and states
 * (`RegistrationArn`, `RegistrationState`), and `key` / `token` / `secret`
 * already match {@link CREDENTIAL_NAME_PATTERN}.
 */
export const ENROLLMENT_CODE_NAME_PATTERN = /(?:registration|enrol{1,2}ment|pairing)_?code/i;

/**
 * Spec documentation that says the value must be held as a secret ("Treat the
 * URL as a credential", go-to-k/cdkd#7823; "treat it as sensitive", "is
 * confidential", "must be kept secret", "keep your activation code secret",
 * go-to-k/cdkd#7829): such a path needs a row whatever its name. Narrow on
 * purpose: words like "credential", "secret" or "sensitive" alone in a
 * description mostly describe the resource ("the ARN of the secret",
 * "case-sensitive", "sensitive data discovery"), not the value.
 */
export const CREDENTIAL_DOC_PATTERN =
  /\bas (?:an? )?(?:credential|secret|password|sensitive|confidential)s?\b|\b(?:is|are) (?:an? )?(?:secret|sensitive|confidential)\b|\b(?:kept|keep (?:it|them|(?:this|the|your) (?:\w+ )?\w+)) (?:secret|confidential)\b/i;

/**
 * Whether a path, by its last name segment or its spec documentation, may
 * hold a credential and so needs a reviewed row.
 */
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
  /** Struct definitions by `$id`; an empty map is a deliberate "no structs". */
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>;
  /**
   * The frozen unreviewed paths ({@link BASELINE_FILE}). When given, every
   * path the spec yields needs a row unless it is listed here.
   */
  baseline?: ReadonlySet<string>;
}

/** One `Type.path` the spec yields, with its documentation where it has one. */
interface SpecAttributePath {
  key: string;
  documentation: string | undefined;
  /** A free-form map / json value (`Type.<map>@path`). */
  opaque: boolean;
}

/**
 * Every `Type.path` the spec yields: each attribute name, each struct member
 * of its value, and each free-form map / json value; plus the `$ref`s the
 * struct walk could not resolve.
 */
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

/**
 * Every `Type.path` {@link needsCredentialReview} names, and every free-form
 * map / json value (`Type.<map>@path`),
 * sorted, plus the `$ref`s the struct walk could not resolve (a walk that saw
 * nothing must fail closed, not pass).
 */
export function matchedCredentialPaths(
  resources: Iterable<SpecResource>,
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>
): { matched: string[]; unresolved: string[] } {
  const { paths, unresolved } = walkAttributePaths(resources, typeDefinitions);
  const matched = new Set<string>();
  for (const { key, documentation, opaque } of paths) {
    // A free-form map / json value has keys no name check can see: it needs
    // a row whatever its name, as in `gen-getatt-attributes.ts`.
    if (opaque || needsCredentialReview(key.slice(key.indexOf('.') + 1), documentation)) {
      matched.add(key);
    }
  }
  return { matched: [...matched].sort(), unresolved };
}

/** Every `Type.path` the spec yields, matched or not, sorted. */
export function allAttributePaths(
  resources: Iterable<SpecResource>,
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>
): string[] {
  return [...new Set(walkAttributePaths(resources, typeDefinitions).paths.map((p) => p.key))].sort();
}

/**
 * The ratchet over every other path (go-to-k/cdkd#7838): the name and
 * documentation arms miss a secret with a plain name and a silent doc (an
 * Amplify `WebhookUrl`, a Thin Client `ActivationCode`), so every path a spec
 * bump adds needs a reviewed row whatever its name. The paths no one had
 * reviewed when the ratchet landed are frozen here, one type per header line
 * with its paths indented under it. The writer only drops lines from it (a
 * path the spec no longer yields, or one a row now classifies); it never adds
 * one, and the unit test fails on a version that grew.
 */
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

/** Read the baseline file's `Type.path` keys, refusing a shape it would not write. */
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

/** Render `Type.path` keys as the baseline file (sorted, grouped by type). */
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

/**
 * Split the baseline against the spec: `stale` entries (the spec no longer
 * yields the path, or a row now classifies it) and the `kept` rest.
 */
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

/** Split a `Type.path` key at the first `.` (a type name has none). */
function splitKey(key: string): { type: string; path: string } {
  const dot = key.indexOf('.');
  return { type: key.slice(0, dot), path: key.slice(dot + 1) };
}

/**
 * Derive `type -> sorted credential paths` (`[]` steps dropped). Throws on a
 * matching path with no classification row, on any other path with neither a
 * row nor a baseline entry (when a baseline is given), on a row the spec no longer
 * yields, on an unresolved struct `$ref`, and on a credential path through a
 * map (`{}`), whose recorded key no fixed path can name.
 */
export function deriveCredentialAttributes(
  specResources: Iterable<SpecResource>,
  options: DeriveCredentialOptions
): Map<string, string[]> {
  // Walked twice (matched paths, then every path): a one-shot iterable must not
  // come up empty the second time.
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

/**
 * Render the module, laid out the way the repo formatter does (one line per
 * type when it fits, one path per line otherwise), so `vp fmt` leaves it
 * unchanged and `--check` can compare bytes.
 */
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

/**
 * One run over a spec and the committed baseline text: the module, the
 * baseline with its stale entries dropped, and those entries. Throws where
 * {@link deriveCredentialAttributes} does, with the baseline applied.
 */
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
  // A missing baseline fails closed (readFileSync throws): rebuilding it from
  // the spec would freeze every path a bump added as "reviewed".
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
