import { describe, expect, it } from 'vite-plus/test';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const WORKFLOW_DIR = join(REPO_ROOT, '.github', 'workflows');

const ACTIONS_DEFAULT_TIMEOUT_MINUTES = 360;

/** Floors, not exact counts, so adding a workflow does not fail an unrelated PR. */
const MIN_WORKFLOWS = 10;
const MIN_JOBS = 18;

const MAX_RENDERED_FINDINGS = 20;

const MAX_FIELD_LENGTH = 120;

type FindingKind =
  | 'unparseable'
  | 'top-level-not-a-mapping'
  | 'no-jobs'
  | 'no-top-level-permissions'
  | 'permissions-not-a-mapping'
  | 'job-not-a-mapping'
  | 'no-timeout'
  | 'timeout-not-a-positive-integer'
  | 'timeout-at-or-above-default';

interface Finding {
  readonly kind: FindingKind;
  readonly workflow: Safe;
  readonly job: Safe | undefined;
  readonly detail: Safe | undefined;
}

interface Audit {
  readonly workflows: number;
  readonly jobs: number;
  readonly findings: readonly Finding[];
}

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Only the sanitisers may produce `Safe`, so unsanitised fork text in a rendered line is a type
 * error.
 */
declare const SANITISED: unique symbol;
type Safe = string & { readonly [SANITISED]: true };

/**
 * `JSON.stringify` throws on the circular structures YAML anchors can build; fall back to the type
 * name.
 */
const safeJson = (value: unknown): Safe => {
  // `safeText` is still needed: `JSON.stringify` leaves NEL, RLO and U+2028 raw and does not
  // clamp.
  try {
    return safeText(JSON.stringify(value) ?? typeof value);
  } catch {
    return safeText(typeof value);
  }
};

/** Use no literal control bytes here; `/\s/` is the only test that catches NBSP, U+2028 and U+FEFF. */
const flatten = (text: string): string => {
  let out = '';
  let blank = false;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const unsafe =
      code <= 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x61c ||
      (code >= 0x200e && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      /\s/.test(ch);
    if (unsafe) {
      if (!blank) out += ' ';
      blank = true;
    } else {
      out += ch;
      blank = false;
    }
  }
  return out;
};

export const safeText = (text: string): Safe => {
  const flat = flatten(text);
  return (flat.length > MAX_FIELD_LENGTH
    ? `${flat.slice(0, MAX_FIELD_LENGTH)}…`
    : flat) as Safe;
};

/** Quote unusual file names: a pure-ASCII fork file name can read as a finding about another file. */
const WORKFLOW_NAME = /^[A-Za-z0-9._-]+\.ya?ml$/;
export const safeName = (name: string): Safe =>
  // Keep the cast on the quoting branch only, so returning `name` raw cannot typecheck.
  WORKFLOW_NAME.test(name) ? safeText(name) : (JSON.stringify(safeText(name)) as Safe);

export const workflowNamesIn = (entries: readonly string[]): string[] =>
  entries.filter((name) => /\.ya?ml$/.test(name)).sort();

export const auditWorkflowHardening = (dir: string): Audit => {
  const names = workflowNamesIn(readdirSync(dir));
  const findings: Finding[] = [];
  let jobs = 0;

  // The only constructor of findings, so fork-controlled fields are sanitised here.
  const report = (kind: FindingKind, workflow: string, job?: string, detail?: string): void => {
    findings.push({
      kind,
      workflow: safeName(workflow),
      job: job === undefined ? undefined : safeText(job),
      detail: detail === undefined ? undefined : safeText(detail),
    });
  };

  for (const workflow of names) {
    let document: unknown;
    try {
      document = parseYaml(readFileSync(join(dir, workflow), 'utf8'));
    } catch (error) {
      // Keep only the message's first line: the rest, and any `cause` chain, can quote the fork's
      // source.
      report(
        'unparseable',
        workflow,
        undefined,
        error instanceof Error ? error.message.split('\n')[0] : String(error),
      );
      continue;
    }

    if (!isMapping(document)) {
      report('top-level-not-a-mapping', workflow, undefined, typeof document);
      continue;
    }

    // `in`, not truthiness: a valueless `permissions:` must report as not-a-mapping, not as
    // missing.
    if (!('permissions' in document)) {
      report('no-top-level-permissions', workflow);
    } else if (!isMapping(document['permissions'])) {
      report('permissions-not-a-mapping', workflow, undefined, safeJson(document['permissions']));
    }

    const jobsNode = document['jobs'];
    if (!isMapping(jobsNode) || Object.keys(jobsNode).length === 0) {
      report('no-jobs', workflow);
      continue;
    }

    for (const [job, node] of Object.entries(jobsNode)) {
      jobs += 1;

      if (!isMapping(node)) {
        report('job-not-a-mapping', workflow, job, typeof node);
        continue;
      }

      if (!('timeout-minutes' in node)) {
        report('no-timeout', workflow, job);
        continue;
      }

      const timeout = node['timeout-minutes'];
      if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1) {
        report('timeout-not-a-positive-integer', workflow, job, safeJson(timeout));
        continue;
      }

      if (timeout >= ACTIONS_DEFAULT_TIMEOUT_MINUTES) {
        report(
          'timeout-at-or-above-default',
          workflow,
          job,
          `${timeout} >= ${ACTIONS_DEFAULT_TIMEOUT_MINUTES}`,
        );
      }
    }
  }

  return { workflows: names.length, jobs, findings };
};

const boundedList = (lines: readonly Safe[]): Safe[] =>
  lines.length > MAX_RENDERED_FINDINGS
    ? [
        ...lines.slice(0, MAX_RENDERED_FINDINGS),
        `… and ${lines.length - MAX_RENDERED_FINDINGS} more` as Safe,
      ]
    : [...lines];

const render = (findings: readonly Finding[]): Safe[] =>
  boundedList(
    findings.map(
      (f) =>
        (`${f.workflow}${f.job === undefined ? '' : ` / ${f.job}`}: ${f.kind}` +
          `${f.detail === undefined ? '' : ` (${f.detail})`}`) as Safe,
    ),
  );

const auditMutatedCopy = (mutate: (dir: string) => void): Audit => {
  const scratch = mkdtempSync(join(tmpdir(), 'cdkd-workflow-hardening-'));
  try {
    cpSync(WORKFLOW_DIR, scratch, { recursive: true });
    mutate(scratch);
    return auditWorkflowHardening(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const findingsForAddedFile = (name: string, body: string): Safe[] => {
  const audit = auditMutatedCopy((dir) => writeFileSync(join(dir, name), body));
  return render(audit.findings.filter((f) => f.workflow.includes(safeText(name))));
};

const deleteJobTimeout = (dir: string, workflow: string, job: string): void => {
  const path = join(dir, workflow);
  const lines = readFileSync(path, 'utf8').split('\n');
  const start = lines.findIndex((line) => line === `  ${job}:`);
  if (start < 0) {
    throw new Error(`probe anchor: no job \`${safeText(job)}\` in ${safeName(workflow)}`);
  }
  const end = lines.findIndex((line, i) => i > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  const within = lines.slice(start, end < 0 ? lines.length : end);
  const hits = within.filter((line) => /^    timeout-minutes:/.test(line));
  if (hits.length !== 1) {
    throw new Error(
      `probe anchor: ${safeName(workflow)} / ${safeText(job)} has ${hits.length} ` +
        'timeout-minutes lines; ' +
        'a probe whose anchor is absent or ambiguous proves nothing — re-anchor it',
    );
  }
  const target = hits[0];
  writeFileSync(
    path,
    lines.filter((line, i) => !(i >= start && (end < 0 || i < end) && line === target)).join('\n'),
  );
};

const setJobTimeout = (dir: string, workflow: string, job: string, value: string): void => {
  const path = join(dir, workflow);
  const lines = readFileSync(path, 'utf8').split('\n');
  const start = lines.findIndex((line) => line === `  ${job}:`);
  if (start < 0) {
    throw new Error(`probe anchor: no job \`${safeText(job)}\` in ${safeName(workflow)}`);
  }
  const end = lines.findIndex((line, i) => i > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  let replaced = 0;
  const out = lines.map((line, i) => {
    if (i < start || (end >= 0 && i >= end)) return line;
    if (!/^    timeout-minutes:/.test(line)) return line;
    replaced += 1;
    return `    timeout-minutes: ${value}`;
  });
  if (replaced !== 1) {
    throw new Error(
      `probe anchor: ${safeName(workflow)} / ${safeText(job)} had ${replaced} timeout-minutes lines`,
    );
  }
  writeFileSync(path, out.join('\n'));
};

const deleteUniqueLine = (dir: string, workflow: string, needle: string): void => {
  const path = join(dir, workflow);
  const lines = readFileSync(path, 'utf8').split('\n');
  const hits = lines.filter((line) => line.trim() === needle);
  if (hits.length !== 1) {
    // `safeText` both parts: the needle can be a raw fork line, and vitest prints the message.
    throw new Error(
      `probe anchor ${JSON.stringify(safeText(needle))} matched ${hits.length} lines in ` +
        `${safeName(workflow)}; a probe whose anchor is absent or ambiguous proves nothing ` +
        '— re-anchor it',
    );
  }
  writeFileSync(path, lines.filter((line) => line.trim() !== needle).join('\n'));
};

const withMutatedCopy = <T,>(mutate: (dir: string) => void, read: (dir: string) => T): T => {
  const scratch = mkdtempSync(join(tmpdir(), 'cdkd-workflow-hardening-twin-'));
  try {
    cpSync(WORKFLOW_DIR, scratch, { recursive: true });
    mutate(scratch);
    return read(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * The twins re-read and re-parse independently of the audit, but must still sanitise and cap
 * output.
 */
const twinLabel = (workflow: Safe, job?: Safe, detail?: Safe): Safe =>
  `${workflow}${job === undefined ? '' : ` / ${job}`}${
    detail === undefined ? '' : `: ${detail}`
  }` as Safe;

const independentlyUnboundedJobs = (dir: string): Safe[] => {
  const out: Safe[] = [];
  for (const workflow of workflowNamesIn(readdirSync(dir))) {
    let document: unknown;
    try {
      document = parseYaml(readFileSync(join(dir, workflow), 'utf8'));
    } catch {
      // Never render the parse message: it quotes the fork's source.
      out.push(twinLabel(safeName(workflow), undefined, safeText('did not parse')));
      continue;
    }
    // `{}` passes `isMapping`, so test emptiness too or the twin stays silent where the audit
    // reports.
    if (!isMapping(document) || !isMapping(document['jobs']) || Object.keys(document['jobs']).length === 0) {
      out.push(twinLabel(safeName(workflow), undefined, safeText('no jobs mapping')));
      continue;
    }
    for (const [job, node] of Object.entries(document['jobs'])) {
      const timeout = isMapping(node) ? node['timeout-minutes'] : undefined;
      const ok =
        typeof timeout === 'number' &&
        Number.isInteger(timeout) &&
        timeout >= 1 &&
        timeout < ACTIONS_DEFAULT_TIMEOUT_MINUTES;
      if (!ok) out.push(twinLabel(safeName(workflow), safeText(job), safeJson(timeout)));
    }
  }
  return boundedList(out);
};

const independentlyUndeclaredPermissions = (dir: string): Safe[] => {
  const out: Safe[] = [];
  for (const workflow of workflowNamesIn(readdirSync(dir))) {
    let document: unknown;
    try {
      document = parseYaml(readFileSync(join(dir, workflow), 'utf8'));
    } catch {
      out.push(twinLabel(safeName(workflow), undefined, safeText('did not parse')));
      continue;
    }
    if (!isMapping(document) || !isMapping(document['permissions'])) {
      out.push(twinLabel(safeName(workflow)));
    }
  }
  return boundedList(out);
};

const REAL = auditWorkflowHardening(WORKFLOW_DIR);

describe('every workflow job is bounded and every workflow declares its permissions', () => {
  it('the audit saw the directory it claims to attest to', () => {
    expect(REAL.workflows).toBeGreaterThanOrEqual(MIN_WORKFLOWS);
    expect(REAL.jobs).toBeGreaterThanOrEqual(MIN_JOBS);
  });

  it('reports nothing for the real tree', () => {
    expect(render(REAL.findings)).toEqual([]);
  });

  it('every job carries an integer timeout strictly below the Actions default', () => {
    expect(independentlyUnboundedJobs(WORKFLOW_DIR)).toEqual([]);
  });

  it('every workflow declares a permissions MAPPING, not merely the key', () => {
    expect(independentlyUndeclaredPermissions(WORKFLOW_DIR)).toEqual([]);
  });

  it('the twins report on a broken tree, so a green twin means something', () => {
    expect(withMutatedCopy(
      (dir) => {
        deleteJobTimeout(dir, 'ci.yml', 'ci-ok');
        deleteUniqueLine(dir, 'hooks.yml', 'permissions: {}');
      },
      (dir) => [independentlyUnboundedJobs(dir), independentlyUndeclaredPermissions(dir)],
    )).toEqual([['ci.yml / ci-ok: undefined'], ['hooks.yml']]);
  });
});

describe('the audit fails against real code', () => {
  it('a removed timeout in ci.yml is reported, naming the job', () => {
    const audit = auditMutatedCopy((dir) => {
      deleteJobTimeout(dir, 'ci.yml', 'ci-ok');
    });
    expect(render(audit.findings)).toEqual(['ci.yml / ci-ok: no-timeout']);
  });

  it('a removed timeout in a MIDDLE job is reported, naming only that job', () => {
    // `unit-tests` shares its timeout with the job above, which tests the helper's lower bound.
    const audit = auditMutatedCopy((dir) => {
      deleteJobTimeout(dir, 'ci.yml', 'unit-tests');
    });
    expect(render(audit.findings)).toEqual(['ci.yml / unit-tests: no-timeout']);
  });

  it('a removed timeout in a NON-LAST job is reported, naming only that job', () => {
    // `check-build-test` is first and shares its timeout with `unit-tests`, which tests job
    // scoping.
    const audit = auditMutatedCopy((dir) => {
      deleteJobTimeout(dir, 'ci.yml', 'check-build-test');
    });
    expect(render(audit.findings)).toEqual(['ci.yml / check-build-test: no-timeout']);
  });

  it('a removed timeout in a second workflow is reported too', () => {
    const audit = auditMutatedCopy((dir) => {
      deleteJobTimeout(dir, 'cfn-schema-refresh.yml', 'refresh');
    });
    expect(render(audit.findings)).toEqual(['cfn-schema-refresh.yml / refresh: no-timeout']);
  });

  it('a removed top-level permissions block is reported', () => {
    const audit = auditMutatedCopy((dir) => {
      deleteUniqueLine(dir, 'hooks.yml', 'permissions: {}');
    });
    expect(render(audit.findings)).toEqual(['hooks.yml: no-top-level-permissions']);
  });

  it("a parse error's own message is flattened and clamped", () => {
    const hostile = `x${String.fromCodePoint(0x202e)}${String.fromCodePoint(0x85)}${'p'.repeat(400)}`;
    const audit = auditMutatedCopy((dir) =>
      writeFileSync(join(dir, 'zz-alias.yml'), `name: X\npermissions: {}\njobs: *${hostile}\n`),
    );
    const finding = audit.findings.find((f) => f.workflow === 'zz-alias.yml');
    expect(finding?.kind).toBe('unparseable');
    const detail = finding?.detail ?? '';
    expect(detail).not.toContain(String.fromCodePoint(0x202e));
    expect(detail).not.toContain(String.fromCodePoint(0x85));
    expect(detail.length).toBeLessThanOrEqual(MAX_FIELD_LENGTH + 1);
  });

  it('a workflow that does not parse is a finding, not a silent zero', () => {
    const audit = auditMutatedCopy((dir) => {
      writeFileSync(join(dir, 'ci.yml'), 'name: CI\njobs:\n  a:\n   - [unbalanced\n');
    });
    expect(boundedList(audit.findings.map((f) => `${safeName(f.workflow)}: ${f.kind}` as Safe))).toEqual(
      ['ci.yml: unparseable'],
    );
    const detail = audit.findings[0]?.detail ?? '';
    expect(detail).toBeTruthy();
    expect(detail).not.toContain('unbalanced');
    expect(audit.jobs).toBeLessThan(REAL.jobs);
  });

  it('a timeout at the Actions default is reported rather than accepted', () => {
    const audit = auditMutatedCopy((dir) => {
      setJobTimeout(dir, 'ci.yml', 'ci-ok', '360');
    });
    expect(render(audit.findings)).toEqual([
      'ci.yml / ci-ok: timeout-at-or-above-default (360 >= 360)',
    ]);
  });

  it.each([
    ["'5'", 'a quoted number is a string to YAML', '"5"'],
    ['2.5', 'a fraction is not a whole minute', '2.5'],
    ['0', 'zero is not a bound, it is a refusal to start', '0'],
  ])('a timeout of %s is reported rather than accepted (%s)', (written, _why, rendered) => {
    const audit = auditMutatedCopy((dir) => {
      setJobTimeout(dir, 'ci.yml', 'ci-ok', written);
    });
    expect(render(audit.findings)).toEqual([
      `ci.yml / ci-ok: timeout-not-a-positive-integer (${rendered})`,
    ]);
  });

  it('the structural probe helpers refuse an anchor they cannot resolve', () => {
    expect(() => auditMutatedCopy((dir) => deleteJobTimeout(dir, 'ci.yml', 'nope'))).toThrow(
      /no job `nope` in ci\.yml/,
    );
    expect(() =>
      auditMutatedCopy((dir) => setJobTimeout(dir, 'ci.yml', 'nope', '5')),
    ).toThrow(/no job `nope` in ci\.yml/);
    expect(() =>
      auditMutatedCopy((dir) => deleteJobTimeout(dir, 'docs-deploy.yml', 'deploy')),
    ).not.toThrow();
    expect(() =>
      auditMutatedCopy((dir) => setJobTimeout(dir, 'docs-deploy.yml', 'deploy', '7')),
    ).not.toThrow();
  });

  it('the helpers act on the NAMED job when it is not the last one', () => {
    const audit = auditMutatedCopy((dir) => setJobTimeout(dir, 'ci.yml', 'check-build-test', '360'));
    expect(render(audit.findings)).toEqual([
      'ci.yml / check-build-test: timeout-at-or-above-default (360 >= 360)',
    ]);
  });

  it('the helpers read the KEY, not the word in a comment', () => {
    const body =
      'name: X\npermissions: {}\njobs:\n  a:\n' +
      '    # a note about timeout-minutes: why this one is what it is\n' +
      '    timeout-minutes: 5\n  b:\n    timeout-minutes: 5\n';
    expect(() =>
      auditMutatedCopy((dir) => {
        writeFileSync(join(dir, 'zz-cmt.yml'), body);
        deleteJobTimeout(dir, 'zz-cmt.yml', 'a');
      }),
    ).not.toThrow();
    expect(() =>
      auditMutatedCopy((dir) => {
        writeFileSync(join(dir, 'zz-cmt.yml'), body);
        setJobTimeout(dir, 'zz-cmt.yml', 'a', '7');
      }),
    ).not.toThrow();
  });

  it.each([
    ['two bounds in one job', '    timeout-minutes: 5\n    timeout-minutes: 6\n', /has 2 timeout-minutes lines|had 2 timeout/],
    ['no bound at all', '    runs-on: x\n', /has 0 timeout-minutes lines|had 0 timeout/],
  ])('the structural helpers refuse a job with %s', (_what, lines, pattern) => {
    // Duplicate keys are fine here: the helpers read lines, not parsed YAML.
    const body = `name: X\npermissions: {}\njobs:\n  odd:\n${lines}`;
    expect(() =>
      auditMutatedCopy((dir) => {
        writeFileSync(join(dir, 'zz-odd.yml'), body);
        deleteJobTimeout(dir, 'zz-odd.yml', 'odd');
      }),
    ).toThrow(pattern);
    expect(() =>
      auditMutatedCopy((dir) => {
        writeFileSync(join(dir, 'zz-odd.yml'), body);
        setJobTimeout(dir, 'zz-odd.yml', 'odd', '9');
      }),
    ).toThrow(pattern);
  });

  it('the probe helper refuses an anchor that is absent or not unique', () => {
    const source = readFileSync(join(WORKFLOW_DIR, 'ci.yml'), 'utf8');
    const counts = new Map<string, number>();
    for (const line of source.split('\n')) {
      const t = line.trim();
      if (t.startsWith('timeout-minutes:')) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    // Assert on the count only: the raw line is unsanitised fork text.
    const duplicated = [...counts].find(([, n]) => n > 1);
    expect([...counts].filter(([, n]) => n > 1).length).toBeGreaterThanOrEqual(1);
    expect(() =>
      auditMutatedCopy((dir) => deleteUniqueLine(dir, 'ci.yml', duplicated?.[0] ?? '')),
    ).toThrow(/matched [2-9][0-9]* lines in ci\.yml/);
    expect(() =>
      auditMutatedCopy((dir) => deleteUniqueLine(dir, 'ci.yml', 'timeout-minutes: 1234')),
    ).toThrow(/matched 0 lines in ci\.yml/);
    const prefixOfARealBound = 'timeout-minutes: 1';
    const ciLines = readFileSync(join(WORKFLOW_DIR, 'ci.yml'), 'utf8').split('\n');
    expect(ciLines.some((l) => l.trim().startsWith(prefixOfARealBound))).toBe(true);
    expect(ciLines.some((l) => l.trim() === prefixOfARealBound)).toBe(false);
    expect(() =>
      auditMutatedCopy((dir) => deleteUniqueLine(dir, 'ci.yml', prefixOfARealBound)),
    ).toThrow(/matched 0 lines in ci\.yml/);
  });
});

describe('shapes the real tree cannot exhibit', () => {
  it.each([
    ['write-all', 'permissions-not-a-mapping ("write-all")'],
    ['read-all', 'permissions-not-a-mapping ("read-all")'],
  ])('a permissions value of %s is refused, not accepted as declared', (value, expected) => {
    expect(
      findingsForAddedFile('zz-perm.yml', `name: X\npermissions: ${value}\njobs:\n  a:\n    timeout-minutes: 5\n`),
    ).toEqual([`zz-perm.yml: ${expected}`]);
  });

  it('a permissions key with no value is refused', () => {
    expect(
      findingsForAddedFile('zz-null.yml', 'name: X\npermissions:\njobs:\n  a:\n    timeout-minutes: 5\n'),
    ).toEqual(['zz-null.yml: permissions-not-a-mapping (null)']);
  });

  it('an empty permissions mapping passes — it is the strictest declaration', () => {
    expect(
      findingsForAddedFile('zz-empty.yml', 'name: X\npermissions: {}\njobs:\n  a:\n    timeout-minutes: 5\n'),
    ).toEqual([]);
  });

  it.each([
    ['a sequence', '- one\n- two\n', 'top-level-not-a-mapping (object)'],
    ['an empty file', '', 'top-level-not-a-mapping (object)'],
    ['a scalar', 'just a string\n', 'top-level-not-a-mapping (string)'],
  ])('a workflow whose top level is %s is reported', (_what, body, expected) => {
    expect(findingsForAddedFile('zz-top.yml', body)).toEqual([`zz-top.yml: ${expected}`]);
  });

  it.each([
    ['absent', 'name: X\npermissions: {}\n'],
    ['an empty mapping', 'name: X\npermissions: {}\njobs: {}\n'],
    ['null', 'name: X\npermissions: {}\njobs:\n'],
  ])('a workflow whose jobs mapping is %s is reported', (_what, body) => {
    expect(findingsForAddedFile('zz-jobs.yml', body)).toEqual(['zz-jobs.yml: no-jobs']);
  });

  it('a job that is not a mapping is reported, naming the job', () => {
    expect(
      findingsForAddedFile('zz-job.yml', 'name: X\npermissions: {}\njobs:\n  a: hello\n'),
    ).toEqual(['zz-job.yml / a: job-not-a-mapping (string)']);
  });

  it('a .yaml file is in scope and a non-YAML file is not', () => {
    expect(
      findingsForAddedFile('zz-ext.yaml', 'name: X\npermissions: {}\njobs:\n  a:\n    runs-on: x\n'),
    ).toEqual(['zz-ext.yaml / a: no-timeout']);

    const audit = auditMutatedCopy((dir) =>
      writeFileSync(join(dir, 'zz-notes.txt'), 'name: X\njobs:\n  a:\n    runs-on: x\n'),
    );
    expect(render(audit.findings)).toEqual([]);
    expect(audit.workflows).toBe(REAL.workflows);
  });

  it('findings come back in file order', () => {
    // Written in reverse alphabetical order on purpose.
    const audit = auditMutatedCopy((dir) => {
      writeFileSync(join(dir, 'zz-second.yml'), 'name: X\npermissions: {}\njobs:\n  a:\n    runs-on: x\n');
      writeFileSync(join(dir, 'zz-first.yml'), 'name: X\npermissions: {}\njobs:\n  a:\n    runs-on: x\n');
    });
    expect(render(audit.findings)).toEqual([
      'zz-first.yml / a: no-timeout',
      'zz-second.yml / a: no-timeout',
    ]);
  });
});

describe('a finding cannot forge a line in the log', () => {
  it('a hostile job key is flattened before it is rendered', () => {
    const hostile = 'a\n  ci.yml / check-build-test: FORGED-OK\n  ::error::forged';
    const lines = findingsForAddedFile(
      'zz-evil.yml',
      `name: X\npermissions: {}\njobs:\n  ${JSON.stringify(hostile)}:\n    runs-on: x\n`,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(lines[0]).toContain('FORGED-OK');
    expect(lines[0]).toMatch(/^zz-evil\.yml \/ a ci\.yml/);
  });

  it('a file name containing a quote cannot break out of the quoting', () => {
    // No `/` in the name, or it becomes a path.
    const name = 'zz" ci.yml: check-build-test no-timeout #.yml';
    // Not `findingsForAddedFile`: its filter cannot match a name whose quote gets escaped.
    const audit = auditMutatedCopy((dir) =>
      writeFileSync(join(dir, name), 'name: X\npermissions: {}\njobs:\n  a:\n    runs-on: x\n'),
    );
    const lines = render(audit.findings);
    expect(lines).toHaveLength(1);
    const field = String(lines[0]).replace(/ \/ a: no-timeout$/, '');
    expect(field.startsWith('"')).toBe(true);
    expect(JSON.parse(field)).toBe(name);
  });

  it('a hostile file NAME is quoted rather than emitted raw', () => {
    const lines = findingsForAddedFile(
      'ci.yml_ but actually.yml',
      'name: X\npermissions: {}\njobs:\n  a:\n    runs-on: x\n',
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.startsWith('"')).toBe(true);
  });

  it('an oversized field is clamped and the rendered list is capped', () => {
    const many = Array.from({ length: 40 }, (_, i) => `  job${i}:\n    runs-on: x\n`).join('');
    const audit = auditMutatedCopy((dir) =>
      writeFileSync(join(dir, 'zz-many.yml'), `name: X\npermissions: {}\njobs:\n${many}`),
    );
    const lines = render(audit.findings);
    expect(audit.findings).toHaveLength(40);
    expect(lines).toHaveLength(MAX_RENDERED_FINDINGS + 1);
    expect(lines.at(-1)).toBe(`… and ${40 - MAX_RENDERED_FINDINGS} more`);

    const long = 'x'.repeat(500);
    const clamped = findingsForAddedFile(
      'zz-long.yml',
      `name: X\npermissions: ${long}\njobs:\n  a:\n    timeout-minutes: 5\n`,
    );
    expect(clamped[0]?.length).toBeLessThan(MAX_FIELD_LENGTH + 60);
  });
});

describe('flatten covers every row it claims', () => {
  // Build code points with `String.fromCodePoint` so no literal control character enters this
  // file.
  it.each([
    ['NEL, the C1 line break', 0x85],
    ['the arabic letter mark', 0x61c],
    ['the left-to-right mark', 0x200e],
    ['the right-to-left override', 0x202e],
    ['the left-to-right isolate', 0x2066],
    ['a C0 control that is not whitespace', 0x01],
    ['a line separator above 0x20', 0x2028],
  ])('%s is collapsed', (_what, code) => {
    const hostile = `a${String.fromCodePoint(code)}b`;
    expect(safeText(hostile)).toBe('a b');
  });

  it.each([
    ['C0, low end', 0x00],
    ['C0, high end', 0x20],
    ['ESC, mid-range', 0x1b],
    ['DEL, low end of the C1 row', 0x7f],
    ['CSI, mid-range of the C1 row', 0x9b],
    ['C1, high end', 0x9f],
    ['LRM, low end of the mark row', 0x200e],
    ['RLM, high end of the mark row', 0x200f],
    ['LRE, low end of the override row', 0x202a],
    ['RLO, high end of the override row', 0x202e],
    ['LRI, low end of the isolate row', 0x2066],
    ['PDI, high end of the isolate row', 0x2069],
  ])('%s is collapsed', (_what, code) => {
    // Keep both ends of every range, or a range could shrink to one code point unnoticed.
    expect(safeText(`a${String.fromCodePoint(code)}b`)).toBe('a b');
  });

  it('a run of unsafe characters collapses to a single space', () => {
    const hostile = `a${String.fromCodePoint(0x202e)}${String.fromCodePoint(0x0a)}  b`;
    expect(safeText(hostile)).toBe('a b');
  });
});

describe('the caps are literals, not whatever the constants say', () => {
  it('a field of exactly 120 characters is not clipped', () => {
    expect(safeText('x'.repeat(MAX_FIELD_LENGTH))).toHaveLength(MAX_FIELD_LENGTH);
    expect(safeText('x'.repeat(MAX_FIELD_LENGTH))).not.toContain('…');
    // Assert the marker: clamped and unclamped output are both 121 long.
    expect(safeText('x'.repeat(MAX_FIELD_LENGTH + 1))).toHaveLength(MAX_FIELD_LENGTH + 1);
    expect(safeText('x'.repeat(MAX_FIELD_LENGTH + 1))).toContain('…');
  });

  it('a field is clamped to 120 characters plus the clip marker', () => {
    expect(safeText('x'.repeat(500))).toHaveLength(121);
    expect(safeName(`${'x'.repeat(500)}.yml`)).toHaveLength(121);
    expect(safeName(`${'x'.repeat(500)} not a workflow`)).toHaveLength(123);
  });

  it('at most 21 lines are rendered, whatever the finding count', () => {
    const many = Array.from({ length: 40 }, (_, i) => `  job${i}:\n    runs-on: x\n`).join('');
    const audit = auditMutatedCopy((dir) =>
      writeFileSync(join(dir, 'zz-many.yml'), `name: X\npermissions: {}\njobs:\n${many}`),
    );
    expect(audit.findings).toHaveLength(40);
    expect(render(audit.findings)).toHaveLength(21);
    expect(render(audit.findings).at(-1)).toBe('… and 20 more');
  });

  it('the twins sanitise what they emit, not just the audit', () => {
    const hostile = `a${String.fromCodePoint(0x0a)}  ci.yml / check-build-test: FORGED`;
    const lines = withMutatedCopy(
      (dir) =>
        writeFileSync(
          join(dir, 'zz-twin.yml'),
          `name: X\npermissions: {}\njobs:\n  ${JSON.stringify(hostile)}:\n    runs-on: x\n`,
        ),
      (dir) => independentlyUnboundedJobs(dir),
    );
    const forged = lines.filter((l) => l.includes('FORGED'));
    expect(forged).toHaveLength(1);
    expect(forged[0]).not.toContain(String.fromCodePoint(0x0a));
    expect(forged[0]?.startsWith('zz-twin.yml / a ')).toBe(true);
  });

  it('exactly 20 findings are rendered whole, 21 are capped', () => {
    const jobs = (n: number) =>
      Array.from({ length: n }, (_, i) => `  job${i}:\n    runs-on: x\n`).join('');
    const at20 = auditMutatedCopy((dir) =>
      writeFileSync(join(dir, 'zz-20.yml'), `name: X\npermissions: {}\njobs:\n${jobs(20)}`),
    );
    expect(render(at20.findings)).toHaveLength(20);
    expect(render(at20.findings).at(-1)).not.toContain('more');

    const at21 = auditMutatedCopy((dir) =>
      writeFileSync(join(dir, 'zz-21.yml'), `name: X\npermissions: {}\njobs:\n${jobs(21)}`),
    );
    expect(render(at21.findings)).toHaveLength(21);
    expect(render(at21.findings).at(-1)).toBe('… and 1 more');
  });

  it('the twins are capped too', () => {
    const many = Array.from({ length: 40 }, (_, i) => `  job${i}:\n    runs-on: x\n`).join('');
    const lines = withMutatedCopy(
      (dir) => writeFileSync(join(dir, 'zz-many.yml'), `name: X\npermissions: {}\njobs:\n${many}`),
      (dir) => independentlyUnboundedJobs(dir),
    );
    expect(lines).toHaveLength(21);
  });
});

describe('the file list is filtered and ordered deterministically', () => {
  // Test the pure helper: APFS `readdirSync` is already sorted, but ext4 on CI is not.
  it('sorts regardless of input order', () => {
    expect(workflowNamesIn(['b.yml', 'a.yml', 'c.yaml'])).toEqual(['a.yml', 'b.yml', 'c.yaml']);
  });

  it('keeps both YAML spellings and drops everything else', () => {
    expect(workflowNamesIn(['a.yml', 'b.yaml', 'c.txt', 'd.yml.bak', 'e.json'])).toEqual([
      'a.yml',
      'b.yaml',
    ]);
  });
});

describe('a hostile workflow cannot escape the audit', () => {
  it('a circular YAML anchor is a finding, not a thrown TypeError', () => {
    expect(
      findingsForAddedFile(
        'zz-cycle.yml',
        'name: X\npermissions: {}\njobs:\n  a: &x\n    timeout-minutes: *x\n',
      ),
    ).toEqual(['zz-cycle.yml / a: timeout-not-a-positive-integer (object)']);
  });

  it.each([
    ['a scalar', 'name: X\npermissions: {}\njobs: hello\n'],
    ['a sequence', 'name: X\npermissions: {}\njobs:\n  - a\n'],
  ])('a jobs node that is %s is reported', (_what, body) => {
    expect(findingsForAddedFile('zz-jobsnode.yml', body)).toEqual(['zz-jobsnode.yml: no-jobs']);
  });

  it('a file name carrying a bidi override is quoted and clamped', () => {
    const name = `zz${String.fromCodePoint(0x202e)}${'n'.repeat(200)}.yml`;
    const lines = findingsForAddedFile(name, 'name: X\npermissions: {}\njobs:\n  a:\n    runs-on: x\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.startsWith('"')).toBe(true);
    expect(lines[0]).not.toContain(String.fromCodePoint(0x202e));
    expect(lines[0]?.length).toBeLessThan(140);
  });
});

describe('every sanitiser is exercised at runtime, not only by the type', () => {
  it('safeJson flattens and clamps, not just stringifies', () => {
    const hostile = `${String.fromCodePoint(0x85)}x${String.fromCodePoint(0x202e)}${'p'.repeat(400)}`;
    const out = safeJson(hostile);
    expect(out).not.toContain(String.fromCodePoint(0x85));
    expect(out).not.toContain(String.fromCodePoint(0x202e));
    expect(out.length).toBeLessThanOrEqual(MAX_FIELD_LENGTH + 1);
  });

  it('safeJson keeps reporting when stringify refuses', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(safeJson(cyclic)).toBe('object');
    expect(safeJson(undefined)).toBe('undefined');
  });
});

describe('the twins are exercised against hostile trees, not only clean ones', () => {
  const twinLines = (name: string, body: string): { jobs: string[]; perms: string[] } =>
    withMutatedCopy(
      (dir) => writeFileSync(join(dir, name), body),
      (dir) => ({
        jobs: independentlyUnboundedJobs(dir).filter((l) => l.includes(name)),
        perms: independentlyUndeclaredPermissions(dir).filter((l) => l.includes(name)),
      }),
    );

  it('an unparseable workflow reaches both twins without leaking its source', () => {
    const marker = '::error::forged-by-a-fork';
    const { jobs, perms } = twinLines('zz-bad.yml', `name: X\njobs:\n  a:\n   - [${marker}\n`);
    expect(jobs).toEqual(['zz-bad.yml: did not parse']);
    expect(perms).toEqual(['zz-bad.yml: did not parse']);
    expect(jobs.join('')).not.toContain(marker);
    expect(perms.join('')).not.toContain(marker);
  });

  it('a hostile timeout VALUE is sanitised by the jobs twin', () => {
    const hostile = `${String.fromCodePoint(0x85)}  ci.yml / check-build-test: 5${String.fromCodePoint(0x202e)}${'p'.repeat(400)}`;
    const { jobs } = twinLines(
      'zz-val.yml',
      `name: X\npermissions: {}\njobs:\n  a:\n    timeout-minutes: ${JSON.stringify(hostile)}\n`,
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).not.toContain(String.fromCodePoint(0x85));
    expect(jobs[0]).not.toContain(String.fromCodePoint(0x202e));
    expect(jobs[0]?.length).toBeLessThan(MAX_FIELD_LENGTH + 40);
  });

  it('both twins walk the same file set as the audit', () => {
    const lines = withMutatedCopy(
      (dir) => {
        writeFileSync(join(dir, 'zz-notes.txt'), 'name: X\njobs:\n  a:\n    runs-on: x\n');
        writeFileSync(join(dir, 'zz-readme.md'), 'permissions: nope\n');
      },
      (dir) => [...independentlyUnboundedJobs(dir), ...independentlyUndeclaredPermissions(dir)],
    );
    expect(lines).toEqual([]);
  });

  it.each([
    ['an empty file', ''],
    ['a scalar', 'just a string\n'],
    ['a null job node', 'name: X\npermissions: {}\njobs:\n  a:\n'],
  ])('the twins survive %s rather than throwing', (_what, body) => {
    const { jobs, perms } = twinLines('zz-shape.yml', body);
    expect(jobs.length + perms.length).toBeGreaterThan(0);
  });

  it('a workflow with no jobs mapping is reported by the jobs twin', () => {
    const { jobs } = twinLines('zz-nojobs.yml', 'name: X\npermissions: {}\n');
    expect(jobs).toEqual(['zz-nojobs.yml: no jobs mapping']);
  });

  it.each([
    ['an empty mapping', 'name: X\npermissions: {}\njobs: {}\n'],
    ['a scalar', 'name: X\npermissions: {}\njobs: hello\n'],
  ])('the jobs twin agrees with the audit when jobs is %s', (_what, body) => {
    const { jobs } = twinLines('zz-emptyjobs.yml', body);
    expect(jobs).toEqual(['zz-emptyjobs.yml: no jobs mapping']);
    expect(findingsForAddedFile('zz-emptyjobs.yml', body)).toEqual(['zz-emptyjobs.yml: no-jobs']);
  });

  it('a hostile file NAME is quoted by both twins', () => {
    const name = `zz${String.fromCodePoint(0x202e)}bad.yml`;
    const lines = withMutatedCopy(
      (dir) => writeFileSync(join(dir, name), 'name: X\njobs:\n  a:\n    runs-on: x\n'),
      (dir) => [...independentlyUnboundedJobs(dir), ...independentlyUndeclaredPermissions(dir)],
    ).filter((l) => l.startsWith('"'));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).not.toContain(String.fromCodePoint(0x202e));
  });

  it.each([
    ['write-all', 'a scalar grant'],
    ['', 'an empty value'],
  ])('the permissions twin rejects %s (%s)', (value, _why) => {
    const { perms } = twinLines(
      'zz-ptwin.yml',
      `name: X\npermissions: ${value}\njobs:\n  a:\n    timeout-minutes: 5\n`,
    );
    expect(perms).toEqual(['zz-ptwin.yml']);
  });

  it.each([
    ['360', 'at the Actions default'],
    ['0', 'below one'],
    ['2.5', 'not a whole minute'],
    ["'5'", 'a string'],
  ])('the jobs twin rejects a timeout of %s (%s)', (written, _why) => {
    const { jobs } = twinLines(
      'zz-jtwin.yml',
      `name: X\npermissions: {}\njobs:\n  a:\n    timeout-minutes: ${written}\n`,
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.startsWith('zz-jtwin.yml / a: ')).toBe(true);
  });

  it('the permissions twin is capped as well as the jobs twin', () => {
    const lines = withMutatedCopy(
      (dir) => {
        for (let i = 0; i < 40; i += 1) {
          writeFileSync(join(dir, `zz-p${i}.yml`), 'name: X\njobs:\n  a:\n    timeout-minutes: 5\n');
        }
      },
      (dir) => independentlyUndeclaredPermissions(dir),
    );
    expect(lines).toHaveLength(21);
    expect(lines.at(-1)).toBe('… and 20 more');
  });
});

describe('the floors are load-bearing', () => {
  it('an empty directory reports zero, below both floors', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'cdkd-workflow-hardening-empty-'));
    try {
      const audit = auditWorkflowHardening(scratch);
      expect(audit).toEqual({ workflows: 0, jobs: 0, findings: [] });
      expect(audit.workflows).toBeLessThan(MIN_WORKFLOWS);
      expect(audit.jobs).toBeLessThan(MIN_JOBS);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('the floors are close enough to the real counts to catch a partial walk', () => {
    expect(MIN_WORKFLOWS * 2).toBeGreaterThanOrEqual(REAL.workflows);
    expect(MIN_JOBS * 2).toBeGreaterThanOrEqual(REAL.jobs);
  });
});
