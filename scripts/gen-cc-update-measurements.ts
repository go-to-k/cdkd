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
 *       fix (the reverse direction);
 *   (e) a duplicate type;
 *   (f) zero rows, or a helper module with zero parsed types (a parse that
 *       silently found nothing would make (c) and (d) pass vacuously);
 *   (g) a `*-patch` / `cc-read-back-*` module `cloud-control/update.ts`
 *       REACHES (its relative imports, followed transitively: a helper the
 *       update path imports through another module, go-to-k/cdkd#8168) that
 *       is neither a fix nor in `NOT_READ_MODEL_FIX_MODULES`;
 *   (h) the population (`cc-update-population.ts`, go-to-k/cdkd#7213): a type
 *       in neither the table nor the frozen `CC_UPDATE_NOT_YET_MEASURED`, a
 *       frozen entry that has a row or left the population, a frozen length
 *       other than its ceiling, or a population read below its floor.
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
import { ccUpdatePopulation, l2SynthesizedTypes } from './cc-update-population.ts';
import { escapeCell } from './markdown-table.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const PROVISIONING_DIR = resolve(repoRoot, 'src/provisioning');
const OUT_JSON = resolve(repoRoot, 'docs/_generated/cc-update-measurements.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/cc-update-measurements.md');
const CDK_LIB_ROOT = resolve(repoRoot, 'node_modules/aws-cdk-lib');
const PROVIDER_COVERAGE = resolve(repoRoot, 'docs/_generated/provider-coverage.json');

/**
 * Floors on the population read (go-to-k/cdkd#7213): a parser that stopped
 * matching the installed `aws-cdk-lib` would otherwise find a small or empty
 * population and pass (h) vacuously. Measured on aws-cdk-lib 2.276.0: 311 L2
 * types, 181 of them Cloud Control-routed.
 */
export const POPULATION_FLOORS = { l2Types: 250, population: 140 } as const;

/** (h): the population against the table and the frozen list. */
export function findPopulationProblems(
  l2TypeCount: number,
  population: readonly string[],
  rows: readonly CcUpdateMeasurement[],
  frozen: readonly string[],
  ceiling: number,
  unparsedL1Files: readonly string[] = []
): string[] {
  const problems: string[] = [];
  for (const file of unparsedL1Files) {
    problems.push(
      `population: aws-cdk-lib/${file} declares a resource type the L1 parse did not read (a new compiled shape? update scripts/cc-update-population.ts)`
    );
  }
  if (l2TypeCount < POPULATION_FLOORS.l2Types) {
    problems.push(
      `population: read ${l2TypeCount} L2-synthesized types, below the floor ${POPULATION_FLOORS.l2Types} (parser out of date with aws-cdk-lib?)`
    );
  }
  if (population.length < POPULATION_FLOORS.population) {
    problems.push(
      `population: ${population.length} Cloud Control-routed types, below the floor ${POPULATION_FLOORS.population}`
    );
  }
  const measured = new Set(rows.map((r) => r.type));
  const inPopulation = new Set(population);
  const frozenSet = new Set(frozen);
  for (const type of population) {
    if (!measured.has(type) && !frozenSet.has(type)) {
      problems.push(
        `${type}: synthesized by an aws-cdk-lib L2 construct and routed through Cloud Control, but not measured — measure its update and add a row (see the header of scripts/cc-update-measurements.ts)`
      );
    }
  }
  for (const type of frozen) {
    if (measured.has(type)) {
      problems.push(`${type}: has a measurement row — remove it from CC_UPDATE_NOT_YET_MEASURED and lower the ceiling`);
    } else if (!inPopulation.has(type)) {
      problems.push(`${type}: no longer in the population — remove it from CC_UPDATE_NOT_YET_MEASURED and lower the ceiling`);
    }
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

const RESULTS: readonly CcUpdateMeasurement['result'][] = [
  'clean',
  'refuses',
  'no-mutable-property',
  'not-measured',
];

/**
 * The types a helper module registers, read from its text: the quoted keys of
 * `CC_READ_BACK_EMPTY_KEYS` / `CC_READ_BACK_DEFAULT_PATHS` / `CC_READ_BACK_EXCLUSIVE_KEYS`, or the
 * `const X_TYPE = 'AWS::...'` constants.
 */
export function parseHelperTypes(fix: CcUpdateFix, text: string): string[] {
  const table = (
    {
      'cc-read-back-empty-keys': 'CC_READ_BACK_EMPTY_KEYS',
      'cc-read-back-default-paths': 'CC_READ_BACK_DEFAULT_PATHS',
      'cc-read-back-exclusive-keys': 'CC_READ_BACK_EXCLUSIVE_KEYS',
      'cc-read-back-respelled-strings': 'CC_READ_BACK_RESPELLED_KEYS',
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
  'cc-nested-create-only-patch.ts': 'type-generic nested create-only handling, read from the schema',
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
  /** go-to-k/cdkd#7213: the L2 population and its frozen unmeasured part. */
  readonly population: {
    readonly types: number;
    readonly measured: number;
    readonly notYetMeasured: readonly string[];
  };
}

export function buildReport(
  rows: readonly CcUpdateMeasurement[],
  population: readonly string[] = [],
  frozen: readonly string[] = []
): CcUpdateReport {
  const sorted = [...rows].sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
  const summary = { types: sorted.length } as Record<CcUpdateMeasurement['result'] | 'types', number>;
  for (const result of RESULTS) summary[result] = sorted.filter((r) => r.result === result).length;
  const measuredTypes = new Set(sorted.map((r) => r.type));
  return {
    summary,
    rows: sorted,
    population: {
      types: population.length,
      measured: population.filter((t) => measuredTypes.has(t)).length,
      notYetMeasured: [...frozen].sort(),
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
    'Every Cloud Control-routed type an `aws-cdk-lib` L2 construct synthesizes ' +
      '(`scripts/cc-update-population.ts`, go-to-k/cdkd#7213). `--check` fails on one ' +
      'in neither the table nor the frozen not-yet-measured list below, which only shrinks.',
    '',
    `- Population: **${report.population.types}**`,
    `- Measured: **${report.population.measured}**`,
    `- Not yet measured (frozen): **${report.population.notYetMeasured.length}**`,
    '',
    '<details><summary>Not yet measured</summary>',
    '',
    ...report.population.notYetMeasured.map((t) => `- ${t}`),
    '',
    '</details>',
    '',
    '## Table',
    '',
    '| Type | Result | Probe | Fix / exemption | Issue | Measured | Note |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of report.rows) {
    const fix = r.fix ? `\`${r.fix}\`` : (r.exemption ?? '');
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

function readPopulation(): {
  l2TypeCount: number;
  population: string[];
  unparsedL1Files: string[];
} {
  const l2 = l2SynthesizedTypes(CDK_LIB_ROOT);
  const tier2 = (JSON.parse(readFileSync(PROVIDER_COVERAGE, 'utf-8')) as { tier2: string[] }).tier2;
  return {
    l2TypeCount: l2.types.size,
    population: ccUpdatePopulation(l2.types, tier2),
    unparsedL1Files: l2.unparsedL1Files,
  };
}

function main(): void {
  const { l2TypeCount, population, unparsedL1Files } = readPopulation();
  const report = buildReport(CC_UPDATE_MEASUREMENTS, population, CC_UPDATE_NOT_YET_MEASURED);
  const json = JSON.stringify(report, null, 2) + '\n';
  const md = renderMarkdown(report) + '\n';
  if (process.argv.includes('--check')) {
    const problems = findProblems(
      CC_UPDATE_MEASUREMENTS,
      loadHelperTexts(),
      updatePathHelperModules()
    );
    problems.push(
      ...findPopulationProblems(
        l2TypeCount,
        population,
        CC_UPDATE_MEASUREMENTS,
        CC_UPDATE_NOT_YET_MEASURED,
        CC_UPDATE_NOT_YET_MEASURED_CEILING,
        unparsedL1Files
      )
    );
    for (const [path, want] of [
      [OUT_JSON, json],
      [OUT_MD, md],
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
        `${report.summary.refuses} refusing, all with a registered fix or exemption.\n`
    );
    return;
  }
  mkdirSync(dirname(OUT_JSON), { recursive: true });
  atomicWrite(OUT_JSON, json);
  atomicWrite(OUT_MD, md);
  process.stderr.write(
    `cc-update-measurements: wrote cc-update-measurements.{json,md} — ${report.summary.types} types.\n`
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
