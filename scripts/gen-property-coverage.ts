/**
 * Codegen: ship per-Tier-1-type property coverage into the runtime.
 *
 * Reads:
 *   - tests/fixtures/cfn-schemas/*.json — per-type CFn schema (refreshed by
 *     `node scripts/refresh-cfn-schemas.mjs`; carries `properties` +
 *     `readOnlyProperties` for each Tier 1 type).
 *   - src/provisioning/providers/*.ts — parses each SDK provider's
 *     `handledProperties = new Map<...>([...])` and (optional)
 *     `unhandledByDesign = new Map<...>([...])` declarations via the
 *     TypeScript Compiler API. Bootstrap-free (no dist/, no src/ runtime
 *     load) so the codegen can run on a fresh checkout without prior
 *     build.
 *
 * Writes: src/provisioning/property-coverage.generated.ts, plus the offline
 * fallbacks of two DescribeType lookups: create-only-snapshot.generated.ts
 * (from the fixtures above) and write-only-snapshot.generated.ts (from
 * tests/fixtures/cfn-registry-*-paths.json, go-to-k/cdkd#7253), plus
 * read-only-snapshot.generated.ts (from cfn-registry-read-only-paths.json,
 * go-to-k/cdkd#8009) and its array-element subset
 * read-only-element-paths.generated.ts (go-to-k/cdkd#8077), plus
 * primary-identifier-snapshot.generated.ts (from
 * cfn-registry-primary-identifiers.json, go-to-k/cdkd#8359).
 *
 * The pre-flight check (`ProviderRegistry.validateResourceProperties`)
 * consults the generated module to REPORT top-level properties the SDK
 * provider does not write (SDK-unwired); the resource is then auto-routed
 * through Cloud Control so the property reaches AWS. Not writing one takes
 * an explicit `--prefer-sdk-route <Type:Prop>,...`, which keeps the
 * resource on the SDK path instead.
 * Pre-flight does still REJECT the sub-case Cloud Control cannot serve — a
 * NON_PROVISIONABLE type, or a provider with `disableCcApiFallback` — since
 * there the auto-route would fail later with an opaque error.
 *
 * Tier 2 (CC API) types are NOT in the output — CC forwards the full
 * property map to AWS, so no property goes unwritten there.
 *
 * Why a generated TS module and not a runtime JSON read: package.json
 * `files` ships only `dist/`, so tests/fixtures/*.json is not in the
 * npm package. A generated .ts under src/ compiles into dist/ and is
 * importable at runtime.
 *
 * Usage:
 *   node --experimental-strip-types scripts/gen-property-coverage.ts
 *
 * CI runs this task then `git diff --quiet` on the output (see ci.yml),
 * so a stale module (provider declaration or fixture changed but module
 * not regenerated) fails the build — mirroring gen-unsupported-types.
 */
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// `typescript-v6` is an npm alias of typescript@6: TypeScript 7's package no
// longer ships the stable JS compiler API (createSourceFile / forEachChild
// live only under `typescript/unstable/*`), so syntactic parsing stays on the
// v6 library while the toolchain `tsc` is v7.
import ts from 'typescript-v6';
// NOTE: same-directory import uses `.ts` (not `.js`) — Node 24 native type
// stripping resolves imports literally when the script runs directly via
// `node scripts/gen-property-coverage.ts`; see the matching note in
// audit-provider-coverage.ts.
import { parseRegisteredTypes } from './audit-provider-coverage.ts';
import { readOnlyPathsFromSegments } from '../src/provisioning/read-only-paths.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');
const REGISTER_PROVIDERS_FILE = resolve(repoRoot, 'src/provisioning/register-providers.ts');
const STICKY_EXEMPT_FILE = resolve(repoRoot, 'src/provisioning/provider-registry/sticky-exempt.ts');
const UNSUPPORTED_TYPES_FILE = resolve(repoRoot, 'src/provisioning/unsupported-types.ts');
const OUT_FILE = resolve(
  repoRoot,
  'src/provisioning/property-coverage.generated.ts'
);
const CREATE_ONLY_SNAPSHOT_OUT_FILE = resolve(
  repoRoot,
  'src/provisioning/create-only-snapshot.generated.ts'
);
const WRITE_ONLY_SNAPSHOT_OUT_FILE = resolve(
  repoRoot,
  'src/provisioning/write-only-snapshot.generated.ts'
);
const READ_ONLY_SNAPSHOT_OUT_FILE = resolve(
  repoRoot,
  'src/provisioning/read-only-snapshot.generated.ts'
);
const PRIMARY_IDENTIFIER_SNAPSHOT_OUT_FILE = resolve(
  repoRoot,
  'src/provisioning/primary-identifier-snapshot.generated.ts'
);
const READ_ONLY_ELEMENT_PATHS_OUT_FILE = resolve(
  repoRoot,
  'src/provisioning/read-only-element-paths.generated.ts'
);

interface SchemaFixture {
  resourceType: string;
  generatedAt: string;
  properties: string[];
  readOnlyProperties: string[];
  primaryIdentifier?: string[];
  createOnlyProperties?: string[];
  createOnlyPropertyPaths?: string[][];
}

const sanitizeFixtureName = (type: string) => type.replace(/::/g, '-');

function loadFixture(resourceType: string): SchemaFixture | null {
  const path = join(FIXTURE_DIR, `${sanitizeFixtureName(resourceType)}.json`);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as SchemaFixture;
}

/**
 * Parse one provider .ts file and extract its `handledProperties` and
 * `unhandledByDesign` Map literal declarations.
 *
 * Both declarations live on the provider class as instance fields:
 *
 *   handledProperties = new Map<string, ReadonlySet<string>>([
 *     ['AWS::Lambda::Function', new Set(['FunctionName', ...])],
 *     ...
 *   ]);
 *
 *   unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
 *     ['AWS::ApiGatewayV2::Api', new Map([
 *       ['Body', 'OpenAPI/Swagger inline spec; ...'],
 *       ...
 *     ])],
 *   ]);
 */
export interface ParsedProvider {
  handled: Map<string, Set<string>>;
  byDesign: Map<string, Map<string, string>>;
  /**
   * The `handledProperties` types of every class declaring
   * `disableCcApiFallback = true` (issue #3713): the types Cloud Control cannot
   * take over from the SDK provider, so an unrecognized property on them must
   * not route there. Class-scoped, so a second class in the same file does not
   * inherit the flag.
   */
  ccFallbackDisabled: Set<string>;
}

function parseProvider(filePath: string): ParsedProvider {
  return parseProviderSource(readFileSync(filePath, 'utf8'), filePath);
}

/**
 * Source-string variant of {@link parseProvider}. Exported for unit tests so
 * they can feed synthetic provider declarations without touching disk.
 */
export function parseProviderSource(sourceText: string, filePath = 'provider.ts'): ParsedProvider {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.ESNext,
    /* setParentNodes */ true,
    ts.ScriptKind.TS
  );

  const handled = new Map<string, Set<string>>();
  const byDesign = new Map<string, Map<string, string>>();
  const ccFallbackDisabled = new Set<string>();

  function visit(node: ts.Node): void {
    if (ts.isClassDeclaration(node) && declaresCcFallbackDisabled(node)) {
      for (const member of node.members) {
        if (
          ts.isPropertyDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          member.name.text === 'handledProperties' &&
          member.initializer
        ) {
          const classHandled = new Map<string, Set<string>>();
          extractTypeToSetMap(member.initializer, classHandled);
          for (const type of classHandled.keys()) ccFallbackDisabled.add(type);
        }
      }
    }
    if (
      ts.isPropertyDeclaration(node) &&
      ts.isIdentifier(node.name)
    ) {
      const name = node.name.text;
      if (name === 'handledProperties' && node.initializer) {
        extractTypeToSetMap(node.initializer, handled);
      } else if (name === 'unhandledByDesign' && node.initializer) {
        extractTypeToRationaleMap(node.initializer, byDesign);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return { handled, byDesign, ccFallbackDisabled };
}

/** True for a class declaring `disableCcApiFallback = true` as a field. */
function declaresCcFallbackDisabled(node: ts.ClassDeclaration): boolean {
  return node.members.some(
    (member) =>
      ts.isPropertyDeclaration(member) &&
      ts.isIdentifier(member.name) &&
      member.name.text === 'disableCcApiFallback' &&
      member.initializer?.kind === ts.SyntaxKind.TrueKeyword
  );
}

/**
 * Extract `new Map<...>([['TYPE', new Set([STR, ...])], ...])` shape.
 */
function extractTypeToSetMap(
  expr: ts.Expression,
  out: Map<string, Set<string>>
): void {
  // Walk down through `new Map<...>([ ... ])` to the outer ArrayLiteral.
  const arr = unwrapMapConstructor(expr);
  if (!arr) return;
  for (const entry of arr.elements) {
    if (!ts.isArrayLiteralExpression(entry)) continue;
    if (entry.elements.length !== 2) continue;
    const typeNode = entry.elements[0];
    const setNode = entry.elements[1];
    const typeStr = stringLiteralValue(typeNode);
    if (!typeStr) continue;
    const innerElements = setConstructorElements(setNode);
    if (!innerElements) continue;
    const props = new Set<string>();
    for (const el of innerElements) {
      const s = stringLiteralValue(el);
      if (s !== null) props.add(s);
    }
    out.set(typeStr, props);
  }
}

/**
 * Extract `new Map<...>([['TYPE', new Map([['PROP', 'RATIONALE'], ...])], ...])` shape.
 */
function extractTypeToRationaleMap(
  expr: ts.Expression,
  out: Map<string, Map<string, string>>
): void {
  const arr = unwrapMapConstructor(expr);
  if (!arr) return;
  for (const entry of arr.elements) {
    if (!ts.isArrayLiteralExpression(entry)) continue;
    if (entry.elements.length !== 2) continue;
    const typeNode = entry.elements[0];
    const mapNode = entry.elements[1];
    const typeStr = stringLiteralValue(typeNode);
    if (!typeStr) continue;
    const innerArr = unwrapMapConstructor(mapNode);
    if (!innerArr) continue;
    const props = new Map<string, string>();
    for (const el of innerArr.elements) {
      if (!ts.isArrayLiteralExpression(el)) continue;
      if (el.elements.length !== 2) continue;
      const p = stringLiteralValue(el.elements[0]);
      const r = stringLiteralValue(el.elements[1]);
      if (p && r) props.set(p, r);
    }
    out.set(typeStr, props);
  }
}

function unwrapMapConstructor(
  expr: ts.Expression
): ts.ArrayLiteralExpression | null {
  if (!ts.isNewExpression(expr)) return null;
  if (!ts.isIdentifier(expr.expression)) return null;
  if (expr.expression.text !== 'Map') return null;
  const arg = expr.arguments?.[0];
  if (!arg || !ts.isArrayLiteralExpression(arg)) return null;
  return arg;
}

/**
 * Return the element expressions of a `new Set([...])` constructor call.
 *
 * An argless `new Set()` / `new Set<string>()` is a legitimate empty
 * declaration and returns `[]` — before issue #1034 it returned `null`,
 * which silently dropped a zero-property provider (e.g. the
 * WaitConditionHandle no-op provider) from the generated map. `null` is
 * reserved for expressions that are not a parseable Set constructor at
 * all (not a `new Set`, or a non-literal argument like a spread from a
 * variable) — those still skip the entry, and the registry cross-check
 * in {@link findMissingCoverageTypes} turns the skip into a hard error.
 */
function setConstructorElements(expr: ts.Expression): readonly ts.Expression[] | null {
  if (!ts.isNewExpression(expr)) return null;
  if (!ts.isIdentifier(expr.expression)) return null;
  if (expr.expression.text !== 'Set') return null;
  const arg = expr.arguments?.[0];
  if (arg === undefined) return [];
  if (!ts.isArrayLiteralExpression(arg)) return null;
  return arg.elements;
}

function stringLiteralValue(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

// `JSON.stringify`, not a hand-quoted literal, in BOTH renderers below. One of
// them interpolates a name that comes from AWS's public schema bundle — which
// this repo downloads over TLS with no checksum — straight into generated
// TypeScript that is then executed by the same workflow step, by the bot PR's
// own CI, and shipped to npm on merge. A key containing `', '` escapes the
// literal. `renderHandled` reads provider sources rather than the bundle, so it
// was never exposed; it takes the same treatment because the two are read as a
// pair and the next editor should not have to work out which is which.
export const renderHandled = (handled: string[]): string => {
  if (handled.length === 0) return 'new Set<string>()';
  return `new Set<string>([\n${handled
    .map((p) => `        ${JSON.stringify(p)},`)
    .join('\n')}\n      ])`;
};

export const renderSdkUnwired = (
  drops: Array<[string, string]>
): string => {
  if (drops.length === 0) return 'new Map<string, string>()';
  return `new Map<string, string>([\n${drops
    .map(([p, r]) => `        [${JSON.stringify(p)}, ${JSON.stringify(r)}],`)
    .join('\n')}\n      ])`;
};

/**
 * The `'cc-broken'` members of `STICKY_CC_MIGRATION_EXEMPT`, read from
 * `provider-registry/sticky-exempt.ts` as TEXT (issue #3713): a type whose Cloud Control
 * handler cannot manage it must not receive an unrecognized property, so it
 * folds into `ccRouteUnavailable`. Text rather than an import because this
 * script stays bootstrap-free; `property-coverage-cc-fallback-binding.test.ts`
 * binds the result to the runtime table in both directions, so a shape this
 * parser misses fails there. Refuses a read it cannot vouch for.
 */
export function parseCcBrokenTypes(registrySource: string): Set<string> {
  const table =
    /STICKY_CC_MIGRATION_EXEMPT[^=]*=\s*new Map(?:<[^>]*>)?\(\s*\[([\s\S]*?)\n\]\s*\)/.exec(
      registrySource
    );
  if (!table) throw new Error('could not read STICKY_CC_MIGRATION_EXEMPT out of provider-registry/sticky-exempt.ts');
  const entries = table[1]!.split(/\n {2}\[/).slice(1);
  if (entries.length === 0) throw new Error('STICKY_CC_MIGRATION_EXEMPT parsed to zero entries');
  const broken = new Set<string>();
  for (const entry of entries) {
    const key = /^\s*'(AWS::[\w:]+)'\s*,/.exec(entry);
    if (!key) throw new Error(`unparseable STICKY_CC_MIGRATION_EXEMPT entry: ${entry.slice(0, 80)}`);
    // Comments stripped first: prose inside an entry may quote a mode.
    const code = entry.replace(/\/\/.*$/gm, '');
    if (/\bmode:\s*'cc-broken'/.test(code)) broken.add(key[1]!);
  }
  return broken;
}

/**
 * `SDK_PROVIDER_NON_PROVISIONABLE_TYPES`, read from `unsupported-types.ts` as
 * TEXT for the same bootstrap-free reason as {@link parseCcBrokenTypes}
 * (issue #3871): registered types Cloud Control has no handlers for, so an
 * unrecognized property on one must not route there. Bound to the runtime set
 * by `property-coverage-cc-fallback-binding.test.ts`. An unread or empty set
 * REFUSES — it would silently reopen the Cloud Control route for every member.
 */
export function parseSdkNonProvisionableTypes(unsupportedTypesSource: string): Set<string> {
  const table =
    /SDK_PROVIDER_NON_PROVISIONABLE_TYPES[^=]*=\s*new Set(?:<[^>]*>)?\(\s*\[([\s\S]*?)\n\]\s*\)/.exec(
      unsupportedTypesSource
    );
  if (!table) {
    throw new Error('could not read SDK_PROVIDER_NON_PROVISIONABLE_TYPES out of unsupported-types.ts');
  }
  const code = table[1]!.replace(/\/\/.*$/gm, '');
  const types = [...code.matchAll(/'(AWS::[\w]+::[\w]+)'/g)].map((m) => m[1]!);
  if (types.length === 0) {
    throw new Error('SDK_PROVIDER_NON_PROVISIONABLE_TYPES parsed to zero types');
  }
  return new Set(types);
}

/**
 * Registry-vs-output cross-check (issue #1034): every type registered in
 * `register-providers.ts` that HAS a CFn schema fixture on disk MUST end up
 * in the generated coverage map. A miss means the provider's
 * `handledProperties` declaration is absent or unparseable by this script
 * (the seen-live case: an argless `new Set<string>()` before
 * {@link setConstructorElements} learned to accept it) — previously a silent
 * one-type shrink of the output, now a hard error. Types without a fixture
 * are exempt (they cannot be judged here; other test guards cover them).
 *
 * Pure and exported for unit tests; the caller resolves the three sets.
 */
export function findMissingCoverageTypes(
  registeredTypes: ReadonlySet<string>,
  hasFixture: (resourceType: string) => boolean,
  outputTypes: ReadonlySet<string>
): string[] {
  return [...registeredTypes]
    .filter((t) => hasFixture(t) && !outputTypes.has(t))
    .sort((a, b) => a.localeCompare(b));
}

// Only types with both a fixture AND a handledProperties declaration land
// in the output. (A registered Tier 1 type without a fixture cannot be
// judged here; a fixture without a handled declaration would be a
// declaration bug — surface as an empty entry so the pre-flight rejects
// every prop as SDK-unwired, matching the test layer's expectations.)
const NOT_IMPLEMENTED_RATIONALE = 'not yet implemented by cdkd';

interface PerTypeCoverage {
  handled: string[];
  sdkUnwired: Array<[prop: string, rationale: string]>;
  /**
   * The subset of `sdkUnwired` this type's schema marks CREATE-ONLY (issue
   * [#2750](https://github.com/go-to-k/cdkd/issues/2750)).
   *
   * Only the intersection is emitted, not the whole `createOnlyProperties`
   * list: the one consumer is the record narrowing, which iterates the drops.
   * The routing decision (`findSdkUnwiredProperties` /
   * `findActionableSdkUnwired`) does NOT read it — a create-only property is
   * still SDK-unwired and still auto-routes.
   */
  createOnlyDrops: string[];
  /**
   * The schema's top-level `readOnlyProperties` (issue
   * [#3713](https://github.com/go-to-k/cdkd/issues/3713)). CloudFormation
   * IGNORES a read-only key set in a template rather than rejecting it, so an
   * unrecognized key that is read-only must not route through Cloud Control.
   */
  readOnly: string[];
  /**
   * The schema's `primaryIdentifier` property names (go-to-k/cdkd#6242): an
   * attribute among them is the resource's identifier, which the physical id
   * holds, so the `Fn::GetAtt` physical-id fallback keeps serving it.
   */
  primaryIdentifier: string[];
  /**
   * Cloud Control cannot take an unrecognized property for this type (issue
   * #3713): it is in `SDK_PROVIDER_NON_PROVISIONABLE_TYPES` (#3871), its SDK
   * provider declares `disableCcApiFallback`, or the type is a `'cc-broken'`
   * sticky-CC exemption whose handler cannot manage it.
   */
  ccRouteUnavailable: boolean;
}

function main(): void {
  // Walk every provider .ts file, merging their declarations into one combined map.
  const providerFiles = readdirSync(PROVIDERS_DIR)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
    .map((f) => join(PROVIDERS_DIR, f));

  const combinedHandled = new Map<string, Set<string>>();
  const combinedByDesign = new Map<string, Map<string, string>>();
  const combinedCcFallbackDisabled = new Set<string>();

  for (const path of providerFiles) {
    const parsed = parseProvider(path);
    for (const type of parsed.ccFallbackDisabled) combinedCcFallbackDisabled.add(type);
    for (const [type, props] of parsed.handled) {
      if (!combinedHandled.has(type)) combinedHandled.set(type, new Set());
      const target = combinedHandled.get(type)!;
      for (const p of props) target.add(p);
    }
    for (const [type, props] of parsed.byDesign) {
      if (!combinedByDesign.has(type)) combinedByDesign.set(type, new Map());
      const target = combinedByDesign.get(type)!;
      for (const [p, r] of props) target.set(p, r);
    }
  }

  const ccBroken = parseCcBrokenTypes(readFileSync(STICKY_EXEMPT_FILE, 'utf8'));
  const sdkNonProvisionable = parseSdkNonProvisionableTypes(
    readFileSync(UNSUPPORTED_TYPES_FILE, 'utf8')
  );
  const coverageByType = new Map<string, PerTypeCoverage>();
  let totalHandled = 0;
  let totalDrops = 0;

  const allTypes = new Set<string>(combinedHandled.keys());
  for (const type of allTypes) {
    const fixture = loadFixture(type);
    if (!fixture) continue; // No CFn schema fixture — skip (covered by other test guards).

    const handled = combinedHandled.get(type) ?? new Set<string>();
    const byDesign = combinedByDesign.get(type) ?? new Map<string, string>();
    const readOnly = new Set(fixture.readOnlyProperties);
    // The fixture writer already strips the `/properties/` pointer prefix and
    // drops nested paths (`scripts/refresh-cfn-schemas.mjs`), so these are
    // bare top-level names. Read them as such -- a pointer-shaped parse here
    // silently yields an EMPTY set and every consumer below goes inert.
    const createOnly = new Set(fixture.createOnlyProperties ?? []);

    const sdkUnwired: Array<[string, string]> = [];
    const createOnlyDrops: string[] = [];
    for (const prop of [...fixture.properties].sort((a, b) => a.localeCompare(b))) {
      if (handled.has(prop)) continue;
      if (readOnly.has(prop)) continue;
      const rationale = byDesign.get(prop) ?? NOT_IMPLEMENTED_RATIONALE;
      sdkUnwired.push([prop, rationale]);
      if (createOnly.has(prop)) createOnlyDrops.push(prop);
    }

    coverageByType.set(type, {
      handled: [...handled].sort((a, b) => a.localeCompare(b)),
      sdkUnwired,
      createOnlyDrops,
      readOnly: [...readOnly].sort((a, b) => a.localeCompare(b)),
      primaryIdentifier: [...(fixture.primaryIdentifier ?? [])].sort((a, b) => a.localeCompare(b)),
      ccRouteUnavailable:
        sdkNonProvisionable.has(type) ||
        combinedCcFallbackDisabled.has(type) ||
        ccBroken.has(type),
    });
    totalHandled += handled.size;
    totalDrops += sdkUnwired.length;
  }

  // Fail loudly (before writing) when a registered type with a fixture is
  // missing from the output — see findMissingCoverageTypes.
  const registered = parseRegisteredTypes(readFileSync(REGISTER_PROVIDERS_FILE, 'utf8'));
  const missing = findMissingCoverageTypes(
    registered,
    (t) => loadFixture(t) !== null,
    new Set(coverageByType.keys())
  );
  if (missing.length > 0) {
    console.error(
      `[gen-property-coverage] ${missing.length} registered type(s) with a CFn schema ` +
        `fixture have no parsed handledProperties declaration — the provider's ` +
        `declaration is missing or in a shape this script cannot parse ` +
        `(expected \`new Map<...>([['AWS::X::Y', new Set([...])], ...])\`; ` +
        `an empty set may be argless \`new Set()\` or \`new Set([])\`):`
    );
    for (const t of missing) console.error(`  - ${t}`);
    process.exit(1);
  }

  const sortedEntries = [...coverageByType.entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  );

  const body = sortedEntries
  .map(
    ([type, cov]) =>
      `  [
    ${JSON.stringify(type)},
    {
      handled: ${renderHandled(cov.handled)},
      sdkUnwired: ${renderSdkUnwired(cov.sdkUnwired)},
      createOnlyDrops: ${renderHandled(cov.createOnlyDrops)},
      readOnly: ${renderHandled(cov.readOnly)},
      primaryIdentifier: ${renderHandled(cov.primaryIdentifier)},
      ccRouteUnavailable: ${cov.ccRouteUnavailable},
    },
  ],`
  )
  .join('\n');

const content = `/**
 * AUTO-GENERATED by scripts/gen-property-coverage.ts — DO NOT EDIT BY HAND.
 * Source: tests/fixtures/cfn-schemas/*.json + each provider's
 * \`handledProperties\` / \`unhandledByDesign\` declarations (parsed via
 * the TypeScript Compiler API).
 * Regenerate: \`vp run gen:property-coverage\`.
 *
 * Per-Tier-1-type property coverage for the deploy-time pre-flight check
 * (\`ProviderRegistry.validateResourceProperties\`). The \`sdkUnwired\` set
 * lists top-level CFn schema properties whose SDK provider does not write
 * them to AWS (SDK-unwired). A template using one does NOT lose it:
 * \`reportSdkUnwiredDecisions\` logs the routing decision at INFO (DEBUG once
 * the resource is already sticky on CC) and the resource is auto-routed
 * through Cloud Control, so the property reaches AWS (issue #614). Pre-flight
 * DOES reject the sub-case Cloud Control cannot serve — a NON_PROVISIONABLE
 * type, or a provider with \`disableCcApiFallback\`.
 * \`--prefer-sdk-route <Type:Prop>,...\` opts INTO not writing it, keeping
 * the resource on the SDK path, and WARNs when it does (the
 * unrecognized-property warn is the other one). (This comment claimed pre-flight rejected every SDK-unwired property until
 * go-to-k/cdkd#2744 measured a live deploy applying one with no flag; see
 * tests/integration/sdk-to-cc-autoroute/.)
 *
 * Tier 2 (Cloud Control) types are NOT in this map: CC forwards the full
 * property map to AWS, so no property goes unwritten there.
 */

export interface PropertyCoverage {
  /** Top-level CFn properties the SDK provider's create/update writes to AWS. */
  readonly handled: ReadonlySet<string>;
  /**
   * Top-level CFn properties the SDK provider does not write (SDK-unwired);
   * a resource using one auto-routes through Cloud Control. Each entry
   * carries a one-line rationale (either the provider's \`unhandledByDesign\`
   * rationale or the default \`not yet implemented by cdkd\`).
   */
  readonly sdkUnwired: ReadonlyMap<string, string>;
  /**
   * The subset of \`sdkUnwired\` this type's committed schema marks
   * CREATE-ONLY (issue
   * [#2750](https://github.com/go-to-k/cdkd/issues/2750)).
   *
   * Read ONLY by the record narrowing, which must NOT remove such a key: the
   * key would then read as an ADDITION against the template on the next
   * deploy, and an added create-only property classifies as a REPLACEMENT --
   * so a plain upgrade deploy over an unchanged template would destroy and
   * re-create the resource, cascading to its dependents. Routing is
   * unaffected: a create-only property is still SDK-unwired and still
   * auto-routes through Cloud Control.
   */
  readonly createOnlyDrops: ReadonlySet<string>;
  /**
   * The schema's top-level read-only properties. An unrecognized key in this
   * set never routes through Cloud Control: CloudFormation IGNORES a read-only
   * key in a template rather than rejecting it (issue
   * [#3713](https://github.com/go-to-k/cdkd/issues/3713)).
   */
  readonly readOnly: ReadonlySet<string>;
  /**
   * The schema's \`primaryIdentifier\` property names (go-to-k/cdkd#6242): the
   * \`Fn::GetAtt\` physical-id fallback keeps serving one of them, since the
   * physical id holds the resource's identifier.
   */
  readonly primaryIdentifier: ReadonlySet<string>;
  /**
   * Cloud Control cannot take an unrecognized key for this type — AWS reports it
   * NON_PROVISIONABLE (\`SDK_PROVIDER_NON_PROVISIONABLE_TYPES\`), its SDK
   * provider declares \`disableCcApiFallback\`, or it is a \`'cc-broken'\`
   * sticky-CC exemption. Such a key stays on the SDK route with a warn instead
   * of routing (issue #3713).
   */
  readonly ccRouteUnavailable: boolean;
}

export const PROPERTY_COVERAGE_BY_TYPE: ReadonlyMap<string, PropertyCoverage> = new Map<
  string,
  PropertyCoverage
>([
${body}
]);
`;

  // Atomic write: Ctrl-C between open and close would otherwise leave the
  // generated module truncated and break the next build's module load.
  const tmp = `${OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, OUT_FILE);
  console.log(
    `Wrote property coverage for ${coverageByType.size} Tier 1 types ` +
      `(${totalHandled} handled, ${totalDrops} SDK-unwired) to ${OUT_FILE}.`
  );
}

/** A path list as an order-free set key, for comparing two captures of one type. */
function pathSetKey(paths: ReadonlyArray<readonly string[]>): string {
  return JSON.stringify(paths.map((p) => JSON.stringify(p)).sort());
}

/**
 * Render `create-only-snapshot.generated.ts`: every type's create-only paths,
 * the offline fallback `getCreateOnlyPropertyPaths` resolves when the live
 * `DescribeType` lookup FAILS (issue #3718).
 *
 * EVERY registry type (go-to-k/cdkd#8007), from the every-type capture
 * `cfn-registry-create-only-paths.json`: built from the per-type fixtures alone,
 * the fallback answered "no create-only property" for every type without one —
 * most Cloud Control routed types — so a throttled lookup previewed a
 * replacement as an in-place update. Both captures hold full nested paths
 * (#960). A fixture type the capture lacks (an unsupported type AWS dropped from
 * the bundle) is kept from its fixture; a type both hold must agree, else the
 * two captures drifted apart and are refused rather than one picked. A fixture
 * WITHOUT the field is refused rather than skipped — skipping would silently
 * turn that type's fallback back into "no create-only properties", the miss the
 * snapshot exists to close. Exported for unit tests.
 */
export function renderCreateOnlySnapshot(
  fixtures: ReadonlyArray<{ file: string; fixture: SchemaFixture }>,
  registryCreateOnly: RegistryCaptures['createOnly']
): string {
  const lacking = fixtures.filter(
    ({ fixture }) => !Array.isArray(fixture.createOnlyPropertyPaths)
  );
  if (lacking.length > 0) {
    throw new Error(
      `${lacking.length} CFn schema fixture(s) carry no createOnlyPropertyPaths — ` +
        `re-capture them with scripts/refresh-cfn-schemas.mjs: ` +
        lacking.map(({ file }) => file).join(', ')
    );
  }
  const merged = new Map<string, ReadonlyArray<readonly string[]>>(
    Object.entries(registryCreateOnly)
  );
  const disagreeing: string[] = [];
  for (const { fixture } of fixtures) {
    const paths = fixture.createOnlyPropertyPaths!;
    const registry = merged.get(fixture.resourceType);
    if (registry === undefined) merged.set(fixture.resourceType, paths);
    else if (pathSetKey(registry) !== pathSetKey(paths)) disagreeing.push(fixture.resourceType);
  }
  if (disagreeing.length > 0) {
    throw new Error(
      `${disagreeing.length} type(s) carry different create-only paths in ` +
        `tests/fixtures/cfn-schemas/ and cfn-registry-create-only-paths.json — refresh ` +
        `both captures from one schema bundle: ${disagreeing.sort().join(', ')}`
    );
  }
  const body = [...merged.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map(
      (type) =>
        `  [${JSON.stringify(type)}, [${merged
          .get(type)!
          .map((p) => JSON.stringify(p))
          .join(', ')}]],`
    )
    .join('\n');
  return `/**
 * AUTO-GENERATED by scripts/gen-property-coverage.ts — DO NOT EDIT BY HAND.
 * Source: tests/fixtures/cfn-registry-create-only-paths.json (every registry
 * type), plus the \`createOnlyPropertyPaths\` of a tests/fixtures/cfn-schemas/*.json
 * type that capture lacks.
 * Regenerate: \`vp run gen:property-coverage\`.
 *
 * cdkd's committed snapshot of each type's create-only property PATHS
 * (segment arrays after \`/properties/\`; \`[]\` for a type with none).
 * \`getCreateOnlyPropertyPaths\` resolves it ONLY when the live
 * \`cloudformation:DescribeType\` lookup fails (issue #3718): the live schema
 * always wins when it can be read.
 */

export const CREATE_ONLY_PATHS_SNAPSHOT: ReadonlyMap<
  string,
  ReadonlyArray<readonly string[]>
> = new Map<string, ReadonlyArray<readonly string[]>>([
${body}
]);
`;
}

function writeCreateOnlySnapshot(): void {
  const fixtures = readdirSync(FIXTURE_DIR)
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .map((file) => ({
      file,
      fixture: JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf8')) as SchemaFixture,
    }));
  const content = renderCreateOnlySnapshot(
    fixtures,
    readRegistryCapture('cfn-registry-create-only-paths.json') as RegistryCaptures['createOnly']
  );
  const tmp = `${CREATE_ONLY_SNAPSHOT_OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, CREATE_ONLY_SNAPSHOT_OUT_FILE);
  console.log(`Wrote create-only path snapshot to ${CREATE_ONLY_SNAPSHOT_OUT_FILE}.`);
}

/** The `types` of a committed registry capture under tests/fixtures. */
function readRegistryCapture(file: string): unknown {
  return (
    JSON.parse(readFileSync(resolve(repoRoot, 'tests/fixtures', file), 'utf8')) as {
      types: unknown;
    }
  ).types;
}

/** The two committed registry captures {@link renderWriteOnlySnapshot} reads. */
export interface RegistryCaptures {
  /** `tests/fixtures/cfn-registry-create-only-paths.json` `types`: EVERY registry type. */
  readonly createOnly: Readonly<Record<string, ReadonlyArray<readonly string[]>>>;
  /** `tests/fixtures/cfn-registry-secret-paths.json` `types`: a type with none is left out. */
  readonly secretPaths: Readonly<Record<string, { readonly writeOnly: ReadonlyArray<readonly string[]> }>>;
}

/** `prefix` equals or is an ancestor of `path` (the live resolver's `pathCovers`). */
function pathCovers(prefix: readonly string[], path: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((segment, index) => segment === path[index]);
}

/**
 * Render `write-only-snapshot.generated.ts` (go-to-k/cdkd#7253): every registry
 * type's write-only paths, the offline answer `getTopLevelWriteOnlyProperties`
 * and `drift --revert` take when the live `DescribeType` lookup FAILS.
 *
 * Read from the two committed registry captures, not tests/fixtures/cfn-schemas:
 * those carry no `writeOnlyProperties` and only the SDK provider types, while
 * the lookup serves the Cloud Control routed ones. The create-only capture lists
 * every type, so a type it holds that the secret-path capture leaves out has NO
 * write-only path (`[]`), and a type absent from the snapshot is unknown: the
 * caller refuses it. A secret-path type the create-only capture lacks means the
 * two captures drifted apart and is refused rather than guessed. Each type's
 * create-only paths overlapping a write-only one are rendered beside it, as the
 * live lookup derives them (go-to-k/cdkd#4416). Exported for unit tests.
 */
export function renderWriteOnlySnapshot(captures: RegistryCaptures): string {
  const orphans = Object.keys(captures.secretPaths).filter(
    (type) => !Object.prototype.hasOwnProperty.call(captures.createOnly, type)
  );
  if (orphans.length > 0) {
    throw new Error(
      `${orphans.length} type(s) of cfn-registry-secret-paths.json are missing from ` +
        `cfn-registry-create-only-paths.json — refresh both captures together: ` +
        orphans.sort().join(', ')
    );
  }
  const types = Object.keys(captures.createOnly).sort((a, b) => a.localeCompare(b));
  const writeOnlyOf = (type: string): ReadonlyArray<readonly string[]> =>
    captures.secretPaths[type]?.writeOnly ?? [];
  const renderPaths = (paths: ReadonlyArray<readonly string[]>): string =>
    `[${paths.map((p) => JSON.stringify(p)).join(', ')}]`;
  const writeOnlyBody = types
    .map((type) => `  [${JSON.stringify(type)}, ${renderPaths(writeOnlyOf(type))}],`)
    .join('\n');
  const unreadableBody = types
    .flatMap((type) => {
      const writeOnly = writeOnlyOf(type);
      const overlapping = (captures.createOnly[type] ?? []).filter((createOnly) =>
        writeOnly.some((w) => pathCovers(w, createOnly) || pathCovers(createOnly, w))
      );
      return overlapping.length === 0
        ? []
        : [`  [${JSON.stringify(type)}, ${renderPaths(overlapping)}],`];
    })
    .join('\n');
  return `/**
 * AUTO-GENERATED by scripts/gen-property-coverage.ts — DO NOT EDIT BY HAND.
 * Source: tests/fixtures/cfn-registry-create-only-paths.json (every registry
 * type, with its create-only paths) and the \`writeOnly\` paths of
 * tests/fixtures/cfn-registry-secret-paths.json.
 * Regenerate: \`vp run gen:property-coverage\`.
 *
 * cdkd's committed snapshot of each registry type's write-only property PATHS
 * (segment arrays after \`/properties/\`, \`*\` for an array element; \`[]\` for a
 * type with none). \`getTopLevelWriteOnlyProperties\` and \`drift --revert\`
 * resolve it ONLY when the live \`cloudformation:DescribeType\` lookup fails
 * (go-to-k/cdkd#7253): the live schema always wins when it can be read. A type
 * absent here is unknown, and its update is refused.
 */

export const WRITE_ONLY_PATHS_SNAPSHOT: ReadonlyMap<
  string,
  ReadonlyArray<readonly string[]>
> = new Map<string, ReadonlyArray<readonly string[]>>([
${writeOnlyBody}
]);

/**
 * Per type, its create-only paths that overlap a write-only one in either
 * direction (go-to-k/cdkd#4416); a type with none is left out.
 */
export const UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT: ReadonlyMap<
  string,
  ReadonlyArray<readonly string[]>
> = new Map<string, ReadonlyArray<readonly string[]>>([
${unreadableBody}
]);
`;
}

function writeWriteOnlySnapshot(): void {
  const content = renderWriteOnlySnapshot({
    createOnly: readRegistryCapture(
      'cfn-registry-create-only-paths.json'
    ) as RegistryCaptures['createOnly'],
    secretPaths: readRegistryCapture(
      'cfn-registry-secret-paths.json'
    ) as RegistryCaptures['secretPaths'],
  });
  const tmp = `${WRITE_ONLY_SNAPSHOT_OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, WRITE_ONLY_SNAPSHOT_OUT_FILE);
  console.log(`Wrote write-only path snapshot to ${WRITE_ONLY_SNAPSHOT_OUT_FILE}.`);
}

/**
 * Render `read-only-snapshot.generated.ts` (go-to-k/cdkd#8009): every registry
 * type's read-only paths (segment arrays after `/properties/`, `*` for an
 * array element), the offline answer `getReadOnlyPropertyPaths` takes when the
 * live `DescribeType` lookup FAILS. Without it a failed lookup read as "no
 * read-only path", so the Cloud Control update carry dropped a nested
 * read-only member and Cloud Control refused the update.
 *
 * The read-only capture is written by the same refresh run as the create-only
 * one, so the two hold the same type set; a difference means one was refreshed
 * without the other, and is refused rather than guessed. Exported for unit
 * tests.
 */
export function renderReadOnlySnapshot(
  registryCreateOnly: RegistryCaptures['createOnly'],
  registryReadOnly: Readonly<Record<string, ReadonlyArray<readonly string[]>>>
): string {
  const has = (record: object, key: string): boolean =>
    Object.prototype.hasOwnProperty.call(record, key);
  const onlyCreateOnly = Object.keys(registryCreateOnly).filter((t) => !has(registryReadOnly, t));
  const onlyReadOnly = Object.keys(registryReadOnly).filter((t) => !has(registryCreateOnly, t));
  if (onlyCreateOnly.length > 0 || onlyReadOnly.length > 0) {
    throw new Error(
      `cfn-registry-read-only-paths.json and cfn-registry-create-only-paths.json hold different ` +
        `types — refresh both with \`vp run gen:cfn-registry-create-only-paths\`: ` +
        [...onlyCreateOnly, ...onlyReadOnly].sort().join(', ')
    );
  }
  const body = Object.keys(registryReadOnly)
    .sort((a, b) => a.localeCompare(b))
    .map(
      (type) =>
        `  [${JSON.stringify(type)}, [${registryReadOnly[type]!
          .map((p) => JSON.stringify(p))
          .join(', ')}]],`
    )
    .join('\n');
  return `/**
 * AUTO-GENERATED by scripts/gen-property-coverage.ts — DO NOT EDIT BY HAND.
 * Source: tests/fixtures/cfn-registry-read-only-paths.json (every registry type).
 * Regenerate: \`vp run gen:property-coverage\`.
 *
 * cdkd's committed snapshot of each registry type's read-only property PATHS
 * (segment arrays after \`/properties/\`, \`*\` for an array element; \`[]\` for a
 * type with none). \`getReadOnlyPropertyPaths\` resolves it ONLY when the live
 * \`cloudformation:DescribeType\` lookup fails (go-to-k/cdkd#8009): the live
 * schema always wins when it can be read. A type absent here is unknown.
 */

export const READ_ONLY_PATHS_SNAPSHOT: ReadonlyMap<
  string,
  ReadonlyArray<readonly string[]>
> = new Map<string, ReadonlyArray<readonly string[]>>([
${body}
]);
`;
}

function writeReadOnlySnapshot(): void {
  const content = renderReadOnlySnapshot(
    readRegistryCapture('cfn-registry-create-only-paths.json') as RegistryCaptures['createOnly'],
    readRegistryCapture('cfn-registry-read-only-paths.json') as Readonly<
      Record<string, ReadonlyArray<readonly string[]>>
    >
  );
  const tmp = `${READ_ONLY_SNAPSHOT_OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, READ_ONLY_SNAPSHOT_OUT_FILE);
  console.log(`Wrote read-only path snapshot to ${READ_ONLY_SNAPSHOT_OUT_FILE}.`);
}

/**
 * Render `read-only-element-paths.generated.ts` (go-to-k/cdkd#8077): the
 * read-only pointers of each registry type that pass through an array element
 * (`['FirewallRules', '*', 'Status']`), read through the same
 * `readOnlyPathsFromSegments` as the live schema. The drift comparator strips
 * them from each element on both sides, synchronously and on every route, so
 * it reads this small subset rather than loading the every-type snapshot.
 * A type with no such pointer is left out. Exported for unit tests.
 */
export function renderReadOnlyElementPaths(
  registryReadOnly: Readonly<Record<string, ReadonlyArray<readonly string[]>>>
): string {
  const body = Object.keys(registryReadOnly)
    .sort((a, b) => a.localeCompare(b))
    .flatMap((type) => {
      const { elementPaths } = readOnlyPathsFromSegments(registryReadOnly[type]!);
      if (elementPaths.length === 0) return [];
      return [
        `  [${JSON.stringify(type)}, [${elementPaths.map((p) => JSON.stringify(p)).join(', ')}]],`,
      ];
    })
    .join('\n');
  return `/**
 * AUTO-GENERATED by scripts/gen-property-coverage.ts — DO NOT EDIT BY HAND.
 * Source: tests/fixtures/cfn-registry-read-only-paths.json (every registry type).
 * Regenerate: \`vp run gen:property-coverage\`.
 *
 * The read-only property pointers of each registry type that pass through an
 * array element (segment arrays after \`/properties/\`, \`*\` for every element),
 * go-to-k/cdkd#8077. The drift comparator strips each one from every element
 * on both sides (\`src/analyzer/drift-array-element-members.ts\`): a read-only
 * member is not configuration, and comparing a list's elements whole reported
 * it as drift. A type with none is left out.
 */

export const READ_ONLY_ELEMENT_PATHS: ReadonlyMap<
  string,
  ReadonlyArray<readonly string[]>
> = new Map<string, ReadonlyArray<readonly string[]>>([
${body}
]);
`;
}

function writeReadOnlyElementPaths(): void {
  const content = renderReadOnlyElementPaths(
    readRegistryCapture('cfn-registry-read-only-paths.json') as Readonly<
      Record<string, ReadonlyArray<readonly string[]>>
    >
  );
  const tmp = `${READ_ONLY_ELEMENT_PATHS_OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, READ_ONLY_ELEMENT_PATHS_OUT_FILE);
  console.log(`Wrote read-only element paths to ${READ_ONLY_ELEMENT_PATHS_OUT_FILE}.`);
}

/**
 * Render `primary-identifier-snapshot.generated.ts` (go-to-k/cdkd#8359): every
 * registry type's `primaryIdentifier` pointers as published, in schema order,
 * the offline answer of the export and import identifier lookups when the live
 * `DescribeType` fails or returns a schema without one (AWS Emulator's registry).
 *
 * The capture is written by the same refresh run as the create-only one, so the
 * two hold the same type set; a difference is refused rather than guessed. A
 * tests/fixtures/cfn-schemas type the capture lacks (an unsupported type AWS
 * dropped from the bundle, as the create-only snapshot keeps it) is taken from
 * its fixture, which holds the names SORTED: only a single-member identifier
 * has no order to lose, so a composite one is refused. A type both hold must
 * name the same top-level members. Exported for unit tests.
 */
export function renderPrimaryIdentifierSnapshot(
  fixtures: ReadonlyArray<{ file: string; fixture: SchemaFixture }>,
  registryCreateOnly: RegistryCaptures['createOnly'],
  registryPrimary: Readonly<Record<string, readonly string[]>>
): string {
  const has = (record: object, key: string): boolean =>
    Object.prototype.hasOwnProperty.call(record, key);
  const onlyCreateOnly = Object.keys(registryCreateOnly).filter((t) => !has(registryPrimary, t));
  const onlyPrimary = Object.keys(registryPrimary).filter((t) => !has(registryCreateOnly, t));
  if (onlyCreateOnly.length > 0 || onlyPrimary.length > 0) {
    throw new Error(
      `cfn-registry-primary-identifiers.json and cfn-registry-create-only-paths.json hold different ` +
        `types — refresh both with \`vp run gen:cfn-registry-create-only-paths\`: ` +
        [...onlyCreateOnly, ...onlyPrimary].sort().join(', ')
    );
  }
  const merged = new Map<string, readonly string[]>(Object.entries(registryPrimary));
  const refused: string[] = [];
  for (const { file, fixture } of fixtures) {
    const names = Array.isArray(fixture.primaryIdentifier) ? fixture.primaryIdentifier : [];
    const registry = merged.get(fixture.resourceType);
    if (registry === undefined) {
      if (names.length > 1) refused.push(`${file} (composite, order unknown)`);
      else merged.set(fixture.resourceType, names.map((n) => `/properties/${n}`));
      continue;
    }
    const topLevel = registry
      .filter((p) => p.startsWith('/properties/') && !p.slice(12).includes('/'))
      .map((p) => p.slice(12))
      .sort();
    if (JSON.stringify(topLevel) !== JSON.stringify([...names].sort())) {
      refused.push(`${file} (differs from the registry capture)`);
    }
  }
  if (refused.length > 0) {
    throw new Error(
      `${refused.length} CFn schema fixture(s) cannot be reconciled with ` +
        `cfn-registry-primary-identifiers.json — refresh both captures from one schema bundle: ` +
        refused.sort().join(', ')
    );
  }
  const body = [...merged.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((type) => `  [${JSON.stringify(type)}, ${JSON.stringify(merged.get(type))}],`)
    .join('\n');
  return `/**
 * AUTO-GENERATED by scripts/gen-property-coverage.ts — DO NOT EDIT BY HAND.
 * Source: tests/fixtures/cfn-registry-primary-identifiers.json (every registry
 * type), plus the \`primaryIdentifier\` of a tests/fixtures/cfn-schemas/*.json
 * type that capture lacks.
 * Regenerate: \`vp run gen:property-coverage\`.
 *
 * cdkd's committed snapshot of each registry type's \`primaryIdentifier\` JSON
 * pointers as the schema publishes them, in schema order (the order Cloud
 * Control joins a composite identifier in). The export and import identifier
 * lookups read it ONLY when the live \`cloudformation:DescribeType\` fails or
 * returns a schema without one (go-to-k/cdkd#8359): the live schema always
 * wins when it names an identifier. A type absent here is unknown.
 */

export const PRIMARY_IDENTIFIER_SNAPSHOT: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
${body}
]);
`;
}

function writePrimaryIdentifierSnapshot(): void {
  const fixtures = readdirSync(FIXTURE_DIR)
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .map((file) => ({
      file,
      fixture: JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf8')) as SchemaFixture,
    }));
  const content = renderPrimaryIdentifierSnapshot(
    fixtures,
    readRegistryCapture('cfn-registry-create-only-paths.json') as RegistryCaptures['createOnly'],
    readRegistryCapture('cfn-registry-primary-identifiers.json') as Readonly<
      Record<string, readonly string[]>
    >
  );
  const tmp = `${PRIMARY_IDENTIFIER_SNAPSHOT_OUT_FILE}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, PRIMARY_IDENTIFIER_SNAPSHOT_OUT_FILE);
  console.log(`Wrote primary identifier snapshot to ${PRIMARY_IDENTIFIER_SNAPSHOT_OUT_FILE}.`);
}

const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === __filename;
};

if (isMainModule()) {
  main();
  writeCreateOnlySnapshot();
  writeWriteOnlySnapshot();
  writeReadOnlySnapshot();
  writeReadOnlyElementPaths();
  writePrimaryIdentifierSnapshot();
}
