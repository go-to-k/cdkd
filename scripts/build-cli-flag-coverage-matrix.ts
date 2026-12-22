#!/usr/bin/env node

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubTree } from './github-links.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

const OPTIONS_FILE = join(REPO_ROOT, 'src/cli/options.ts');
const OPTIONS_DIR = join(REPO_ROOT, 'src/cli/options');
const INTEG_DIR = join(REPO_ROOT, 'tests/integration');
const OUTPUT_JSON = join(REPO_ROOT, 'docs/_generated/cli-flag-coverage.json');
const OUTPUT_MD = join(REPO_ROOT, 'docs/cli-flag-coverage.md');

export interface ParsedFlag {
  long: string[];
  short: string[];
  raw: string;
}

export function parseFlagSpec(spec: string): ParsedFlag {
  // Strip `<...>` before `[...]` so a nested `[<arn>]` leaves no orphan `]`.
  const cleaned = spec
    .replace(/<[^>]*>/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s+\.\.\./g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = cleaned.split(/\s*,\s*/).filter((t) => t.length > 0);
  const long: string[] = [];
  const short: string[] = [];
  for (const t of tokens) {
    const trimmed = t.trim();
    if (trimmed.startsWith('--')) long.push(trimmed);
    else if (trimmed.startsWith('-')) short.push(trimmed);
  }
  return { long, short, raw: spec.trim() };
}

export function parseOptionSpecsFromSource(content: string): string[] {
  const out: string[] = [];
  const re = /new\s+Option\(\s*(['"])((?:\\.|(?!\1).)*?)\1/gs;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    out.push(m[2]);
  }
  return out;
}

export function parseDeclaredFlags(content: string): string[] {
  const specs = parseOptionSpecsFromSource(content);
  const longs = new Set<string>();
  for (const spec of specs) {
    const parsed = parseFlagSpec(spec);
    for (const l of parsed.long) longs.add(l);
  }
  return Array.from(longs).sort();
}

export function listFixtures(integDir: string = INTEG_DIR): string[] {
  if (!existsSync(integDir)) return [];
  return readdirSync(integDir)
    .filter((name) => {
      if (name.startsWith('.')) return false;
      const full = join(integDir, name);
      try {
        return statSync(full).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

function listVerifyShFiles(fixtureDir: string): string[] {
  const out: string[] = [];
  const direct = join(fixtureDir, 'verify.sh');
  if (existsSync(direct) && statSync(direct).isFile()) out.push(direct);
  for (const entry of readdirSync(fixtureDir)) {
    if (!entry.endsWith('.sh')) continue;
    if (entry === 'verify.sh') continue;
    const full = join(fixtureDir, entry);
    if (statSync(full).isFile()) out.push(full);
  }
  return out;
}

/**
 * Only full-line comments are skipped: telling a trailing `# --flag` from `${#var}` or a quoted
 * `#` needs a shell parser.
 */
export function scanFlagsInShellScript(content: string): Set<string> {
  const out = new Set<string>();
  const re = /(--[a-zA-Z][a-zA-Z0-9-]*)/g;
  for (const line of content.split('\n')) {
    if (/^\s*#/.test(line)) continue;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      out.add(m[1]);
    }
  }
  return out;
}

export interface FlagCoverageEntry {
  flag: string;
  integs: string[];
}

export interface FlagCoverageReport {
  declaredFlags: string[];
  covered: FlagCoverageEntry[];
  uncovered: string[];
  unknownFlagsInIntegs: string[];
}

export function listOptionSourceFiles(
  entryFile: string = OPTIONS_FILE,
  dir: string = OPTIONS_DIR
): string[] {
  const out = [entryFile];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.ts')) out.push(full);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

const OPTION_FREE_FILES = new Set(['assume-role.ts']);

export function readDeclaredFlags(
  files: string[] = listOptionSourceFiles(),
  optionFreeFiles: ReadonlySet<string> = OPTION_FREE_FILES
): string[] {
  const all = new Set<string>();
  for (const file of files) {
    const flags = parseDeclaredFlags(readFileSync(file, 'utf8'));
    if (flags.length === 0 && !optionFreeFiles.has(basename(file))) {
      throw new Error(`no \`new Option(\` declaration found in ${file}`);
    }
    for (const f of flags) all.add(f);
  }
  return Array.from(all).sort();
}

function buildReport(): FlagCoverageReport {
  const declaredFlags = readDeclaredFlags();
  const declaredSet = new Set(declaredFlags);

  const perFlag = new Map<string, Set<string>>();
  for (const f of declaredFlags) perFlag.set(f, new Set());
  const unknownFlags = new Set<string>();

  for (const fixture of listFixtures()) {
    const fixtureDir = join(INTEG_DIR, fixture);
    const shFiles = listVerifyShFiles(fixtureDir);
    if (shFiles.length === 0) continue;
    for (const sh of shFiles) {
      const content = readFileSync(sh, 'utf8');
      const flags = scanFlagsInShellScript(content);
      for (const f of flags) {
        if (declaredSet.has(f)) {
          perFlag.get(f)!.add(fixture);
        } else {
          unknownFlags.add(f);
        }
      }
    }
  }

  const covered: FlagCoverageEntry[] = [];
  const uncovered: string[] = [];
  for (const flag of declaredFlags) {
    const integs = Array.from(perFlag.get(flag)!).sort();
    if (integs.length === 0) {
      uncovered.push(flag);
    } else {
      covered.push({ flag, integs });
    }
  }

  return {
    declaredFlags,
    covered,
    uncovered,
    unknownFlagsInIntegs: Array.from(unknownFlags).sort(),
  };
}

function renderMarkdown(report: FlagCoverageReport): string {
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "CLI flag coverage matrix"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# CLI Flag Coverage Matrix');
  lines.push('');
  lines.push(
    '<!-- AUTO-GENERATED by scripts/build-cli-flag-coverage-matrix.ts. Do not hand-edit. -->'
  );
  lines.push('');
  lines.push('Run `vp run cli-flag-coverage` to regenerate.');
  lines.push('');
  lines.push(
    `**${report.covered.length} / ${report.declaredFlags.length} declared CLI flags** appear in at least one \`tests/integration/<name>/verify.sh\` script. ${report.uncovered.length} flags are not exercised by any integ verify.sh.`
  );
  lines.push('');
  lines.push('## Important: this is a VISIBILITY report, not a CI gate');
  lines.push('');
  lines.push(
    'Many cdkd flags are tested at the **unit-test level** rather than via an integ `verify.sh` (`--dry-run`, `--verbose`, `--profile`, etc.) — flagging those as "uncovered" would produce 50%+ false-positive noise, defeating any gate. The "uncovered flags" section below lists flags that no integ shell script mentions; treat it as a question ("does THIS flag warrant a real-AWS test?"), not an answer ("this is a gap").'
  );
  lines.push('');
  lines.push(
    'See the script docstring for the design rationale; the *coverage numbers* here are intentionally not wired to a CI hard-fail (contrast with the provider-coverage matrix in [docs/integ-coverage.md](integ-coverage.md), where a coverage gate IS appropriate because every registered provider is expected to have real-AWS verification). CI does, however, run a *staleness* check on this generated file — `vp run cli-flag-coverage` followed by `git diff --exit-code` — so the matrix cannot silently drift; that guards freshness, not coverage %.'
  );
  lines.push('');
  if (report.uncovered.length > 0) {
    lines.push(`## Flags with no integ verify.sh mention (${report.uncovered.length})`);
    lines.push('');
    lines.push(
      'Reviewer judgment required per flag — many of these are pure-logic flags adequately tested at the unit level.'
    );
    lines.push('');
    for (const f of report.uncovered) {
      lines.push(`- \`${f}\``);
    }
    lines.push('');
  } else {
    lines.push('## Flags with no integ verify.sh mention');
    lines.push('');
    lines.push('_None._ Every declared flag is mentioned in at least one integ verify.sh.');
    lines.push('');
  }

  lines.push(`## Flags exercised by integ verify.sh (${report.covered.length})`);
  lines.push('');
  lines.push('| Flag | Integ Fixture(s) |');
  lines.push('|---|---|');
  for (const entry of report.covered) {
    const fixtures = entry.integs
      .map((f) => `[\`${f}\`](${githubTree(`tests/integration/${f}/`)})`)
      .join('<br>');
    lines.push(`| \`${entry.flag}\` | ${fixtures} |`);
  }
  lines.push('');

  if (report.unknownFlagsInIntegs.length > 0) {
    lines.push(
      `## Long-form flags referenced in integs but NOT declared in src/cli/options.ts (${report.unknownFlagsInIntegs.length})`
    );
    lines.push('');
    lines.push(
      'These are mostly third-party CLI flags (`--query` for `aws` / `--region` for `aws s3 ls` / `--no-paginate` / etc.) OR typos of cdkd flag names. Listed here for visibility — review only if a row matches a cdkd flag with a misspelling.'
    );
    lines.push('');
    const cap = Math.min(200, report.unknownFlagsInIntegs.length);
    for (const f of report.unknownFlagsInIntegs.slice(0, cap)) {
      lines.push(`- \`${f}\``);
    }
    if (report.unknownFlagsInIntegs.length > cap) {
      lines.push('');
      lines.push(
        `_(${report.unknownFlagsInIntegs.length - cap} more entries truncated — see \`docs/_generated/cli-flag-coverage.json\` for the full list.)_`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === __filename;
};

function main(): void {
  const report = buildReport();
  mkdirSync(dirname(OUTPUT_JSON), { recursive: true });
  writeFileSync(OUTPUT_JSON, JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(OUTPUT_MD, renderMarkdown(report), 'utf8');
  const covered = report.covered.length;
  const total = report.declaredFlags.length;
  const uncovered = report.uncovered.length;
  process.stderr.write(
    `cli-flag-coverage: wrote ${basename(OUTPUT_MD)} and ${basename(OUTPUT_JSON)} — ${covered}/${total} flags exercised in integ verify.sh, ${uncovered} not covered\n`
  );
}

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(
      `cli-flag-coverage: failed — ${(err as Error).message}\n`
    );
    process.exit(1);
  }
}
