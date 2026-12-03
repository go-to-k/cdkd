import { describe, it, expect, beforeAll, afterAll } from 'vite-plus/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';

/**
 * `.github/workflows/pr-inherit-issue-labels.yml` copies a closed issue's
 * labels onto the PR that closes it. Its body is inline `run:` blocks, and
 * they CANNOT be extracted to a script file: the workflow runs on
 * `workflow_run` with nothing checked out, so there is no repo file for it to
 * call. An inline block is otherwise unreachable by any test -- it only ever
 * executes on GitHub, on a real PR, where a mistake shows up as labels
 * silently not appearing.
 *
 * So this suite EXTRACTS the blocks, selected BY STEP NAME, and runs them
 * against a PATH-stubbed `gh`. The copy step is below; the step that resolves
 * the PR number from stage 1's untrusted artifact has its own `describe`.
 * The stub answers the three reads (`gh pr view --json title,body`,
 * `gh issue view --json labels`, `gh pr view --json labels`) and echoes the
 * payload of the one write, so every case asserts the exact label set the
 * workflow would POST.
 *
 * WHAT EACH CASE FENCES -- these are the ways the copy goes wrong quietly:
 *   - the deny list, so a `released` label (applied by semantic-release, the pre-release-please automation, AFTER
 *     the fix ships) never lands on a PR that has not merged
 *   - label names CONTAINING SPACES (`good first issue`), which a built-up
 *     `-f labels[]=...` argument string splits mid-name -- the reason the
 *     payload is JSON
 *   - `Closes (#N)`, the paren form, which does NOT auto-close. Matching it
 *     here would paper over a real defect in the PR body. (A merge-time hook
 *     used to refuse it too; that gate is retired to CI by go-to-k/cdkd#2717,
 *     so this workflow's silence is now the only signal)
 *   - a closing reference to a PULL REQUEST number, filtered by `gh issue
 *     view` failing on it rather than by a second API call
 *   - a full issue URL in THIS repo (matched) vs one in another repo (not),
 *     because the other repo's label may not exist here
 *   - the WRITE target, not just the label set: re-pointing the POST at another
 *     repo left every earlier case green
 *   - dedup across two issues sharing a label neither is already on the PR --
 *     the earlier overlap case confounded `sort -u` with the `have` filter
 *   - each deny-list entry individually, including the per-channel
 *     `released on @<channel>` form semantic-release actually emitted
 *   - the QUALIFIED `owner/repo#N` form (issue go-to-k/cdkd#2661), which this
 *     repo's own convention asks for and which the regex could not read: three
 *     of the four PRs merged 2026-09-05 inherited no labels at all
 *   - and, for each branch that interpolates the repo name, BOTH directions
 *     under a metachar repo name -- the literal form still harvested AND the
 *     wildcard near-miss rejected. The negative alone cannot tell "escaped
 *     correctly" from "escaped into oblivion": go-to-k/cdkd#2661's first fix
 *     emitted a doubled backslash, matched nothing, regressed the URL branch,
 *     and left every assertion green
 *
 * Mutation-probed 2026-08-26: removing the deny list fails 7 of 17; dropping
 * `sort -u`, re-pointing the POST, accepting the `Closes (#N)` paren form, and
 * narrowing the deny list back to a fixed `released on @experimental` each fail
 * exactly 1.
 *
 * Re-probed 2026-09-06 over 24 cases (go-to-k/cdkd#2661): dropping the
 * qualified alternative, raw-interpolating `$REPO` into the URL branch, and
 * the doubled-backslash escape each fail exactly the branch they break --
 * 1, 1 and 2 respectively. Deleting the URL branch outright fails 2; deleting
 * the qualified branch fails 2, so neither is rescued by the bare-`#`
 * fallback.
 */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WORKFLOW = join(repoRoot, '.github', 'workflows', 'pr-inherit-issue-labels.yml');
const STAGE1 = join(repoRoot, '.github', 'workflows', 'pr-inherit-issue-labels-record.yml');

const COPY_STEP = "Copy linked issues' labels onto the PR";
const RESOLVE_STEP = 'Resolve the PR number from stage 1';

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Workflow {
  on?: Record<string, unknown>;
  permissions?: unknown;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs?: Record<string, { if?: string; permissions?: unknown; steps?: Step[] }>;
}
const parsed = (path: string) => parseYaml(readFileSync(path, 'utf8')) as Workflow;

/**
 * The `run:` body of the named step, taken from the file rather than re-typed.
 * Selected BY NAME, and the name must be UNIQUE: a second step of the same
 * name, or a renamed one, would otherwise leave a stale block under test while
 * the real one went unexercised.
 */
function runOf(stepName: string): string {
  const steps = Object.values(parsed(WORKFLOW).jobs ?? {}).flatMap((j) => j.steps ?? []);
  const hits = steps.filter((s) => s.name === stepName);
  expect(hits.length, `exactly one step named \`${stepName}\``).toBe(1);
  expect(hits[0]?.run, `\`${stepName}\` must carry a run block`).toBeTruthy();
  return hits[0]?.run as string;
}

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr-inherit-labels-'));
  writeFileSync(join(dir, 'script.sh'), runOf(COPY_STEP));
  // Labels are `|`-separated in the fixture env and split to ONE PER LINE here,
  // because that is what `gh --json labels -q '.labels[].name'` emits. An
  // earlier stub emitted them space-separated and reported `good first issue`
  // as three labels -- a stub artefact that would have read as a real defect.
  const stub = [
    '#!/usr/bin/env bash',
    'case "$1 $2" in',
    '  "pr view")',
    '    if printf %s "$*" | grep -q "title,body"; then',
    '      printf "%s\\n" "$PR_TITLE"; printf "%s\\n" "$PR_BODY"',
    '    else',
    '      [ -n "${PR_LABELS:-}" ] && printf %s "$PR_LABELS" | tr "|" "\\n"',
    '    fi ;;',
    '  "issue view")',
    '    v=$(eval "printf %s \\"\\${ISSUE_$3:-__MISSING__}\\"")',
    '    [ "$v" = "__MISSING__" ] && exit 1',
    '    printf %s "$v" | tr "|" "\\n" ;;',
    '  "api "*|"api")',
    // The one WRITE had an unasserted target: re-pointing the POST at another
    // repo's `pulls/1/labels` left every case green. The argv is echoed so a
    // case can pin WHERE the labels land, not just which ones.
    '    echo "API-ARGV: $*"; echo "API-PAYLOAD:"; cat ;;',
    '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
    'esac',
    '',
  ].join('\n');
  writeFileSync(join(dir, 'gh'), stub);
  chmodSync(join(dir, 'gh'), 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Runs the extracted block and returns the labels it would POST, sorted. */
function run(env: Record<string, string>): { out: string; posted: string[]; target: string } {
  const out = execFileSync('bash', [join(dir, 'script.sh')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      REPO: 'go-to-k/cdkd',
      PR_NUMBER: '99',
      PR_LABELS: '',
      ...env,
    },
  });
  const at = out.indexOf('API-PAYLOAD:');
  if (at === -1) return { out, posted: [], target: '' };
  const header = out.slice(0, at).split('\n').filter((l) => l.startsWith('API-ARGV:')).pop() ?? '';
  const payload = JSON.parse(out.slice(at + 'API-PAYLOAD:'.length));
  return { out, posted: [...payload.labels].sort(), target: header.replace('API-ARGV:', '').trim() };
}

describe('pr-inherit-issue-labels workflow', () => {
  it('copies the issue labels and drops the release-management ones', () => {
    const { posted } = run({
      PR_TITLE: 'fix(iam): drop the phantom property',
      PR_BODY: 'Closes #12',
      ISSUE_12: 'bug|severity:high|effort:large|released',
    });
    expect(posted).toEqual(['bug', 'effort:large', 'severity:high']);
  });

  it('keeps a label name that contains spaces intact', () => {
    const { posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Fixes #7 and resolves #8',
      ISSUE_7: 'good first issue|severity:low',
      ISSUE_8: 'severity:low|effort:small',
      PR_LABELS: 'severity:low',
    });
    // `severity:low` is already on the PR, so only the two new ones are posted.
    expect(posted).toEqual(['effort:small', 'good first issue']);
  });

  it('does not match the `Closes (#N)` paren form', () => {
    const { out, posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes (#12)',
      ISSUE_12: 'bug|severity:high',
    });
    expect(posted).toEqual([]);
    expect(out).toContain('No closing reference');
  });

  it('ignores a reference that is not a closing keyword', () => {
    const { posted } = run({ PR_TITLE: 'chore: tidy', PR_BODY: 'Refs #12', ISSUE_12: 'bug' });
    expect(posted).toEqual([]);
  });

  it('skips a closing reference that names a pull request, not an issue', () => {
    const { out, posted } = run({ PR_TITLE: 'fix: x', PR_BODY: 'Closes #500' });
    expect(posted).toEqual([]);
    expect(out).toContain('#500 is not an issue');
  });

  it('matches a full issue URL in THIS repo but not in another', () => {
    const mine = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Resolves https://github.com/go-to-k/cdkd/issues/33',
      ISSUE_33: 'severity:medium',
    });
    expect(mine.posted).toEqual(['severity:medium']);

    const theirs = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes https://github.com/other/repo/issues/12',
      ISSUE_12: 'bug',
    });
    expect(theirs.posted).toEqual([]);
  });

  it('matches the `owner/repo#N` form for THIS repo (issue go-to-k/cdkd#2661)', () => {
    // The repo's own convention asks for the qualified `owner/repo#N` spelling
    // in published artifacts, so this is the form most PR bodies actually
    // carry. Measured on 2026-09-05: three of four merged PRs inherited NO
    // labels because the regex accepted only a bare `#N` or a full URL.
    const { posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes go-to-k/cdkd#41',
      ISSUE_41: 'severity:medium|effort:small',
    });
    expect(posted).toEqual(['effort:small', 'severity:medium']);
  });

  it('does NOT harvest an `owner/repo#N` reference to ANOTHER repo', () => {
    // The failure a naive widening introduces: cdkd PR bodies routinely close
    // a cdkd issue while CITING an upstream one, so labelling this PR from
    // `go-to-k/cdk-local#699` would be labelling from a different tracker.
    const { posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes go-to-k/cdk-local#699',
      ISSUE_699: 'bug',
    });
    expect(posted).toEqual([]);
  });

  it('still matches the LITERAL form of a repo name containing a metachar', () => {
    // The positive twin of the case below, and the one that discriminates.
    // The negative alone is one-sided: an OVER-escape that breaks matching
    // outright also passes it. Shipped review round 1 emitted `\\.` (a literal
    // backslash then a wildcard), so a dotted repo matched nothing at all --
    // and the pre-existing URL branch regressed with it -- while every
    // assertion stayed green.
    const { posted } = run({
      REPO: 'go-to-k/cd.d',
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes go-to-k/cd.d#5',
      ISSUE_5: 'bug',
    });
    expect(posted).toEqual(['bug']);
  });

  it('still matches a full issue URL when the repo name contains a metachar', () => {
    const { posted } = run({
      REPO: 'go-to-k/cd.d',
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes https://github.com/go-to-k/cd.d/issues/5',
      ISSUE_5: 'bug',
    });
    expect(posted).toEqual(['bug']);
  });

  it('treats the hardcoded `github.com` dot as a literal', () => {
    // The last unpinned escape in the pattern, found by the round-3 probe:
    // unescaping this dot left all 24 cases green, so nothing said the host
    // was matched literally rather than as a wildcard. Correct as written --
    // this case is what keeps it that way.
    const { posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes https://githubXcom/go-to-k/cdkd/issues/5',
      ISSUE_5: 'bug',
    });
    expect(posted).toEqual([]);
  });

  it('treats a metachar as a literal in the URL branch too', () => {
    // The negative twin for the URL branch specifically. Round 2 measured that
    // escaping the qualified branch while interpolating the RAW `$REPO` into
    // the URL branch left all 23 other cases green -- the same one-sided gap
    // round 1 found, one branch over. The case at 'matches a full issue URL in
    // THIS repo but not in another' cannot catch it, because it uses
    // `go-to-k/cdkd`, where the escaped and raw spellings are identical.
    const { posted } = run({
      REPO: 'go-to-k/cd.d',
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes https://github.com/go-to-k/cdXd/issues/5',
      ISSUE_5: 'bug',
    });
    expect(posted).toEqual([]);
  });

  it('treats a regex metachar in the repo name as a literal', () => {
    // `$REPO` is interpolated into an ERE. Unescaped, the `.` here is a
    // wildcard and `go-to-k/cdXd#5` passes as this repo -- a near-miss repo
    // harvesting labels into ours. Nothing covered this before go-to-k/cdkd#2661.
    const { posted } = run({
      REPO: 'go-to-k/cd.d',
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes go-to-k/cdXd#5',
      ISSUE_5: 'bug',
    });
    expect(posted).toEqual([]);
  });

  it('does NOT treat a repo whose name PREFIXES this one as this repo', () => {
    const { posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes go-to-k/cdkd-extra#77',
      ISSUE_77: 'bug',
    });
    expect(posted).toEqual([]);
  });

  it('posts to THIS PR\'s labels endpoint, not somewhere else', () => {
    const { target } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes #12',
      ISSUE_12: 'severity:high',
    });
    expect(target).toContain('repos/go-to-k/cdkd/issues/99/labels');
    expect(target).toContain('--method POST');
  });

  it('deduplicates a label two closed issues share', () => {
    // Without `sort -u` this posts the same label twice. The earlier cases
    // could not see it: their overlap was also already on the PR, so the
    // `have` filter removed the duplicate for an unrelated reason.
    const { posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes #7 and closes #8',
      ISSUE_7: 'severity:high|bug',
      ISSUE_8: 'severity:high|effort:small',
    });
    expect(posted).toEqual(['bug', 'effort:small', 'severity:high']);
  });

  it.each([
    ['released', 'released'],
    ['duplicate', 'duplicate'],
    ['wontfix', 'wontfix'],
    ['invalid', 'invalid'],
    // Not a fixed string: semantic-release emitted one per release channel, so a
    // hardcoded `released on @experimental` breaks the moment a channel is added.
    ['a per-channel released label', 'released on @next'],
  ])('drops %s', (_name, label) => {
    const { posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes #12',
      ISSUE_12: `${label}|severity:high`,
    });
    expect(posted).toEqual(['severity:high']);
  });

  it('finds a closing keyword that appears only in the title', () => {
    const { posted } = run({
      PR_TITLE: 'fix(iam): drop the phantom property, fixes #12',
      PR_BODY: 'No reference in the body at all.',
      ISSUE_12: 'severity:medium',
    });
    expect(posted).toEqual(['severity:medium']);
  });

  it('posts nothing when every label is already on the PR', () => {
    const { out, posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes #12',
      ISSUE_12: 'bug|severity:high',
      PR_LABELS: 'bug|severity:high',
    });
    expect(posted).toEqual([]);
    expect(out).toContain('already carries every label');
  });

  it('posts nothing when the issue carries only denied labels', () => {
    const { out, posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Closes #12',
      ISSUE_12: 'released|wontfix',
    });
    expect(posted).toEqual([]);
    expect(out).toContain('after the deny list');
  });

  it('finds a lower-case keyword on its own line in a multi-line body', () => {
    const { posted } = run({
      PR_TITLE: 'fix: x',
      PR_BODY: 'Some text\ncloses #12\n\nmore',
      ISSUE_12: 'severity:high|effort:small',
    });
    expect(posted).toEqual(['effort:small', 'severity:high']);
  });
});

/**
 * A one-entry ZIP with the entry STORED (no compression), built here rather
 * than with a `zip` binary, which not every host that runs this suite carries.
 * It is the same container shape `upload-artifact` produces for one file, and
 * the workflow reads it with the real `unzip`.
 */
function storedZip(name: string, content: string): Buffer {
  const data = Buffer.from(content, 'utf8');
  const fileName = Buffer.from(name, 'utf8');
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(fileName.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(fileName.length, 28);
  const centralAt = local.length + fileName.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + fileName.length, 12);
  end.writeUInt32LE(centralAt, 16);
  return Buffer.concat([local, fileName, data, central, fileName, end]);
}

/**
 * The stage-2 step that turns stage 1's artifact into a PR number. The artifact
 * is UNTRUSTED -- a fork controls stage 1's definition, and can add a workflow
 * with stage 1's name -- so every case below is a way a hostile or confused
 * artifact must be refused, or a legitimate one accepted, by the shell as
 * written in the workflow. `gh` is stubbed; `jq`, `unzip` and the event file
 * are real.
 */
describe('pr-inherit-issue-labels resolve step', () => {
  const API = 'https://api.github.com';
  const REPO = 'go-to-k/cdkd';
  const SHA = 'a'.repeat(40);
  let root: string;
  let script: string;
  let stub: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-inherit-resolve-'));
    script = join(root, 'resolve.sh');
    writeFileSync(script, runOf(RESOLVE_STEP));
    stub = join(root, 'bin');
    mkdirSync(stub);
    writeFileSync(
      join(stub, 'gh'),
      [
        '#!/usr/bin/env bash',
        'echo "$*" >> "$FX/gh.log"',
        '[ "$1" = api ] || exit 1',
        'path=$2; shift 2; q=.',
        'while [ $# -gt 0 ]; do case "$1" in --jq) q=$2; shift 2 ;; *) shift ;; esac; done',
        'case "$path" in',
        '  */actions/runs/*/artifacts*) jq -r "$q" "$FX/artifacts.json" ;;',
        '  */actions/artifacts/*/zip) [ -f "$FX/fail-zip" ] && { echo "HTTP 500" >&2; exit 1; }',
        '    cat "$FX/artifact.zip" ;;',
        '  */pulls/*) n=${path##*/}',
        '    [ -f "$FX/pull-$n.json" ] || { echo "HTTP 404: Not Found" >&2; exit 1; }',
        '    jq -r "$q" "$FX/pull-$n.json" ;;',
        '  *) echo "unexpected gh $path" >&2; exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(join(stub, 'gh'), 0o755);
    // GitHub's runners and a developer's machine carry `unzip`, and there the
    // REAL one runs. A minimal host (the remote test VMs) does not, and the
    // step then refuses every artifact -- correct for the workflow, useless
    // for these cases. Only there, a shim reading `unzip -p <zip> <entry>`
    // for the STORED entries `storedZip` writes stands in.
    const hasUnzip = spawnSync('sh', ['-c', 'command -v unzip'], { stdio: 'ignore' }).status === 0;
    if (!hasUnzip) {
      writeFileSync(
        join(stub, 'unzip'),
        [
          '#!/usr/bin/env node',
          "const fs = require('node:fs');",
          'const [, , flag, zip, want] = process.argv;',
          "if (flag !== '-p') process.exit(2);",
          'const b = fs.readFileSync(zip);',
          'let at = 0;',
          'while (b.readUInt32LE(at) === 0x04034b50) {',
          '  const size = b.readUInt32LE(at + 18);',
          '  const nameLen = b.readUInt16LE(at + 26);',
          '  const extraLen = b.readUInt16LE(at + 28);',
          "  const name = b.toString('utf8', at + 30, at + 30 + nameLen);",
          '  const start = at + 30 + nameLen + extraLen;',
          '  if (name === want) { process.stdout.write(b.subarray(start, start + size)); process.exit(0); }',
          '  at = start + size;',
          '}',
          'process.exit(11);',
          '',
        ].join('\n'),
      );
      chmodSync(join(stub, 'unzip'), 0o755);
    }
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  interface Case {
    /** Bytes of the `pr-number` entry; `null` zips a differently named entry. */
    content?: string | null;
    /** Overrides the artifact listing. */
    artifacts?: object[];
    pullRequests?: object[];
    /** PRs `gh api repos/R/pulls/N` can answer, by number. */
    pulls?: Record<string, object>;
    runId?: unknown;
    headRepo?: string;
    /** The zip download fails, as a 404 or transport error would. */
    failZip?: boolean;
  }

  let seq = 0;
  function resolve(c: Case): { rc: number; out: string; number: string | null; ghCalls: string[] } {
    const fx = join(root, `case-${seq++}`);
    mkdirSync(fx);
    writeFileSync(
      join(fx, 'artifact.zip'),
      storedZip(c.content === null ? 'something-else' : 'pr-number', c.content ?? '42\n'),
    );
    writeFileSync(
      join(fx, 'artifacts.json'),
      JSON.stringify({
        artifacts: c.artifacts ?? [{ id: 7, name: 'pr-number', expired: false, size_in_bytes: 140 }],
      }),
    );
    for (const [n, body] of Object.entries(c.pulls ?? {})) {
      writeFileSync(join(fx, `pull-${n}.json`), JSON.stringify(body));
    }
    writeFileSync(
      join(fx, 'event.json'),
      JSON.stringify({
        workflow_run: {
          id: c.runId ?? 1234,
          event: 'pull_request',
          head_sha: SHA,
          head_repository: { full_name: c.headRepo ?? 'someone/cdkd' },
          pull_requests: c.pullRequests ?? [],
        },
      }),
    );
    if (c.failZip) writeFileSync(join(fx, 'fail-zip'), '');
    const output = join(fx, 'github-output');
    writeFileSync(output, '');
    let rc = 0;
    let out = '';
    try {
      out = execFileSync('bash', [script], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: `${stub}:${process.env.PATH}`,
          FX: fx,
          REPO,
          GITHUB_API_URL: API,
          GITHUB_EVENT_PATH: join(fx, 'event.json'),
          GITHUB_OUTPUT: output,
        },
      });
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string };
      rc = err.status;
      out = `${err.stdout}${err.stderr}`;
    }
    const lines = readFileSync(output, 'utf8').split('\n').filter(Boolean);
    const m = lines.length === 1 ? /^number=(.*)$/.exec(lines[0]!) : null;
    let ghCalls: string[] = [];
    try {
      ghCalls = readFileSync(join(fx, 'gh.log'), 'utf8').split('\n').filter(Boolean);
    } catch {
      // no gh call at all
    }
    expect(lines.length <= 1, 'the step writes at most one output line').toBe(true);
    return { rc, out, number: m ? m[1]! : null, ghCalls };
  }

  const member = (n: number, base = `${API}/repos/${REPO}`) => ({ number: n, base: { repo: { url: base } } });
  const pull = (sha = SHA, repo: string | null = 'someone/cdkd') => ({
    head: { sha, repo: repo === null ? null : { full_name: repo } },
  });

  it('accepts a number the run lists among its PRs, with no PR lookup', () => {
    const r = resolve({ pullRequests: [member(41), member(42)] });
    expect(r.rc).toBe(0);
    expect(r.number).toBe('42');
    expect(r.ghCalls.some((c) => c.includes('/pulls/'))).toBe(false);
  });

  it('refuses a number the run does NOT list among its PRs', () => {
    const r = resolve({ content: '43\n', pullRequests: [member(42)], pulls: { '43': pull() } });
    expect(r.rc).not.toBe(0);
    expect(r.number).toBeNull();
    expect(r.out).toContain('not among the PRs');
  });

  it('accepts a fork PR whose head is the commit and repository the run ran on', () => {
    const r = resolve({ pulls: { '42': pull() } });
    expect(r.rc).toBe(0);
    expect(r.number).toBe('42');
    expect(r.ghCalls).toContain('api repos/go-to-k/cdkd/pulls/42 --jq [.head.sha, (.head.repo.full_name // "")] | @tsv');
  });

  it('treats listed PRs into ANOTHER repository as no list at all', () => {
    // A same-named branch in the fork can surface the fork's own PRs; their
    // numbers say nothing about PRs in this repo.
    const foreign = resolve({ pullRequests: [member(42, `${API}/repos/someone/cdkd`)] });
    expect(foreign.rc).not.toBe(0);
    expect(foreign.out).toContain('could not read PR #42');

    const looked = resolve({ pullRequests: [member(42, `${API}/repos/someone/cdkd`)], pulls: { '42': pull() } });
    expect(looked.number).toBe('42');
  });

  it.each([
    ['its head moved to another commit', pull('b'.repeat(40))],
    ['its head is in another repository', pull(SHA, 'other/cdkd')],
    ['its head repository was deleted', pull(SHA, null)],
  ])('refuses a fork PR when %s', (_why, body) => {
    const r = resolve({ pulls: { '42': body } });
    expect(r.rc).not.toBe(0);
    expect(r.number).toBeNull();
    expect(r.out).toContain('is not the PR run 1234 belongs to');
  });

  it('refuses when the named PR cannot be read', () => {
    const r = resolve({});
    expect(r.rc).not.toBe(0);
    expect(r.number).toBeNull();
  });

  it.each([
    ['empty', ''],
    ['letters', 'abc\n'],
    ['a leading zero', '042\n'],
    ['zero', '0\n'],
    ['a sign', '+42\n'],
    ['a negative', '-42\n'],
    ['an inner space', '4 2\n'],
    ['a shell payload', '42; touch /tmp/pwned\n'],
    ['two lines', '42\n43\n'],
    ['a CR line ending', '42\r\n'],
    ['eleven digits', '12345678901\n'],
    ['a long digit run truncated to a plausible prefix', `${'9'.repeat(40)}\n`],
  ])('refuses an artifact holding %s, before any PR lookup', (_name, content) => {
    const r = resolve({ content, pullRequests: [member(42)], pulls: { '42': pull() } });
    expect(r.rc).not.toBe(0);
    expect(r.number).toBeNull();
    expect(r.out).toContain('does not hold a PR number');
    expect(r.ghCalls.some((c) => c.includes('/pulls/'))).toBe(false);
  });

  it('refuses an archive without the `pr-number` entry', () => {
    const r = resolve({ content: null, pullRequests: [member(42)] });
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain('does not hold a PR number');
  });

  it.each([
    ['none', []],
    [
      'two',
      [
        { id: 7, name: 'pr-number', expired: false, size_in_bytes: 140 },
        { id: 8, name: 'pr-number', expired: false, size_in_bytes: 140 },
      ],
    ],
  ])('refuses %s live `pr-number` artifacts', (_n, artifacts) => {
    const r = resolve({ artifacts, pullRequests: [member(42)] });
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("expected exactly one 'pr-number' artifact");
    expect(r.ghCalls.some((c) => c.includes('/zip'))).toBe(false);
  });

  it('ignores an expired or differently named artifact beside the live one', () => {
    const r = resolve({
      artifacts: [
        { id: 6, name: 'pr-number', expired: true, size_in_bytes: 140 },
        { id: 5, name: 'other', expired: false, size_in_bytes: 140 },
        { id: 7, name: 'pr-number', expired: false, size_in_bytes: 140 },
      ],
      pullRequests: [member(42)],
    });
    expect(r.number).toBe('42');
    expect(r.ghCalls.some((c) => c.includes('actions/artifacts/7/zip'))).toBe(true);
  });

  it('refuses an oversized artifact without downloading it', () => {
    const r = resolve({
      artifacts: [{ id: 7, name: 'pr-number', expired: false, size_in_bytes: 1025 }],
      pullRequests: [member(42)],
    });
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain('refusing to read it');
    expect(r.ghCalls.some((c) => c.includes('/zip'))).toBe(false);
  });

  it.each([
    ['a null size', { id: 7, name: 'pr-number', expired: false, size_in_bytes: null }],
    ['a non-numeric id', { id: '7/../8', name: 'pr-number', expired: false, size_in_bytes: 140 }],
  ])('refuses an artifact listing with %s without downloading', (_why, art) => {
    const r = resolve({ artifacts: [art], pullRequests: [member(42)] });
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain('artifact listing is malformed');
    expect(r.ghCalls.some((c) => c.includes('/zip'))).toBe(false);
  });

  it('refuses with a message when the download fails', () => {
    const r = resolve({ pullRequests: [member(42)], failZip: true });
    expect(r.rc).not.toBe(0);
    expect(r.number).toBeNull();
    expect(r.out).toContain('could not download artifact 7');
  });

  it('refuses a non-numeric run id before any API call', () => {
    const r = resolve({ runId: '1234/../../x', pullRequests: [member(42)] });
    expect(r.rc).not.toBe(0);
    expect(r.ghCalls).toEqual([]);
  });
});

describe('the two-stage wiring', () => {
  const stage1 = () => parsed(STAGE1);
  const stage2 = () => parsed(WORKFLOW);

  it('stage 1 runs on `pull_request` with no token scope, records only the number', () => {
    const wf = stage1();
    expect(Object.keys(wf.on ?? {})).toEqual(['pull_request']);
    // `edited` is load-bearing: a body edit that adds a `Closes #N` must re-run.
    // `synchronize` too: `pull_request` never starts on a conflicted PR, so the
    // push resolving the conflict is the first event that can.
    expect((wf.on?.['pull_request'] as { types?: string[] }).types?.slice().sort()).toEqual([
      'edited',
      'opened',
      'reopened',
      'synchronize',
    ]);
    expect(wf.permissions).toEqual({});
    const steps = Object.values(wf.jobs ?? {}).flatMap((j) => j.steps ?? []);
    expect(steps.some((s) => String(s.uses ?? '').includes('actions/checkout'))).toBe(false);
    const upload = steps.find((s) => String(s.uses ?? '').startsWith('actions/upload-artifact@'));
    expect(upload?.with?.['name']).toBe('pr-number');
  });

  it('stage 2 is triggered by stage 1 BY NAME', () => {
    const on = stage2().on ?? {};
    expect(Object.keys(on)).toEqual(['workflow_run']);
    const wr = on['workflow_run'] as { workflows?: string[]; types?: string[] };
    // A rename of stage 1 that this list does not follow retires the copy
    // silently: nothing fails, nothing runs.
    expect(wr.workflows).toEqual([readFileSync(STAGE1, 'utf8').match(/^name: (.+)$/m)?.[1]]);
    expect(wr.types).toEqual(['completed']);
  });

  it('stage 2 reads the artifact name stage 1 uploads', () => {
    expect(runOf(RESOLVE_STEP)).toContain('select(.name == "pr-number"');
  });

  it('stage 2 holds the write token on one gated job and executes nothing from the head', () => {
    const wf = stage2();
    expect(wf.permissions).toEqual({});
    const jobs = Object.values(wf.jobs ?? {});
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!;
    expect(job.permissions).toEqual({
      actions: 'read',
      contents: 'read',
      issues: 'read',
      'pull-requests': 'write',
    });
    expect(job.if?.replace(/\s+/g, ' ').trim()).toBe(
      "github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.conclusion == 'success'",
    );
    // No action at all, so no checkout of any ref and no third-party code with
    // the write token.
    expect((job.steps ?? []).filter((s) => s.uses)).toEqual([]);
    // Fork-chosen text (head branch, head repo) never reaches a shell through
    // an expression; the event file is read with `jq` instead.
    for (const s of job.steps ?? []) expect(s.run ?? '').not.toContain('${{');
    const copy = (job.steps ?? []).find((s) => s.name === COPY_STEP);
    expect(copy?.env?.['PR_NUMBER']).toBe('${{ steps.resolve.outputs.number }}');
    expect((job.steps ?? []).find((s) => s.name === RESOLVE_STEP)?.id).toBe('resolve');
  });
});
