import { describe, it, expect } from 'vite-plus/test';
import { countDecisions } from '../../../scripts/diagnose-schema-refresh.mjs';
// `typescript-v6` aliases typescript@6; TS7 ships the compiler API only under
// `typescript/unstable/*`.
import ts from 'typescript-v6';
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REFRESH_PATH = join(REPO_ROOT, '.github', 'workflows', 'cfn-schema-refresh.yml');
const CI_PATH = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');

const refreshText = readFileSync(REFRESH_PATH, 'utf8');
const ciText = readFileSync(CI_PATH, 'utf8');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const refresh: any = parseYaml(refreshText);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ci: any = parseYaml(ciText);

const CI_CHECK_JOB = 'check-build-test';
const CI_UNIT_JOB = 'unit-tests';
const SHARDED_UNIT_SUITE = 'vp run test --shard=${{ matrix.shard }}/${{ strategy.job-total }}';
const CI_GATE_JOB = 'ci-ok';
const DIAGNOSE_STEP = 'Diagnose what needs a decision';

type Step = { name?: string; run?: string; uses?: string };

const stepsOf = (workflow: unknown, job: string): Step[] => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const steps = (workflow as any).jobs?.[job]?.steps;
  expect(Array.isArray(steps), `no job named ${JSON.stringify(job)} — renamed or deleted`).toBe(
    true
  );
  return steps as Step[];
};

const stripComments = (run: string): string =>
  run
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');

const refreshShell = (name: string): string => {
  const step = stepsOf(refresh, 'refresh').find((s) => s.name === name);
  expect(
    step?.run,
    `no refresh step named ${JSON.stringify(name)} runs a shell — renamed, deleted, or now a \`uses:\``
  ).toBeDefined();
  return stripComments(step!.run!);
};

const allRefreshShells = (): string =>
  stepsOf(refresh, 'refresh')
    .map((s) => stripComments(s.run ?? ''))
    .join('\n');

const gradedChecks = (): string[] => {
  const shells = allRefreshShells();
  const fromRunCheck = [...shells.matchAll(/^\s*run_check (\S+)/gm)].map((m) => m[1]!);
  // `[^\S\n]+`, not `\s+`: crossing a newline would count prose ending in the command name as a
  // call.
  const mentions = (shells.match(/\brun_check[^\S\n]+\S/g) ?? []).length;
  expect(
    fromRunCheck.length,
    `${mentions} \`run_check\` invocation(s) in the refresh shell, but only ${fromRunCheck.length} ` +
      'parsed. A call that does not open its line is invisible to this fence — put it on its own ' +
      'line, or widen the pattern here.'
  ).toBe(mentions);

  // Only Diagnose is scanned for bare `vp run`: elsewhere those are generators whose failure
  // aborts the step and grades nothing.
  const diagnose = refreshShell(DIAGNOSE_STEP);
  expect(
    diagnose,
    `the ${JSON.stringify(DIAGNOSE_STEP)} step no longer writes the decision count, so scoping ` +
      'the graded-checker scan to it is no longer justified'
  ).toContain('--decision-count-out');
  const fromDiagnose = [...diagnose.matchAll(/^\s*vp run (\S+)/gm)].map((m) => m[1]!);
  const diagnoseMentions = (diagnose.match(/\bvp[^\S\n]+run[^\S\n]+\S/g) ?? []).length;
  expect(
    fromDiagnose.length,
    `${diagnoseMentions} \`vp run\` invocation(s) in the ${JSON.stringify(DIAGNOSE_STEP)} step, but ` +
      `only ${fromDiagnose.length} parsed. A call that does not open its line — behind \`env\`, a ` +
      'guard, or second on a `;`-joined line — is invisible to this fence. Put it on its own line, ' +
      'or widen the pattern here.'
  ).toBe(diagnoseMentions);

  expect(
    Object.keys((refresh as { jobs: Record<string, unknown> }).jobs),
    'cfn-schema-refresh.yml grew a second job — the graded-check scan reads only `refresh`'
  ).toEqual(['refresh']);
  return [...new Set([...fromRunCheck, ...fromDiagnose])];
};

const CI_COVERAGE: Record<
  string,
  { job: string; command: string; covers: string[]; why: string }
> = {
  'property-coverage': {
    job: CI_UNIT_JOB,
    command: 'vp run test',
    covers: ['removed', 'failedChecks'],
    why:
      'An UNSETTLED removal leaves a provider declaring a property the schema no longer has, and ' +
      'tests/unit/provisioning/property-coverage.test.ts fails that classification unless the ' +
      "property is in _todo-backfill.json's bogusTolerated. It reaches CI through the whole unit " +
      'suite rather than a task of its own. CAVEAT shared by every `failedChecks` entry: the ' +
      'refresh records a check as failed from its EXIT CODE, so an invocation that never ran ' +
      '(an OOM, a task runner that died) counts a decision while CI, running the same task ' +
      'itself, is green. Same disposition as the nested-key entry below: a merge this fence does ' +
      'not stop, named in the runbook as one of the two exceptions. The link holds only because ' +
      '`partitionSettledRemovals` ' +
      'decides SETTLED from the same tolerance FILE that `classifyCoverage` reads: subtracting ' +
      'only the current cycle\'s `written` list left an already-tolerated removal counted while ' +
      'property-coverage was green (go-to-k/cdkd#3005), and the confluence case in ' +
      'diagnose-schema-refresh.test.ts is what pins the two readers to one definition.',
  },
  'audit:sdk-attr-coverage:check': {
    job: CI_CHECK_JOB,
    command: 'vp run audit:sdk-attr-coverage:check',
    covers: ['failedChecks'],
    why: 'Same task, run as its own step.',
  },
  'audit:enrichment-coverage:check': {
    job: CI_CHECK_JOB,
    command: 'vp run audit:enrichment-coverage:check',
    covers: ['failedChecks'],
    why: 'Same task, run as its own step.',
  },
  'audit:stateful-candidates:check': {
    job: CI_CHECK_JOB,
    command: 'vp run audit:stateful-candidates:check',
    covers: ['failedChecks'],
    why: 'Same task, run as its own step (go-to-k/cdkd#8241).',
  },
  'fixture-consumer-tests': {
    job: CI_UNIT_JOB,
    command: 'vp run test',
    covers: ['failedChecks'],
    why:
      'The refresh names seven fixture-reading suites explicitly because it has no whole-suite ' +
      'run; CI has one, so every member is reached without naming any of them. The sibling suite ' +
      'fences the refresh-side list against the sdkUnwired family.',
  },
  'sdk-wire-coverage': {
    job: CI_UNIT_JOB,
    command: 'vp run test',
    covers: ['failedChecks'],
    why:
      'The refresh runs the sdk-wire suites by filter because it has no whole-suite run; CI ' +
      'reaches every one of them through the unfiltered unit suite (go-to-k/cdkd#3723).',
  },
  'registry-population-tests': {
    job: CI_UNIT_JOB,
    command: 'vp run test',
    covers: ['failedChecks'],
    why:
      'The refresh names the registry population suites by filter because it has no ' +
      'whole-suite run; CI reaches them through the unfiltered unit suite (go-to-k/cdkd#8095).',
  },
  'audit:nested-key-coverage:check': {
    job: CI_CHECK_JOB,
    command: 'vp run audit:nested-key-coverage:check',
    covers: ['divergences', 'nestedKeyUnparsed', 'pendingSdkBump'],
    why:
      'The critic exits 1 on any divergence outside NESTED_KEY_ALLOW_LIST. pendingSdkBump rides ' +
      'it too: partitionPendingSdkBump moves such a finding out of `divergences` inside the ' +
      'DIAGNOSIS only, so the critic itself is still red for it. nestedKeyUnparsed has two ' +
      'disjuncts. The parser-shortfall one compares a strict against a loose parse of the SAME ' +
      'log, so it can only fire over finding-shaped lines the critic PRINTED — which it does on ' +
      'its failing path, its --check clean path emitting one summary line and no finding. The ' +
      'zero-divergence one requires a non-zero rc, and that is the REFRESH run\'s rc, not CI\'s: ' +
      'ci.yml runs the task itself, so an ENVIRONMENTAL failure of the refresh invocation (an ' +
      'empty log, a missing task, an OOM kill — the three that disjunct exists for) counts a ' +
      'decision while CI is green — which is a merge this fence does not stop, the same state ' +
      'docs/schema-refresh-runbook.md names as one of the two exceptions to "you cannot merge one ' +
      'by mistake". (An earlier revision of this sentence called it "the OVER-count direction, ' +
      'which blocks a merge rather than allowing one". Nothing converts a non-zero count into a ' +
      'block: it drives the title, the body verdict line, the label and the assignment, and the ' +
      'decision-count job that ' +
      'would have blocked is the one go-to-k/cdkd#3005 asked for and did not get. The clause ' +
      'contradicted the clause before it.) It is stated because this file refuses over-claims, ' +
      'and \'both disjuncts need the critic to be red\' was one.',
  },
};

const UNCOVERED_TERMS: Record<string, string> = {
  identifierChanges: [
    'Uncoverable BY CONSTRUCTION, and that is why issue go-to-k/cdkd#3327 asked for a decision class',
    'rather than a check. A changed `primaryIdentifier` has exactly one consumer left —',
    '`gen-enrichment-coverage`, whose subject is the Cloud Control path — and the refresh REGENERATES',
    'that matrix in the same run, so the committed copy matches the new value and the DRIFT arm of',
    'that check passes. Scoped to the DRIFT arm deliberately: the LATENT-GAP arm',
    '(`audit:enrichment-coverage:check`) runs BEFORE `gen:all-matrices` in the refresh workflow, so a',
    'flip that pushed a type into `unenrichedGap` WOULD red there — and be counted twice, once as',
    '`failedChecks` and once here. That case is covered; this exemption is about the ordinary flip,',
    'which moves a classification without creating a pure-CC gap.',
    'The sdk-attr critic used to read the field and no longer does (go-to-k/cdkd#3324), which',
    'is the defect this term exists to surface: that removal was forced by a flip nothing reported.',
    'A check COULD pin each type\'s identifier, but it would then red on every legitimate AWS change —',
    'i.e. it would be the decision itself, restated as a failure. So the marking (label, title,',
    'assignee) is the whole signal here, which is the job\'s own stated design for this PR class.',
    'Measured on the 2026-09-17 refresh: identifier flipped, every check green, "additions only"',
    'rendered, and a coverage row silently dropped.',
  ].join(' '),
  unreadable: [
    'Not a schema decision — it is the DIAGNOSIS failing to read its own input, and it has TWO',
    'producers which differ in exactly the way that matters here. `committedVersions` sets it when',
    'reading `HEAD:<fixture>` fails for a reason that is NOT "path not in HEAD"; there the',
    'working-tree copy CI parses is fine, so every fixture-driven check stays green and the term is',
    'genuinely uncovered. The `catch` around `comparePropertySets` sets it too, and that arm is',
    'NOT confined to the safe direction: the call parses BOTH sides, so an unparseable COMMITTED',
    'fixture reaches it with the working-tree copy fine and CI green, exactly like the first',
    'producer. Only an unparseable WORKING-TREE fixture reddens CI, since every fixture-reading',
    'check fails to load it. So the exemption is needed for both producers. Accepted rather',
    'than mechanised because its arms break the refresh run as a whole rather than describing',
    'anything about a schema: git absent, a broken repository, or the 32 MB `maxBuffer` — which the',
    'corpus is ~490x short of (largest fixture 68,594 B over the 134 files the diagnosis reads,',
    'measured 2026-09-12). It is also loud where it happens: the diagnosis renders the unreadable',
    'fixtures by name in the PR body it is counted in. Recorded on go-to-k/cdkd#3005 as the',
    'residual of closing it.',
  ].join(' '),
};

const extractTerms = (functionSource: string): { names: string[]; refusals: string[] } => {
  const sourceFile = ts.createSourceFile(
    'count-decisions.js',
    `const __countDecisions = ${functionSource};`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const diagnostics = (sourceFile as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics;
  if ((diagnostics?.length ?? 0) > 0) return { names: [], refusals: ['the source did not parse'] };

  let parameters: ts.NodeArray<ts.ParameterDeclaration> | undefined;
  const walk = (node: ts.Node): void => {
    if (
      parameters === undefined &&
      (ts.isFunctionExpression(node) || ts.isArrowFunction(node))
    ) {
      parameters = node.parameters;
    }
    ts.forEachChild(node, walk);
  };
  walk(sourceFile);
  if (parameters === undefined || parameters.length === 0) {
    return { names: [], refusals: ['no parameters'] };
  }
  if (parameters.length > 1) {
    return { names: [], refusals: [`${parameters.length} parameters — only the first is read`] };
  }
  const binding = parameters[0]!.name;
  if (!ts.isObjectBindingPattern(binding)) {
    return { names: [], refusals: ['the parameter is not an object binding pattern'] };
  }

  const names: string[] = [];
  const refusals: string[] = [];
  for (const element of binding.elements) {
    if (element.dotDotDotToken) {
      refusals.push('a rest element');
      continue;
    }
    const key = element.propertyName ?? element.name;
    if (ts.isIdentifier(key) || ts.isStringLiteral(key) || ts.isNumericLiteral(key)) {
      names.push(key.text);
    } else {
      refusals.push(`a computed key (${key.getText(sourceFile)})`);
    }
  }
  return { names, refusals };
};

const termsOrFail = (functionSource: string): string[] => {
  const { names, refusals } = extractTerms(functionSource);
  expect(
    refusals,
    `countDecisions is shaped so this fence cannot name every term (${JSON.stringify(refusals)}). ` +
      'A term it cannot NAME is one it cannot classify. Name the term, or widen the extraction ' +
      'deliberately.'
  ).toEqual([]);
  return names;
};

const decisionTerms = (): string[] => termsOrFail(countDecisions.toString());


const ciCommandsWithStep = (job: string): Array<{ line: string; body: string }> =>
  stepsOf(ci, job).flatMap((s) => {
    const body = s.run ?? '';
    return body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'))
      .map((line) => ({ line, body }));
  });

/**
 * Tokenised, not regex, so `set -eu -o pipefail` and `set -o errexit -o pipefail` both count; the
 * `-` sigil rejects `set +o pipefail`.
 */
const enablesPipefail = (line: string): boolean => {
  const tokens = line.trim().split(/\s+/);
  if (tokens[0] !== 'set') return false;
  const at = tokens.indexOf('pipefail');
  if (at < 1) return false;
  return /^-[a-z]*o[a-z]*$/.test(tokens[at - 1]!);
};

/**
 * A line absent from the body fails closed (not armed); scanning the whole body would let a later
 * `set` arm it.
 */
const pipefailArmedBefore = (line: string, stepBody: string): boolean => {
  const lines = stepBody.split('\n');
  const at = lines.findIndex((l) => l.trim() === line.trim());
  const before = at === -1 ? [] : lines.slice(0, at);
  return before.some(enablesPipefail);
};

// `&&` and `;` are not neutralisers: under `bash -e` the failure still propagates.
const neutralised = (line: string, command: string, stepBody: string): boolean => {
  const tail = line.slice(command.length);
  // `[^&]` spares a trailing `&&` continuation; the pipe test excludes `||` so each arm stays
  // independently testable.
  if (/(^|[^|])\|($|[^|])/.test(tail) && !pipefailArmedBefore(line, stepBody)) return true;
  return /(\|\||[^&]&\s*$)/.test(tail);
};

const ciCommandLines = (job: string): string[] =>
  stepsOf(ci, job)
    .flatMap((s) => (s.run ?? '').split('\n'))
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

describe('a refresh PR carrying decisions cannot pass ci-ok (issue #3005)', () => {
  it('is not vacuous — both workflows exist and parse', () => {
    expect(refreshText.length).toBeGreaterThan(5000);
    expect(ciText.length).toBeGreaterThan(5000);
    expect(Object.keys(ci.jobs ?? {})).toContain(CI_CHECK_JOB);
    expect(Object.keys(ci.jobs ?? {})).toContain(CI_UNIT_JOB);
    expect(Object.keys(ci.jobs ?? {})).toContain(CI_GATE_JOB);
    expect(Object.keys(refresh.jobs ?? {})).toContain('refresh');
  });

  it('derives a real graded-check population from the refresh workflow', () => {
    const graded = gradedChecks();
    // A literal floor: one computed from CI_COVERAGE would be satisfied by the collapse it must
    // catch.
    expect(graded.length, `graded checks derived: ${JSON.stringify(graded)}`).toBeGreaterThanOrEqual(
      6
    );
    expect(graded).toContain('sdk-wire-coverage');
    expect(graded).toContain('audit:nested-key-coverage:check');
  });

  it('reads every destructuring shape, and REFUSES the ones it cannot name', () => {
    const extract = (destructuring: string) =>
      extractTerms(`function countDecisions({ ${destructuring} }) { return 1; }`);

    const reads: Array<[string, string[]]> = [
      ['removed, divergences', ['removed', 'divergences']],
      ['removed, nestedKeyUnparsed = false', ['removed', 'nestedKeyUnparsed']],
      ["removed, failedChecks = ['a', 'b']", ['removed', 'failedChecks']],
      ['removed, opts = { a: { b: 1 }, c: 2 }', ['removed', 'opts']],
      ['removed, fn = (a, b) => a', ['removed', 'fn']],
      ['removed, tag = `a, b`', ['removed', 'tag']],
      ['removed, nested = [[1], [2]]', ['removed', 'nested']],
      ["removed, sepChar = 'it\\'s', schemaGaps = 'x'", ['removed', 'sepChar', 'schemaGaps']],
      ["removed, 'schema-gaps': schemaGaps", ['removed', 'schema-gaps']],
      ['removed: r, divergences', ['removed', 'divergences']],
    ];
    for (const [destructuring, expected] of reads) {
      const { names, refusals } = extract(destructuring);
      expect(names, `misread: ${destructuring}`).toEqual(expected);
      expect(refusals, `wrongly refused: ${destructuring}`).toEqual([]);
    }

    expect(extract('removed, [K[0]]: schemaGaps').refusals).toEqual(['a computed key ([K[0]])']);
    expect(extract('removed, [f(a[0])]: schemaGaps').refusals).toEqual([
      'a computed key ([f(a[0])])',
    ]);
    expect(extract('removed, ...rest').refusals).toEqual(['a rest element']);
    expect(
      extractTerms('function countDecisions({ removed }, schemaGaps = []) { return 1; }').refusals
    ).toEqual(['2 parameters — only the first is read']);
    expect(extractTerms('function countDecisions({ removed ) { }').refusals).toEqual([
      'the source did not parse',
    ]);
    expect(extractTerms('42').refusals).toEqual(['no parameters']);
    expect(extractTerms('function countDecisions() { return 1; }').refusals).toEqual([
      'no parameters',
    ]);
    expect(extractTerms('function countDecisions(bag) { return 1; }').refusals).toEqual([
      'the parameter is not an object binding pattern',
    ]);
    expect(extract('removed, 0: zero').names).toEqual(['removed', '0']);
    expect(extractTerms('({ removed, divergences }) => 1').names).toEqual([
      'removed',
      'divergences',
    ]);
    for (const refusing of [
      'function countDecisions({ removed, ...rest }) { return 1; }',
      'function countDecisions({ removed, [k]: schemaGaps }) { return 1; }',
      'function countDecisions({ removed }, schemaGaps = []) { return 1; }',
      'function countDecisions(bag) { return 1; }',
      '42',
      'function countDecisions({ removed ) { }',
    ]) {
      expect(() => termsOrFail(refusing), `a refusal was not fatal: ${refusing}`).toThrow();
    }
  });

  it('derives a real decision-term population from the shipped countDecisions', () => {
    const terms = decisionTerms();
    expect(terms.length, `terms derived: ${JSON.stringify(terms)}`).toBeGreaterThanOrEqual(6);
    for (const anchor of ['removed', 'divergences', 'failedChecks']) {
      expect(terms, `countDecisions no longer counts ${anchor}`).toContain(anchor);
    }
  });

  it('maps EVERY check the refresh grades to a command ci.yml runs', () => {
    expect(new Set(Object.keys(CI_COVERAGE))).toEqual(new Set(gradedChecks()));
  });

  it('runs every mapped command inside the job its entry names', () => {
    for (const [check, { job, command }] of Object.entries(CI_COVERAGE)) {
      const lines = ciCommandsWithStep(job);
      const matches = lines.filter((e) => e.line === command || e.line.startsWith(`${command} `));
      expect(
        matches.length,
        `${job} no longer runs ${JSON.stringify(command)}, so the refresh's ` +
          `${JSON.stringify(check)} grading has nothing behind it in CI — a decision of that class ` +
          'would leave ci-ok green and the merge button live'
      ).toBeGreaterThan(0);
      expect(
        matches.some((e) => !neutralised(e.line, command, e.body)),
        `every ${JSON.stringify(command)} invocation in ${job} has a tail that swallows ` +
          `its failure (${JSON.stringify(matches.map((e) => e.line))}), so the refresh's ` +
          `${JSON.stringify(check)} grading is present but cannot redden the job`
      ).toBe(true);
    }
  });

  it('reads a neutralising tail in both directions — the guard itself', () => {
    const CMD = 'vp run audit:x:check';
    const plain = `${CMD}\n`;
    expect(neutralised(CMD, CMD, plain)).toBe(false);
    expect(neutralised(`${CMD} --flag`, CMD, plain)).toBe(false);
    expect(neutralised(`${CMD} && echo ok`, CMD, plain)).toBe(false);
    expect(neutralised(`${CMD} &&`, CMD, plain)).toBe(false);
    expect(neutralised(`${CMD} ; echo ok`, CMD, plain)).toBe(false);
    expect(neutralised(`${CMD} || true`, CMD, plain)).toBe(true);
    expect(neutralised(`${CMD} || echo skipped`, CMD, plain)).toBe(true);
    expect(neutralised(`${CMD} || true`, CMD, `set -o pipefail\n${CMD} || true\n`)).toBe(true);
    expect(neutralised(`${CMD} &`, CMD, plain)).toBe(true);
    expect(neutralised(`${CMD} | tee /tmp/x.log`, CMD, `${CMD} | tee /tmp/x.log\n`)).toBe(true);
    expect(
      neutralised(`${CMD} | tee /tmp/x.log`, CMD, `set -o pipefail\n${CMD} | tee /tmp/x.log\n`)
    ).toBe(false);

    const piped = `${CMD} | tee /tmp/x.log`;
    for (const arm of ['set -o pipefail', 'set -euo pipefail', 'set -eo pipefail']) {
      expect(neutralised(piped, CMD, `${arm}\n${piped}\n`), `${arm} not recognised`).toBe(false);
    }
    expect(neutralised(piped, CMD, `set -eux\n${piped}\n`)).toBe(true);
    expect(neutralised('vp run x || y', 'vp run x || y', 'vp run x || y\n')).toBe(false);
    expect(neutralised(piped, CMD, `${piped}\nset -o pipefail\n`)).toBe(true);
    for (const arm of [
      'set -eu -o pipefail',
      'set -e -o pipefail',
      'set -o errexit -o pipefail',
      'set -xo pipefail',
    ]) {
      expect(neutralised(piped, CMD, `${arm}\n${piped}\n`), `${arm} not recognised`).toBe(false);
    }
    for (const notArmed of [
      'set +o pipefail',
      'set -o pipefailure',
      'set -o errexit',
      'export PIPEFAIL=1',
      '# set -o pipefail',
      'echo -o pipefail',
    ]) {
      expect(
        neutralised(piped, CMD, `${notArmed}\n${piped}\n`),
        `${notArmed} wrongly read as arming pipefail`
      ).toBe(true);
    }
    expect(neutralised(piped, CMD, `set -o pipefail\nsomething else\n`)).toBe(true);
  });

  it('derives the terms from the SHIPPED countDecisions, and reproduces the coverage verdict', () => {
    // Compare against the shipped countDecisions read here, not a literal or alias, or a changed
    // term list goes unseen.
    expect(
      decisionTerms(),
      'decisionTerms no longer follows the shipped countDecisions'
    ).toEqual(extractTerms(countDecisions.toString()).names);

    const lines = [...new Set(Object.values(CI_COVERAGE).map((c) => c.job))].flatMap(
      ciCommandsWithStep
    );
    const commandOf = (line: string): string | undefined =>
      Object.values(CI_COVERAGE)
        .map((c) => c.command)
        .find((command) => line !== command && line.startsWith(`${command} `));
    const tailed = lines.filter((e) => commandOf(e.line) !== undefined);
    expect(
      tailed.length,
      'no mapped command in its job carries a tail any more, so the coverage case ' +
        'below exercises none of `neutralised` against the real workflow'
    ).toBeGreaterThan(0);
    for (const e of tailed) {
      expect(
        new Set(
          Object.values(CI_COVERAGE)
            .map((c) => c.command)
            .filter((command) => e.line.startsWith(command))
        ).size,
        `${JSON.stringify(e.line)} starts with more than one DISTINCT mapped command, so ` +
          'attribution by `startsWith` alone would be ambiguous. Two entries sharing one command ' +
          'is not that — `vp run test` legitimately backs two of them.'
      ).toBe(1);
      expect(
        neutralised(e.line, commandOf(e.line)!, e.body),
        `${JSON.stringify(e.line)} is a tailed invocation of a mapped command that cannot fail ` +
          'its job'
      ).toBe(false);
    }

    for (const e of tailed) {
      expect(e.body, 'the step body threaded into neutralised is not the step it came from')
        .toContain(e.line);
    }
  });

  it('runs the unit suite as the WHOLE suite — unfiltered, over every shard', () => {
    const invocations = ciCommandLines(CI_UNIT_JOB)
      // `(\s|$)`, not `\b`: a word boundary would also select `vp run test:coverage`.
      .filter((l) => /^vp run test(\s|$)/.test(l))
      // Drop redirections token by token: a regex with trailing `\S*` can eat a following filter
      // name, hiding a filtered run.
      .map((line) => {
        const tokens = line.split('|')[0]!.trim().split(/\s+/);
        const kept: string[] = [];
        for (let i = 0; i < tokens.length; i++) {
          const token = tokens[i]!;
          // Only the attached `--flag=value` form is dropped: a detached value would remain and
          // read as a filter.
          if (/^--(reporter|outputFile(\.\w+)?)=\S+$/.test(token)) continue;
          if (!/[<>]/.test(token)) {
            kept.push(token);
            continue;
          }
          if (/[<>]&?$/.test(token)) i++;
        }
        return kept.join(' ');
      });
    expect(
      invocations,
      `${CI_UNIT_JOB} has no \`vp run test\` invocation, so the suites CI never names by ` +
        'filename are not run at all'
    ).not.toHaveLength(0);
    expect(
      invocations,
      `every \`vp run test\` in ${CI_UNIT_JOB} must be the whole suite, sharded by the matrix; ` +
        'a filtered one covers only what it names'
    ).toEqual(invocations.map(() => SHARDED_UNIT_SUITE));

    const strategy = ci.jobs[CI_UNIT_JOB].strategy;
    expect(
      Object.keys(strategy?.matrix ?? {}),
      `${CI_UNIT_JOB}'s matrix must have exactly one axis, \`shard\``
    ).toEqual(['shard']);
    const shards: unknown = strategy.matrix.shard;
    expect(Array.isArray(shards) && shards.length, `${CI_UNIT_JOB} declares no shards`).toBeTruthy();
    expect(
      shards,
      `${CI_UNIT_JOB}'s shard list is not exactly 1..n, so some files run in no shard`
    ).toEqual(Array.from({ length: (shards as unknown[]).length }, (_, i) => i + 1));
    expect(strategy['fail-fast'], `${CI_UNIT_JOB} must set fail-fast: false`).toBe(false);
  });

  it('arms pipefail BEFORE the piped unit-suite run, which is what makes it red', () => {
    const step = stepsOf(ci, CI_UNIT_JOB).find((s) => /^\s*vp run test(\s|$)/m.test(s.run ?? ''));
    expect(step, `no step in ${CI_UNIT_JOB} runs the unit suite`).toBeDefined();
    const body = stripComments(step!.run!);
    // Anchored because stripComments leaves trailing comments, which a substring search would
    // match.
    const pipefail = body.search(/^\s*set -o pipefail/m);
    const invocation = body.search(/^\s*vp run test(\s|$)/m);
    expect(pipefail, 'the tee’d unit-suite step no longer sets pipefail').toBeGreaterThan(-1);
    expect(
      pipefail,
      'pipefail is set AFTER the piped `vp run test`, so a failing suite still exits 0 and every ' +
        'check this file maps through the unit suite is unable to redden the job'
    ).toBeLessThan(invocation);
  });

  it('classifies EVERY decision term as CI-covered or knowingly uncovered', () => {
    const covered = new Set(Object.values(CI_COVERAGE).flatMap((e) => e.covers));
    for (const term of decisionTerms()) {
      expect(
        covered.has(term) || term in UNCOVERED_TERMS,
        `countDecisions counts ${JSON.stringify(term)} and nothing here accounts for it. Either ` +
          'name the CI check that reddens for it in CI_COVERAGE, or add it to UNCOVERED_TERMS ' +
          'with the reason — leaving it unclassified means a refresh PR carrying that decision ' +
          'class merges on a green ci-ok, which is issue #3005.'
      ).toBe(true);
    }
  });

  it('keeps the uncovered set exactly what was decided, with a real reason each', () => {
    expect(Object.keys(UNCOVERED_TERMS).sort()).toEqual(['identifierChanges', 'unreadable']);
    for (const [term, reason] of Object.entries(UNCOVERED_TERMS)) {
      expect(reason.length, `${term}'s exemption reason is a placeholder`).toBeGreaterThan(200);
    }
  });

  it('never excuses a term it also claims to cover', () => {
    const covered = new Set(Object.values(CI_COVERAGE).flatMap((e) => e.covers));
    for (const term of Object.keys(UNCOVERED_TERMS)) {
      expect(
        covered.has(term),
        `${JSON.stringify(term)} is both excused in UNCOVERED_TERMS and claimed as covered in ` +
          'CI_COVERAGE'
      ).toBe(false);
    }
  });

  it('does not claim coverage for a term countDecisions stopped counting', () => {
    const terms = new Set(decisionTerms());
    for (const [check, { covers }] of Object.entries(CI_COVERAGE)) {
      for (const term of covers) {
        expect(
          terms.has(term),
          `CI_COVERAGE[${JSON.stringify(check)}] claims to cover ${JSON.stringify(term)}, which ` +
            'countDecisions no longer counts'
        ).toBe(true);
      }
    }
    for (const term of Object.keys(UNCOVERED_TERMS)) {
      expect(
        terms.has(term),
        `UNCOVERED_TERMS excuses ${JSON.stringify(term)}, which countDecisions no longer counts — ` +
          'a standing exemption for a term that does not exist reads as a residual and is inert'
      ).toBe(true);
    }
  });

  it('keeps every covering job in ci-ok’s needs, which is the link to the merge button', () => {
    const needs: string[] = ci.jobs[CI_GATE_JOB].needs;
    expect(Array.isArray(needs), `${CI_GATE_JOB} declares no needs list`).toBe(true);
    for (const job of new Set(Object.values(CI_COVERAGE).map((c) => c.job))) {
      expect(needs).toContain(job);
    }
  });
});
