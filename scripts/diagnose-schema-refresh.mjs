#!/usr/bin/env node
// @ts-check

/**
 * Usage (from the repo root, after the refresh has written the fixtures):
 *
 *   node scripts/diagnose-schema-refresh.mjs \
 *     [--nested-key-log <file>] [--nested-key-rc <status>] \
 *     [--failed-checks <a,b>] [--sdk-wire-log <file>] [--skipped-log <file>] \
 *     [--fixtures-dir <dir>] \
 *     [--decision-count-out <file>] [--auto-tolerated <file>] \
 *     [--changelog-out <file>] > body.md
 *
 * Separate modes, taking no other flag:
 *
 *   node scripts/diagnose-schema-refresh.mjs --umbrella-checklist > checklist.md
 *
 *   node scripts/diagnose-schema-refresh.mjs --backfill-issues > plan.json
 *
 *   node scripts/diagnose-schema-refresh.mjs --write-auto-tolerated <file>
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';

import { fileURLToPath } from 'node:url';
// Static imports must need no `vp install`: the backfill modes run without it.
import { companionFiles } from './provider-companion-files.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');

/**
 * @param {string} abs
 * @returns {string[]}
 */
function providerFamily(abs) {
  return [abs, ...companionFiles(abs)];
}

/**
 * @param {string} abs
 * @returns {string[]}
 */
function importedSdkClients(abs) {
  return [
    ...new Set(
      providerFamily(abs).flatMap((file) =>
        [...readFileSync(file, 'utf8').matchAll(/from '(@aws-sdk\/client-[a-z0-9-]+)'/g)].map(
          (m) => m[1]
        )
      )
    ),
  ];
}

/**
 * @type {{ typedSdkMember: typeof import('./offline-property-evidence.ts').typedSdkMember, providerWiresProperty: typeof import('./offline-property-evidence.ts').providerWiresProperty, publishedSdkInterfaces: typeof import('./published-sdk-typings.ts').publishedSdkInterfaces } | undefined}
 */
let evidenceDeps;

export async function loadEvidenceDeps() {
  if (evidenceDeps !== undefined) return evidenceDeps;
  const [evidence, published] = await Promise.all([
    import('./offline-property-evidence.ts'),
    import('./published-sdk-typings.ts'),
  ]);
  const loaded = {
    typedSdkMember: evidence.typedSdkMember,
    providerWiresProperty: evidence.providerWiresProperty,
    publishedSdkInterfaces: published.publishedSdkInterfaces,
  };
  const missing = Object.entries(loaded)
    .filter(([, fn]) => typeof fn !== 'function')
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(
      `the evidence helpers did not export ${missing.join(', ')} AS A FUNCTION — the export ` +
        'was removed, renamed, or is no longer a function, and continuing would report every ' +
        'property as unreadable rather than saying so.'
    );
  }
  evidenceDeps = loaded;
  return evidenceDeps;
}

function requireEvidenceDeps() {
  if (evidenceDeps === undefined) {
    throw new Error(
      'the evidence helpers are not loaded — call `await loadEvidenceDeps()` before a mode ' +
        'that reads the SDK typings or the provider sources, or pass the helpers explicitly.'
    );
  }
  return evidenceDeps;
}

export const UNREADABLE = Symbol('unreadable');

/**
 * @typedef {import('./diagnose-schema-refresh.d.mts').NestedKeyDivergence} NestedKeyDivergence
 * @typedef {import('./diagnose-schema-refresh.d.mts').SdkLagRow} SdkLagRow
 * @typedef {import('./diagnose-schema-refresh.d.mts').DiagnosisInput} DiagnosisInput
 * @typedef {import('./diagnose-schema-refresh.d.mts').SdkEvidence} SdkEvidence
 * @typedef {import('./diagnose-schema-refresh.d.mts').RemovedEntry} RemovedEntry
 * @typedef {import('./diagnose-schema-refresh.d.mts').AddedEntry} AddedEntry
 * @typedef {import('./diagnose-schema-refresh.d.mts').RemovedDropEntry} RemovedDropEntry
 */

/**
 * Must match both failure prefixes `gen-nested-key-coverage.ts` prints: `FAIL` (blocking verdicts)
 * and `failed` (crash).
 */
export const NESTED_KEY_FAILURE_RE = /nested-key-coverage:\s*(FAIL|failed)\b/;

export const WIRE_MISSING_NESTED = 'sdk-wire-coverage: MISSING nested paths on';

/**
 * @param {string} log
 * @returns {Array<{resourceType: string, paths: string[]}>}
 */
export function parseWireMissingNested(log) {
    /** @type {Map<string, Set<string>>} */
  const byType = new Map();
  const needle = WIRE_MISSING_NESTED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${needle} (AWS::[A-Za-z0-9]+::[A-Za-z0-9]+) \\[([^\\]\\n]*)\\]`, 'g');
  for (const m of log.matchAll(re)) {
    const paths = byType.get(m[1]) ?? new Set();
    for (const p of m[2].split(/\s+/)) if (p !== '') paths.add(p);
    byType.set(m[1], paths);
  }
  return [...byType]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([resourceType, paths]) => ({ resourceType, paths: [...paths].sort() }));
}
const FIXTURES_DIR = join(REPO_ROOT, 'tests/fixtures/cfn-schemas');
const PROVIDERS_DIR = join(REPO_ROOT, 'src/provisioning/providers');

/**
 * @param {string} committedJson
 * @param {string} refreshedJson
 * @returns {{removed: string[], added: string[], writableAdded: string[], createOnlyAdded: string[]}}
 */
export function comparePropertySets(committedJson, refreshedJson) {
  const before = JSON.parse(committedJson);
  const after = JSON.parse(refreshedJson);
  const beforeProps = Array.isArray(before.properties) ? before.properties : [];
  const afterProps = Array.isArray(after.properties) ? after.properties : [];
  const afterReadOnly = new Set(
    Array.isArray(after.readOnlyProperties) ? after.readOnlyProperties : []
  );
  const afterCreateOnly = new Set(
    Array.isArray(after.createOnlyProperties) ? after.createOnlyProperties : []
  );
  const beforeReadOnly = new Set(
    Array.isArray(before.readOnlyProperties) ? before.readOnlyProperties : []
  );
  const removed = beforeProps.filter((/** @type {string} */ p) => !afterProps.includes(p));
  const added = afterProps.filter((/** @type {string} */ p) => !beforeProps.includes(p));
  const writableAdded = added.filter((/** @type {string} */ p) => !afterReadOnly.has(p));
  return {
    removed,
    added,
    writableAdded,
    createOnlyAdded: writableAdded.filter((/** @type {string} */ p) => afterCreateOnly.has(p)),
    writableRemoved: removed.filter((/** @type {string} */ p) => !beforeReadOnly.has(p)),
  };
}

/**
 * Order-insensitive because the fixture capture sorts `primaryIdentifier`; a missing field reads
 * as empty.
 * @param {string} committedJson
 * @param {string} refreshedJson
 * @returns {{before: string[], after: string[]} | undefined}
 */
export function comparePrimaryIdentifier(committedJson, refreshedJson) {
  const read = (/** @type {string} */ json) => {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed.primaryIdentifier)
      ? [...parsed.primaryIdentifier].map(String).sort()
      : [];
  };
  const before = read(committedJson);
  const after = read(refreshedJson);
  if (before.length === after.length && before.every((p, i) => p === after[i])) return undefined;
  return { before, after };
}

/**
 * A non-zero exit with nothing parsed is a failure too (empty log, missing task, OOM kill), never
 * a clean result.
 * @param {string} checkOutput
 * @param {number} [exitCode]
 * @returns {{divergences: NestedKeyDivergence[], unparsedFailure: boolean}}
 */
export function parseNestedKeyDivergences(checkOutput, exitCode = 0) {
    /** @type {NestedKeyDivergence[]} */
  const divergences = [];
  for (const raw of checkOutput.split('\n')) {
    const line = raw.trim();
    const m = /^(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+):\s+(\S+)\s+\[([a-z-]+)\](?:\s+\((.*)\))?$/.exec(
      line
    );
    if (!m) continue;
    divergences.push({
      resourceType: m[1],
      nestedKey: m[2],
      bucket: m[3],
      detail: m[4] ?? '',
    });
  }
  const looksLikeFinding = checkOutput
    .split('\n')
    .filter((raw) => /^AWS::\S+:/.test(raw.trim())).length;
  const unparsedFailure =
    divergences.length < looksLikeFinding ||
    (divergences.length === 0 && (exitCode !== 0 || NESTED_KEY_FAILURE_RE.test(checkOutput)));
  return { divergences, unparsedFailure };
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function readProviderRegistrationSource(repoRoot) {
  return (
    readFileSync(join(repoRoot, 'src/provisioning/provider-classes.ts'), 'utf8') +
    readFileSync(join(repoRoot, 'src/provisioning/register-providers.ts'), 'utf8')
  );
}

/**
 * @param {string} source
 * @returns {Map<string, string>}
 */
export function mapTypesToProviderFiles(source) {
    /** @type {Map<string, string>} */
  const classToPath = new Map();
  for (const m of source.matchAll(/(?:import|export)\s*\{([^}]+)\}\s*from\s*'\.\/(providers\/[a-z0-9-]+)\.js'/g)) {
    for (const name of m[1].split(',').map((n) => n.trim()).filter(Boolean)) {
      classToPath.set(name, `src/provisioning/${m[2]}.ts`);
    }
  }
    /** @type {Map<string, string>} */
  const localToClass = new Map();
  for (const m of source.matchAll(/const\s+([A-Za-z0-9_]+)\s*=\s*new\s+([A-Za-z0-9_]+)\(/g)) {
    localToClass.set(m[1], m[2]);
  }
    /** @type {Map<string, string>} */
  const out = new Map();
  for (const m of source.matchAll(
    /registry\.register\(\s*'([A-Z][\w:]+)'\s*,\s*(?:new\s+([A-Za-z0-9_]+)\(|([A-Za-z0-9_]+))/g
  )) {
    const cls = m[2] ?? localToClass.get(m[3] ?? '');
    const path = cls ? classToPath.get(cls) : undefined;
    if (path) out.set(m[1], path);
  }
  return out;
}

/**
 * @param {string} property
 * @param {string | undefined} providerRelPath
 * @param {string} [resourceType]
 * @param {string} [repoRoot]
 * @returns {string[]}
 */
export function findDeclarationCandidates(
  property,
  providerRelPath,
  resourceType,
  repoRoot = REPO_ROOT
) {
  if (!providerRelPath) return [];
  const abs = join(repoRoot, providerRelPath);
  if (!existsSync(abs)) return [];
    /** @type {string[]} */
  const hits = [];
  for (const file of providerFamily(abs)) {
    const rel = file === abs ? providerRelPath : relative(repoRoot, file);
    const lines = readFileSync(file, 'utf8').split('\n');
    hits.push(...declarationCandidatesIn(lines, rel, property, resourceType));
  }
  return hits;
}

/**
 * @param {string[]} lines
 * @param {string} rel
 * @param {string} property
 * @param {string | undefined} resourceType
 * @returns {string[]}
 */
function declarationCandidatesIn(lines, rel, property, resourceType) {
  let from = 0;
  let to = lines.length;
  if (resourceType) {
    const start = lines.findIndex((l) => l.includes(`'${resourceType}'`));
    if (start !== -1) {
      from = start;
      const next = lines.findIndex(
        (l, i) => i > start && /'AWS::[A-Za-z0-9]+::[A-Za-z0-9]+'/.test(l)
      );
      to = next === -1 ? lines.length : next;
    }
  }

    /** @type {string[]} */
  const hits = [];
  for (let i = from; i < to; i++) {
    if (lines[i].includes(`'${property}'`) || lines[i].includes(`"${property}"`)) {
      hits.push(`${rel}:${i + 1}`);
    }
  }
  return hits;
}

/**
 * Case-insensitive across all imported clients on purpose: some SDKs use camelCase, and a false
 * "not modelled" invites deleting a live property.
 * @param {string} property
 * @param {string | undefined} providerRelPath
 * @param {string} [repoRoot]
 * @returns {SdkEvidence | undefined}
 */
export function sdkModelsMember(property, providerRelPath, repoRoot = REPO_ROOT) {
  if (!providerRelPath) return undefined;
  if (!/^[A-Za-z0-9]+$/.test(property)) return undefined;
  const abs = join(repoRoot, providerRelPath);
  if (!existsSync(abs)) return undefined;
  const clients = importedSdkClients(abs);
  if (clients.length === 0) return undefined;

  const needle = new RegExp(`\\b${property}\\b`, 'i');
    /** @type {Record<string, string | undefined>} */
  const versions = {};
    /** @type {string[]} */
  const consulted = [];
  for (const client of clients) {
    const modelsDir = join(repoRoot, 'node_modules', client, 'dist-types/models');
    if (!existsSync(modelsDir)) continue;
    consulted.push(client);
    let version;
    try {
      version = JSON.parse(
        readFileSync(join(repoRoot, 'node_modules', client, 'package.json'), 'utf8')
      ).version;
    } catch {
      version = undefined;
    }
    versions[client] = version;
    for (const file of readdirSync(modelsDir).filter((f) => f.endsWith('.d.ts'))) {
      if (needle.test(readFileSync(join(modelsDir, file), 'utf8'))) {
        return { client, modelled: true, version, consulted };
      }
    }
  }
  if (consulted.length === 0) return undefined;
  return { client: consulted[0], modelled: false, version: versions[consulted[0]], consulted };
}

/**
 * @param {string} resourceType
 * @param {Array<{client: string, version: string}>} rows
 * @returns {Array<{client: string, version: string, matched: boolean}>}
 */
export function clientsForType(resourceType, rows) {
  const service = (resourceType.split('::')[1] ?? '').toLowerCase();
  const matched = service
    ? rows.filter((r) => r.client.replace('@aws-sdk/client-', '').replace(/-/g, '') === service)
    : [];
  if (matched.length > 0) return matched.map((r) => ({ ...r, matched: true }));
  return rows.map((r) => ({ ...r, matched: service !== '' && rows.length === 1 }));
}

/**
 * @param {string | undefined} providerRelPath
 * @param {string} [repoRoot]
 * @returns {Array<{client: string, version: string}>}
 */
export function sdkClientVersions(providerRelPath, repoRoot = REPO_ROOT) {
  if (!providerRelPath) return [];
  const abs = join(repoRoot, providerRelPath);
  if (!existsSync(abs)) return [];
    /** @type {Array<{client: string, version: string}>} */
  const out = [];
  const clients = importedSdkClients(abs);
  for (const client of clients) {
    if (!existsSync(join(repoRoot, 'node_modules', client, 'dist-types/models'))) continue;
    try {
      const version = JSON.parse(
        readFileSync(join(repoRoot, 'node_modules', client, 'package.json'), 'utf8')
      ).version;
      if (typeof version === 'string' && version) out.push({ client, version });
    } catch {
      // An unreadable manifest is not a lag finding.
    }
  }
  return out;
}

/**
 * @param {string} client
 * @param {string | undefined} installed
 * @param {(pkg: string) => string} [viewLatest]
 * @returns {{installed: string, latest: string, behind: boolean} | undefined}
 */
export function sdkVersionLag(client, installed, viewLatest = defaultViewLatest) {
  if (!installed) return undefined;
  let latest;
  try {
    latest = viewLatest(client).trim();
  } catch {
    return undefined;
  }
  if (!/^\d+\.\d+\.\d+[\w.+-]*$/.test(latest)) return undefined;
  return { installed, latest, behind: latest !== installed };
}

/**
 * @param {string} pkg
 * @returns {string}
 */
function defaultViewLatest(pkg) {
  return execFileSync('npm', ['view', pkg, 'version'], {
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * @param {string} generatedSource
 * @returns {Map<string, Set<string>>}
 */
export function parseDeclaredProperties(generatedSource) {
    /** @type {Map<string, Set<string>>} */
  const declared = new Map();
  if (generatedSource.trim() === '') return declared;

  // Match `handled:` within each entry: an empty `new Set<string>()` has no `[`, so one spanning
  // regex credits the next type's properties.
  const boundaries = [...generatedSource.matchAll(/\[\s*'([A-Z][\w:]+)'\s*,\s*\{/g)];
  let recognised = 0;
  for (let i = 0; i < boundaries.length; i++) {
    const slice = generatedSource.slice(
      boundaries[i].index,
      i + 1 < boundaries.length ? boundaries[i + 1].index : undefined
    );
    const handled = /handled:\s*new Set(?:<[^>]*>)?\(\s*\[([\s\S]*?)\]\s*\)/.exec(slice);
    const empty = /handled:\s*new Set(?:<[^>]*>)?\(\s*\)/.test(slice);
    if (handled || empty) recognised++;
    declared.set(
      boundaries[i][1],
      new Set(handled ? [...handled[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [])
    );
  }

  if (recognised !== boundaries.length) {
    throw new Error(
      `property-coverage.generated.ts: recognised the declaration shape in ${recognised} of ` +
        `${boundaries.length} type entries — the shape changed. Refusing to report from a ` +
        'partial parse.'
    );
  }
  if (declared.size === 0) {
    throw new Error(
      'property-coverage.generated.ts parsed to zero types — the shape changed. ' +
        'Refusing to report "nothing needs a decision" from a parse that found nothing.'
    );
  }
  return declared;
}

/** @type {Record<string, string[]>} */
export const CHECK_GUIDANCE = {
  'property-coverage': [
    'Most often AWS RE-ADDED a property a provider had written off with a',
    '`bogusTolerated` rationale in `tests/fixtures/cfn-schemas/_todo-backfill.json`.',
    'The rationale said the schema no longer lists it; it does again, so the',
    'rationale is now wrong and retiring it is a judgement.',
    '',
    '```bash',
    'vp test run property-coverage',
    '```',
    '',
    'Delete the stale entry and account for the property normally —',
    '`handledProperties` if the provider wires it, `unhandledByDesign` with a',
    'reason if it does not.',
  ],
  'audit:sdk-attr-coverage:check': [
    'A new READ-ONLY `*Arn` or `*Url` attribute that the provider does not cache',
    'and no `constructAttribute` arm builds (a handler for the type is not enough:',
    'its `default:` hard-fails an ARN-shaped name). A cross-resource `Fn::GetAtt`',
    'reads the cached attribute, so an uncached one hard-fails the resolver rather',
    'than falling back.',
    '',
    '```bash',
    'vp run audit:sdk-attr-coverage:check',
    '```',
    '',
    // Must match the generator's `GAP_REMEDY` line for line; edit both.
    'Cache the attribute under its exact CFn name in the provider create/update',
    '(via the returned `attributes` map), or add a `constructAttribute` arm (a `case`) for it.',
    'An `SDK_ATTR_ALLOW_LIST` entry (in scripts/gen-sdk-attr-coverage.ts) is the',
    'third option and deliberately the least cheap: it needs a rationale naming',
    'the `create()` line that already mints the value and, for a REAL gap, a',
    'tracking issue.',
    '',
    'The schema `primaryIdentifier` is NOT an answer here, and used to be',
    'offered as one: since issue',
    '[#3324](https://github.com/go-to-k/cdkd/issues/3324) that critic does not',
    'consult the field at all. It names the CLOUD CONTROL identifier, while',
    'every type the critic classifies is Tier 1 and mints its own physical id —',
    'a different value or a `|`-joined composite for many of the types it',
    'applied to — the live figures are in docs/_generated/sdk-attr-coverage.json.',
    '',
    'The same check also fails on a `primaryIdentifier` member the GetAtt',
    'physical-id fallback serves (go-to-k/cdkd#8241): one of a multi-member',
    'identifier, or a single-member one not in',
    '`scripts/getatt-served-identifier-unmeasured-baseline.txt`. Record it in the',
    'provider, add a resolver arm, or measure it against CloudFormation and list',
    'it in `src/deployment/intrinsic-resolver/getatt-refusals.ts`.',
  ],
  'fixture-consumer-tests': [
    'A unit test that reads the schema fixtures directly and asserts something',
    'about their contents. Most assert that a type has no SDK-unwired',
    'property — zero headroom, so one writable property AWS adds to that type',
    'reds CI while the coverage check absorbs the same addition. The rest assert',
    'a specific rule or subfield list still matches the capture.',
    '',
    '```bash',
    'vp test run \\',
    '  mutually-exclusive-properties \\',
    '  ecs-deployment-configuration-subfield \\',
    '  apigatewayv2-integration-props \\',
    '  apigatewayv2-stage-route-props \\',
    '  appsync-graphqlapi-config-props \\',
    '  appsync-resolver-datasource-props \\',
    '  ecs-service-config-props \\',
    '  docdb-provider-restore-5628 \\',
    '  positional-list-classification',
    '```',
    '',
    'Read what it names and decide whether the rule or the assertion is what AWS',
    'just invalidated. That command is the workflow\'s own filter list, fenced',
    'equal to it line by line — a narrower one comes back GREEN over a real red,',
    'which is how this row was wrong for a round, twice.',
  ],
  'audit:enrichment-coverage:check': [
    'A new computed attribute on a pure Cloud-Control type that',
    '`enrichResourceAttributes` does not populate — the silent-drop class on the',
    'READ side.',
    '',
    '```bash',
    'vp run audit:enrichment-coverage:check',
    '```',
    '',
    'Add the attribute to that type\'s `case` in',
    '`src/provisioning/cloud-control/enrich.ts`, or allow-list it with a',
    'rationale if AWS does not return it.',
  ],
  'sdk-wire-coverage': [
    'The differential wire suites (`tests/unit/provisioning/sdk-wire-coverage*.test.ts`)',
    'read each type\'s nested and create-only paths from the fixtures. The usual red',
    'is a NESTED key AWS added under a top-level property an SDK provider handles:',
    'every nested path the schema lists must be carried by one of the type\'s wire',
    'bags, so a new one fails until someone decides whether the provider delivers',
    'it. The paths the log named are listed under this heading. A changed',
    'create-only path is another cause: it moves which update probes run. A changed',
    '`type` or `enum` is the third: every bag value must be one the schema admits,',
    'so a value it no longer admits fails until the bag changes or a `schemaExempt`',
    'entry gives the reason a template still carries it.',
    '',
    '```bash',
    'vp test run sdk-wire-coverage',
    '```',
    '',
    'For each new path, wire it in the provider and add it to a bag of that type\'s',
    'case (`tests/unit/provisioning/sdk-wire-cases*.ts`), or add a `nestedExempt`',
    'entry there with the reason no bag can carry it. When the current AWS SDK',
    'client does not model the member, declare the path in',
    '`src/provisioning/sdk-unmodelled-nested-paths.ts` instead: a template carrying',
    'it then routes through Cloud Control, which delivers it.',
  ],
  'audit:stateful-candidates:check': [
    'A type in the refreshed create-only capture has no stateful verdict: it is',
    'new, or gained its first create-only property, or a data-bearing signal now',
    'fires on a baselined type (go-to-k/cdkd#8241). Offline, no AWS:',
    '',
    '```bash',
    'vp run audit:stateful-candidates:check',
    '```',
    '',
    'Decide each type the output names by the rule in `NOT_GUARDED`\'s header',
    '(`scripts/audit-stateful-candidates.ts`): add it to `STATEFUL_TYPES` (and',
    '`docs/cli-deploy-safety.md`) or to `NOT_GUARDED` with its reason. Never add',
    'it to `scripts/stateful-unreviewed-baseline.txt`, which only shrinks.',
  ],
  'registry-population-tests': [
    'A registry capture (`tests/fixtures/cfn-registry-*.json`) changed under a',
    'measurement or a decision taken over it. These suites hold each type of the',
    'CURRENT capture to a measured row, so a new type or a changed list fails',
    'until it is measured again (go-to-k/cdkd#8095).',
    '',
    '```bash',
    'vp test run \\',
    '  top-level-required-population \\',
    '  undeclared-and-nested-required-population \\',
    '  preflight-verdict-population-8241 \\',
    '  cc-handler-name-first-letter-8086 \\',
    '  cc-handler-un-named-create-8071 \\',
    '  registry-spec-completeness-8241',
    '```',
    '',
    'Re-run the measure script the failing suite names (AWS credentials, us-east-1;',
    'change sets only, nothing is created), then `vp run gen:all-matrices`:',
    '`scripts/measure-top-level-required.ts` for the top-level required list,',
    '`scripts/measure-undeclared-and-nested-required.ts` for top-level properties,',
    'nested required lists and closed objects, `scripts/measure-property-shape.ts`',
    'for property shapes. A new optional-name row has no script: decide it in',
    '`cc-handler-name-first-letter-8086.test.ts`, and record one live un-named',
    'create in `tests/fixtures/cc-handler-un-named-create-ledger.json`',
    '(`cc-handler-un-named-create-8071.test.ts`). Which capture each script reads:',
    '`docs/schema-refresh-runbook.md`, "A registry capture changed".',
    'A new or changed row us-east-1 does not recognise, and a new or changed',
    'combinator or orphan nested-required path, an unsent site of a `notValidated`',
    'type, or a property-shape path other than the probed one, fail',
    '`preflight-verdict-population-8241`.',
    'Measure what a change set can reach; a line goes into',
    '`scripts/preflight-unmeasured-baseline.txt` only for an entry no measurement',
    'reaches today, raising its ceiling in a reviewed PR (go-to-k/cdkd#8241).',
    '`registry-spec-completeness-8241` fails when a type, top-level property or closed',
    'nested member of `@aws-cdk/aws-service-spec` is missing from the captures. Find',
    'why: a refresh script filtering it out, or a type offered only in a region outside',
    '`FALLBACK_REGIONS` (`scripts/refresh-registry-create-only-paths.ts`), is fixed at',
    'that cause; an entry every regional bundle dropped gets a `SPEC_ONLY` reason in',
    '`scripts/registry-spec-gap.ts`. A line of `scripts/registry-spec-gap-baseline.txt`',
    'is only for an entry a later refresh clears (the us-east-1 schema behind other',
    'regions), raising its `# Ceiling:` line in a reviewed PR.',
  ],
};


/**
 * @param {Pick<DiagnosisInput, 'removed' | 'divergences'> & Partial<Pick<DiagnosisInput, 'nestedKeyUnparsed' | 'failedChecks' | 'unreadable' | 'pendingSdkBump' | 'identifierChanges'>>} input
 * @returns {number}
 */
export function countDecisions({
  removed,
  divergences,
  nestedKeyUnparsed = false,
  failedChecks = [],
  unreadable = [],
  pendingSdkBump = [],
  identifierChanges = [],
}) {
  return (
    removed.length +
    divergences.length +
    identifierChanges.length +
    pendingBumpGroups(pendingSdkBump).length +
    (nestedKeyUnparsed ? 1 : 0) +
    failedChecks.length +
    unreadable.length
  );
}

/**
 * @param {ReadonlyArray<import('./diagnose-schema-refresh.d.mts').RemovedEntry>} removed
 * @param {Record<string, Record<string, string> | undefined> | undefined} bogusTolerated
 * @param {ReadonlyArray<{resourceType: string, property: string}>} [settledThisCycle]
 * @returns {{remaining: import('./diagnose-schema-refresh.d.mts').RemovedEntry[], settled: Array<{resourceType: string, property: string, rationale: string}>}}
 */
export function partitionSettledRemovals(removed, bogusTolerated, settledThisCycle = []) {
    /** @type {Array<{resourceType: string, property: string, rationale: string}>} */
  const settled = [];
  const remaining = removed
    .map((e) => ({
      ...e,
      properties: e.properties.filter((p) => {
        const rationale = bogusTolerated?.[e.resourceType]?.[p];
        // The file is hand-edited: a non-string rationale is not a settlement (and would crash
        // `renderDetail`).
        if (typeof rationale !== 'string') return true;
        const byThisRun = settledThisCycle.some(
          (w) => w.resourceType === e.resourceType && w.property === p
        );
        if (!byThisRun) settled.push({ resourceType: e.resourceType, property: p, rationale });
        return false;
      }),
    }))
    .filter((e) => e.properties.length > 0);
  return { remaining, settled };
}

/**
 * Never overwrites an existing `bogusTolerated` entry: those rationales are human-written.
 * @param {import('./diagnose-schema-refresh.d.mts').RemovedEntry[]} removed
 * @param {Map<string, string>} providerFiles
 * @param {string} [repoRoot]
 * @param {import('./diagnose-schema-refresh.d.mts').EvidenceDeps} [deps]
 * @returns {{ written: Array<{ resourceType: string, property: string, rationale: string }>, escalated: Array<{ resourceType: string, property: string, reason: string }> }}
 */
export function writeAutoTolerated(
  removed,
  providerFiles,
  repoRoot = REPO_ROOT,
  deps = requireEvidenceDeps()
) {
  const written = [];
  const escalated = [];
  const currentSchemaProperties = (resourceType) => {
    const file = join(
      repoRoot,
      'tests/fixtures/cfn-schemas',
      `${resourceType.replace(/::/g, '-')}.json`
    );
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return Array.isArray(parsed.properties) ? parsed.properties : [];
    } catch {
      return [];
    }
  };
  const path = join(repoRoot, 'tests/fixtures/cfn-schemas/_todo-backfill.json');
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  doc.bogusTolerated ??= {};

  for (const entry of removed) {
    for (const property of entry.properties) {
      const already = doc.bogusTolerated[entry.resourceType]?.[property];
      if (already !== undefined) continue;
      let verdict;
      try {
        const client = clientsForType(
          entry.resourceType,
          sdkClientVersions(providerFiles.get(entry.resourceType), repoRoot)
        ).find((r) => r.matched)?.client;
        verdict = classifyRemovedProperty({
          property,
          client,
          providerRelPath: providerFiles.get(entry.resourceType),
          renameCandidates: entry.renameCandidates?.[property] ?? [],
          schemaRenameCandidates: pairRenames(
            property,
            currentSchemaProperties(entry.resourceType)
          ),
          typedMember: deps.typedSdkMember,
          wires: deps.providerWiresProperty,
          repoRoot,
        });
      } catch (err) {
        verdict = {
          auto: false,
          reason: `the evidence could not be read (${
            err instanceof Error ? err.message : String(err)
          }), so nothing is concluded about this property`,
        };
      }
      if (!verdict.auto) {
        escalated.push({ resourceType: entry.resourceType, property, reason: verdict.reason });
        continue;
      }
      doc.bogusTolerated[entry.resourceType] ??= {};
      doc.bogusTolerated[entry.resourceType][property] = verdict.rationale;
      written.push({ resourceType: entry.resourceType, property, rationale: verdict.rationale });
    }
  }

  if (written.length > 0) writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
  return { written, escalated };
}

/**
 * A rename candidate always escalates: the SDK keeps old names, so SDK plus wiring evidence cannot
 * tell a rename from a removal.
 * @param {object} input
 * @param {string} input.property
 * @param {string | undefined} input.client
 * @param {string | undefined} input.providerRelPath
 * @param {readonly string[]} input.renameCandidates
 * @param {readonly string[]} [input.schemaRenameCandidates]
 * @param {typeof import('./offline-property-evidence.ts').typedSdkMember} input.typedMember
 * @param {typeof import('./offline-property-evidence.ts').providerWiresProperty} input.wires
 * @param {string} [input.repoRoot]
 * @returns {{ auto: false, reason: string } | { auto: true, rationale: string }}
 */
export function classifyRemovedProperty({
  property,
  client,
  providerRelPath,
  renameCandidates,
  schemaRenameCandidates = [],
  typedMember,
  wires,
  repoRoot,
}) {
  // A rename can span two refresh cycles, so also pair against the current schema, not only this
  // delta's additions.
  const allCandidates = [...new Set([...renameCandidates, ...schemaRenameCandidates])];
  if (allCandidates.length > 0) {
    return {
      auto: false,
      reason:
        `${allCandidates.map(renderName).join(', ')} on the same type ${
          allCandidates.length === 1 ? 'extends or is extended by' : 'extend or are extended by'
        } this name, so this may be a RENAME — and the SDK keeps the old name either way, which ` +
        'is exactly why the evidence cannot settle it',
    };
  }
  if (client === undefined) {
    return {
      auto: false,
      reason: "could not determine this type's own SDK client, so there is nothing to ask",
    };
  }
  const typed = typedMember(property, client, repoRoot);
  if (typed === undefined) {
    return {
      auto: false,
      reason:
        `\`${client}\` declares no member of this name, so the SDK call cdkd makes no longer ` +
        'carries the field — retiring the declaration is a behaviour change and stays yours',
    };
  }
  const wired = wires(property, providerRelPath, repoRoot);
  if (wired === undefined) {
    return {
      auto: false,
      reason:
        'no `properties[...]` read of this name was found, which means the evidence COULD NOT ' +
        'DETERMINE whether the provider sends it — not that it does not. Table-driven wiring ' +
        '(a shorthand key in a lookup map, indexed by a loop variable) is invisible to this ' +
        'check, and `AWS::SQS::Queue` delivers `DelaySeconds` exactly that way. Look before ' +
        'deleting anything',
    };
  }
  const where = typed.interfaces.slice(0, 3).join(', ');
  // Sort by numeric line: these are `path:line` strings.
  const site = [...wired.sites].sort(
    (a, b) => Number(a.split(':').pop()) - Number(b.split(':').pop())
  )[0];
  return {
    auto: true,
    rationale:
      `AWS removed this from the CFn schema, but \`${client}\` still declares it as a member ` +
      `of ${where}${typed.spelling === 'lowerFirst' ? ' (under its lower-initial spelling, which several services use)' : ''}, ` +
      `and the provider wires it at ${site}. cdkd calls the SDK directly, so the value still ` +
      `reaches AWS; deleting the declaration would only make the coverage checker under-report ` +
      `a property cdkd sends. Written automatically by the schema refresh job.`,
  };
}

/**
 * @param {DiagnosisInput} input
 * @returns {string}
 */
export function renderDiagnosis(input) {
  const {
    removed,
    writableAdded,
    readOnlyAddedCount = 0,
    divergences,
    nestedKeyUnparsed = false,
    failedChecks = [],
    wireMissingNested = [],
    unreadable = [],
    autoTolerated = [],
    alreadyTolerated = [],
    autoEscalated = [],
    pendingSdkBump = [],
    unresolvedSdkLag = [],
    identifierChanges = [],
    skipped,
    sdkLag,
  } = input;
  const lines = ['## What changed, and what needs a decision', ''];

  const decisionTotal = countDecisions({
    removed,
    divergences,
    nestedKeyUnparsed,
    failedChecks,
    unreadable,
    pendingSdkBump,
    identifierChanges,
  });
  if (decisionTotal === 0) {
    lines.push(
      alreadyTolerated.length > 0 || autoTolerated.length > 0
        ? 'Nothing in this refresh needs a decision. AWS did remove a property the provider ' +
            'declares, but it is already settled — see the section(s) below.'
        : 'Nothing in this refresh needs a decision — additions only.',
      ''
    );
  } else {
    lines.push(
      `**${decisionTotal} ${decisionTotal === 1 ? 'decision needs' : 'decisions need'} your ` +
        `call**, labelled **D1**\u2013**D${decisionTotal}** below. They are spread across ` +
        'sections because they arrive from different checks; the labels run straight through ' +
        'so the count in the title can be reached from the body.',
      ''
    );
  }

  let decisionSeq = 0;
  const D = () => `**D${++decisionSeq}.** `;

  if (autoTolerated.length > 0) {
    lines.push(
      `### Properties AWS removed that the job SETTLED itself (${autoTolerated.length}) — no decision needed`,
      '',
      'Each was removed from the CFn schema while the provider still declared it, and two',
      'structural facts settled it without a judgement: the type\'s own SDK client still',
      'declares a member of that name, and the provider actually wires the property rather',
      'than only listing it. cdkd calls the SDK directly, so the value still reaches AWS.',
      '',
      'They are listed here rather than folded into the diff silently — an automatic write',
      'to a tolerance file is the thing most worth auditing, and it is reversible: delete the',
      'entry and the next cycle reports the property as needing a decision again.',
      ''
    );
    for (const w of autoTolerated) {
      lines.push(`- ${renderName(w.resourceType)}: ${renderName(w.property)}`);
      lines.push(`  - ${renderDetail(w.rationale)}`);
    }
    lines.push('');
  }

  if (alreadyTolerated.length > 0) {
    lines.push(
      `### Properties AWS removed that a STANDING tolerance already settles (${alreadyTolerated.length}) — no decision needed`,
      '',
      'Each was removed from the CFn schema while the provider still declares it, and',
      '`_todo-backfill.json` already carries a rationale for that declaration — written by an',
      'earlier cycle or by hand, not by this run. `property-coverage` is green for them, so',
      'nothing here is outstanding.',
      '',
      'They are listed because the removal is real and the rationale is the only thing',
      'standing in for a decision. If one no longer convinces you, delete the entry: the next',
      'cycle reports the property as needing a decision again.',
      ''
    );
    for (const t of alreadyTolerated) {
      lines.push(`- ${renderName(t.resourceType)}: ${renderName(t.property)}`);
      lines.push(`  - ${renderDetail(t.rationale)}`);
    }
    lines.push('');
  }

  if (autoEscalated.length > 0) {
    lines.push(
      `### Why the job did NOT settle these (${autoEscalated.length})`,
      '',
      'The evidence is stated so you can disagree with it. Each line says which of',
      'the three tests failed, and none of them concludes anything about the',
      'property — "no wiring found" in particular means the check could not see it,',
      'not that the provider does not send it.',
      ''
    );
    for (const e of autoEscalated) {
      lines.push(`- ${renderName(e.resourceType)}: ${renderName(e.property)}`);
      lines.push(`  - ${renderDetail(e.reason)}`);
    }
    lines.push('');
  }

  if (identifierChanges.length > 0) {
    lines.push(
      `### Types whose \`primaryIdentifier\` CHANGED (${identifierChanges.length}) — a decision is needed`,
      '',
      'AWS re-declared which property (or properties) identify the resource. This',
      'is neither an addition nor a removal, so nothing else in this report sees',
      'it, and no check reddens for the ORDINARY flip — one that moves a',
      'classification without creating a pure-CC gap. (A flip that DID create',
      'one reddens the latent-gap arm of `audit:enrichment-coverage:check`, and',
      'would be counted twice.) The 2026-09-17 refresh reported exactly this as',
      'a clean, no-decision cycle and silently dropped a coverage row',
      '(issue [#3327](https://github.com/go-to-k/cdkd/issues/3327)). The literal',
      'verdict phrase is deliberately NOT repeated here: it belongs to the',
      'summary line alone, which several suites assert the absence of.',
      '',
      'The audience is CLOUD CONTROL routing, not the SDK provider. On the CC',
      'path the physical id IS this value, so a flip changes which attribute',
      '`Fn::GetAtt` resolves through the fallback and how',
      '`gen-enrichment-coverage` classifies the type. cdkd\'s own SDK provider',
      'mints its physical id independently and is NOT governed by this field —',
      'issue [#3324](https://github.com/go-to-k/cdkd/issues/3324) removed the one',
      'critic that had assumed otherwise, so do not read a flip here as a',
      'statement about `create()`.',
      '',
      'What to decide: whether the new identifier is what cdkd should address the',
      'resource by on the CC path, and whether any enrichment classification that',
      'moved with it is still right.',
      ''
    );
    for (const change of identifierChanges) {
      const renderList = (/** @type {string[]} */ names) =>
        names.length === 0 ? '_(none)_' : names.map((n) => renderKey(n)).join(', ');
      lines.push(
        `#### ${D()}${renderName(change.resourceType)}`,
        '',
        `- was: ${renderList(change.before)}`,
        `- now: ${renderList(change.after)}`,
        ''
      );
    }
  }

  if (removed.length > 0) {
    lines.push(
      `### Properties AWS removed (${removed.length}) — a decision is needed`,
      '',
      'Each was in the previous snapshot, is not in this one, AND is declared by',
      'the provider — so the declaration is now bogus. Removals nothing declares',
      'are not listed: they change nothing.',
      ''
    );
    for (const entry of removed) {
      lines.push(`- ${D()}${renderName(entry.resourceType)}`);
      for (const property of entry.properties) {
        const candidates = entry.candidates[property] ?? [];
        const where =
          candidates.length > 0
            ? `declared near ${candidates.map((c) => `\`${c}\``).join(', ')}`
            : entry.providerPath
              ? `not found in \`${entry.providerPath}\` — the declaration may sit outside ` +
                'the block scanned for this type'
              : 'the provider serving this type could not be determined';
        lines.push(`  - ${renderName(property)} — ${where}`);

        const settableHere = new Set(
          writableAdded.find((w) => w.resourceType === entry.resourceType)?.properties ?? []
        );
        const renames = (entry.renameCandidates?.[property] ?? []).filter((r) =>
          settableHere.has(r)
        );
        if (renames.length > 0) {
          lines.push(
            `    - **Possibly a RENAME**: this refresh also ADDED ` +
              `${renames.map(renderName).join(', ')} to the same type. That is a ` +
              'name-similarity guess, not a finding. The job refuses to settle ' +
              'anything on this type while it stands, and repointing the ' +
              'declaration is a decision only you can make.'
          );
        }

        const sdk = entry.sdk?.[property];
        if (sdk === undefined) {
          lines.push('    - SDK evidence: none — could not determine the client to consult');
        } else if (sdk.modelled) {
          lines.push(
            `    - SDK evidence: \`${sdk.client}\`${
              sdk.version ? ` (${renderKey(sdk.version)})` : ''
            } **still models this name** (case-insensitively), so the API likely ` +
              'still accepts it — leans toward keeping it (`bogusTolerated`)'
          );
        } else {
          lines.push(
            `    - SDK evidence: \`${sdk.client}\`${
              sdk.version ? ` (${renderKey(sdk.version)})` : ''
            } **no longer models this name**, searched case-insensitively across ` +
              `${(sdk.consulted ?? [sdk.client]).length} client(s) — both of AWS's ` +
              'descriptions have dropped it, which leans toward retiring the ' +
              'declaration. A rename would look identical here.'
          );
        }
      }
    }
    lines.push('', ...removedProcedure(removed), '');
  }

  if (pendingSdkBump.length > 0) {
    const groups = pendingBumpGroups(pendingSdkBump);
    lines.push(
      `### SDK bumps that resolve nested-key divergences (${groups.length}) — a decision is needed`,
      '',
      'The nested-key check asks whether a specific SDK INTERFACE declares a',
      'member. For each divergence below the answer is NO in the client installed',
      'here and YES in the one npm publishes today, so the finding is a lockfile',
      'lag rather than a field the service dropped.',
      '',
      '**An action rather than a judgement — but still counted, and still worth',
      'doing promptly.** Until the bump lands the installed client has no member',
      'to carry the value, so the template key does not reach AWS: the live',
      'silent-drop class this job watches. What the job removes is the',
      'INVESTIGATION, not the action, so each bump below is counted once however',
      'many divergences ride on it.',
      ''
    );
    for (const group of groups) {
      const rows = pendingSdkBump.filter(
        (p) => p.client === group.client && p.latest === group.latest
      );
      lines.push(
        `#### ${D()}Bump \`${group.client}\` from ${renderKey(group.installed)} to \`${group.latest}\``,
        '',
        `Resolves ${rows.length} ${rows.length === 1 ? 'divergence' : 'divergences'}:`,
        ''
      );
      for (const r of rows) {
        lines.push(
          `- ${renderName(r.resourceType)}: ${renderKey(r.nestedKey)} — ` +
            `${renderKey(r.definition)} declares ${renderKey(r.member)} at \`${group.latest}\``
        );
      }
      lines.push('');
    }
    lines.push(
      '<details><summary>How this was determined</summary>',
      '',
      "The job downloads the published tarball's `dist-types/models` and rebuilds",
      'the same `interface -> members` index the checker itself uses, then re-asks',
      "the checker's own question at the published version.",
      '',
      '**It is not a name search, and that distinction is the mechanism.** The',
      'four `AWS::Glue::Connection` names that motivated this are present in BOTH',
      'the installed and the published client — the finding is about one',
      "INTERFACE's members — so a grep-level \"the newer SDK has it\" would have",
      'contradicted the checker and been wrong.',
      '',
      'Nothing is installed, `--ignore-scripts` is passed, and no fetched file is',
      'executed or imported. A fetch that fails leaves the divergence in the',
      'section below, unsettled.',
      '',
      '</details>',
      ''
    );
  }

  if (divergences.length > 0) {
    lines.push(
      `### Nested-key divergences (${divergences.length}) — a decision is needed`,
      '',
      'Reported by the nested-key check, which reports divergences rather than',
      'staleness, so regenerating will not clear these.',
      ''
    );
    for (const d of divergences) {
      const detail = d.detail ? ` — ${renderDetail(d.detail)}` : '';
      lines.push(
        `- ${D()}${renderName(d.resourceType)}: ${renderKey(d.nestedKey)} [${d.bucket}]${detail}`
      );
    }
    lines.push('', ...divergenceProcedure(divergences, sdkLag, unresolvedSdkLag), '');
  }

  if (nestedKeyUnparsed) {
    lines.push(
      `### ${D()}The nested-key check reported something this report could not read`,
      '',
      'It failed, or dropped findings, without printing lines this parser could',
      'read. That is one of its non-divergence refusals (a stale',
      '`NESTED_KEY_ALLOW_LIST` or `segmentRenames` entry — each a real',
      'decision, and each exactly what a schema refresh causes), a change to',
      'its output format, or a checker that never ran at all (a missing task, a',
      'crash, an OOM kill — the case its exit code is the only evidence of).',
      '**Read that job\u2019s log before merging.** Any nested-key divergences listed',
      'above are the ones that DID parse, so treat that list as incomplete; every',
      'other section is unaffected.',
      '',
      '```bash',
      'vp run audit:nested-key-coverage:check',
      '```',
      ''
    );
  }

  if (failedChecks.length > 0) {
    lines.push(`### CI checks that FAILED (${failedChecks.length}) — a decision is needed`, '');
    for (const check of failedChecks) {
      const guidance = Object.hasOwn(CHECK_GUIDANCE, check) ? CHECK_GUIDANCE[check] : undefined;
      lines.push(`#### ${D()}${renderKey(check)}`, '');
      lines.push(
        ...(guidance ?? [
          'This report carries no guidance for that check — read its job log.',
          'Whatever it names is NOT covered by the sections below.',
        ]),
        ''
      );
      if (check === 'sdk-wire-coverage' && wireMissingNested.length > 0) {
        lines.push('Nested paths no wire bag carries:', '');
        for (const { resourceType, paths } of wireMissingNested) {
          lines.push(`- ${renderName(resourceType)}: ${paths.map(renderKey).join(', ')}`);
        }
        lines.push('');
      }
    }
    lines.push(
      '**Anything those checks name is NOT covered by the sections below**,',
      'whichever section it appears in.',
      ''
    );
  }

  if (writableAdded.length > 0) {
    const count = writableAdded.reduce((n, e) => n + e.properties.length, 0);
    lines.push(
      `### Writable properties AWS added (${count}) — no decision needed`,
      '',
      'These already reach AWS: a property the committed snapshot does not know',
      'routes its resource through Cloud Control, so merging is not what delivers',
      'them. They reach the standing backfill issue WHEN THIS MERGES, not now —',
      'that list is regenerated from `main`, so closing this PR leaves it',
      'untouched. Wiring them into an SDK provider is separate work.',
      ''
    );
    for (const entry of writableAdded) {
      lines.push(
        `- ${renderName(entry.resourceType)}: ${entry.properties.map(renderName).join(', ')}`
      );
    }
    lines.push('');
  }

  if (readOnlyAddedCount > 0) {
    lines.push(
      `### Read-only properties AWS added (${readOnlyAddedCount}) — usually nothing to do`,
      '',
      'AWS computes and returns these, so there is nothing for a provider to send',
      'and they can never be a dropped value. One case is not a no-op, and it is',
      'reachable only this way: a new read-only `*Arn` or `*Url` attribute that no',
      'provider caches and no `constructAttribute` arm builds makes',
      '`audit:sdk-attr-coverage:check` fail, because a cross-resource',
      '`Fn::GetAtt` would find no cached attribute to read. If that',
      'check is red on this PR, the cause is in this list.',
      ''
    );
  }

  if (unreadable.length > 0) {
    lines.push(
      `### Fixtures this report could not read (${unreadable.length})`,
      '',
      'Neither their removals nor their additions are accounted for above. The',
      'refresh itself is the place to look — a fixture it half-wrote reads like',
      'this here.',
      '',
      ...unreadable.map(
        ( /** @type {string} */ f) =>
          `- ${D()}${renderName(f.replace(/\.json$/, '').replace(/-/g, '::'))}`
      ),
      ''
    );
  }

  if (skipped.length > 0) {
    lines.push(
      '### Not refreshed',
      '',
      'No entry in the public bundle; these keep the authenticated path as their',
      'only refresh route and were left untouched.',
      '',
      ...skipped.map((t) => `- ${renderName(t)}`),
      ''
    );
  }

  lines.push(
    '_What is left here is chosen by you on purpose. Both options in each case turn',
    'CI green and mean opposite things for a user’s template, and the silencing one',
    'always works — so a rule choosing under UNCERTAINTY converges on disabling the',
    'check that caught the problem. What the job settles, it settles on evidence that',
    'leaves one answer: the name is a member of a shape reachable from an operation',
    'INPUT in this type’s own client, the provider READS it off the template, and no',
    'name on the type pairs with it as a possible rename. Absent evidence is never',
    'read as absence — “no wiring found” escalates rather than concluding. See the_',
    '_[CFn schema refresh runbook](https://github.com/go-to-k/cdkd/blob/main/docs/schema-refresh-runbook.md)._'
  );
  return lines.join('\n');
}

/**
 * @param {string} property
 * @param {readonly string[]} writableAdded
 * @returns {string[]}
 */
export function pairRenames(property, writableAdded) {
  if (!property) return [];
  return writableAdded.filter(
    (a) =>
      a !== property &&
      (a.startsWith(property) ||
        a.endsWith(property) ||
        property.startsWith(a) ||
        property.endsWith(a))
  );
}

/**
 * @param {string} name
 * @returns {string}
 */
export function renderName(name) {
  // Schema-bundle names are untrusted: a crafted key could forge Markdown in the PR body. `:` is
  // allowed for resource types.
  return /^[A-Za-z0-9.:]+$/.test(name)
    ? `\`${name}\``
    : '**[name rejected: unexpected characters]**';
}


/**
 * @param {string} key
 * @returns {string}
 */
export function renderKey(key) {
  return /^[A-Za-z0-9._:#-]+$/.test(key)
    ? `\`${key}\``
    : '**[key rejected: unexpected characters]**';
}

/**
 * @param {string} text
 * @returns {string}
 */
export function renderDetail(text) {
  return text.replace(/[`<>[\]()|\\\r\n]/g, '').trim();
}

/**
 * @param {RemovedEntry[]} removed
 * @returns {string[]}
 */
function removedProcedure(removed) {
  const first = removed[0];
  const type = first?.resourceType ?? 'AWS::Service::Type';
  const property = first?.properties[0] ?? 'PropertyName';
  return [
    '<details><summary>How to settle these</summary>',
    '',
    '1. If a **RENAME** is flagged above it is a NAME-SIMILARITY guess, not a',
    '   finding — confirm with step 2 before repointing the declaration.',
    '2. The question is whether the SDK CALL still carries the field, because',
    '   that is what cdkd makes — a removal reaching this section is about an SDK',
    "   Provider's declaration, not about Cloud Control. The evidence above",
    '   already answers it: this job reads the SDK typings and the provider',
    '   source, which is why it settles the clear cases itself and only the',
    '   unclear ones reach you.',
    '3. If the SDK no longer declares the name, the property is genuinely',
    '   retired — delete the declaration AND its wiring from the provider. That',
    '   is a behaviour change, which is why it is yours.',
    '4. If the SDK still declares it and the provider still wires it, keep',
    '   sending it: add the property to `bogusTolerated` in',
    '   `tests/fixtures/cfn-schemas/_todo-backfill.json` with a one-line reason.',
    '   (Reaching this step means something blocked the automatic write — a',
    '   possible rename is the usual one, and it is named above.)',
    '5. Re-run `vp test run property-coverage` — it names any entry still bogus,',
    '   and any tolerance AWS has since made stale.',
    '',
    '   `aws cloudformation describe-type` is available if you want corroboration,',
    '   but it is not the authority here and it adds no independent information:',
    "   this workflow's header records the measurement that the public bundle it",
    '   already read was byte-identical to the authenticated capture on every',
    '   type probed. It is also unavailable to the job itself, which holds no AWS',
    '   credentials by design.',
    '',
    '</details>',
  ];
}

/**
 * @param {NestedKeyDivergence[]} divergences
 * @param {SdkLagRow[]} [sdkLag]
 * @param {NestedKeyDivergence[]} [unresolved]
 * @returns {string[]}
 */
function divergenceProcedure(divergences, sdkLag, unresolved = []) {
    /** @type {string[]} */
  const lagLines = [];
  const lags = sdkLag ?? [];
  const missing = divergences.some((d) => d.bucket === 'definition-member-missing');
  const wrappers = divergences.some((d) => d.bucket === 'array-vs-wrapper');
  if (missing) {
    lagLines.push('', '**Installed vs published, for the divergent types:**', '');
    for (const l of lags) {
      const scope = l.matched === false ? 'for that client, which may not be the type’s own' : 'here';
      // `installed` comes unvalidated from a dependency's package.json and lands as bare Markdown,
      // so it must go through `renderKey`.
      lagLines.push(
        l.behind
          ? `- ${renderName(l.resourceType)} — \`${l.client}\` is ${renderKey(l.installed)}, npm ` +
            `publishes ${l.latest}. The SDK-lag reading is LIVE ${scope}: bump and re-check ` +
            'before allow-listing anything.'
          : `- ${renderName(l.resourceType)} — \`${l.client}\` is ${renderKey(l.installed)}, which is ` +
            `current, so the SDK-lag reading is ruled out ${scope}.`
      );
    }
    if (lags.length === 0) lagLines.push('- Nothing could be read.');
    lagLines.push(
      '',
      'A type absent from that list is one whose client could not be read — its',
      'SDK-lag reading is UNKNOWN, not ruled out.',
      ''
    );
  }
  return [
    '<details><summary>How to settle these</summary>',
    '',
    ...lagLines,
    ...(missing
      ? [
          '1. For a `definition-member-missing`, rule out the installed SDK',
          '   simply lagging the service.',
          '',
          '   For a `definition-member-missing` the job re-asks that finding’s own',
          '   interface-scoped question in the PUBLISHED client, so one reaching',
          '   this section is one the published client does not resolve either —',
          '   EXCEPT where the published client did not settle it, which is named',
          '   below whenever it happens. A finding the bump DOES resolve is listed',
          '   in its own section above instead.',
          ...(unresolved.length > 0
            ? [
                '',
                '   **The published client could not settle these, so their SDK-lag',
                '   reading is UNKNOWN, not ruled out.** The version list above splits',
                '   them two ways and no further:',
                '',
                '   - The type is ABSENT from it. The PUBLISHED version could not be',
                '     established — npm was unreachable, npm answered with something',
                '     that is not a version, the type resolved to no client, or the',
                '     client’s own manifest could not be read — and this report cannot',
                '     tell which. Do NOT read that as “there is nothing to bump”: under',
                '     an unreachable npm the bump is precisely what went unchecked.',
                '   - The type IS in it, marked LIVE. A lagging client was named, and',
                '     either its published tarball could not be downloaded or read, or',
                '     it was read and declared no such interface. Those two are also',
                '     indistinguishable from here.',
                '',
                '   **No rendering of this report is ever rewritten in place.** The',
                '   reading is recomputed every cycle, but the day-one one sits in the',
                '   pull-request body and each later publishing cycle posts its own as',
                '   a new comment. So the newest comment holds the newest reading POSTED',
                '   — not necessarily the newest one taken, since a cycle that publishes',
                '   nothing still recomputes and discards it. If there is no comment, the',
                '   body is all there is. Either way, settle it where you are rather than',
                '   waiting, before allow-listing anything:',
                '',
                '   ```bash',
                '   node -p "require(\'@aws-sdk/client-<service>/package.json\').version"',
                '   npm view @aws-sdk/client-<service> version',
                '   # then, if it is behind, bump and re-run:',
                '   vp run audit:nested-key-coverage:check',
                '   ```',
                '',
                '   The findings:',
                '',
                ...unresolved.map(
                  (d) => `   - ${renderName(d.resourceType)}: ${renderKey(d.nestedKey)}`
                ),
              ]
            : []),
          '2. If the SDK is current and still lacks the member, confirm the service',
          '   API genuinely has no such field (its API reference), then add a',
          '   `NESTED_KEY_ALLOW_LIST` entry in',
          '   `scripts/gen-nested-key-coverage.ts` with a one-line reason — an',
          '   allow-list entry added over an SDK lag hides a real dropped value.',
        ]
      : []),
    ...(wrappers
      ? [
          ...(missing ? [''] : []),
          'For an `array-vs-wrapper`, the SDK models the member as a `{ Quantity, Items }`',
          'wrapper, and no SDK bump changes that: wrap the bare CFn array in the',
          'provider. Allow-list it only for a member the provider never sends, with a',
          'one-line reason.',
        ]
      : []),
    '',
    'A nested member this refresh ADDS that the provider does not forward is not',
    'reported here: the differential wire suites catch it, and their',
    '`sdk-wire-coverage` section lists the paths (`vp test run sdk-wire-coverage`).',
    '',
    '</details>',
  ];
}

/**
 * `HEAD` is requested first: an unborn HEAD reports every path `missing`, which would look like
 * all-new fixtures instead of UNREADABLE.
 * @param {string[]} relPaths
 * @param {string} [cwd]
 * @returns {Map<string, string | undefined | typeof UNREADABLE>}
 */
export function committedVersions(relPaths, cwd = REPO_ROOT) {
    /** @type {Map<string, string | undefined | typeof UNREADABLE>} */
  const result = new Map(relPaths.map((p) => [p, UNREADABLE]));
  let out;
  try {
    out = execFileSync('git', ['cat-file', '--batch'], {
      cwd,
      input: ['HEAD', ...relPaths.map((p) => `HEAD:${p}`)].map((l) => `${l}\n`).join(''),
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    return result;
  }
  let pos = 0;
    /** @returns {{type: string, body?: Buffer} | undefined} */
  const next = () => {
    const eol = out.indexOf(0x0a, pos);
    if (eol === -1) return undefined;
    const header = out.subarray(pos, eol).toString('utf8');
    pos = eol + 1;
    if (header.endsWith(' missing')) return { type: 'missing' };
    const [, type, size] = header.split(' ');
    if (!/^\d+$/.test(size ?? '')) return { type: 'unknown' };
    const body = out.subarray(pos, pos + Number(size));
    pos += Number(size) + 1;
    return { type, body };
  };
  if (next()?.type !== 'commit') return result;
  for (const p of relPaths) {
    const obj = next();
    if (obj === undefined) break;
    if (obj.type === 'missing') result.set(p, undefined);
    else if (obj.type === 'blob' && obj.body) result.set(p, obj.body.toString('utf8'));
  }
  return result;
}

/**
 * @param {Array<{resourceType: string, bucket: string}>} divergences
 * @param {(resourceType: string) => Array<{client: string, version: string}>} clientsFor
 * @param {(client: string, installed: string) => {installed: string, latest: string, behind: boolean} | undefined} [versionLag]
 * @returns {SdkLagRow[]}
 */
export function buildSdkLag(divergences, clientsFor, versionLag = sdkVersionLag) {
    /** @type {SdkLagRow[]} */
  const out = [];
    /**
   * @type {Map<string, {installed: string, latest: string, behind: boolean} | undefined>}
   */
  const byClient = new Map();
  const emitted = new Set();
  for (const d of divergences) {
    if (d.bucket !== 'definition-member-missing') continue;
    for (const { client, version, matched } of clientsForType(
      d.resourceType,
      clientsFor(d.resourceType)
    )) {
      if (!byClient.has(client)) byClient.set(client, versionLag(client, version));
      const lag = byClient.get(client);
      const key = `${d.resourceType}\u0000${client}`;
      if (lag && !emitted.has(key)) {
        emitted.add(key);
        out.push({ resourceType: d.resourceType, client, matched, ...lag });
      }
    }
  }
  return out;
}

/**
 * Anchored to the exact sentence `gen-nested-key-coverage.ts` emits; a reworded detail must stay a
 * decision.
 * @param {string} detail
 * @returns {{definition: string, member: string} | undefined}
 */
export function parseDefinitionMemberMissing(detail) {
  const m = /^SDK interface `([A-Za-z0-9_$]+)` has no `([A-Za-z0-9_$]+)` member$/.exec(detail);
  return m ? { definition: m[1], member: m[2] } : undefined;
}

/**
 * @param {import('./diagnose-schema-refresh.d.mts').PendingSdkBump[]} pending
 * @returns {Array<{client: string, installed: string, latest: string}>}
 */
export function pendingBumpGroups(pending) {
    /** @type {Map<string, {client: string, installed: string, latest: string}>} */
  const groups = new Map();
  for (const p of pending) {
    const key = `${p.client}@${p.latest}`;
    if (!groups.has(key)) {
      groups.set(key, { client: p.client, installed: p.installed, latest: p.latest });
    }
  }
  return [...groups.values()].sort((a, b) =>
    a.client === b.client ? a.latest.localeCompare(b.latest) : a.client.localeCompare(b.client)
  );
}

/**
 * @param {{ divergences: NestedKeyDivergence[], sdkLag?: SdkLagRow[], publishedInterfaces?: (client: string, version: string) => ReadonlyMap<string, ReadonlyMap<string, unknown>> | undefined, }} input
 * @returns {{divergences: NestedKeyDivergence[], pendingSdkBump: import('./diagnose-schema-refresh.d.mts').PendingSdkBump[], unresolved: NestedKeyDivergence[]}}
 */
export function partitionPendingSdkBump({
  divergences,
  sdkLag = [],
  publishedInterfaces = requireEvidenceDeps().publishedSdkInterfaces,
}) {
    /** @type {import('./diagnose-schema-refresh.d.mts').PendingSdkBump[]} */
  const pendingSdkBump = [];
    /** @type {NestedKeyDivergence[]} */
  const remaining = [];
    /** @type {NestedKeyDivergence[]} */
  const unresolved = [];
  const fetched = new Map();
  const interfacesFor = (client, latest) => {
    const key = `${client} ${latest}`;
    if (!fetched.has(key)) fetched.set(key, publishedInterfaces(client, latest));
    return fetched.get(key);
  };

  for (const d of divergences) {
    const asked = d.bucket === 'definition-member-missing' ? parseDefinitionMemberMissing(d.detail) : undefined;
    if (asked === undefined) {
      remaining.push(d);
      continue;
    }
    const typeRows = sdkLag.filter((l) => l.resourceType === d.resourceType);
    const rows = typeRows
      .filter((l) => l.behind)
      .sort((a, b) => Number(b.matched) - Number(a.matched));
        /** @type {import('./diagnose-schema-refresh.d.mts').PendingSdkBump | undefined} */
    let settled;
    let answered = false;
    for (const row of rows) {
      const index = interfacesFor(row.client, row.latest);
      // An unreadable index must stop the search, or a fallback client with a same-named interface
      // could wrongly settle the finding.
      if (index === undefined) break;
      const members = index.get(asked.definition);
      if (members === undefined) continue;
      answered = true;
      if (members.has(asked.member)) {
        settled = {
          ...d,
          client: row.client,
          installed: row.installed,
          latest: row.latest,
          definition: asked.definition,
          member: asked.member,
        };
      }
      break;
    }
    if (settled) {
      pendingSdkBump.push(settled);
      continue;
    }
    remaining.push(d);
    // Unknown unless a published index declared the interface, or rows exist and none is behind.
    // No rows means the lookup may have failed, not that the client is current.
    const clientIsCurrent = typeRows.length > 0 && rows.length === 0;
    if (!answered && !clientIsCurrent) unresolved.push(d);
  }
  return { divergences: remaining, pendingSdkBump, unresolved };
}

/**
 * @param {{ files: string[], committedOf: (file: string) => string | undefined | typeof UNREADABLE, currentOf: (file: string) => string, providerFiles: Map<string, string>, declared: Map<string, Set<string>>, declarationCandidates?: typeof findDeclarationCandidates, sdkEvidence?: typeof sdkModelsMember, }} input
 * @returns {{removed: RemovedEntry[], writableAdded: AddedEntry[], sdkUnwiredRemoved: RemovedDropEntry[], readOnlyAddedCount: number, unreadable: string[], identifierChanges: IdentifierChange[]}}
 */
export function collectFixtureDeltas({
  files,
  committedOf,
  currentOf,
  providerFiles,
  declared,
  declarationCandidates = findDeclarationCandidates,
  sdkEvidence = sdkModelsMember,
}) {
    /** @type {RemovedEntry[]} */
  const removed = [];
    /** @type {AddedEntry[]} */
  const writableAdded = [];
    /** @type {RemovedDropEntry[]} */
  const sdkUnwiredRemoved = [];
    /** @type {string[]} */
  const unreadable = [];
    /** @type {{resourceType: string, before: string[], after: string[]}[]} */
  const identifierChanges = [];
  let readOnlyAddedCount = 0;

  for (const file of files) {
    const committed = committedOf(file);
    if (committed === UNREADABLE) {
      unreadable.push(file);
      continue;
    }
    if (committed === undefined) continue;
    let delta;
    let resourceType;
        /** @type {{before: string[], after: string[]} | undefined} */
    let identifierChange;
        /** @type {string} */
    let current;
    try {
      current = currentOf(file);
      delta = comparePropertySets(committed, current);
      identifierChange = comparePrimaryIdentifier(committed, current);
      resourceType =
        JSON.parse(committed).resourceType ?? file.replace(/\.json$/, '').replace(/-/g, '::');
    } catch {
      unreadable.push(file);
      continue;
    }

    readOnlyAddedCount += delta.added.length - delta.writableAdded.length;

    const providerRelPath = providerFiles.get(resourceType);
    const declaredHere = declared.get(resourceType) ?? new Set();
    const actionable = delta.removed.filter((/** @type {string} */ p) => declaredHere.has(p));
    if (actionable.length > 0) {
            /** @type {Record<string, string[]>} */
      const candidates = {};
            /** @type {Record<string, SdkEvidence | undefined>} */
      const sdk = {};
            /** @type {Record<string, string[]>} */
      const renameCandidates = {};
      for (const property of actionable) {
        candidates[property] = declarationCandidates(property, providerRelPath, resourceType);
        sdk[property] = sdkEvidence(property, providerRelPath);
        renameCandidates[property] = pairRenames(property, delta.writableAdded);
      }
      removed.push({
        resourceType,
        properties: actionable,
        candidates,
        sdk,
        renameCandidates,
        providerPath: providerRelPath,
      });
    }
    if (delta.writableAdded.length > 0) {
      writableAdded.push({
        resourceType,
        properties: delta.writableAdded,
        createOnly: delta.createOnlyAdded,
      });
    }

    const sdkUnwiredGone = delta.writableRemoved.filter(
      (/** @type {string} */ p) => !declaredHere.has(p)
    );
    if (sdkUnwiredGone.length > 0) {
      let retainsOtherDrops = false;
      try {
        const after = JSON.parse(current);
        const afterReadOnly = new Set(
          Array.isArray(after.readOnlyProperties) ? after.readOnlyProperties : []
        );
        retainsOtherDrops = (Array.isArray(after.properties) ? after.properties : []).some(
          (/** @type {string} */ p) => !afterReadOnly.has(p) && !declaredHere.has(p)
        );
      } catch {
        unreadable.push(file);
        continue;
      }
      sdkUnwiredRemoved.push({
        resourceType,
        properties: sdkUnwiredGone,
        retainsOtherDrops,
      });
    }

    // Keep after every `continue`: a file in both `unreadable` and `identifierChanges` is counted
    // twice.
    if (identifierChange !== undefined) {
      identifierChanges.push({ resourceType, ...identifierChange });
    }
  }

  return {
    removed,
    writableAdded,
    sdkUnwiredRemoved,
    readOnlyAddedCount,
    unreadable,
    identifierChanges,
  };
}

/**
 * @param {string} [repoRoot]
 * @returns {Map<string, Set<string>>}
 */
export function loadDeclaredPropertiesSource(repoRoot = REPO_ROOT) {
  const generatedPath = join(repoRoot, 'src/provisioning/property-coverage.generated.ts');
  if (!existsSync(generatedPath)) {
    throw new Error(
      `${generatedPath} is missing — refusing to report from a coverage table that was ` +
        'never read.'
    );
  }
  return readFileSync(generatedPath, 'utf8');
}

export function loadDeclaredProperties(repoRoot = REPO_ROOT) {
  const generatedPath = join(repoRoot, 'src/provisioning/property-coverage.generated.ts');
  if (!existsSync(generatedPath)) {
    throw new Error(
      `${generatedPath} is missing — refusing to report which removals need a decision ` +
        'from a coverage table that was never read.'
    );
  }
  return parseDeclaredProperties(readFileSync(generatedPath, 'utf8'));
}

export const KNOWN_FLAGS = [
  '--nested-key-log',
  '--nested-key-rc',
  '--failed-checks',
  '--sdk-wire-log',
  '--skipped-log',
  '--umbrella-checklist',
  '--backfill-issues',
  '--decision-count-out',
  '--changelog-out',
  '--write-auto-tolerated',
  '--auto-tolerated',
  '--fixtures-dir',
];

/** @param {string} arg */
export function knownFlagFor(arg) {
  return KNOWN_FLAGS.find((f) => arg === f || arg.startsWith(`${f}=`));
}

/**
 * @param {number} fixtureCount
 * @param {number} declaredCount
 */
export function assertFixtureFloor(fixtureCount, declaredCount) {
  if (fixtureCount === 0) {
    throw new Error(
      'no schema fixtures found — refusing to report "nothing needs a decision" from a ' +
        'directory this run never read.'
    );
  }
  if (fixtureCount * 2 < declaredCount) {
    throw new Error(
      `only ${fixtureCount} schema fixtures against ${declaredCount} declared types — ` +
        'refusing to report from a listing this far short of the coverage table.'
    );
  }
}

export const UMBRELLA_EMPTY_SENTINEL =
  '_No remaining SDK-unwired properties — every declared type is fully covered._';

/**
 * @param {string} generatedSource
 * @returns {string[]}
 */
export function renderUmbrellaChecklist(generatedSource) {
  return parseSdkUnwiredByType(generatedSource).flatMap(({ type, properties }) =>
    properties.map((property) => `- [ ] ${renderName(type)}: ${renderName(property)}`)
  );
}


/**
 * @typedef {object} SdkUnwiredGroup
 * @property {string} type
 * @property {string[]} properties
 */

/**
 * Must match the rationale in `scripts/gen-property-coverage.ts`; not imported because this module
 * must load without dependencies.
 */
export const NOT_IMPLEMENTED_RATIONALE = 'not yet implemented by cdkd';

/**
 * Only NOT_IMPLEMENTED_RATIONALE rows count: other `sdkUnwired` rows are deliberate and their
 * issues could never close.
 * @param {string} generatedSource
 * @returns {SdkUnwiredGroup[]}
 */
export function parseSdkUnwiredByType(generatedSource) {
  const boundaries = [...generatedSource.matchAll(/\[\s*'([A-Z][\w:]+)'\s*,\s*\{/g)];
  if (boundaries.length === 0) {
    throw new Error(
      'property-coverage.generated.ts parsed to zero types — refusing to render an empty ' +
        'checklist over a module the parser could not read.'
    );
  }
    /** @type {SdkUnwiredGroup[]} */
  const groups = [];
  for (let i = 0; i < boundaries.length; i++) {
    const slice = generatedSource.slice(
      boundaries[i].index,
      i + 1 < boundaries.length ? boundaries[i + 1].index : undefined
    );
    const type = boundaries[i][1];
    const drop = /sdkUnwired:\s*new Map<[^>]*>\(\s*\[([\s\S]*?)\]\s*\)/.exec(slice);
    if (!drop) continue;
    const properties = [...drop[1].matchAll(/\[\s*'([^']+)'\s*,\s*'([^']*)'/g)]
      .filter((m) => m[2] === NOT_IMPLEMENTED_RATIONALE)
      .map((m) => m[1]);
    if (properties.length === 0) continue;
    groups.push({ type, properties });
  }
  return groups;
}

export const PR_NUMBER_PLACEHOLDER = '__PR_NUMBER__';

/**
 * In the headline so two cycles on one refresh PR do not collide in
 * `changelog-entry-uniqueness.test.ts`.
 */
export const CYCLE_PLACEHOLDER = '__CYCLE__';

/** Must match the cap in `tests/unit/scripts/changelog-entry-size.test.ts`. */
export const CHANGELOG_ENTRY_LIMIT = 2000;

/**
 * Throws rather than returning an empty set: a missed exemption puts a false one-way-pin claim in
 * the changelog.
 * @param {string} registrySource
 * @returns {Set<string>}
 */
export function parseStickyCcMigrationExempt(registrySource) {
  const table = /STICKY_CC_MIGRATION_EXEMPT[^=]*=\s*new Map(?:<[^>]*>)?\(\s*\[([\s\S]*?)\n\]\s*\)/.exec(
    registrySource
  );
  if (!table) {
    throw new Error(
      'could not read STICKY_CC_MIGRATION_EXEMPT out of provider-registry/sticky-exempt.ts — refusing to render a ' +
        'changelog fragment, because an unread table reads as "no type is exempt" and that is the ' +
        'polarity that ships a FALSE one-way-pin claim.'
    );
  }
  const types = [...table[1].matchAll(/\n\s*\[\s*\n\s*'(AWS::[\w:]+)'\s*,/g)].map((m) => m[1]);
  if (types.length === 0) {
    throw new Error(
      'STICKY_CC_MIGRATION_EXEMPT parsed to zero types — the table has entries in every shipped ' +
        'revision, so zero means the shape changed, not that the exemption was emptied.'
    );
  }
  const openers = [...table[1].matchAll(/\n\s{2}\[/g)].length;
  if (openers !== types.length) {
    throw new Error(
      `STICKY_CC_MIGRATION_EXEMPT has ${openers} entries but ${types.length} parsed as types — ` +
        'refusing a PARTIAL read, because a skipped entry reads as "not exempt" and ships a FALSE ' +
        'one-way-pin claim for that type.'
    );
  }
  return new Set(types);
}

/**
 * @param {ReadonlyMap<string, string>} providerFiles
 * @param {string} [repoRoot]
 * @returns {{optedOut: Set<string>, unreadable: Set<string>}}
 */
export function parseCcFallbackOptOuts(providerFiles, repoRoot = REPO_ROOT) {
    /** @type {Set<string>} */
  const optedOut = new Set();
    /** @type {Set<string>} */
  const unreadable = new Set();
  for (const [resourceType, relPath] of providerFiles) {
    let source;
    try {
      source = readFileSync(join(repoRoot, relPath), 'utf8');
    } catch {
      unreadable.add(resourceType);
      continue;
    }
    // The type annotation must not span lines, or a doc comment above an unrelated `= true`
    // matches.
    if (/\bdisableCcApiFallback\s*(?::[^=\n]*)?=\s*true\b/.test(source)) optedOut.add(resourceType);
  }
  return { optedOut, unreadable };
}

/**
 * @param {string} generatedSource
 * @returns {Set<string>}
 */
export function parseNonProvisionableTypes(generatedSource) {
  const table = /NON_PROVISIONABLE_TYPES[^=]*=\s*new Set(?:<[^>]*>)?\(\s*\[([\s\S]*?)\n\]\s*\)/.exec(
    generatedSource
  );
  if (!table) {
    throw new Error(
      'could not read NON_PROVISIONABLE_TYPES out of unsupported-types.generated.ts — refusing to ' +
        'render a changelog fragment, because an unread table reads as "every type routes through ' +
        'Cloud Control" and that is the polarity that ships a FALSE auto-route claim.'
    );
  }
  const types = [...table[1].matchAll(/'([\w:]+::[\w:]+)'/g)].map((m) => m[1]);
  if (types.length === 0) {
    throw new Error(
      'NON_PROVISIONABLE_TYPES parsed to zero types — the generated set has entries in every ' +
        'shipped revision, so zero means the shape changed, not that AWS made everything routable.'
    );
  }
  return new Set(types);
}

/**
 * @param {string} unsupportedTypesSource
 * @returns {Set<string>}
 */
export function parseSdkNonProvisionableTypes(unsupportedTypesSource) {
  const table =
    /SDK_PROVIDER_NON_PROVISIONABLE_TYPES[^=]*=\s*new Set(?:<[^>]*>)?\(\s*\[([\s\S]*?)\n\]\s*\)/.exec(
      unsupportedTypesSource
    );
  if (!table) {
    throw new Error(
      'could not read SDK_PROVIDER_NON_PROVISIONABLE_TYPES out of unsupported-types.ts — refusing ' +
        'to render a changelog fragment, because an unread table reads as "these types route ' +
        'through Cloud Control" and that is the polarity that ships a FALSE auto-route claim.'
    );
  }
  const types = [...table[1].replace(/\/\/.*$/gm, '').matchAll(/'(AWS::\w+::\w+)'/g)].map((m) => m[1]);
  if (types.length === 0) {
    throw new Error('SDK_PROVIDER_NON_PROVISIONABLE_TYPES parsed to zero types — the shape changed.');
  }
  return new Set(types);
}

/**
 * @param {string} [repoRoot]
 * @returns {Set<string>}
 */
export function loadNoCloudControlHandlerTypes(repoRoot = REPO_ROOT) {
  return new Set([
    ...parseNonProvisionableTypes(
      readFileSync(join(repoRoot, 'src/provisioning/unsupported-types.generated.ts'), 'utf-8')
    ),
    ...parseSdkNonProvisionableTypes(
      readFileSync(join(repoRoot, 'src/provisioning/unsupported-types.ts'), 'utf-8')
    ),
  ]);
}

/**
 * @param {{writableAdded: readonly AddedEntry[], exemptTypes: ReadonlySet<string>, unroutableTypes?: ReadonlySet<string>, unknownRoutingTypes?: ReadonlySet<string>, declared?: ReadonlyMap<string, ReadonlySet<string>>, sdkUnwiredRemoved?: readonly RemovedDropEntry[]}} input
 * @returns {string | null}
 */
export function renderChangelogFragment({
  writableAdded,
  exemptTypes,
  unroutableTypes = new Set(),
  unknownRoutingTypes = new Set(),
  declared = new Map(),
  sdkUnwiredRemoved = [],
}) {
  const considered = writableAdded
    .map((e) => {
      const handled = declared.get(e.resourceType) ?? new Set();
      return {
        ...e,
        properties: e.properties.filter((p) => !handled.has(p)),
        createOnly: (e.createOnly ?? []).filter((p) => !handled.has(p)),
      };
    })
    .filter((e) => e.properties.length > 0);
  const removedDrops = sdkUnwiredRemoved.filter((e) => e.properties.length > 0);
  if (considered.length === 0 && removedDrops.length === 0) return null;

  const unknown = considered.filter((e) => unknownRoutingTypes.has(e.resourceType));
  const named = considered.filter((e) => !unknownRoutingTypes.has(e.resourceType));
  const routed = named.filter((e) => !unroutableTypes.has(e.resourceType));
  const unroutable = named.filter((e) => unroutableTypes.has(e.resourceType));

  const count = considered.reduce((n, e) => n + e.properties.length, 0);
  const pairs = considered.map(
    (e) => `${renderName(e.resourceType)}: ${e.properties.map(renderName).join(', ')}`
  );
  const pinned = routed.filter((e) => !exemptTypes.has(e.resourceType));
  const createOnly = considered.flatMap((e) =>
    (e.createOnly ?? []).map((p) => `${renderName(e.resourceType)}.${renderName(p)}`)
  );

  const removedCount = removedDrops.reduce((n, e) => n + e.properties.length, 0);
  const removedPairs = removedDrops.map(
    (e) => `${renderName(e.resourceType)}: ${e.properties.map(renderName).join(', ')}`
  );
  const removedRoutable = removedDrops.filter(
    (e) => !unroutableTypes.has(e.resourceType) && !unknownRoutingTypes.has(e.resourceType)
  );
  const removedUnroutable = removedDrops.filter(
    (e) => unroutableTypes.has(e.resourceType) && !unknownRoutingTypes.has(e.resourceType)
  );
  const stillRouted = removedRoutable.filter((e) => e.retainsOtherDrops);
  const backToSdkSticky = removedRoutable.filter(
    (e) => !e.retainsOtherDrops && !exemptTypes.has(e.resourceType)
  );
  const backToSdkExempt = removedRoutable.filter(
    (e) => !e.retainsOtherDrops && exemptTypes.has(e.resourceType)
  );

  const added = `${count} writable propert${count === 1 ? 'y' : 'ies'}`;
  const withdrawn = `${removedCount} writable propert${removedCount === 1 ? 'y' : 'ies'}`;
  const provenance =
    `(PR [#${PR_NUMBER_PLACEHOLDER}]` +
    `(https://github.com/go-to-k/cdkd/pull/${PR_NUMBER_PLACEHOLDER}))`;
  const changed =
    `Changed: \`tests/fixtures/cfn-schemas/\`, ` +
    `\`src/provisioning/property-coverage.generated.ts\` (regenerated).`;

  let headline;
  if (count > 0 && removedCount > 0) {
    headline =
      `- **The ${CYCLE_PLACEHOLDER} schema refresh adds ${added} and withdraws ${withdrawn}, ` +
      `so cdkd starts classifying the first set, and a template still carrying one of the second ` +
      `treats it as unrecognized ${provenance}** -- ` +
      `added: ${pairs.join('; ')}; withdrawn: ${removedPairs.join('; ')}. ${changed}`;
  } else if (count > 0) {
    headline =
      `- **AWS published ${added} the ${CYCLE_PLACEHOLDER} schema refresh now carries, so cdkd ` +
      `classifies ${count === 1 ? 'it' : 'each'} instead of treating ` +
      `${count === 1 ? 'it' : 'them'} as unrecognized ${provenance}** -- ` +
      `${pairs.join('; ')}. ${changed}`;
  } else {
    headline =
      `- **AWS withdrew ${withdrawn} in the ${CYCLE_PLACEHOLDER} schema refresh, so cdkd stops ` +
      `classifying ${removedCount === 1 ? 'it' : 'them'} and a template still carrying ` +
      `${removedCount === 1 ? 'it' : 'one'} treats it as unrecognized ${provenance}** -- ` +
      `${removedPairs.join('; ')}. ${changed}`;
  }

  const sentences = [headline];
    /** @type {number[]} */
  const priority = [0];
    /**
   * @param {string} text
   * @param {number} giveUpFirst
   */
  const push = (text, giveUpFirst) => {
    sentences.push(text);
    priority.push(giveUpFirst);
  };
  const KEEP_LONGEST = 1;
  const CONSEQUENCE = 3;
  const EXPLANATION = 6;
  const ABSENCE = 9;
    /** @type {number[]} */
  const droppable = [];

  const routedCount = routed.reduce((n, e) => n + e.properties.length, 0);
  const routedNames = routed.map((e) => renderName(e.resourceType));
  if (routed.length > 0) {
    push(
      `On ${routedNames.join(' / ')}, no SDK provider writes ${routedCount === 1 ? 'it' : 'them'} ` +
        `yet (\`not yet implemented by cdkd\`), so pre-flight classifies each as SDK-unwired and the ` +
        `issue [#614](https://github.com/go-to-k/cdkd/issues/614) auto-route sends a resource whose ` +
        `template carries one through Cloud Control, which forwards the full property map. Since issue ` +
        `#3713 a key absent from the snapshot already routed so, unless the state record held it with ` +
        `the declared value; such a resource moves on its next deploy.`,
      EXPLANATION
    );
  }

  const unroutableNames = unroutable.map((e) => renderName(e.resourceType));
  if (unroutable.length > 0) {
    push(
      `${unroutableNames.join(' / ')} cannot take that route — ` +
        `${unroutable.length === 1 ? 'its provider declines' : 'their providers decline'} the Cloud ` +
        `Control fallback, or AWS reports the type NON_PROVISIONABLE — so a template carrying one is ` +
        `REFUSED at pre-flight with the unroutable-property message instead of deploying.`,
      CONSEQUENCE
    );
  }

  const unknownNames = unknown.map((e) => renderName(e.resourceType));
  if (unknown.length > 0) {
    push(
      `cdkd could not read the routing declaration for ${unknownNames.join(' / ')}, so this entry ` +
        `does not state how a template carrying one deploys; check each type's provider before ` +
        `relying on it either auto-routing to Cloud Control or being refused at pre-flight.`,
      CONSEQUENCE
    );
  }

  const pinnedNames = pinned.map((e) => renderName(e.resourceType));
  if (pinned.length > 0) {
    push(
      `${pinnedNames.join(' / ')} ${pinned.length === 1 ? 'is' : 'are'} ` +
        `not in \`STICKY_CC_MIGRATION_EXEMPT\`, so an existing SDK-provisioned resource of ` +
        `${pinned.length === 1 ? 'that type' : 'those types'} whose template gains one moves to Cloud ` +
        `Control and pins \`provisionedBy: 'cc-api'\` ONE-WAY.`,
      CONSEQUENCE
    );
  }

  if (removedDrops.length > 0) {
    push(
      `The withdrawn ${removedCount === 1 ? 'key loses' : 'keys lose'} the \`sdkUnwired\` row that ` +
        `made the issue [#614](https://github.com/go-to-k/cdkd/issues/614) auto-route apply to ` +
        `${removedCount === 1 ? 'it' : 'them'}, so a template still carrying ` +
        `${removedCount === 1 ? 'it' : 'one'} is an UNRECOGNIZED property from this merge on: ` +
        `Cloud Control rejects it unless it is unchanged.`,
      EXPLANATION
    );
  }
  const unroutableKeeping = removedUnroutable.filter((e) => e.retainsOtherDrops);
  const unroutableCleared = removedUnroutable.filter((e) => !e.retainsOtherDrops);
  const unroutableClearedNames = unroutableCleared.map((e) => renderName(e.resourceType));
  if (unroutableCleared.length > 0) {
    push(
      `${unroutableClearedNames.join(' / ')} could not take that route — ` +
        `${unroutableCleared.length === 1 ? 'its provider declines' : 'their providers decline'} the ` +
        `Cloud Control fallback, or AWS reports the type NON_PROVISIONABLE — and now ` +
        `${unroutableCleared.length === 1 ? 'has' : 'have'} no ` +
        `actionable drop left, so the pre-flight REFUSAL goes with the withdrawn key: a template that ` +
        `was rejected outright now deploys on the SDK path, warning about the unrecognized property.`,
      KEEP_LONGEST
    );
  }
  const stillRoutedNames = stillRouted.map((e) => renderName(e.resourceType));
  if (stillRouted.length > 0) {
    push(
      `${stillRoutedNames.join(' / ')} still ${stillRouted.length === 1 ? 'carries' : 'carry'} ` +
        `another actionable drop, so a resource whose template sets one keeps taking the Cloud ` +
        `Control route and only the withdrawn ` +
        `${removedCount === 1 ? 'key stops' : 'keys stop'} reaching AWS.`,
      CONSEQUENCE
    );
  }
  const backToSdkNames = backToSdkSticky.map((e) => renderName(e.resourceType));
  if (backToSdkSticky.length > 0) {
    push(
      `${backToSdkNames.join(' / ')} ${backToSdkSticky.length === 1 ? 'has' : 'have'} no actionable ` +
        `drop left, so a NEW resource of ` +
        `${backToSdkSticky.length === 1 ? 'that type' : 'those types'} takes the SDK path; one whose ` +
        `state already records \`provisionedBy: 'cc-api'\` stays on Cloud Control.`,
      CONSEQUENCE
    );
  }
  const backToSdkExemptNames = backToSdkExempt.map((e) => renderName(e.resourceType));
  if (backToSdkExempt.length > 0) {
    push(
      `${backToSdkExemptNames.join(' / ')} ${backToSdkExempt.length === 1 ? 'has' : 'have'} no ` +
        `actionable drop left and ${backToSdkExempt.length === 1 ? 'is' : 'are'} in ` +
        `\`STICKY_CC_MIGRATION_EXEMPT\`, so even a resource recorded ` +
        `\`provisionedBy: 'cc-api'\` returns to its SDK provider on the next mutating deploy.`,
      CONSEQUENCE
    );
  }
  const removedUnroutableNames = unroutableKeeping.map((e) => renderName(e.resourceType));
  if (unroutableKeeping.length > 0) {
    push(
      `${removedUnroutableNames.join(' / ')} never took that route — ` +
        `${unroutableKeeping.length === 1 ? 'its provider declines' : 'their providers decline'} the ` +
        `Cloud Control fallback, or AWS reports the type NON_PROVISIONABLE — so the SDK-unwired ` +
        `properties it still carries are REFUSED at pre-flight there rather than routed.`,
      CONSEQUENCE
    );
  }
  const removedUnknownNames = removedDrops
    .filter((e) => unknownRoutingTypes.has(e.resourceType))
    .map((e) => renderName(e.resourceType));
  if (removedUnknownNames.length > 0) {
    push(
      `cdkd could not read the routing declaration for ${removedUnknownNames.join(' / ')}, so this ` +
        `entry does not state what a remaining drop does there.`,
      CONSEQUENCE
    );
  }

  const createOnlySentence = (list) =>
    list === null
      ? `The snapshot marks none of them create-only, so \`createOnlyDrops\` and the record narrowing ` +
        `are unchanged; the capture is top-level-only, so it says nothing about a nested create-only path.`
      : `The snapshot marks ${list} create-only, so ${createOnly.length === 1 ? 'it joins' : 'they join'} ` +
        `\`createOnlyDrops\` and the record narrowing keeps ${createOnly.length === 1 ? 'it' : 'them'} in the ` +
        `record; the capture is top-level-only, so it says nothing about a nested create-only path.`;
  if (considered.length > 0) {
    push(createOnlySentence(createOnly.length === 0 ? null : createOnly.join(', ')), ABSENCE);
  }

  const assemble = () => `${sentences.filter((line) => line !== '').join(' ')}\n`;
  if (assemble().trimEnd().length <= CHANGELOG_ENTRY_LIMIT) return assemble();

  const collapseList = (index, from, to) => {
    if (index < 0 || index >= sentences.length) return;
    sentences[index] = sentences[index].replace(from, to);
  };
  const summarise = (/** @type {number} */ n, /** @type {number} */ types) =>
    `${n} across ${types} resource type${types === 1 ? '' : 's'}, listed in this PR's fixture diff`;
  if (count > 0) {
    collapseList(0, pairs.join('; '), summarise(count, considered.length));
  }
  if (removedCount > 0) {
    collapseList(0, removedPairs.join('; '), summarise(removedCount, removedDrops.length));
  }
  for (const [names, replacement] of /** @type {Array<[string[], string]>} */ ([
    [routedNames, `${routed.length} of those types`],
    [unroutableNames, `${unroutable.length} of those types`],
    [unknownNames, `${unknown.length} of those types`],
    [pinnedNames, `${pinned.length} of those types`],
    [stillRoutedNames, `${stillRouted.length} of the withdrawing types`],
    [backToSdkNames, `${backToSdkSticky.length} of the withdrawing types`],
    [backToSdkExemptNames, `${backToSdkExempt.length} of the withdrawing types`],
    [removedUnroutableNames, `${unroutableKeeping.length} of the withdrawing types`],
    [unroutableClearedNames, `${unroutableCleared.length} of the withdrawing types`],
    [removedUnknownNames, `${removedUnknownNames.length} of the withdrawing types`],
  ])) {
    if (names.length === 0) continue;
    const joined = names.join(' / ');
    const at = sentences.findIndex((s) => s.includes(joined));
    collapseList(at, joined, replacement);
  }
  if (createOnly.length > 0) {
    const at = sentences.findIndex((s) => s.includes(createOnly.join(', ')));
    collapseList(
      at,
      createOnly.join(', '),
      `${createOnly.length} of the added propert${createOnly.length === 1 ? 'y' : 'ies'}`
    );
  }
  if (assemble().trimEnd().length <= CHANGELOG_ENTRY_LIMIT) return assemble();

  const order = sentences
    .map((_, index) => index)
    .filter((index) => index > 0)
    .sort((a, b) => priority[b] - priority[a] || b - a);
  let omitted = 0;
  for (const index of order) {
    if (sentences[index] === '') continue;
    sentences[index] = '';
    omitted += 1;
    const note =
      `${omitted} further note${omitted === 1 ? '' : 's'} omitted to fit the entry cap; ` +
      `the pull request's diagnosis lists every type.`;
    const withNote = `${[...sentences.filter((line) => line !== ''), note].join(' ')}\n`;
    if (withNote.trimEnd().length <= CHANGELOG_ENTRY_LIMIT) {
      sentences.push(note);
      return assemble();
    }
  }
  return assemble();
}

/**
 * @param {string} generatedSource
 * @returns {string}
 */
export function renderUmbrellaDocument(generatedSource) {
  const rows = renderUmbrellaChecklist(generatedSource);
  return rows.length > 0 ? rows.join('\n') : UMBRELLA_EMPTY_SENTINEL;
}

/** Drift from the reader in `scripts/sync-backfill-issues.ts` silently creates duplicate issues. */
export const SUBISSUE_TYPE_MARKER_PREFIX = '<!-- backfill-type: ';

export const SUBISSUE_TYPE_MARKER_SUFFIX = ' -->';

/** @param {string} type */
export function subIssueTypeMarker(type) {
  return `${SUBISSUE_TYPE_MARKER_PREFIX}${type}${SUBISSUE_TYPE_MARKER_SUFFIX}`;
}

/**
 * @param {number} count
 * @returns {'small (S)' | 'medium (M)' | 'large (L)'}
 */
export function subIssueEffort(count) {
  if (count <= 3) return 'small (S)';
  if (count <= 12) return 'medium (M)';
  return 'large (L)';
}

/**
 * Keep the `Dup-check:` line: `issue-conventions.yml` flags any new issue without it, bot-created
 * ones included.
 * @param {SdkUnwiredGroup} group
 * @returns {string}
 */
export function renderSubIssueBody({ type, properties }) {
  const count = properties.length;
  return [
    subIssueTypeMarker(type),
    '',
    '> **Generated — every line of this body is rewritten by**',
    '> **`.github/workflows/backfill-issues-sync.yml`** from `main`\'s copy of',
    '> `src/provisioning/property-coverage.generated.ts`. Hand edits are',
    '> overwritten on the next sync; comments are never touched, so discussion',
    '> belongs there. This issue is CLOSED automatically when the list below',
    '> empties; if the type regains a property, a new issue links back here.',
    '',
    `${count} writable ${count === 1 ? 'property' : 'properties'} of ${renderName(type)} ` +
      `${count === 1 ? 'is' : 'are'} in the coverage map's \`sdkUnwired\` set: the SDK provider ` +
      `does not wire ${count === 1 ? 'it' : 'them'}.`,
    '',
    '**A template using one does not lose it.** `ProviderRegistry.getProviderFor` sees the',
    'unwired property and auto-routes the whole resource through Cloud Control, which',
    'forwards the full property map to AWS (issue',
    '[#614](https://github.com/go-to-k/cdkd/issues/614)). The value reaches AWS and works.',
    'What the resource loses is the SDK fast path — and the route is STICKY, recorded as',
    '`provisionedBy: "cc-api"` on its state record.',
    '',
    'So backfilling is a PERFORMANCE and coverage job, not a data-loss fix.',
    '',
    '**Wiring alone only helps resources deployed AFTER it.** The cc-api route is',
    'recorded on the state record and is sticky, so an EXISTING resource stays on Cloud',
    'Control however complete its provider becomes. Returning those needs the type',
    'admitted to `STICKY_CC_MIGRATION_EXEMPT` in `src/provisioning/provider-registry/sticky-exempt.ts`',
    'as `mode: "sdk-coverage"` — and that entry demands evidence, not assertion: a',
    '`physicalIdForm` measured to be the SAME under both layers (false in general, for',
    'composite ids and ARN-vs-name divergences) and an `integFixture` naming a real',
    'directory with a row in the integ ledger. `sticky-exempt-registry.test.ts` fails the',
    'unit suite for an entry whose parity arm was never run against real AWS. Budget that',
    'separately from the wiring below; a pull request may reasonably do only the wiring',
    'and say so.',
    '',
    'Two edges. A provider declaring `disableCcApiFallback` (or a non-provisionable type)',
    'has no Cloud Control to fall back to, so cdkd refuses the deploy with an explicit',
    'error instead.',
    '',
    'And `--prefer-sdk-route` (formerly `--allow-unsupported-properties`) runs the OTHER way:',
    'it keeps the resource on the SDK path and accepts that the value is not written —',
    'the point being that the Cloud Control route is sticky. It is',
    'not the flag that reaches Cloud Control — `--recreate-via-cc-api` is. (Nor is',
    '`--allow-unsupported-types`: its route is only reachable when NO SDK provider is',
    'registered, and every type in this campaign has one.) Routing is per RESOURCE',
    'while the allow list is per `<Type>:<Prop>`, so the flag only keeps a resource on the',
    'SDK path when EVERY SDK-unwired property on it is allow-listed: one un-allowed sibling sends the',
    'whole resource to Cloud Control, and then the allow-listed properties reach AWS too.',
    '',
    '## Remaining',
    '',
    ...properties.map((property) => `- [ ] ${renderName(property)}`),
    '',
    '## Procedure',
    '',
    'Claim this type with a comment on this issue before starting. Comments are never',
    'rewritten by the sync, so claims, measurements and decisions live there.',
    '',
    'To decide a property will not be wired, declare it in the provider\'s',
    '`unhandledByDesign` with a rationale. It then leaves this list.',
    '',
    'Each backfill pull request:',
    '',
    '1. Picks this type (or a small related set) and one or more of the properties above.',
    '2. Wires each property into the provider\'s `create()` / `update()` SDK call.',
    '3. Optionally adds `readCurrentState` support so drift detection sees the field.',
    '4. Adds the property to the provider\'s `handledProperties`, and removes it from',
    '   `tests/fixtures/cfn-schemas/_todo-backfill.json` if it is listed there.',
    '5. Regenerates `src/provisioning/property-coverage.generated.ts` with',
    '   `vp run gen:property-coverage && vp run format`.',
    '6. Adds or extends an integ fixture that exercises the property. The integ MUST',
    '   ASSERT the value reached AWS (read it back via the relevant Describe/Get), not',
    '   merely deploy and destroy, and assert `provisionedBy=sdk` as a routing guard.',
    '   A clean destroy proves nothing about a property on an already-registered',
    '   provider: a wrong wire shape or a flipped CC-API route still passes it.',
    '',
    '**Write `Closes` only if the pull request takes this type to zero.** Otherwise',
    'write `Refs` and let the sync close this issue when the coverage map says so.',
    'A premature `Closes` splits the work: the next sync files a new issue for',
    'what is left, and claims on this one do not move with it.',
    '',
    '## Classification',
    '',
    `Dup-check: the sync reconciles by the \`backfill-type\` marker above, so this issue exists only because no OPEN issue carried the marker for ${renderName(type)}.`,
    '',
    'Session-fit: next (not this session) — a standing campaign, taken up when a',
    'lane chooses this type; nothing here is time-critical.',
    `Severity: low — by default nothing is lost: the resource auto-routes through Cloud Control and the value is applied. The cost is the SDK fast path, plus the sticky cc-api route that follows it. The value IS dropped for anyone who opted in with \`--allow-unsupported-properties\`, which is the case this backfill removes the need for.`,
    `Effort: ${subIssueEffort(count)} — ${count} ${count === 1 ? 'property' : 'properties'} to wire, each needing its SDK input shape, its drift read-back and an integration assertion that the value reached AWS. Returning ALREADY-DEPLOYED resources to the SDK path is separate and costs a measured physicalId-parity arm plus its own integ fixture; a pull request may do the wiring alone.`,
    'Estimate: ~1-2 h per property — the wire-side change is small; what eats the',
    'time is the integration fixture arm that reads the value back from AWS.',
    '',
  ].join('\n');
}

/**
 * @param {string} generatedSource
 * @returns {string}
 */
export function renderSubIssuePlan(generatedSource) {
  const groups = parseSdkUnwiredByType(generatedSource);
  return JSON.stringify(
    {
      types: groups.map(({ type, properties }) => ({
        type,
        count: properties.length,
        title: `Backfill SDK-unwired properties: ${type}`,
        body: renderSubIssueBody({ type, properties }),
      })),
    },
    null,
    2
  );
}

export const VALUELESS_FLAGS = new Set(['--umbrella-checklist', '--backfill-issues']);

export const RENDER_ONLY_FLAGS = new Set(['--umbrella-checklist', '--backfill-issues']);

/**
 * @param {string[]} args
 * @returns {{ unknown: string[], repeated: string[], valued: string[] }}
 */
export function classifyArgs(args) {
    /** @type {string[]} */
  const unknown = [];
    /** @type {string[]} */
  const repeated = [];
    const valued = [];
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const flag = knownFlagFor(a);
    if (flag === undefined) {
      unknown.push(a);
      continue;
    }
    if (a !== flag && VALUELESS_FLAGS.has(flag)) {
      valued.push(flag);
      continue;
    }
    if (seen.has(flag)) repeated.push(flag);
    seen.add(flag);
    if (a === flag && !VALUELESS_FLAGS.has(flag)) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('-')) i += 1;
    }
  }
  return { unknown, repeated, valued };
}

function main() {
  const args = process.argv.slice(2);

  const { unknown, repeated, valued } = classifyArgs(args);

  if (repeated.length > 0) {
    throw new Error(
      `flag(s) given more than once: ${[...new Set(repeated)].join(', ')} — only one would ` +
        'have been read, and which one depends on the spelling. Refusing to report from an ' +
        'invocation this script did not understand.'
    );
  }
  if (valued.length > 0) {
    throw new Error(
      `${[...new Set(valued)].join(', ')} takes no value — the \`=\` spelling is not the same ` +
        'flag, and this script selects that mode by an exact match, so it would have run ' +
        'something else entirely. Refusing to report from an invocation this script did not ' +
        'understand.'
    );
  }
  if (unknown.length > 0) {
    throw new Error(
      `unrecognized flag(s): ${unknown.join(', ')} — known flags are ${KNOWN_FLAGS.join(', ')}. ` +
        'Refusing to report from an invocation this script did not understand.'
    );
  }

  // Must return before the fixture walk: the sync workflow has no refresh or full git history, so
  // later steps can fail.
  if (args.includes('--umbrella-checklist')) {
    process.stdout.write(renderUmbrellaDocument(loadDeclaredPropertiesSource()) + '\n');
    return;
  }
  if (args.includes('--backfill-issues')) {
    process.stdout.write(renderSubIssuePlan(loadDeclaredPropertiesSource()) + '\n');
    return;
  }
  const rawArg = (/** @type {string} */ flag) => {
    // A dash-leading value is another flag, not a value, in both the glued and space spellings.
    const glued = args.find((a) => a.startsWith(`${flag}=`));
    if (glued !== undefined) {
      const value = glued.slice(flag.length + 1);
      return /^-/.test(value) ? null : value;
    }
    const i = args.indexOf(flag);
    if (i === -1) return undefined;
    const value = args[i + 1];
    return value === undefined || /^-/.test(value) ? null : value;
  };

  const readArg = (/** @type {string} */ flag) => {
    const path = rawArg(flag);
    if (path === undefined) return '';
    if (path === null || path === '') {
      throw new Error(`${flag} was given with no value — refusing to report from an unread file.`);
    }
    if (!existsSync(path)) {
      throw new Error(
        `${flag} names ${path}, which does not exist — refusing to report from an unread file.`
      );
    }
    if (statSync(path).isDirectory()) {
      throw new Error(
        `${flag} names ${path}, which is a directory — refusing to report from an unread file.`
      );
    }
    return readFileSync(path, 'utf8');
  };

  const providerFiles = mapTypesToProviderFiles(readProviderRegistrationSource(REPO_ROOT));

  const declared = loadDeclaredProperties();

  const fixturesDir = rawArg('--fixtures-dir') || FIXTURES_DIR;
  const fixtureFiles = readdirSync(fixturesDir).filter(
    (f) => f.endsWith('.json') && !f.startsWith('_')
  );
  assertFixtureFloor(fixtureFiles.length, declared.size);
  const fixturesRel = relative(REPO_ROOT, fixturesDir);
  const committed = committedVersions(fixtureFiles.map((file) => `${fixturesRel}/${file}`));
  const {
    removed,
    writableAdded,
    sdkUnwiredRemoved,
    readOnlyAddedCount,
    unreadable,
    identifierChanges,
  } = collectFixtureDeltas({
    files: fixtureFiles,
    committedOf: (file) => {
      const key = `${fixturesRel}/${file}`;
      return committed.has(key) ? committed.get(key) : UNREADABLE;
    },
    currentOf: (file) => readFileSync(join(fixturesDir, file), 'utf8'),
    providerFiles,
    declared,
  });

  const autoOut = rawArg('--write-auto-tolerated');
  if (autoOut === null || autoOut === '') {
    throw new Error(
      '--write-auto-tolerated was given with no value — there is nowhere to record which ' +
        'properties were settled automatically, and the report renders that file.'
    );
  }
  if (autoOut !== undefined) {
    writeFileSync(
      autoOut,
      `${JSON.stringify(writeAutoTolerated(removed, providerFiles), null, 2)}\n`
    );
    return;
  }

  const readArgValue = (/** @type {string} */ flag) => {
    const raw = rawArg(flag);
    if (raw === undefined) return '';
    if (raw === null) {
      throw new Error(`${flag} was given with no value — refusing to report from an unread list.`);
    }
    return raw;
  };
  const readNumArg = (/** @type {string} */ flag) => {
    const raw = rawArg(flag);
    if (raw === undefined) return 0;
    if (raw === null || raw.trim() === '') return 1;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 1;
  };
  const nestedKey = parseNestedKeyDivergences(
    readArg('--nested-key-log'),
    readNumArg('--nested-key-rc')
  );
  const autoRecord = readArg('--auto-tolerated');
    /** @type {Array<{resourceType: string, property: string, rationale: string}>} */
  let autoTolerated = [];
    /** @type {Array<{resourceType: string, property: string, reason: string}>} */
  let autoEscalated = [];
  if (autoRecord !== '') {
    const parsed = JSON.parse(autoRecord);
    autoTolerated = Array.isArray(parsed.written) ? parsed.written : [];
    autoEscalated = Array.isArray(parsed.escalated) ? parsed.escalated : [];
  }
  // Read the same REPO_ROOT file `writeAutoTolerated` writes, not `--fixtures-dir`.
  const tolerancePath = join(REPO_ROOT, 'tests/fixtures/cfn-schemas/_todo-backfill.json');
    /** @type {Record<string, Record<string, string>>} */
  let liveTolerance = {};
  if (existsSync(tolerancePath)) {
    // Must not throw: settling nothing only over-counts, while a throw loses the whole report.
    try {
      liveTolerance = JSON.parse(readFileSync(tolerancePath, 'utf8')).bogusTolerated ?? {};
    } catch (/** @type {any} */ error) {
      process.stderr.write(
        `could not read ${tolerancePath} (${error?.message ?? error}) — no removal will be ` +
          'treated as settled, so this report OVER-counts rather than hiding a decision.' +
          (autoTolerated.length > 0
            ? ` The ${autoTolerated.length} write(s) this cycle recorded are dropped from the ` +
              'report with them, for the same reason.'
            : '') +
          '\n'
      );
    }
  } else if (autoTolerated.length > 0) {
    process.stderr.write(
      `${tolerancePath} does not exist, but the auto-tolerated record names ` +
        `${autoTolerated.length} write(s) — dropping them from the report; nothing is treated ` +
        'as settled, so this report OVER-counts rather than hiding a decision\n'
    );
  }
  autoTolerated = autoTolerated.filter(
    (w) => liveTolerance[w.resourceType]?.[w.property] !== undefined
  );
  const { remaining: removedForReport, settled: alreadyTolerated } = partitionSettledRemovals(
    removed,
    liveTolerance,
    autoTolerated
  );

  const failedChecks = readArgValue('--failed-checks')
    .split(',')
    .map((c) => c.trim())
    .filter((c) => c !== '');
  const wireMissingNested = parseWireMissingNested(readArg('--sdk-wire-log'));
  if (wireMissingNested.length > 0 && !failedChecks.includes('sdk-wire-coverage')) {
    failedChecks.push('sdk-wire-coverage');
  }
  const allDivergences = nestedKey.divergences;
  const skipped = readArg('--skipped-log')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^AWS::/.test(l));

  const sdkLag = buildSdkLag(allDivergences, (t) => sdkClientVersions(providerFiles.get(t)));

  const {
    divergences,
    pendingSdkBump,
    unresolved: unresolvedSdkLag,
  } = partitionPendingSdkBump({
    divergences: allDivergences,
    sdkLag,
  });

  // Count must come from this same invocation as the report, so the two cannot disagree.
  const countOut = rawArg('--decision-count-out');
  if (countOut === null || countOut === '') {
    throw new Error(
      '--decision-count-out was given with no value — there is no file to write the count to, ' +
        'and an unwritten count is what the marking step refuses to re-mark from.'
    );
  }
  // Write the report even if the count write fails: a failed step here means no PR opens; the
  // marking step rejects a missing count.
  process.stdout.write(
    renderDiagnosis({
      removed: removedForReport,
      autoTolerated,
      alreadyTolerated,
      autoEscalated,
      writableAdded,
      readOnlyAddedCount,
      divergences,
      pendingSdkBump,
      unresolvedSdkLag,
      nestedKeyUnparsed: nestedKey.unparsedFailure,
      failedChecks,
      wireMissingNested,
      unreadable,
      identifierChanges,
      skipped,
      sdkLag,
    }) + '\n'
  );

  if (countOut !== undefined) {
    try {
      writeFileSync(
        countOut,
        `${countDecisions({ removed: removedForReport, divergences, pendingSdkBump, nestedKeyUnparsed: nestedKey.unparsedFailure, failedChecks, unreadable, identifierChanges })}\n`
      );
    } catch (err) {
      process.stderr.write(
        `diagnose-schema-refresh: could not write the decision count to ${countOut} ` +
          `(${err instanceof Error ? err.message : String(err)}). The marking step will refuse ` +
          'to re-mark from a missing count.\n'
      );
    }
  }

  const changelogOut = rawArg('--changelog-out');
  if (changelogOut === null || changelogOut === '') {
    throw new Error(
      '--changelog-out was given with no value — there is no file to write the fragment to.'
    );
  }
  if (changelogOut !== undefined) {
    try {
      const optOuts = parseCcFallbackOptOuts(providerFiles);
      const nonProvisionable = loadNoCloudControlHandlerTypes();
      const fragment = renderChangelogFragment({
        writableAdded,
        exemptTypes: parseStickyCcMigrationExempt(
          readFileSync(join(REPO_ROOT, 'src/provisioning/provider-registry/sticky-exempt.ts'), 'utf-8')
        ),
        unroutableTypes: new Set([...nonProvisionable, ...optOuts.optedOut]),
        unknownRoutingTypes: new Set(
          [
            ...optOuts.unreadable,
            ...[...writableAdded, ...sdkUnwiredRemoved]
            .map((e) => e.resourceType)
            .filter((t) => !providerFiles.has(t)),
          ].filter((t) => !nonProvisionable.has(t))
        ),
        declared,
        sdkUnwiredRemoved,
      });
      // Write an empty file, not none: a missing file means the diagnosis died.
      writeFileSync(changelogOut, fragment ?? '');
    } catch (err) {
      process.stderr.write(
        `diagnose-schema-refresh: could not write the changelog fragment to ${changelogOut} ` +
          `(${err instanceof Error ? err.message : String(err)}). The refresh PR will carry no ` +
          'changelog entry; write one by hand before merging if it adds a writable property.\n'
      );
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Keep the evidence load out of the diagnosis catch that prints a report and exits 0: a missing
  // dependency must fail the run.
  let inputsReady = true;
  const argv = process.argv.slice(2);
  const { unknown, repeated, valued } = classifyArgs(argv);
  const badInvocation = unknown.length > 0 || repeated.length > 0 || valued.length > 0;
  if (!argv.some((a) => RENDER_ONLY_FLAGS.has(a)) && !badInvocation) {
    try {
      await loadEvidenceDeps();
    } catch (err) {
      process.stderr.write(
        `diagnose-schema-refresh: could not load the evidence helpers ` +
          `(${err instanceof Error ? err.message : String(err)}). This run read nothing; ` +
          'do not treat its output as a diagnosis.\n'
      );
      process.exitCode = 1;
      inputsReady = false;
    }
  }
  try {
    if (inputsReady) main();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Render-only modes must exit non-zero: a workflow would splice the error sentence in as
    // content.
    const consumedByAWorkflow = process.argv.slice(2).some((a) => {
      const flag = knownFlagFor(a);
      return flag !== undefined && RENDER_ONLY_FLAGS.has(flag);
    });
    if (consumedByAWorkflow) {
      // No `return` here: this is module top level, so it would be a SyntaxError.
      process.stderr.write(`diagnose-schema-refresh: ${message}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(
        `_The automated diagnosis failed to run (${message}). Read the CI log for the failing checks._\n`
      );
    }
  }
}
