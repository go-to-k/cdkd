/**
 * Codegen + CI critic: the measured table of Cloud Control update paths
 * (go-to-k/cdkd#6676, step 3).
 *
 * Cloud Control applies an update patch on top of its read model, and some
 * services' update APIs refuse a read-model value of a key the patch never
 * touched. Each type measured as refusing needs a per-type helper (or a
 * recorded exemption); the input is `scripts/cc-update-measurements.ts`.
 *
 * Writes `docs/_generated/cc-update-measurements.{json,md}`; `--check` fails
 * (naming the type) on:
 *   (a) generated files out of date;
 *   (b) a `refuses` row with neither `fix` nor `exemption`, or with both;
 *   (c) a row whose `fix` module does not REGISTER the type (the parsed table
 *       keys / `*_TYPE` constants; a commented-out key does not count);
 *   (d) a type a helper module registers that lacks a `refuses` row with that
 *       fix or a clean control linked to that refusal (the reverse direction);
 *   (e) a duplicate type;
 *   (f) zero rows, or a helper module with zero parsed types (a parse that
 *       silently found nothing would make (c) and (d) pass vacuously);
 *   (g) a `*-patch` / `cc-read-back-*` module `cloud-control/update.ts`
 *       REACHES (its relative imports, followed transitively: a helper the
 *       update path imports through another module, go-to-k/cdkd#8168) that
 *       is neither a fix nor in `NOT_READ_MODEL_FIX_MODULES`;
 *   (h) the population (`cc-update-population.ts`, go-to-k/cdkd#7213 /
 *       #8241: every Cloud Control-routed type): a type with no row, no
 *       schema-derived `no-mutable-property` verdict, no frozen
 *       `CC_UPDATE_NOT_YET_MEASURED` entry and no line in the shrink-only
 *       `cc-update-unmeasured-baseline.txt`; an L2-synthesized type in that
 *       baseline; a stale baseline line; a frozen entry that has a row, a
 *       schema verdict or left the population; a frozen length other than its
 *       ceiling; or a population read below its floor.
 * Helper modules are read as TEXT, never imported.
 *
 * Usage:
 *   node --experimental-strip-types scripts/gen-cc-update-measurements.ts          # write
 *   node --experimental-strip-types scripts/gen-cc-update-measurements.ts --check  # verify
 */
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

/**
 * Floors on the population read (go-to-k/cdkd#7213, #8241): a parser that
 * stopped matching the installed `aws-cdk-lib`, or a coverage / registry file
 * read empty, would otherwise find a small population and pass (h) vacuously.
 * Measured at #8241: 311 L2 types; 1,840 Cloud Control-routed types (1,711
 * `tier2` + 129 SDK-provider types with a Cloud Control route), plus 18
 * region-limited types (1,858); 383 of them `no-mutable-property` from the
 * schema.
 */
export const POPULATION_FLOORS = { l2Types: 250, population: 1500, schemaNoMutable: 250 } as const;

export interface PopulationInput {
  /** Every type an `aws-cdk-lib` L2 construct synthesizes (any route). */
  readonly l2Types: ReadonlySet<string>;
  /** Every Cloud Control-routed type (`ccRoutedTypes`). */
  readonly population: readonly string[];
  /**
   * The population types with no SDK provider, which take Cloud Control on
   * every update. Their L2-synthesized part is #7213's population, held to a
   * row or a frozen entry; an SDK-provider type takes Cloud Control only on an
   * SDK-unwired property, so it may wait in the baseline.
   */
  readonly noSdkProvider: ReadonlySet<string>;
  /** Population types whose schema leaves nothing but `Tags` to update. */
  readonly schemaNoMutable: readonly string[];
  readonly rows: readonly CcUpdateMeasurement[];
  /** `CC_UPDATE_NOT_YET_MEASURED`: attempted, blocked, each with its reason. */
  readonly frozen: readonly string[];
  readonly ceiling: number;
  /** The baseline file's `# Ceiling: N`: the most lines it may hold. */
  readonly baselineCeiling: number;
  /** The committed `scripts/cc-update-unmeasured-baseline.txt` types. */
  readonly baseline: readonly string[];
  readonly unparsedL1Files?: readonly string[];
}

/**
 * The baseline split: `kept` (still in the population with no row, no schema
 * verdict and no frozen entry, so still owed a measurement) and `stale` (the
 * rest, and repeats), which the writer drops. The writer never adds a line.
 */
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

/**
 * The ceiling the writer records: only down. Every dropped line lowers it by
 * one, so a type measured in the same change as a hand-added one cannot pass
 * its place on; and it never sits above the kept count, so a refresh that
 * drops lines leaves no room behind. A hand edit that removes a line instead
 * of regenerating is the one swap this cannot see (no base-branch history in
 * the check): the header's "Never add a line" is review-enforced there.
 */
export function nextBaselineCeiling(ceiling: number, kept: number, dropped: number): number {
  return Math.min(ceiling - dropped, kept);
}

/** (h): the population against the table, the schema verdicts, the frozen list and the baseline. */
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
  // Reviewed exceptions only. An excluded probe cannot cover another type.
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
  // The reverse direction: a `no-mutable-property` row the schema does not
  // back (a spec bump added a mutable property, or the capture lost the type)
  // is out of date, unless the row records that the schema has no update
  // handler at all.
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
  // The schema verdict is only as good as the captures: a type measured with
  // an update the schema calls impossible means the derivation misreads it.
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
  // The writer lowers the ceiling with every line it drops, so a hand-added
  // line (or one refilling a dropped one's place) always exceeds it.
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

/**
 * The types a helper module registers, read from its text: the quoted keys of
 * `CC_READ_BACK_EMPTY_KEYS` / `CC_READ_BACK_DEFAULT_PATHS` / `CC_READ_BACK_EXCLUSIVE_KEYS` /
 * `CC_READ_BACK_SHAPE_KEYS`, or the
 * `const X_TYPE = 'AWS::...'` constants.
 */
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
    // An empty table has no `\n};` of its own: the search would run on into a
    // later object of the same file and read its keys.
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

/**
 * Patch helpers `cloud-control/update.ts` imports that are NOT a read-model
 * fix, so they need no measured row. Any other `*-patch` / `cc-read-back-*`
 * module it imports must be a `CcUpdateFix`, so a new per-type helper cannot
 * skip the reverse-direction check.
 */
export const NOT_READ_MODEL_FIX_MODULES: Readonly<Record<string, string>> = {
  'apigwv2-body-import-patch.ts': 'routes an imported HTTP API definition through ReimportApi (#5260)',
  'cc-nested-create-only-patch.ts':
    'preserves nested create-only fields and carries live read-only members on measured block removals',
};

/**
 * The `../<name>.js` / `./<name>.js` patch-helper modules an `update.ts` text
 * imports, as `<name>.ts` (a helper is named `*-patch` or `cc-read-back-*`).
 */
export function importedPatchModules(updateText: string): string[] {
  return [
    ...updateText.matchAll(/from '\.\.?\/((?:[a-z0-9-]+-patch)|(?:cc-read-back-[a-z0-9-]+))\.js'/g),
  ].map((m) => `${m[1]!}.ts`);
}

const HELPER_NAME = /^(?:[a-z0-9-]+-patch|cc-read-back-[a-z0-9-]+)\.ts$/;

/**
 * go-to-k/cdkd#8168: the patch-helper modules (`*-patch.ts`, `cc-read-back-*.ts`,
 * as paths relative to `src/`) reachable from `entry` through RELATIVE `.js` imports followed
 * transitively, so a helper the update path imports through another module
 * (the respelled-strings table, read by the empty-key retry) is paired with its
 * measurement rows like a direct one. In practice the walk reaches nearly all
 * of `src/` (1,567 modules at #8168), so ANY module named like a helper is
 * held to the registries. Paths are relative to `src/`; `read`
 * returns a module's text (`undefined` when there is none), and an import
 * leaving `src/` is not followed. Every relative `.js` specifier counts, single
 * or double quoted: `from`, a side-effect `import`, and a dynamic `import()`.
 */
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
    // A specifier inside a comment or string can name no module: only a file
    // that exists counts.
    if (text === undefined) continue;
    if (path !== entry && HELPER_NAME.test(posix.basename(path))) helpers.push(path);
    for (const m of text.matchAll(/\b(?:from|import)\s*\(?\s*(['"])(\.\.?\/[^'"]+)\.js\1/g)) {
      const next = posix.normalize(posix.join(posix.dirname(path), `${m[2]!}.ts`));
      if (!next.startsWith('../')) queue.push(next);
    }
  }
  return helpers;
}

/**
 * The helper modules `src/provisioning/cloud-control/update.ts` reaches in
 * this checkout ({@link reachablePatchModules} over `src/`): what `--check`'s
 * (g) reads.
 */
export function updatePathHelperModules(srcRoot = resolve(PROVISIONING_DIR, '..')): string[] {
  return reachablePatchModules('provisioning/cloud-control/update.ts', (path) => {
    const file = resolve(srcRoot, path);
    return existsSync(file) ? readFileSync(file, 'utf-8') : undefined;
  });
}

/** Every `--check` failure over the rows, helper module texts and `update.ts` (b-g). */
export function findProblems(
  rows: readonly CcUpdateMeasurement[],
  helperTexts: HelperTexts,
  /**
   * `update.ts`'s text (its direct imports, as basenames), or the modules it
   * reaches as paths relative to `src/` ({@link reachablePatchModules}).
   */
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
    // A reached path is registered only as THE module the registries name,
    // `src/provisioning/<file>`; a same-named one elsewhere is not it.
    const known = new Set<string>(
      typeof updateText === 'string' ? registered : registered.map((f) => `provisioning/${f}`)
    );
    // go-to-k/cdkd#8168: every registered fix must be on the update path, or
    // its table changes nothing (and a reader that stopped following imports
    // transitively would lose the indirect ones).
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
      // The refusal must be in this very helper. A clean probe alone
      // cannot justify registering any type, including the control itself.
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
  /** go-to-k/cdkd#7213 / #8241: the Cloud Control-routed population and how each part is decided. */
  readonly population: {
    readonly types: number;
    readonly measured: number;
    /** No row: the schema leaves nothing but `Tags` to update. */
    readonly schemaNoMutable: readonly string[];
    readonly notYetMeasured: readonly string[];
    /** Lines of `scripts/cc-update-unmeasured-baseline.txt`. */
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
    // A missing baseline fails closed (readFileSync throws): rebuilding it
    // from the population would silently re-baseline every unmeasured type.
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
