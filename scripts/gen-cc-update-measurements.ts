import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CC_UPDATE_FIX_MODULES,
  CC_UPDATE_MEASUREMENTS,
  CC_UPDATE_NOT_YET_MEASURED,
  CC_UPDATE_NOT_YET_MEASURED_CEILING,
  type CcUpdateFix,
  type CcUpdateMeasurement,
} from './cc-update-measurements.ts';
import { PROPERTY_COVERAGE_BY_TYPE } from '../src/provisioning/property-coverage.generated.ts';
import {
  l2SynthesizedTypes,
  parseUnmeasuredBaseline,
  readCcRoutedTypes,
  renderUnmeasuredBaseline,
  schemaNoMutableTypes,
  type RegistryPaths,
} from './cc-update-population.ts';
import { escapeCell } from './markdown-table.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const PROVISIONING_DIR = resolve(repoRoot, 'src/provisioning');
const OUT_JSON = resolve(repoRoot, 'docs/_generated/cc-update-measurements.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/cc-update-measurements.md');
const CDK_LIB_ROOT = resolve(repoRoot, 'node_modules/aws-cdk-lib');
const BASELINE_FILE = resolve(repoRoot, 'scripts/cc-update-unmeasured-baseline.txt');
const registryCapture = (name: string): string =>
  resolve(repoRoot, `tests/fixtures/cfn-registry-${name}.json`);

export const POPULATION_FLOORS = { l2Types: 250, population: 1500, schemaNoMutable: 250 } as const;

export interface PopulationInput {
  readonly l2Types: ReadonlySet<string>;
  readonly population: readonly string[];
  readonly noSdkProvider: ReadonlySet<string>;
  readonly schemaNoMutable: readonly string[];
  readonly rows: readonly CcUpdateMeasurement[];
  readonly frozen: readonly string[];
  readonly ceiling: number;
  readonly baselineCeiling: number;
  readonly baseline: readonly string[];
  readonly unparsedL1Files?: readonly string[];
}

export function reconcileUnmeasuredBaseline(
  input: Pick<PopulationInput, 'population' | 'schemaNoMutable' | 'rows' | 'frozen' | 'baseline'>
): { kept: string[]; stale: string[] } {
  const owed = new Set(input.population);
  for (const t of input.schemaNoMutable) owed.delete(t);
  for (const r of input.rows) if (r.result !== 'not-measured') owed.delete(r.type);
  for (const t of input.frozen) owed.delete(t);
  const kept: string[] = [];
  const stale: string[] = [];
  const seen = new Set<string>();
  for (const type of input.baseline) {
    if (owed.has(type) && !seen.has(type)) kept.push(type);
    else stale.push(type);
    seen.add(type);
  }
  return { kept: kept.sort(), stale };
}

/** The ceiling only goes down, one per dropped line, so a freed baseline place cannot be refilled. */
export function nextBaselineCeiling(ceiling: number, kept: number, dropped: number): number {
  return Math.min(ceiling - dropped, kept);
}

export function findPopulationProblems(input: PopulationInput): string[] {
  const { l2Types, population, noSdkProvider, schemaNoMutable, rows, frozen, ceiling, baseline } =
    input;
  const problems: string[] = [];
  for (const file of input.unparsedL1Files ?? []) {
    problems.push(
      `population: aws-cdk-lib/${file} declares a resource type the L1 parse did not read (a new compiled shape? update scripts/cc-update-population.ts)`
    );
  }
  if (l2Types.size < POPULATION_FLOORS.l2Types) {
    problems.push(
      `population: read ${l2Types.size} L2-synthesized types, below the floor ${POPULATION_FLOORS.l2Types} (parser out of date with aws-cdk-lib?)`
    );
  }
  if (population.length < POPULATION_FLOORS.population) {
    problems.push(
      `population: ${population.length} Cloud Control-routed types, below the floor ${POPULATION_FLOORS.population}`
    );
  }
  if (schemaNoMutable.length < POPULATION_FLOORS.schemaNoMutable) {
    problems.push(
      `population: ${schemaNoMutable.length} types with no mutable property read from the registry captures, below the floor ${POPULATION_FLOORS.schemaNoMutable} (capture shape changed?)`
    );
  }
  const excludedTypes = new Set([
    'AWS::AppSync::DomainName',
    'AWS::AppSync::DomainNameApiAssociation',
    'AWS::CertificateManager::Certificate',
    'AWS::EC2::ClientVpnEndpoint',
    'AWS::Glue::Catalog',
    'AWS::IAM::WorkloadIdentityProvider',
    'AWS::ServiceCatalog::PortfolioShare',
    'AWS::ODB::AutonomousDatabaseBackup',
    'AWS::ResilienceHubV2::TestTemplate',
    'AWS::SSO::TrustedTokenIssuer',
  ]);
  const measured = new Set(rows.filter(isMeasured).map((r) => r.type));
  const derived = new Set(schemaNoMutable);
  const inPopulation = new Set(population);
  const frozenSet = new Set(frozen);
  const baselineSet = new Set(baseline);
  const excluded = new Set<string>();
  for (const row of rows) {
    if ((row.result === 'clean' || row.result === 'refuses') && !isMeasured(row)) {
      problems.push(`${row.type}: ${row.result} requires a measurement date`);
    }
    if (row.result !== 'excluded') continue;
    if (row.measured || !row.note?.trim() || row.fix || row.exemption || row.noUpdateHandler ||
        !inPopulation.has(row.type) || derived.has(row.type) || frozenSet.has(row.type) ||
        !excludedTypes.has(row.type)) {
      problems.push(`${row.type}: invalid or stale measurement exclusion`);
    } else {
      excluded.add(row.type);
    }
  }
  for (const type of population) {
    if (measured.has(type) || derived.has(type) || frozenSet.has(type) || excluded.has(type)) continue;
    if (!baselineSet.has(type)) {
      problems.push(
        `${type}: routed through Cloud Control, but not measured and not derivable from its schema — measure its update and add a row (see the header of scripts/cc-update-measurements.ts)`
      );
    } else if (l2Types.has(type) && noSdkProvider.has(type)) {
      problems.push(
        `${type}: synthesized by an aws-cdk-lib L2 construct and always routed through Cloud Control, so it may not wait in scripts/cc-update-unmeasured-baseline.txt — measure its update and add a row before the aws-cdk-lib bump merges`
      );
    }
  }
  for (const row of rows) {
    if (
      row.result === 'no-mutable-property' &&
      row.noUpdateHandler !== true &&
      inPopulation.has(row.type) &&
      !derived.has(row.type)
    ) {
      problems.push(
        `${row.type}: recorded 'no-mutable-property', but its schema (or the capture's lack of one) does not show nothing but Tags to update — measure an update, or set noUpdateHandler if the schema has no update handler`
      );
    }
  }
  for (const row of rows) {
    if (derived.has(row.type) && (row.result === 'clean' || row.result === 'refuses')) {
      problems.push(
        `${row.type}: measured '${row.result}', but its schema leaves nothing but Tags to update — the schema derivation in scripts/cc-update-population.ts misreads this type`
      );
    }
  }
  for (const type of reconcileUnmeasuredBaseline(input).stale) {
    problems.push(
      `${type}: stale line in scripts/cc-update-unmeasured-baseline.txt (measured, derived from its schema, frozen, repeated, or no longer Cloud Control-routed) — run \`vp run gen:cc-update-measurements\``
    );
  }
  for (const type of frozen) {
    if (measured.has(type)) {
      problems.push(`${type}: has a measurement row — remove it from CC_UPDATE_NOT_YET_MEASURED and lower the ceiling`);
    } else if (!inPopulation.has(type)) {
      problems.push(`${type}: no longer in the population — remove it from CC_UPDATE_NOT_YET_MEASURED and lower the ceiling`);
    } else if (derived.has(type)) {
      problems.push(`${type}: its schema leaves nothing to update — remove it from CC_UPDATE_NOT_YET_MEASURED and lower the ceiling`);
    }
  }
  if (baseline.length > input.baselineCeiling) {
    problems.push(
      `scripts/cc-update-unmeasured-baseline.txt has ${baseline.length} lines, above its ceiling ${input.baselineCeiling} — the baseline only shrinks: measure the type instead, never raise the ceiling`
    );
  }
  if (frozenSet.size !== frozen.length) problems.push('CC_UPDATE_NOT_YET_MEASURED: duplicate entry');
  if (frozen.length !== ceiling) {
    problems.push(
      `CC_UPDATE_NOT_YET_MEASURED has ${frozen.length} entries, the ceiling is ${ceiling} — the list only shrinks: lower the ceiling with it, never raise it`
    );
  }
  return problems;
}

export type HelperTexts = Readonly<Record<CcUpdateFix, string>>;

function isMeasured(row: CcUpdateMeasurement): boolean {
  return row.result === 'no-mutable-property' ||
    ((row.result === 'clean' || row.result === 'refuses') && /^\d{4}-\d{2}-\d{2}$/.test(row.measured));
}

const RESULTS: readonly CcUpdateMeasurement['result'][] = [
  'clean',
  'refuses',
  'no-mutable-property',
  'not-measured',
  'excluded',
];

export function parseHelperTypes(fix: CcUpdateFix, text: string): string[] {
  const table = (
    {
      'cc-read-back-empty-keys': 'CC_READ_BACK_EMPTY_KEYS',
      'cc-read-back-default-paths': 'CC_READ_BACK_DEFAULT_PATHS',
      'cc-read-back-exclusive-keys': 'CC_READ_BACK_EXCLUSIVE_KEYS',
      'cc-read-back-respelled-strings': 'CC_READ_BACK_RESPELLED_KEYS',
      'cc-read-back-shape-keys': 'CC_READ_BACK_SHAPE_KEYS',
    } as Partial<Record<CcUpdateFix, string>>
  )[fix];
  if (table) {
    const start = text.indexOf(`export const ${table}`);
    const open = start < 0 ? -1 : text.indexOf('= {', start);
    // An empty table has no `\n};` of its own: searching on would read a later object's keys.
    if (open < 0 || text.startsWith('= {}', open)) return [];
    const close = text.indexOf('\n};', open);
    if (close < 0) return [];
    return [...text.slice(open, close).matchAll(/^ {2}'(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+)'\s*:/gm)].map(
      (m) => m[1]!
    );
  }
  return [...text.matchAll(/^const \w+_TYPE\s*=\s*'(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+)'/gm)].map(
    (m) => m[1]!
  );
}

export const NOT_READ_MODEL_FIX_MODULES: Readonly<Record<string, string>> = {
  'apigwv2-body-import-patch.ts': 'routes an imported HTTP API definition through ReimportApi (#5260)',
  'cc-nested-create-only-patch.ts':
    'preserves nested create-only fields and carries live read-only members on measured block removals',
};

export function importedPatchModules(updateText: string): string[] {
  return [
    ...updateText.matchAll(/from '\.\.?\/((?:[a-z0-9-]+-patch)|(?:cc-read-back-[a-z0-9-]+))\.js'/g),
  ].map((m) => `${m[1]!}.ts`);
}

const HELPER_NAME = /^(?:[a-z0-9-]+-patch|cc-read-back-[a-z0-9-]+)\.ts$/;

export function reachablePatchModules(
  entry: string,
  read: (path: string) => string | undefined
): string[] {
  const seen = new Set<string>();
  const helpers: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = read(path);
    // The regex also matches specifiers in comments and strings, so a missing file is skipped, not
    // an error.
    if (text === undefined) continue;
    if (path !== entry && HELPER_NAME.test(posix.basename(path))) helpers.push(path);
    for (const m of text.matchAll(/\b(?:from|import)\s*\(?\s*(['"])(\.\.?\/[^'"]+)\.js\1/g)) {
      const next = posix.normalize(posix.join(posix.dirname(path), `${m[2]!}.ts`));
      if (!next.startsWith('../')) queue.push(next);
    }
  }
  return helpers;
}

export function updatePathHelperModules(srcRoot = resolve(PROVISIONING_DIR, '..')): string[] {
  return reachablePatchModules('provisioning/cloud-control/update.ts', (path) => {
    const file = resolve(srcRoot, path);
    return existsSync(file) ? readFileSync(file, 'utf-8') : undefined;
  });
}

export function findProblems(
  rows: readonly CcUpdateMeasurement[],
  helperTexts: HelperTexts,
  updateText?: string | readonly string[]
): string[] {
  const problems: string[] = [];
  if (updateText !== undefined) {
    const imported =
      typeof updateText === 'string' ? importedPatchModules(updateText) : [...updateText];
    if (imported.length === 0) problems.push('cloud-control/update.ts: parsed zero patch-helper imports');
    const registered = [
      ...Object.values(CC_UPDATE_FIX_MODULES),
      ...Object.keys(NOT_READ_MODEL_FIX_MODULES),
    ];
    const known = new Set<string>(
      typeof updateText === 'string' ? registered : registered.map((f) => `provisioning/${f}`)
    );
    for (const file of Object.values(CC_UPDATE_FIX_MODULES)) {
      const want = typeof updateText === 'string' ? file : `provisioning/${file}`;
      if (imported.length > 0 && !imported.includes(want)) {
        problems.push(`cloud-control/update.ts does not reach the registered fix ${file}`);
      }
    }
    for (const module of imported) {
      if (!known.has(module) && typeof updateText !== 'string' && registered.includes(posix.basename(module))) {
        problems.push(
          `cloud-control/update.ts reaches ${module}, named like the registered src/provisioning/${posix.basename(module)} but not it: rename it or register it`
        );
      } else if (!known.has(module)) {
        problems.push(
          `cloud-control/update.ts reaches ${module} (directly or transitively): register it in CC_UPDATE_FIX_MODULES or NOT_READ_MODEL_FIX_MODULES`
        );
      }
    }
  }
  if (rows.length === 0) problems.push('no measurement rows parsed');
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.type)) problems.push(`${row.type}: duplicate row`);
    seen.add(row.type);
    if (row.result === 'refuses') {
      if (!row.fix && !row.exemption) {
        problems.push(`${row.type}: refuses but has neither a fix nor an exemption`);
      }
      if (row.fix && row.exemption) {
        problems.push(`${row.type}: refuses with both a fix and an exemption — keep one`);
      }
    }
    if (row.sharesFixWith !== undefined) {
      const sibling = rows.find((r) => r.type === row.sharesFixWith);
      if (row.result !== 'clean' || !isMeasured(row) || row.fix || row.exemption ||
          sibling?.result !== 'refuses' || !isMeasured(sibling) || !sibling.fix ||
          !parseHelperTypes(sibling.fix, helperTexts[sibling.fix] ?? '').includes(row.type)) {
        problems.push(`${row.type}: a clean control must share a helper with a measured refusal (${row.sharesFixWith})`);
      }
    }
    if (row.fix) {
      const text = helperTexts[row.fix];
      if (text === undefined) {
        problems.push(`${row.type}: fix '${row.fix}' is not a registered fix`);
      } else if (!parseHelperTypes(row.fix, text).includes(row.type)) {
        problems.push(`${row.type}: fix module ${CC_UPDATE_FIX_MODULES[row.fix]} does not name the type`);
      }
    }
  }
  for (const fix of Object.keys(CC_UPDATE_FIX_MODULES) as CcUpdateFix[]) {
    const types = parseHelperTypes(fix, helperTexts[fix] ?? '');
    if (types.length === 0) {
      problems.push(`${CC_UPDATE_FIX_MODULES[fix]}: parsed zero types (parser out of date?)`);
    }
    for (const type of types) {
      const row = rows.find((r) => r.type === type);
      if (row?.result === 'clean' && row.sharesFixWith &&
          rows.some((r) => r.type === row.sharesFixWith && r.result === 'refuses' && r.fix === fix)) continue;
      if (!row || row.result !== 'refuses' || row.fix !== fix) {
        problems.push(
          `${type}: registered in ${CC_UPDATE_FIX_MODULES[fix]} but has no 'refuses' row with fix '${fix}'`
        );
      }
    }
  }
  return problems;
}

export interface CcUpdateReport {
  readonly summary: Readonly<Record<CcUpdateMeasurement['result'] | 'types', number>>;
  readonly rows: readonly CcUpdateMeasurement[];
  readonly population: {
    readonly types: number;
    readonly measured: number;
    readonly schemaNoMutable: readonly string[];
    readonly notYetMeasured: readonly string[];
    readonly unmeasuredBaseline: number;
  };
}

export function buildReport(
  rows: readonly CcUpdateMeasurement[],
  population: readonly string[] = [],
  frozen: readonly string[] = [],
  schemaNoMutable: readonly string[] = [],
  baseline: readonly string[] = []
): CcUpdateReport {
  const sorted = [...rows].sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
  const summary = { types: sorted.length } as Record<CcUpdateMeasurement['result'] | 'types', number>;
  for (const result of RESULTS) summary[result] = sorted.filter((r) => r.result === result).length;
  const measuredTypes = new Set(
    sorted.filter(isMeasured).map((r) => r.type)
  );
  return {
    summary,
    rows: sorted,
    population: {
      types: population.length,
      measured: population.filter((t) => measuredTypes.has(t)).length,
      schemaNoMutable: schemaNoMutable.filter((t) => !measuredTypes.has(t)).sort(),
      notYetMeasured: [...frozen].sort(),
      unmeasuredBaseline: baseline.length,
    },
  };
}

export function renderMarkdown(report: CcUpdateReport): string {
  const lines: string[] = [
    '---',
    'title: "Cloud Control update measurements"',
    'unlisted: true',
    '---',
    '',
    '# Cloud Control update measurements',
    '',
    '<!-- AUTO-GENERATED by scripts/gen-cc-update-measurements.ts — DO NOT EDIT BY HAND. -->',
    '<!-- Regenerate: `vp run gen:cc-update-measurements`. -->',
    '',
    'Cloud Control-routed types measured against real AWS: one property served by the ' +
      "service's main update call changed, plus a `drift --revert`. A `clean` row proves only " +
      "that the probed property's API accepted the read model (go-to-k/cdkd#6676). Edit " +
      '`scripts/cc-update-measurements.ts`.',
    '',
    '## Summary',
    '',
    `- Types: **${report.summary.types}**`,
    ...RESULTS.map((r) => `- ${r}: **${report.summary[r]}**`),
    '',
    '## Population',
    '',
    'Every Cloud Control-routed type: no SDK provider, or an SDK provider whose resources ' +
      'auto-route through Cloud Control on an SDK-unwired property ' +
      '(`scripts/cc-update-population.ts`, go-to-k/cdkd#7213, #8241). `--check` fails on one ' +
      'with no row, no schema verdict, no frozen entry and no line in ' +
      '`scripts/cc-update-unmeasured-baseline.txt`; the frozen list and the baseline only shrink, ' +
      'and a type with no SDK provider that an `aws-cdk-lib` L2 construct synthesizes may not ' +
      'wait in the baseline.',
    '',
    `- Population: **${report.population.types}**`,
    `- Measured: **${report.population.measured}**`,
    `- Excluded from measurement (see each row for the missing prerequisite): **${report.summary.excluded}**`,
    `- No mutable property, read from the schema (no row): **${report.population.schemaNoMutable.length}**`,
    `- Not yet measured, attempted (frozen): **${report.population.notYetMeasured.length}**`,
    `- Not yet measured (baseline): **${report.population.unmeasuredBaseline}**`,
    '',
    ...(report.population.notYetMeasured.length ? [
      '<details><summary>Not yet measured, attempted</summary>',
      '',
      ...report.population.notYetMeasured.map((t) => `- ${t}`),
      '',
      '</details>',
      '',
    ] : []),
    '<details><summary>No mutable property, read from the schema</summary>',
    '',
    'Every top-level property except the tag list (`AccessPointTags` on EFS access points, `Tags` elsewhere) is create-only or read-only in the committed registry ' +
      'captures, so there is no update to probe.',
    '',
    ...report.population.schemaNoMutable.map((t) => `- ${t}`),
    '',
    '</details>',
    '',
    '## Table',
    '',
    '| Type | Result | Probe | Fix / exemption | Issue | Measured | Note |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of report.rows) {
    const fix = r.sharesFixWith ? `Shared with ${r.sharesFixWith}` : r.fix ? `\`${r.fix}\`` : (r.exemption ?? '');
    lines.push(
      `| ${escapeCell(r.type)} | ${r.result} | ${escapeCell(r.probe)} | ${escapeCell(fix)} | ` +
        `#${r.issue} | ${r.measured} | ${escapeCell(r.note ?? '')} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

function loadHelperTexts(): HelperTexts {
  const texts = {} as Record<CcUpdateFix, string>;
  for (const [fix, file] of Object.entries(CC_UPDATE_FIX_MODULES) as [CcUpdateFix, string][]) {
    texts[fix] = readFileSync(resolve(PROVISIONING_DIR, file), 'utf-8');
  }
  return texts;
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

interface PopulationRead {
  l2Types: Set<string>;
  population: string[];
  noSdkProvider: Set<string>;
  schemaNoMutable: string[];
  baseline: string[];
  baselineCeiling: number;
  unparsedL1Files: string[];
}

function readPopulation(): PopulationRead {
  const l2 = l2SynthesizedTypes(CDK_LIB_ROOT);
  const capture = (name: string): RegistryPaths =>
    (JSON.parse(readFileSync(registryCapture(name), 'utf-8')) as { types: RegistryPaths }).types;
  const topLevel = capture('top-level-properties');
  const population = readCcRoutedTypes(repoRoot, PROPERTY_COVERAGE_BY_TYPE);
  return {
    l2Types: l2.types,
    population,
    noSdkProvider: new Set(population.filter((t) => !PROPERTY_COVERAGE_BY_TYPE.has(t))),
    schemaNoMutable: schemaNoMutableTypes(
      population,
      topLevel,
      capture('create-only-paths'),
      capture('read-only-paths')
    ),
    // A missing baseline must fail: rebuilding it from the population would silently re-baseline
    // every unmeasured type.
    ...(({ types, ceiling }) => ({ baseline: types, baselineCeiling: ceiling }))(
      parseUnmeasuredBaseline(readFileSync(BASELINE_FILE, 'utf-8'))
    ),
    unparsedL1Files: l2.unparsedL1Files,
  };
}

function main(): void {
  const read = readPopulation();
  const { kept, stale } = reconcileUnmeasuredBaseline({
    ...read,
    rows: CC_UPDATE_MEASUREMENTS,
    frozen: CC_UPDATE_NOT_YET_MEASURED,
  });
  const report = buildReport(
    CC_UPDATE_MEASUREMENTS,
    read.population,
    CC_UPDATE_NOT_YET_MEASURED,
    read.schemaNoMutable,
    kept
  );
  const json = JSON.stringify(report, null, 2) + '\n';
  const md = renderMarkdown(report) + '\n';
  const baselineText = renderUnmeasuredBaseline(kept, nextBaselineCeiling(read.baselineCeiling, kept.length, stale.length));
  if (process.argv.includes('--check')) {
    const problems = findProblems(
      CC_UPDATE_MEASUREMENTS,
      loadHelperTexts(),
      updatePathHelperModules()
    );
    problems.push(
      ...findPopulationProblems({
        ...read,
        rows: CC_UPDATE_MEASUREMENTS,
        frozen: CC_UPDATE_NOT_YET_MEASURED,
        ceiling: CC_UPDATE_NOT_YET_MEASURED_CEILING,
      })
    );
    for (const [path, want] of [
      [OUT_JSON, json],
      [OUT_MD, md],
      [BASELINE_FILE, baselineText],
    ] as const) {
      if (!existsSync(path) || readFileSync(path, 'utf-8') !== want) {
        problems.push(`${path}: stale — run \`vp run gen:cc-update-measurements\``);
      }
    }
    if (problems.length > 0) {
      process.stderr.write(
        'cc-update-measurements: FAIL\n' + problems.map((p) => `  ${p}\n`).join('')
      );
      process.exit(1);
    }
    process.stderr.write(
      `cc-update-measurements: OK — ${report.summary.types} types, ` +
        `${report.summary.refuses} refusing, all with a registered fix or exemption; ` +
        `${report.population.types} Cloud Control-routed, ${kept.length} in the unmeasured baseline.\n`
    );
    return;
  }
  mkdirSync(dirname(OUT_JSON), { recursive: true });
  atomicWrite(OUT_JSON, json);
  atomicWrite(OUT_MD, md);
  atomicWrite(BASELINE_FILE, baselineText);
  process.stderr.write(
    `cc-update-measurements: wrote cc-update-measurements.{json,md} — ${report.summary.types} types; ` +
      `${kept.length} in the unmeasured baseline (${read.baseline.length - kept.length} dropped).\n`
  );
}

const isMainModule = (): boolean =>
  Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename;

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`cc-update-measurements: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
