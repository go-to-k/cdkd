/**
 * Do not require equal floors across fixtures: Dependabot bumps `aws-cdk-lib` one directory at a
 * time.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';

export const TEMPLATE_REL = join('.claude', 'skills', 'new-integ', 'SKILL.md');

export const INTEG_ROOT_REL = join('tests', 'integration');

export const FLOORS = {
  fixtures: 250,
  declaringFixtures: 250,
} as const;

export type FloorOperator = '^' | '~' | '=';

export interface ParsedFloor {
  operator: FloorOperator;
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

export interface FixtureFloor {
  fixture: string;
  spec: string;
  floor: ParsedFloor;
}

export interface Refusal {
  where: string;
  reason: string;
}

export interface FloorReport {
  fixtures: number;
  declaringFixtures: number;
  distinctFloors: string[];
  minFloor: ParsedFloor | null;
  templateFloor: ParsedFloor | null;
  refusals: Refusal[];
  violations: string[];
}

/**
 * Null means the floor is undecidable: the caller must refuse, never skip, so the spec is not
 * silently dropped from the minimum.
 */
export function parseFloor(spec: string): ParsedFloor | null {
  const m = /^([\^~]?)(\d+)\.(\d+)\.(\d+)$/.exec(spec.trim());
  if (!m) return null;
  return {
    operator: (m[1] || '=') as FloorOperator,
    major: Number(m[2]),
    minor: Number(m[3]),
    patch: Number(m[4]),
    raw: spec.trim(),
  };
}

export function compareFloors(a: ParsedFloor, b: ParsedFloor): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function extractTemplateFloor(markdown: string): ParsedFloor | null {
  return extractTemplateFloorDetailed(markdown).floor;
}

export interface TemplateExtraction {
  floor: ParsedFloor | null;
  matches: number;
  spec: string | null;
}

export function extractTemplateFloorDetailed(markdown: string): TemplateExtraction {
  const matches = [...markdown.matchAll(/"aws-cdk-lib"\s*:\s*"([^"]+)"/g)];
  if (matches.length !== 1) return { floor: null, matches: matches.length, spec: null };
  const spec = matches[0][1];
  return { floor: parseFloor(spec), matches: 1, spec };
}

export type DeclaredSpec =
  | { kind: 'found'; spec: string }
  | { kind: 'absent' }
  | { kind: 'malformed'; why: string };

export function declaredSpec(manifest: unknown): DeclaredSpec {
  if (manifest === null) return { kind: 'malformed', why: 'manifest is null' };
  if (Array.isArray(manifest)) return { kind: 'malformed', why: 'manifest is a JSON array' };
  if (typeof manifest !== 'object') {
    return { kind: 'malformed', why: `manifest is not a JSON object (got ${typeof manifest})` };
  }

  const m = manifest as Record<string, unknown>;
  // A malformed bucket must not short-circuit: a later bucket may still hold a valid spec.
  const problems: string[] = [];
  for (const bucket of ['dependencies', 'devDependencies']) {
    if (!(bucket in m)) continue;
    const deps = m[bucket];
    if (typeof deps !== 'object' || deps === null || Array.isArray(deps)) {
      problems.push(`"${bucket}" is not a JSON object`);
      continue;
    }
    if (!('aws-cdk-lib' in (deps as Record<string, unknown>))) continue;
    const spec = (deps as Record<string, unknown>)['aws-cdk-lib'];
    if (typeof spec !== 'string') {
      problems.push(`"${bucket}"."aws-cdk-lib" is not a string`);
      continue;
    }
    return { kind: 'found', spec };
  }
  if (problems.length > 0) return { kind: 'malformed', why: problems.join('; ') };
  return { kind: 'absent' };
}

export interface CheckOptions {
  integRoot: string;
  templatePath: string;
  repoRoot?: string;
}

/**
 * Derive every printed path label from the path actually read; --integ-root / --template can point
 * elsewhere.
 */
function label(repoRoot: string, path: string): string {
  const rel = relative(repoRoot, path);
  const escapes = rel === '..' || rel.startsWith(`..${sep}`);
  return rel && !escapes && !isAbsolute(rel) ? rel : path;
}

export function checkIntegCdkLibFloor(options: CheckOptions): FloorReport {
  const { integRoot, templatePath } = options;
  const repoRoot = options.repoRoot ?? join(import.meta.dirname, '..');
  const at = (p: string) => label(repoRoot, p);
  const refusals: Refusal[] = [];
  const floors: FixtureFloor[] = [];
  let fixtures = 0;

  let entries: string[];
  try {
    entries = readdirSync(integRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (error) {
    return {
      fixtures: 0,
      declaringFixtures: 0,
      distinctFloors: [],
      minFloor: null,
      templateFloor: null,
      refusals: [{ where: at(integRoot), reason: `integ root unreadable: ${String(error)}` }],
      violations: [`integ root unreadable: ${at(integRoot)}`],
    };
  }

  for (const fixture of entries) {
    const manifestPath = join(integRoot, fixture, 'package.json');
    if (!existsSync(manifestPath)) continue;
    fixtures += 1;

    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      refusals.push({
        where: at(join(integRoot, fixture, 'package.json')),
        reason: `manifest does not parse: ${String(error)}`,
      });
      continue;
    }

    const declared = declaredSpec(manifest);
    if (declared.kind === 'malformed') {
      refusals.push({
        where: at(join(integRoot, fixture, 'package.json')),
        reason: declared.why,
      });
      continue;
    }
    if (declared.kind === 'absent') continue;
    const spec = declared.spec;

    const floor = parseFloor(spec);
    if (floor === null) {
      refusals.push({
        where: at(join(integRoot, fixture, 'package.json')),
        reason: `aws-cdk-lib spec "${spec}" has no decidable floor (accepted: ^X.Y.Z, ~X.Y.Z, X.Y.Z)`,
      });
      continue;
    }
    floors.push({ fixture, spec, floor });
  }

  let templateFloor: ParsedFloor | null = null;
  try {
    const extraction = extractTemplateFloorDetailed(readFileSync(templatePath, 'utf8'));
    templateFloor = extraction.floor;
    if (templateFloor === null) {
      const reason =
        extraction.matches === 0
          ? 'found no `"aws-cdk-lib": "<spec>"` declaration in the scaffold template'
          : extraction.matches > 1
            ? `found ${extraction.matches} \`"aws-cdk-lib": "<spec>"\` declarations in the scaffold template; expected exactly 1 (which one is the template?)`
            : `scaffold template spec "${extraction.spec}" has no decidable floor (accepted: ^X.Y.Z, ~X.Y.Z, X.Y.Z)`;
      refusals.push({ where: at(templatePath), reason });
    }
  } catch (error) {
    refusals.push({ where: at(templatePath), reason: `template unreadable: ${String(error)}` });
  }

  const sorted = [...floors].sort((a, b) => compareFloors(a.floor, b.floor));
  const minFloor = sorted.length > 0 ? sorted[0].floor : null;
  const distinctFloors = [...new Set(sorted.map((f) => f.spec))];

  const violations: string[] = [];
  for (const refusal of refusals) {
    violations.push(`${refusal.where}: ${refusal.reason}`);
  }
  if (fixtures === 0) {
    violations.push(`${at(integRoot)}: no fixture manifest found — the corpus was not read`);
  } else if (minFloor === null) {
    // Infer no cause here: `refusals` also holds template and spec failures, not only unreadable
    // manifests.
    violations.push(
      `${at(integRoot)}: ${fixtures} fixture manifests read, none yielded a decidable aws-cdk-lib floor`,
    );
  }
  if (minFloor !== null && templateFloor !== null && compareFloors(templateFloor, minFloor) < 0) {
    const lowest = sorted[0];
    violations.push(
      `${at(templatePath)} emits aws-cdk-lib "${templateFloor.raw}", below the lowest floor in the ` +
        `fixture corpus ("${lowest.spec}", ${at(join(integRoot, lowest.fixture))}). A new fixture ` +
        `scaffolded from this template would start behind the corpus — raise the template.`,
    );
  }

  return {
    fixtures,
    declaringFixtures: floors.length,
    distinctFloors,
    minFloor,
    templateFloor,
    refusals,
    violations,
  };
}

export const SELF_PROBE_CASES: ReadonlyArray<{
  label: string;
  spec: string;
  expected: 'parsed' | 'refused';
  floor?: [number, number, number];
}> = [
  { label: 'caret', spec: '^2.260.0', expected: 'parsed', floor: [2, 260, 0] },
  { label: 'tilde', spec: '~2.257.0', expected: 'parsed', floor: [2, 257, 0] },
  { label: 'exact', spec: '2.169.0', expected: 'parsed', floor: [2, 169, 0] },
  { label: 'padded', spec: '  ^2.260.0  ', expected: 'parsed', floor: [2, 260, 0] },
  { label: 'wildcard', spec: '*', expected: 'refused' },
  { label: 'latest', spec: 'latest', expected: 'refused' },
  { label: 'x-range', spec: '^2.x', expected: 'refused' },
  { label: 'gte-range', spec: '>=2.260.0', expected: 'refused' },
  { label: 'union-range', spec: '^2.260.0 || ^3.0.0', expected: 'refused' },
  { label: 'prerelease', spec: '^2.260.0-alpha.0', expected: 'refused' },
  { label: 'two-segment', spec: '^2.260', expected: 'refused' },
  { label: 'empty', spec: '', expected: 'refused' },
];

export interface SelfProbeFailure {
  label: string;
  detail: string;
}

export function runSelfProbe(): SelfProbeFailure[] {
  const failures: SelfProbeFailure[] = [];
  if (process.env['CDKD_SELF_PROBE_FORCE_FAIL'] === '1') {
    return [{ label: 'forced', detail: 'CDKD_SELF_PROBE_FORCE_FAIL=1' }];
  }
  for (const testCase of SELF_PROBE_CASES) {
    const got = parseFloor(testCase.spec);
    if (testCase.expected === 'refused') {
      if (got !== null) {
        failures.push({ label: testCase.label, detail: `expected refusal, parsed ${got.raw}` });
      }
      continue;
    }
    if (got === null) {
      failures.push({ label: testCase.label, detail: 'expected a parse, got a refusal' });
      continue;
    }
    const [major, minor, patch] = testCase.floor ?? [-1, -1, -1];
    if (got.major !== major || got.minor !== minor || got.patch !== patch) {
      failures.push({
        label: testCase.label,
        detail: `expected ${major}.${minor}.${patch}, got ${got.major}.${got.minor}.${got.patch}`,
      });
    }
  }
  return failures;
}

function parseArgs(argv: string[]): { repoRoot: string; integRoot?: string; template?: string; json: boolean } {
  let repoRoot = join(import.meta.dirname, '..');
  let integRoot: string | undefined;
  let template: string | undefined;
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('--integ-root=')) {
      const value = arg.slice('--integ-root='.length);
      if (!value) throw new Error('--integ-root= requires a non-empty value');
      integRoot = value;
    } else if (arg.startsWith('--template=')) {
      const value = arg.slice('--template='.length);
      if (!value) throw new Error('--template= requires a non-empty value');
      template = value;
    } else if (arg.startsWith('--repo-root=')) {
      const value = arg.slice('--repo-root='.length);
      if (!value) throw new Error('--repo-root= requires a non-empty value');
      repoRoot = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { repoRoot, integRoot, template, json };
}

function main(): void {
  const { repoRoot, integRoot, template, json } = parseArgs(process.argv.slice(2));

  const probeFailures = runSelfProbe();
  if (probeFailures.length > 0) {
    console.error('check-integ-cdk-lib-floor: SELF-PROBE FAILED — the classifier is broken:');
    for (const f of probeFailures) console.error(`  ${f.label}: ${f.detail}`);
    process.exit(1);
  }

  const report = checkIntegCdkLibFloor({
    repoRoot,
    integRoot: integRoot ?? join(repoRoot, INTEG_ROOT_REL),
    templatePath: template ?? join(repoRoot, TEMPLATE_REL),
  });

  if (json) {
    // Under --json, stdout carries only the JSON.
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }

  const floorViolations: string[] = [];
  if (report.fixtures < FLOORS.fixtures) {
    floorViolations.push(`only ${report.fixtures} fixtures read (floor ${FLOORS.fixtures})`);
  }
  if (report.declaringFixtures < FLOORS.declaringFixtures) {
    floorViolations.push(
      `only ${report.declaringFixtures} fixtures declared aws-cdk-lib (floor ${FLOORS.declaringFixtures})`,
    );
  }

  const all = [...floorViolations, ...report.violations];
  if (all.length > 0) {
    console.error('check-integ-cdk-lib-floor: FAILED');
    for (const v of all) console.error(`  ${v}`);
    process.exit(1);
  }

  console.error(
    `check-integ-cdk-lib-floor: OK — template ${report.templateFloor?.raw}, ` +
      `${report.declaringFixtures}/${report.fixtures} fixtures, ` +
      `lowest corpus floor ${report.minFloor?.raw}, ${report.distinctFloors.length} distinct.`,
  );
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  main();
}
