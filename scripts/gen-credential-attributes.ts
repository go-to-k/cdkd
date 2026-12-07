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
 * and on a row the spec no longer yields. CI runs the writer through
 * `gen:all-matrices`, so a spec bump that adds such an attribute fails the
 * build until a human classifies it.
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
  const matched = new Set<string>();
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
        if (needsCredentialReview(path, docs.get(path))) matched.add(`${type}.${path}`);
      }
      // A free-form map / json value has keys no name check can see: it needs
      // a row whatever its name, as in `gen-getatt-attributes.ts`.
      for (const opaque of shape.opaque) matched.add(`${type}.${opaque}`);
    }
  }
  return { matched: [...matched].sort(), unresolved: unresolved.sort() };
}

/** Split a `Type.path` key at the first `.` (a type name has none). */
function splitKey(key: string): { type: string; path: string } {
  const dot = key.indexOf('.');
  return { type: key.slice(0, dot), path: key.slice(dot + 1) };
}

/**
 * Derive `type -> sorted credential paths` (`[]` steps dropped). Throws on a
 * matching path with no classification row, on a row the spec no longer
 * yields, on an unresolved struct `$ref`, and on a credential path through a
 * map (`{}`), whose recorded key no fixed path can name.
 */
export function deriveCredentialAttributes(
  resources: Iterable<SpecResource>,
  options: DeriveCredentialOptions
): Map<string, string[]> {
  const classification = options.classification ?? CREDENTIAL_ATTRIBUTE_CLASSIFICATION;
  const { matched, unresolved } = matchedCredentialPaths(resources, options.typeDefinitions);
  const problems: string[] = [];
  const table = new Map<string, Set<string>>();
  for (const key of matched) {
    const row = classification.get(key);
    if (!row) {
      problems.push(
        `${key} reads like it may hold a credential: add a CREDENTIAL_ATTRIBUTE_CLASSIFICATION ` +
          "row (scripts/credential-attribute-classification.ts) saying 'credential' or 'not', and why"
      );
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
  const matchedSet = new Set(matched);
  for (const key of [...classification.keys()].filter((k) => !matchedSet.has(k)).sort()) {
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

function main(): void {
  const { resources, typeDefinitions, version } = loadSpec();
  const table = deriveCredentialAttributes(resources, { typeDefinitions });
  if (table.size === 0) throw new Error(`${SPEC_PACKAGE} ${version}: derived an empty table`);
  const rendered = renderCredentialAttributesModule(table, version);
  if (process.argv.includes('--check')) {
    let committed = '';
    try {
      committed = readFileSync(OUT_FILE, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (committed !== rendered) {
      process.stderr.write(
        `${OUT_FILE} is stale against ${SPEC_PACKAGE} ${version}. ` +
          'Run `vp run gen:credential-attributes` and commit the result.\n'
      );
      process.exit(1);
    }
    process.stdout.write(`credential-attributes: up to date (${table.size} types)\n`);
    return;
  }
  const tmp = `${OUT_FILE}.tmp`;
  writeFileSync(tmp, rendered);
  renameSync(tmp, OUT_FILE);
  process.stdout.write(`credential-attributes: wrote ${table.size} types to ${OUT_FILE}\n`);
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename) {
  main();
}
