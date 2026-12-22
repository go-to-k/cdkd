import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';
import { companionFiles } from './provider-companion-files.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const CC_PROVIDER_FILE = resolve(repoRoot, 'src/provisioning/cloud-control-provider.ts');
const OUT_JSON = resolve(repoRoot, 'docs/_generated/enrichment-coverage.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/enrichment-coverage.md');
const PROVIDER_COVERAGE_JSON = resolve(repoRoot, 'docs/_generated/provider-coverage.json');

export function loadSdkBackedTypes(
  coverageJsonPath: string = PROVIDER_COVERAGE_JSON
): Set<string> {
  if (!existsSync(coverageJsonPath)) return new Set<string>();
  const parsed = JSON.parse(readFileSync(coverageJsonPath, 'utf8')) as { tier1?: string[] };
  return new Set(parsed.tier1 ?? []);
}

export interface AllowListEntry {
  readonly attributes: readonly string[];
  readonly rationale: string;
}

export const ENRICHMENT_ALLOW_LIST: ReadonlyMap<string, AllowListEntry> = new Map<
  string,
  AllowListEntry
>([
  [
    'AWS::MSK::Cluster',
    {
      attributes: ['Arn'],
      rationale: 'Arn is the primaryIdentifier == physicalId; resolves via constructAttribute',
    },
  ],
  [
    'AWS::Elasticsearch::Domain',
    {
      attributes: ['Arn', 'DomainArn', 'DomainEndpoint', 'Id'],
      rationale: 'Tier-3 non-provisionable; rejected at pre-flight, never reaches CC enrichment',
    },
  ],
]);

interface SchemaFixture {
  resourceType: string;
  generatedAt: string;
  properties: string[];
  readOnlyProperties: string[];
  createOnlyProperties?: string[];
  primaryIdentifier?: string[];
}

const sanitizeFixtureName = (type: string): string => type.replace(/::/g, '-');

export function loadAllFixtures(fixtureDir: string = FIXTURE_DIR): SchemaFixture[] {
  if (!existsSync(fixtureDir)) return [];
  const out: SchemaFixture[] = [];
  for (const file of readdirSync(fixtureDir)) {
    if (!file.endsWith('.json')) continue;
    if (file.startsWith('_')) continue;
    const parsed = JSON.parse(readFileSync(join(fixtureDir, file), 'utf8')) as Partial<SchemaFixture>;
    if (typeof parsed.resourceType !== 'string') continue;
    out.push({
      resourceType: parsed.resourceType,
      generatedAt: parsed.generatedAt ?? '',
      properties: Array.isArray(parsed.properties) ? parsed.properties : [],
      readOnlyProperties: Array.isArray(parsed.readOnlyProperties)
        ? parsed.readOnlyProperties
        : [],
      createOnlyProperties: Array.isArray(parsed.createOnlyProperties)
        ? parsed.createOnlyProperties
        : undefined,
      primaryIdentifier: Array.isArray(parsed.primaryIdentifier)
        ? parsed.primaryIdentifier
        : undefined,
    });
  }
  return out.sort((a, b) => a.resourceType.localeCompare(b.resourceType));
}

function findEnrichmentSwitch(source: string, fileName: string): ts.SwitchStatement | undefined {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.ESNext,
 true,
    ts.ScriptKind.TS
  );

  let switchStmt: ts.SwitchStatement | undefined;
  const findSwitch = (node: ts.Node): void => {
    if (ts.isSwitchStatement(node) && !switchStmt) switchStmt = node;
    if (!switchStmt) ts.forEachChild(node, findSwitch);
  };
  const findMethod = (node: ts.Node): void => {
    if (
      (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'enrichResourceAttributes' &&
      node.body
    ) {
      findSwitch(node.body);
    }
    if (!switchStmt) ts.forEachChild(node, findMethod);
  };
  findMethod(sf);
  return switchStmt;
}

export function readEnrichmentSwitch(
  files: readonly { readonly path: string; readonly source: string }[]
): { readonly file: string; readonly byType: Map<string, Set<string>> } {
  const holders = files.filter((f) => findEnrichmentSwitch(f.source, f.path) !== undefined);
  if (holders.length !== 1) {
    throw new Error(
      `enrichment-coverage: expected exactly one enrichResourceAttributes switch across ` +
        `${files.map((f) => f.path).join(', ')}; found ${holders.length}`
    );
  }
  const holder = holders[0]!;
  return {
    file: holder.path,
    byType: parseEnrichmentSwitch(holder.source, holder.path, (name) =>
      importedHelperKeys(holder.source, holder.path, name)
    ),
  };
}

export function importedHelperKeys(
  source: string,
  fileName: string,
  name: string
): Set<string> | undefined {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  let spec: string | undefined;
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    if (bindings.elements.some((e) => e.name.text === name)) spec = stmt.moduleSpecifier.text;
  }
  if (spec === undefined || !spec.startsWith('.')) return undefined;
  const helperPath = resolve(dirname(fileName), spec.replace(/\.js$/, '.ts'));
  if (!existsSync(helperPath)) return undefined;
  const helper = ts.createSourceFile(
    helperPath,
    readFileSync(helperPath, 'utf8'),
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.TS
  );
  const keys = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'definedAttributes' &&
      node.arguments[0] !== undefined &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      for (const prop of node.arguments[0].properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) keys.add(prop.name.text);
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  for (const stmt of helper.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name && stmt.body) visit(stmt.body);
  }
  return keys.size > 0 ? keys : undefined;
}

export function parseEnrichmentSwitch(
  source: string,
  fileName = 'cloud-control-provider.ts',
  helperKeys: (name: string) => Set<string> | undefined = () => undefined
): Map<string, Set<string>> {
  const byType = new Map<string, Set<string>>();
  const switchStmt = findEnrichmentSwitch(source, fileName);
  if (!switchStmt) return byType;

  const collectAssignedKeys = (node: ts.Node, out: Set<string>): void => {
    if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'enriched'
    ) {
      const arg = node.argumentExpression;
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
        out.add(arg.text);
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Object' &&
      node.expression.name.text === 'assign' &&
      node.arguments.length === 2 &&
      ts.isIdentifier(node.arguments[0]!) &&
      (node.arguments[0] as ts.Identifier).text === 'enriched'
    ) {
      const call = node.arguments[1]!;
      if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) {
        throw new Error(
          `enrichment-coverage: Object.assign(enriched, ...) in ${fileName} must pass a helper call`
        );
      }
      const keys = helperKeys(call.expression.text);
      if (keys === undefined) {
        throw new Error(
          `enrichment-coverage: cannot read the keys ${call.expression.text}() records (${fileName})`
        );
      }
      for (const k of keys) out.add(k);
    }
    ts.forEachChild(node, (c) => collectAssignedKeys(c, out));
  };

  let pendingLabels: string[] = [];
  for (const clause of switchStmt.caseBlock.clauses) {
    if (ts.isDefaultClause(clause)) {
      pendingLabels = [];
      continue;
    }
    const label = clause.expression;
    const labelText =
      ts.isStringLiteral(label) || ts.isNoSubstitutionTemplateLiteral(label)
        ? label.text
        : undefined;
    if (labelText) pendingLabels.push(labelText);
    if (clause.statements.length === 0) continue;

    const keys = new Set<string>();
    for (const stmt of clause.statements) collectAssignedKeys(stmt, keys);
    for (const t of pendingLabels) {
      const existing = byType.get(t) ?? new Set<string>();
      for (const k of keys) existing.add(k);
      byType.set(t, existing);
    }
    pendingLabels = [];
  }

  return byType;
}

export type Bucket =
  | 'enriched'
  | 'no-computed-attr'
  | 'unenriched-computed'
  | 'sdk-fallback-gap';

export interface AttributeClassification {
  readonly name: string;
  readonly status: 'enriched' | 'allow-listed' | 'gap';
  readonly rationale?: string;
}

export interface TypeClassification {
  readonly resourceType: string;
  readonly bucket: Bucket;
  readonly sdkBacked: boolean;
  readonly readOnlyProperties: readonly string[];
  readonly enrichedKeys: readonly string[];
  readonly attributes: readonly AttributeClassification[];
  readonly gaps: readonly string[];
}

const PRIMARY_IDENTIFIER_RATIONALE =
  'primaryIdentifier == physicalId; resolves via the resolver physicalId fallback';

export function classifyType(
  resourceType: string,
  readOnlyProperties: readonly string[],
  enrichedKeys: ReadonlySet<string>,
  sdkBacked: boolean,
  primaryIdentifier: readonly string[] = [],
  allowList: ReadonlyMap<string, AllowListEntry> = ENRICHMENT_ALLOW_LIST
): TypeClassification {
  const allow = allowList.get(resourceType);
  const allowedAttrs = new Set(allow?.attributes ?? []);
  const primaryIds = new Set(primaryIdentifier);

  const enrichedTopLevel = new Set<string>();
  for (const key of enrichedKeys) {
    enrichedTopLevel.add(key);
    const dot = key.indexOf('.');
    if (dot > 0) enrichedTopLevel.add(key.slice(0, dot));
  }

  const attributes: AttributeClassification[] = [];
  const gaps: string[] = [];
  for (const prop of [...readOnlyProperties].sort((a, b) => a.localeCompare(b))) {
    if (enrichedTopLevel.has(prop)) {
      attributes.push({ name: prop, status: 'enriched' });
    } else if (primaryIds.has(prop)) {
      attributes.push({
        name: prop,
        status: 'allow-listed',
        rationale: PRIMARY_IDENTIFIER_RATIONALE,
      });
    } else if (allowedAttrs.has(prop)) {
      attributes.push({ name: prop, status: 'allow-listed', rationale: allow?.rationale });
    } else {
      attributes.push({ name: prop, status: 'gap' });
      gaps.push(prop);
    }
  }

  let bucket: Bucket;
  if (readOnlyProperties.length === 0) {
    bucket = 'no-computed-attr';
  } else if (gaps.length > 0) {
    bucket = sdkBacked ? 'sdk-fallback-gap' : 'unenriched-computed';
  } else {
    bucket = 'enriched';
  }

  return {
    resourceType,
    bucket,
    sdkBacked,
    readOnlyProperties: [...readOnlyProperties].sort((a, b) => a.localeCompare(b)),
    enrichedKeys: [...enrichedKeys].sort((a, b) => a.localeCompare(b)),
    attributes,
    gaps: gaps.sort((a, b) => a.localeCompare(b)),
  };
}

export interface EnrichmentCoverageReport {
  readonly schemaVersion: 1;
  readonly summary: {
    readonly classifiedCount: number;
    readonly enriched: number;
    readonly noComputedAttr: number;
    readonly unenrichedGap: number;
    readonly sdkFallbackGap: number;
    readonly allowListedTypes: number;
  };
  readonly types: readonly TypeClassification[];
  readonly enrichedWithoutCachedSchema: readonly string[];
}

export function buildReport(
  fixtures: readonly SchemaFixture[],
  enrichmentByType: ReadonlyMap<string, Set<string>>,
  sdkBackedTypes: ReadonlySet<string>,
  allowList: ReadonlyMap<string, AllowListEntry> = ENRICHMENT_ALLOW_LIST
): EnrichmentCoverageReport {
  const fixtureTypes = new Set(fixtures.map((f) => f.resourceType));
  const types = fixtures.map((f) =>
    classifyType(
      f.resourceType,
      f.readOnlyProperties,
      enrichmentByType.get(f.resourceType) ?? new Set<string>(),
      sdkBackedTypes.has(f.resourceType),
      f.primaryIdentifier ?? [],
      allowList
    )
  );

  const enrichedWithoutCachedSchema = [...enrichmentByType.keys()]
    .filter((t) => !fixtureTypes.has(t))
    .sort((a, b) => a.localeCompare(b));

  return {
    schemaVersion: 1,
    summary: {
      classifiedCount: types.length,
      enriched: types.filter((t) => t.bucket === 'enriched').length,
      noComputedAttr: types.filter((t) => t.bucket === 'no-computed-attr').length,
      unenrichedGap: types.filter((t) => t.bucket === 'unenriched-computed').length,
      sdkFallbackGap: types.filter((t) => t.bucket === 'sdk-fallback-gap').length,
      allowListedTypes: types.filter((t) =>
        t.attributes.some((a) => a.status === 'allow-listed')
      ).length,
    },
    types,
    enrichedWithoutCachedSchema,
  };
}

function renderMarkdown(report: EnrichmentCoverageReport): string {
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "CC-API enrichment coverage matrix"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# CC-API enrichment-coverage matrix');
  lines.push('');
  lines.push('<!-- AUTO-GENERATED by scripts/gen-enrichment-coverage.ts — DO NOT EDIT BY HAND. -->');
  lines.push('<!-- Regenerate: `vp run gen:enrichment-coverage`. -->');
  lines.push('');
  lines.push(
    'Classifies every CC-routable resource type (whose CFn schema is cached under ' +
      '`tests/fixtures/cfn-schemas/`) by whether its computed `readOnly` `Fn::GetAtt` ' +
      'attributes are populated by `CloudControlProvider.enrichResourceAttributes`. ' +
      'A computed attribute that is NOT enriched silently falls through the intrinsic ' +
      'resolver to the physicalId (the bug class fixed in #844 / #864 / #865 / #866).'
  );
  lines.push('');
  lines.push(
    'Gap severity depends on the tier. A gap on an **SDK-backed** type ' +
      '(`sdk-fallback-gap`) is only exposed on the #614 CC-fallback path for SDK-unwired properties — ' +
      'the SDK provider populates the attribute on the primary path — so it is ' +
      'informational and does NOT fail CI. A gap on a **pure-CC** type ' +
      '(`unenriched-computed`, no SDK provider) is the real bug class: the CC path is ' +
      'the only path, so the attribute would always fall through. The ' +
      '`audit:enrichment-coverage:check` critic hard-fails ONLY on `unenriched-computed`.'
  );
  lines.push('');
  lines.push(
    '> NOTE: every cached schema today is an SDK-backed (Tier 1) type — the fixture ' +
      'refresh only fetches registered providers — so the critic currently has 0 ' +
      'hard gaps by construction. It becomes load-bearing the moment a pure-CC ' +
      "type's schema is cached (e.g. `AWS::ElastiCache::ReplicationGroup`, " +
      '`AWS::Redshift::Cluster`, `AWS::OpenSearchService::Domain`).'
  );
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Classified types (cached schema): **${report.summary.classifiedCount}**`);
  lines.push(`- Fully enriched: **${report.summary.enriched}**`);
  lines.push(`- No computed attribute (Ref == physicalId is correct): **${report.summary.noComputedAttr}**`);
  lines.push(`- **Pure-CC latent gaps (unenriched-computed, blocks CI): ${report.summary.unenrichedGap}**`);
  lines.push(`- SDK-fallback gaps (informational, #614 path only): **${report.summary.sdkFallbackGap}**`);
  lines.push(`- Types with allow-listed (not-a-gap) attributes: **${report.summary.allowListedTypes}**`);
  lines.push('');

  const gapTypes = report.types.filter((t) => t.bucket === 'unenriched-computed');
  if (gapTypes.length > 0) {
    lines.push('## Pure-CC latent gaps (UNENRICHED-WITH-COMPUTED-ATTR) — BLOCKS CI');
    lines.push('');
    lines.push('These computed attributes on pure-CC types are neither enriched nor ' +
      'allow-listed. Add an enrichment case OR an `ENRICHMENT_ALLOW_LIST` entry with a rationale.');
    lines.push('');
    lines.push('| Resource type | Unenriched computed attributes |');
    lines.push('| --- | --- |');
    for (const t of gapTypes) {
      lines.push(`| \`${t.resourceType}\` | ${t.gaps.map((g) => `\`${g}\``).join(', ')} |`);
    }
    lines.push('');
  } else {
    lines.push('## Pure-CC latent gaps');
    lines.push('');
    lines.push('None. Every computed `readOnly` attribute on a cached pure-CC type ' +
      'is either enriched or explicitly allow-listed.');
    lines.push('');
  }

  const sdkGapTypes = report.types.filter((t) => t.bucket === 'sdk-fallback-gap');
  if (sdkGapTypes.length > 0) {
    lines.push('## SDK-fallback gaps (informational)');
    lines.push('');
    lines.push('SDK-backed types whose computed attribute is unenriched: only exposed on ' +
      'the #614 CC-fallback path for SDK-unwired properties. Tracked so a future #614-hardening pass ' +
      'can prioritise; does not block CI.');
    lines.push('');
    lines.push('| Resource type | Unenriched computed attributes (CC-fallback only) |');
    lines.push('| --- | --- |');
    for (const t of sdkGapTypes) {
      lines.push(`| \`${t.resourceType}\` | ${t.gaps.map((g) => `\`${g}\``).join(', ')} |`);
    }
    lines.push('');
  }

  lines.push('## Full classification');
  lines.push('');
  lines.push('| Resource type | SDK | Bucket | readOnly attributes (status) |');
  lines.push('| --- | --- | --- | --- |');
  for (const t of report.types) {
    const attrs =
      t.attributes.length === 0
        ? '_(none)_'
        : t.attributes
            .map((a) => {
              const mark =
                a.status === 'enriched' ? 'OK' : a.status === 'allow-listed' ? 'allow' : 'GAP';
              return `\`${a.name}\` (${mark})`;
            })
            .join(', ');
    lines.push(`| \`${t.resourceType}\` | ${t.sdkBacked ? 'yes' : 'no'} | ${t.bucket} | ${attrs} |`);
  }
  lines.push('');

  if (report.enrichedWithoutCachedSchema.length > 0) {
    lines.push('## Enrichment cases without a cached schema');
    lines.push('');
    lines.push('These types have an `enrichResourceAttributes` case but no cached CFn ' +
      'schema, so their readOnly coverage cannot be verified offline. Refresh the ' +
      'fixture (`node scripts/refresh-cfn-schemas.mjs`) to bring them under the matrix.');
    lines.push('');
    for (const t of report.enrichedWithoutCachedSchema) {
      lines.push(`- \`${t}\``);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === __filename;
};

function loadReport(): EnrichmentCoverageReport {
  const fixtures = loadAllFixtures();
  const { byType: enrichmentByType } = loadEnrichmentSwitch();
  const sdkBacked = loadSdkBackedTypes();
  return buildReport(fixtures, enrichmentByType, sdkBacked);
}

export function loadEnrichmentSwitch(): {
  readonly file: string;
  readonly byType: Map<string, Set<string>>;
} {
  const family = [CC_PROVIDER_FILE, ...companionFiles(CC_PROVIDER_FILE)];
  const { file, byType } = readEnrichmentSwitch(
    family.map((path) => ({ path, source: readFileSync(path, 'utf8') }))
  );
  return { file: relative(repoRoot, file).split(sep).join('/'), byType };
}

export function latentGapMessage(switchFile: string): string {
  return (
    'enrichment-coverage: FAIL — pure-CC latent enrichment gap(s) detected.\n' +
    'Each computed readOnly attribute below is on a type with NO SDK provider,\n' +
    'so the CC-API path is the ONLY path and the attribute would always fall\n' +
    'through the intrinsic resolver to the physicalId. Add an\n' +
    'enrichResourceAttributes case\n' +
    `in ${switchFile}, OR — if it's not-a-gap\n` +
    '(e.g. the attribute IS the primaryIdentifier == physicalId) — add an\n' +
    'ENRICHMENT_ALLOW_LIST entry with a rationale in\n' +
    'scripts/gen-enrichment-coverage.ts.\n\n'
  );
}

export function findLatentGaps(
  report: EnrichmentCoverageReport
): readonly TypeClassification[] {
  return report.types.filter((t) => t.bucket === 'unenriched-computed');
}

function main(): void {
  const checkMode = process.argv.includes('--check');
  const report = loadReport();

  if (checkMode) {
    const gapTypes = findLatentGaps(report);
    if (gapTypes.length > 0) {
      process.stderr.write(latentGapMessage(loadEnrichmentSwitch().file));
      for (const t of gapTypes) {
        process.stderr.write(`  ${t.resourceType}: ${t.gaps.join(', ')}\n`);
      }
      process.exit(1);
    }
    process.stderr.write(
      `enrichment-coverage: OK — ${report.summary.classifiedCount} CC-routable types ` +
        `classified, 0 latent gaps (${report.summary.allowListedTypes} with allow-listed attrs).\n`
    );
    return;
  }

  mkdirSync(dirname(OUT_JSON), { recursive: true });
  atomicWrite(OUT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWrite(OUT_MD, renderMarkdown(report) + '\n');
  process.stderr.write(
    `enrichment-coverage: wrote enrichment-coverage.{json,md} — ` +
      `${report.summary.classifiedCount} classified, ${report.summary.enriched} enriched, ` +
      `${report.summary.noComputedAttr} no-computed-attr, ` +
      `${report.summary.unenrichedGap} latent gap(s), ` +
      `${report.enrichedWithoutCachedSchema.length} enrichment case(s) lacking a cached schema.\n`
  );
}

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`enrichment-coverage: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
