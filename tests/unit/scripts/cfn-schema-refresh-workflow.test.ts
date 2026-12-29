import { describe, it, expect } from 'vite-plus/test';
import {
  CHECK_GUIDANCE,
  CYCLE_PLACEHOLDER,
  PR_NUMBER_PLACEHOLDER,
} from '../../../scripts/diagnose-schema-refresh.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { parse as parseYaml } from 'yaml';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WORKFLOW_PATH = join(REPO_ROOT, '.github', 'workflows', 'cfn-schema-refresh.yml');
const VITE_CONFIG_PATH = join(REPO_ROOT, 'vite.config.ts');

const workflow = readFileSync(WORKFLOW_PATH, 'utf8');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const parsed: any = parseYaml(workflow);

  const steps: Array<{
    name?: string;
    id?: string;
    if?: string;
    run?: string;
    uses?: string;
    env?: Record<string, string>;
  }> =
    parsed.jobs.refresh.steps;
  const byName = (name: string) => {
    const step = steps.find((s) => s.name === name);
    expect(step, `no step named ${JSON.stringify(name)} — it was renamed or deleted`).toBeDefined();
    return step!;
  };

  /**
   * Strips `#` lines: workflow comments quote the wrong forms, which would trip the negative
   * assertions.
   */
  const shellOf = (name: string) =>
    byName(name)
      .run!.split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n');

  it('refreshes the registry create-only snapshot and counts it as drift', () => {
    expect(shellOf('Refresh fixtures from the public schema bundle')).toContain(
      'vp run gen:cfn-registry-create-only-paths'
    );
    expect(shellOf('Detect drift')).toContain('tests/fixtures/cfn-registry-create-only-paths.json');
    expect(shellOf('Publish the refresh')).toContain(
      'tests/fixtures/cfn-registry-create-only-paths.json'
    );
  });

  it('counts the registry read-only capture as drift and commits it', () => {
    expect(shellOf('Detect drift')).toContain('tests/fixtures/cfn-registry-read-only-paths.json');
    expect(shellOf('Publish the refresh')).toContain(
      'tests/fixtures/cfn-registry-read-only-paths.json'
    );
  });

  it('counts the registry primary-identifier capture as drift and commits it', () => {
    expect(shellOf('Detect drift')).toContain('tests/fixtures/cfn-registry-primary-identifiers.json');
    expect(shellOf('Publish the refresh')).toContain(
      'tests/fixtures/cfn-registry-primary-identifiers.json'
    );
  });

  it('refreshes the registry secret-path snapshot and counts it as drift', () => {
    expect(shellOf('Refresh fixtures from the public schema bundle')).toContain('vp run gen:cfn-registry-secret-paths');
    expect(shellOf('Detect drift')).toContain('tests/fixtures/cfn-registry-secret-paths.json');
    expect(shellOf('Publish the refresh')).toContain('tests/fixtures/cfn-registry-secret-paths.json');
  });

  it('refreshes the registry unordered-path capture and counts it as drift', () => {
    expect(shellOf('Refresh fixtures from the public schema bundle')).toContain('vp run gen:cfn-registry-unordered-paths');
    expect(shellOf('Detect drift')).toContain('tests/fixtures/cfn-registry-unordered-paths.json');
    expect(shellOf('Publish the refresh')).toContain('tests/fixtures/cfn-registry-unordered-paths.json');
  });

  it('refreshes the registry scalar-type capture and counts it as drift', () => {
    expect(shellOf('Refresh fixtures from the public schema bundle')).toContain('vp run gen:cfn-registry-scalar-types');
    expect(shellOf('Detect drift')).toContain('tests/fixtures/cfn-registry-scalar-types.json');
    expect(shellOf('Publish the refresh')).toContain('tests/fixtures/cfn-registry-scalar-types.json');
  });

  it('refreshes the reference not-updatable capture and counts it as drift', () => {
    expect(shellOf("Refresh the reference's not-updatable capture")).toContain('vp run gen:cfn-docs-updates-not-supported');
    expect((byName("Refresh the reference's not-updatable capture") as { 'continue-on-error'?: unknown })['continue-on-error']).toBe(true);
    expect(shellOf('Refresh fixtures from the public schema bundle')).not.toContain('gen:cfn-docs-updates-not-supported');
    expect((byName("Refresh the reference's not-updatable capture") as { id?: unknown }).id).toBe('docs_crawl');
    expect((byName("Refresh the reference's not-updatable capture") as { 'timeout-minutes'?: unknown })['timeout-minutes']).toBe(12);
    expect(shellOf("Refresh the reference's not-updatable capture")).toContain('if [ "${EVENT_NAME}" = "schedule" ] && [ "$(date -u +%u)" != "1" ]; then');
    const fail = byName('Fail the run if the reference crawl failed') as { if?: unknown };
    expect(fail.if).toBe("always() && steps.docs_crawl.outcome == 'failure'");
    expect(shellOf('Fail the run if the reference crawl failed')).toContain('exit 1');
    expect(steps[steps.length - 1]!.name).toBe('Fail the run if the reference crawl failed');
    expect(shellOf('Detect drift')).toContain('tests/fixtures/cfn-docs-updates-not-supported.json');
    expect(shellOf('Publish the refresh')).toContain('tests/fixtures/cfn-docs-updates-not-supported.json');
  });

/** Stops at the arm's own `fi`: later `exit 1`s in the step would satisfy a slice to the end. */
const guardArm = (shell: string, needle: string) => {
  const at = shell.indexOf(needle);
  expect(at, `the guard announcing ${JSON.stringify(needle)} is gone`).toBeGreaterThan(-1);
  const rest = shell.slice(at);
  const end = rest.search(/\n\s*fi\b/);
  expect(end, `the guard announcing ${JSON.stringify(needle)} is never closed`).toBeGreaterThan(-1);
  return rest.slice(0, end);
};

/** A `case` arm closes with `;;`; `guardArm` would run on and read a later block's exit. */
const caseArm = (shell: string, needle: string) => {
  const at = shell.indexOf(needle);
  expect(at, `the case arm announcing ${JSON.stringify(needle)} is gone`).toBeGreaterThan(-1);
  const rest = shell.slice(at);
  const end = rest.search(/\n\s*;;/);
  expect(end, `the case arm announcing ${JSON.stringify(needle)} is never closed`).toBeGreaterThan(
    -1
  );
  return rest.slice(0, end);
};

const REFRESH_TASK = 'gen:cfn-schemas-from-zip';

const MARK_STEP = 'Mark whether the PR needs a decision';

const SETTLE_STEP = 'Settle the removals that carry no judgement';

const BRANCH_PREFIX = 'bot/cfn-schema-refresh/';

const CHANGELOG_STEP = "Record the refresh's changelog fragment";

const FRAGMENT_PATH = '/tmp/changelog-fragment.md';

describe('cfn-schema-refresh workflow (issue #2718)', () => {
  it('is not vacuous — the file exists and has real content', () => {
    expect(workflow.length).toBeGreaterThan(2000);
  });

  it('runs daily on a schedule AND is manually dispatchable', () => {
    expect(workflow).toMatch(/^\s*schedule:$/m);
    expect(workflow).toMatch(/^\s*workflow_dispatch:$/m);
    expect(parsed.on.schedule).toEqual([{ cron: '37 4 * * *' }]);
  });

  describe('step wiring', () => {
    it('refreshes and probes drift UNCONDITIONALLY, gating only the publish', () => {
      for (const name of ['Refresh fixtures from the public schema bundle', 'Detect drift']) {
        expect(byName(name).if).toBeUndefined();
      }
      expect(byName('Publish the refresh').if).toBe(
        "steps.drift.outputs.drifted == 'true' || steps.settle.outputs.settled == 'true'"
      );
      for (const name of ['Regenerate the derived artifacts', 'Diagnose what needs a decision']) {
        expect(byName(name).if).toContain("steps.drift.outputs.drifted == 'true'");
        expect(byName(name).if, `${name} runs unconditionally`).not.toBeUndefined();
      }
    });

    it('renders the fragment in the diagnosis, before Publish commits the fixtures', () => {
      expect(shellOf('Diagnose what needs a decision')).toContain(`--changelog-out ${FRAGMENT_PATH}`);
      const stepNames = parsed.jobs.refresh.steps.map((s: { name?: string }) => s.name);
      expect(stepNames.indexOf('Diagnose what needs a decision')).toBeLessThan(
        stepNames.indexOf('Publish the refresh')
      );
      expect(stepNames.indexOf('Publish the refresh')).toBeLessThan(
        stepNames.indexOf(CHANGELOG_STEP)
      );
    });

    it('commits the fragment only when this cycle published a PR', () => {
      expect(byName(CHANGELOG_STEP).if).toBe("steps.publish.outputs.pr_number != ''");
    });

    it('tells a cycle with no behaviour delta apart from a diagnosis that died', () => {
      const shell = shellOf(CHANGELOG_STEP);
      const missing = guardArm(shell, `! -f ${FRAGMENT_PATH}`);
      expect(missing).toMatch(/::warning::/);
      expect(missing).toContain('exit 0');
      expect(missing).not.toContain('exit 1');
      const empty = guardArm(shell, `! -s ${FRAGMENT_PATH}`);
      expect(empty).toContain('exit 0');
      expect(empty).not.toContain('::warning::');
    });

    it('refuses to commit a fragment whose PR or cycle reference never resolved', () => {
      const shell = shellOf(CHANGELOG_STEP);
      for (const placeholder of [PR_NUMBER_PLACEHOLDER, CYCLE_PLACEHOLDER]) {
        expect(guardArm(shell, `! grep -q '${placeholder}'`)).toMatch(/::error::[\s\S]*exit 1/);
        expect(shell).toContain(`s/${placeholder}/`);
      }
    });

    it('spells the placeholders the way the RENDERER spells them', () => {
      const shell = shellOf(CHANGELOG_STEP);
      expect(shell).toContain(PR_NUMBER_PLACEHOLDER);
      expect(shell).toContain(CYCLE_PLACEHOLDER);
    });

    it('declares every variable the step reads', () => {
      const step = byName(CHANGELOG_STEP);
      const shell = shellOf(CHANGELOG_STEP);
      const referenced = new Set([...shell.matchAll(/\$\{([A-Z][A-Z0-9_]*)[:}]/g)].map((m) => m[1]!));
      expect(referenced.size, 'no environment reads found — the scan broke').toBeGreaterThanOrEqual(
        3
      );
      const RUNNER_PROVIDED = new Set(['GITHUB_REPOSITORY']);
      const assigned = new Set(
        [...shell.matchAll(/(?:^|[\s;])([A-Za-z_][A-Za-z0-9_]*)=/gm)].map((m) => m[1]!)
      );
      for (const name of referenced) {
        expect(
          Object.keys(step.env ?? {}).includes(name) ||
            RUNNER_PROVIDED.has(name) ||
            assigned.has(name),
          `\${${name}} is read but neither declared in env:, assigned by the step, nor provided by the runner`
        ).toBe(true);
      }
    });

    it('dates the fragment in the format the assembler requires', () => {
      expect(shellOf(CHANGELOG_STEP)).toContain('date -u +%Y-%m-%d');
    });

    it('stages only the fragment it just wrote', () => {
      const shell = shellOf(CHANGELOG_STEP);
      expect(shell).toContain('git add "${entry}"');
      expect(shell).not.toMatch(/git add\s+(-A|--all|\.)\b/);
    });

    it('never overwrites a fragment already on the branch', () => {
      const shell = shellOf(CHANGELOG_STEP);
      expect(shell).toContain('for f in changelog.d/entries/"${cycle}"-"${PR_NUMBER}"-*.md');
      expect(shell, 'a leading * would span the SLUG and match another lane’s fragment').not.toMatch(
        /entries\/\*-"\$\{PR_NUMBER\}"/
      );
      expect(shell).not.toContain('ls changelog.d/entries');
      const at = shell.indexOf('if [ -n "${existing}" ]');
      expect(at, 'the create-only guard is gone').toBeGreaterThan(-1);
      const arm = shell.slice(at, shell.indexOf('exit 0', at) + 6);
      expect(arm).toContain('exit 0');
      expect(arm).not.toContain('rm ');
      expect(arm).toContain('cmp -s "${existing}" /tmp/fragment-final.md');
      expect(arm).toMatch(/::warning::[^\n]*differs from what this run rendered/);
      expect(shell).toContain('changelog.d/entries/${cycle}-${PR_NUMBER}-cfn-schema-refresh.md');
    });

    it('does not fail the job when the fragment push loses a race', () => {
      const shell = shellOf(CHANGELOG_STEP);
      const at = shell.indexOf('if ! git push');
      expect(at, 'the fragment push is no longer guarded').toBeGreaterThan(-1);
      const arm = shell.slice(at, at + shell.slice(at).search(/\n\s*fi\b/));
      expect(arm).toMatch(/::warning::/);
      expect(arm).not.toMatch(/exit 1/);
      expect(shell).not.toContain('${{');
    });

    it('switches onto the open PR branch only when one is open', () => {
      expect(byName("Switch to the open refresh PR's branch").if).toBe(
        "steps.open_pr.outputs.number != ''"
      );
    });

    it('pushes onto an open PR ADDITIVELY — never forcing over a human commit', () => {
      const publish = shellOf('Publish the refresh');
      expect(publish).toContain('${existing_branch}');
      expect(publish).toMatch(/recomputes the same drift/);
      // Sliced as a block because the push is line-continued, so a one-line regex misses an added
      // `--force`.
      const armStart = publish.indexOf('if [ -n "${existing_branch');
      const armEnd = publish.slice(armStart).search(/\n\s*else\s*\n/) + armStart;
      expect(armStart, 'existing-branch arm not found').toBeGreaterThanOrEqual(0);
      expect(armEnd, 'existing-branch arm has no else').toBeGreaterThan(armStart);
      expect(publish.slice(armStart, armEnd)).not.toContain('force');
    });

    it('posts the diagnosis, on a new PR and on an updated one alike', () => {
      const publish = shellOf('Publish the refresh');
      const diagnose = shellOf('Diagnose what needs a decision');
      expect(diagnose).toContain('diagnose-schema-refresh.mjs');
      expect(publish).not.toContain('diagnose-schema-refresh.mjs');
      const order = steps.map((st) => st.name);
      expect(order.indexOf('Diagnose what needs a decision')).toBeLessThan(
        order.indexOf('Publish the refresh')
      );
      expect(publish).toMatch(/gh pr comment[\s\S]{0,120}--body-file \/tmp\/diagnosis\.md/);
      expect(publish).toContain('--body-file /tmp/pr-body.md');
    });

    it('no longer writes the umbrella from here, and gives up the scope that took', () => {
      expect(workflow, 'the umbrella splice is back in the refresh job').not.toContain(
        'MARKER_BEGIN'
      );
      expect(workflow).not.toContain('gh issue edit');
      expect(workflow).not.toContain('--umbrella-checklist');
      expect(
        parsed.jobs.refresh.permissions,
        'issues: write is back on the job that no longer touches an issue'
      ).not.toHaveProperty('issues');
    });

    it('settles the judgement-free removals BEFORE the checks grade them', () => {
      const names = steps.map((s) => s.name).filter((n): n is string => n !== undefined);
      const settleAt = names.indexOf(SETTLE_STEP);
      expect(settleAt, 'the settle step is gone').toBeGreaterThan(-1);
      expect(settleAt, 'the removals are settled after the checks have graded them').toBeLessThan(
        names.indexOf('Regenerate the derived artifacts')
      );
      expect(names.indexOf('Detect drift')).toBeLessThan(settleAt);
      expect(byName(SETTLE_STEP).if).toBe(
        "steps.drift.outputs.drifted == 'true' || steps.open_pr.outputs.number != ''"
      );
    });

    it('holds NO token while it rewrites a committed judgement file', () => {
      expect(byName(SETTLE_STEP).env, 'the settle step carries a token').toBeUndefined();
      expect(shellOf(SETTLE_STEP)).toContain('--write-auto-tolerated');
    });

    it('refuses an absent settle record rather than reading it as "settled nothing"', () => {
      const settle = shellOf(SETTLE_STEP);
      expect(settle).toContain('[ -s /tmp/auto-tolerated.json ]');
      expect(
        settle.indexOf('--write-auto-tolerated'),
        'the emptiness test runs before the write it inspects'
      ).toBeLessThan(settle.indexOf('[ -s /tmp/auto-tolerated.json ]'));
      expect(shellOf('Diagnose what needs a decision')).toContain(
        '--auto-tolerated /tmp/auto-tolerated.json'
      );
    });

    it('COMMITS a settlement even on a day AWS did not move', () => {
      expect(byName('Publish the refresh').if).toBe(
        "steps.drift.outputs.drifted == 'true' || steps.settle.outputs.settled == 'true'"
      );
      expect(byName(SETTLE_STEP).id).toBe('settle');
      const settle = shellOf(SETTLE_STEP);
      expect(settle).toContain(
        'git status --porcelain -- tests/fixtures/cfn-schemas/_todo-backfill.json'
      );
      expect(settle).toContain('echo "settled=true" >> "$GITHUB_OUTPUT"');
      expect(settle).toContain('echo "settled=false" >> "$GITHUB_OUTPUT"');
    });

    it('refuses to open a NEW PR for a settlement with no refresh behind it', () => {
      const publish = shellOf('Publish the refresh');
      const arm = guardArm(publish, 'if [ "${DRIFTED}" != "true" ]; then');
      expect(arm, 'the branch-creating path no longer refuses a driftless cycle').toContain(
        'exit 1'
      );
      expect(arm).toContain('::error::');
      expect(byName('Publish the refresh').env).toHaveProperty(
        'DRIFTED',
        '${{ steps.drift.outputs.drifted }}'
      );
    });

    it('commits the tolerance file the settle step wrote', () => {
      expect(shellOf('Publish the refresh')).toContain('tests/fixtures/cfn-schemas/');
    });

    it('derives the decision count from the SAME run that rendered the body', () => {
      const diagnose = shellOf('Diagnose what needs a decision');
      expect(diagnose).toContain('--decision-count-out /tmp/decision-count.txt');
      const invocations = diagnose.match(/node scripts\/diagnose-schema-refresh\.mjs/g) ?? [];
      expect(
        invocations.length,
        'the diagnosis is invoked more than once, so the count and the report can disagree'
      ).toBe(1);
    });

    it('recomputes the marking while a PR is open, even on a day with no drift', () => {
      for (const name of ['Regenerate the derived artifacts', 'Diagnose what needs a decision']) {
        expect(byName(name).if, `${name} cannot run on the open-PR arm`).toBe(
          "steps.drift.outputs.drifted == 'true' || steps.open_pr.outputs.number != ''"
        );
      }
      expect(byName('Publish the refresh').if).toBe(
        "steps.drift.outputs.drifted == 'true' || steps.settle.outputs.settled == 'true'"
      );
      expect(
        byName('Publish the refresh').if,
        'Publish now commits on the bare open-PR arm, every quiet day'
      ).not.toContain('steps.open_pr.outputs.number');
    });

    it('marks the PR this cycle published, or the one already open', () => {
      expect(byName('Mark whether the PR needs a decision').if).toBe(
        "steps.publish.outputs.pr_number != '' || steps.open_pr.outputs.number != ''"
      );
      expect(shellOf('Publish the refresh')).toContain('pr_number=${pr_number:-}');
      const mark = shellOf('Mark whether the PR needs a decision');
      expect(mark).toContain('pr="${PUBLISHED_PR:-${OPEN_PR}}"');
    });

    it('refuses to re-mark from a count it did not read', () => {
      const mark = shellOf(MARK_STEP);
      expect(mark).toMatch(/if \[ ! -s \/tmp\/decision-count\.txt \]; then/);
      const arm = guardArm(mark, '/tmp/decision-count.txt is missing or empty');
      expect(arm, 'the unread-count guard no longer fails the step').toContain('exit 1');
      expect(
        arm,
        'the unread-count guard now falls through into the marking below'
      ).not.toContain('exit 0');
      expect(mark).toContain("''|*[!0-9]*)");
      const nonNumeric = caseArm(mark, "is not a number");
      expect(nonNumeric, 'a non-numeric count no longer fails the step').toContain('exit 1');
      expect(nonNumeric, 'a non-numeric count is marked from anyway').not.toContain('exit 0');
    });

    it('writes a title suffix it can also strip, so the step is idempotent', () => {
      const mark = shellOf(MARK_STEP);
      const sed = mark.match(/base=\$\(printf '%s' "\$\{current\}" \| sed -E 's\/(.*)\/\/'\)/);
      expect(sed, 'the base title is no longer derived by stripping the suffix').not.toBeNull();
      const pattern = sed![1]!;
      expect(pattern, 'the strip pattern grew a construct this case cannot evaluate').not.toMatch(
        /\\[0-9]|\[:[a-z]+:\]|\(\?/
      );
      const strip = new RegExp(pattern);

      const suffixes = [...mark.matchAll(/^\s*title="\$\{base\}([^"]*)"$/gm)].map((m) => m[1]!);
      expect(
        suffixes.length,
        'the step no longer builds its title from ${base} — the producer half is gone'
      ).toBe(3);
      expect(suffixes, 'the zero-decision title is no longer the bare base').toContain('');

      const base = 'chore(schemas): refresh CFn schema fixtures (2026-09-07)';
      for (const suffix of suffixes) {
        for (const count of ['2', '12']) {
          const title = base + suffix.split('${decisions}').join(count);
          if (suffix === '') {
            expect(title, 'the zero-decision title is not the base').toBe(base);
          } else {
            expect(title, `${JSON.stringify(title)} carries no suffix to strip`).not.toBe(base);
            expect(title, `the stripper does not match ${JSON.stringify(title)}`).toMatch(strip);
          }
          expect(
            title.replace(strip, ''),
            `stripping ${JSON.stringify(title)} does not return the base byte-identically`
          ).toBe(base);
        }
      }
      const decoy = `${base} — 3 decisions needed for the release`;
      expect(decoy.replace(strip, ''), 'the stripper is not anchored to the end').toBe(decoy);
    });

    it('clears the label at zero and never assigns on that path', () => {
      const mark = shellOf(MARK_STEP);
      // `lastIndexOf`: the title and marking gates are spelled identically, and the marking one is
      // last.
      const gate = 'if [ "${decisions}" = "0" ]; then';
      const zeroAt = mark.lastIndexOf(gate);
      expect(zeroAt, 'the zero-decision marking arm is gone').toBeGreaterThan(-1);
      expect(
        mark.indexOf(gate),
        'the title gate and the marking gate collapsed into one'
      ).toBeLessThan(zeroAt);
      const zeroArm = guardArm(mark.slice(zeroAt), gate);
      expect(zeroArm).toContain('--remove-label "${DECISION_LABEL}"');
      expect(zeroArm, 'the settled PR is still being assigned').not.toContain('--add-assignee');
      expect(zeroArm, 'the settled PR is still being labelled').not.toContain('--add-label');
      expect(zeroArm, 'the zero arm falls through into the marking below').toContain('exit 0');
    });

    it('labels AND assigns when a decision remains — the assignee is the notification', () => {
      const mark = shellOf(MARK_STEP);
      expect(mark).toContain('--add-label "${DECISION_LABEL}"');
      expect(mark).toContain('--add-assignee "${GITHUB_REPOSITORY_OWNER}"');
      expect(mark, 'the assignee is hard-coded').not.toMatch(/--add-assignee "go-to-k"/);
      const assignAt = mark.indexOf('--add-assignee "${GITHUB_REPOSITORY_OWNER}"');
      const addLabelAt = mark.indexOf('--add-label "${DECISION_LABEL}"');
      expect(
        assignAt,
        'the label is added before the assignee — a missing label kills the only notification'
      ).toBeLessThan(addLabelAt);
      expect(
        guardArm(mark, 'if ! gh pr edit "${pr}" --add-label "${DECISION_LABEL}"; then'),
        'the assignment moved inside the label-failure arm'
      ).not.toContain('--add-assignee');
    });

    it('does not create the decision label, and says so when it is missing', () => {
      const mark = shellOf(MARK_STEP);
      // Match only a line-leading command: the refusal message also names `gh label create`.
      const createsLabel = mark
        .split('\n')
        .some((l) => /^\s*gh label create\b/.test(l));
      expect(createsLabel, 'the job creates the label it should be asking for').toBe(false);
      expect(mark).toMatch(/if ! gh pr edit "\$\{pr\}" --add-label "\$\{DECISION_LABEL\}"; then/);
      expect(mark).toContain('gh label create needs-decision');
      const failArm = guardArm(
        mark,
        'if ! gh pr edit "${pr}" --add-label "${DECISION_LABEL}"; then'
      );
      expect(failArm, 'the missing-label case does not announce itself').toContain(
        "Could not add the '${DECISION_LABEL}' label"
      );
      expect(failArm, 'a missing label no longer records a failure').toContain('marks_failed=1');
      expect(failArm, 'the label arm exits inside itself, taking the assignee down').not.toContain(
        'exit 1'
      );
      const assignArm = guardArm(
        mark,
        'if ! gh pr edit "${pr}" --add-assignee "${GITHUB_REPOSITORY_OWNER}"; then'
      );
      expect(assignArm, 'a failed assignment does not announce itself').toContain('::error::');
      expect(assignArm, 'a failed assignment no longer records a failure').toContain(
        'marks_failed=1'
      );
      expect(assignArm, 'the assignee arm exits inside itself, taking the label down').not.toContain(
        'exit 1'
      );
      expect(failArm, 'a missing label now reports success').not.toContain('exit 0');
      expect(
        guardArm(mark, 'if [ "${marks_failed}" != "0" ]; then'),
        'both marks failed and the step reported success'
      ).toContain('exit 1');
    });

    it('declares every variable its shell reads — a dropped one is a daily set -u death', () => {
      const step = byName(MARK_STEP);
      expect(step.env).toEqual({
        GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
        PUBLISHED_PR: '${{ steps.publish.outputs.pr_number }}',
        OPEN_PR: '${{ steps.open_pr.outputs.number }}',
        DECISION_LABEL: 'needs-decision',
        VERDICT_BEGIN: '<!-- BEGIN generated: decision verdict -->',
        VERDICT_END: '<!-- END generated: decision verdict -->',
      });

      const mark = shellOf(MARK_STEP);
      const referenced = new Set(
        [...mark.matchAll(/\$\{([A-Z][A-Z0-9_]*)[:}]/g)].map((m) => m[1]!)
      );
      expect(
        referenced.size,
        'no environment reads found in the marking step — the scan broke'
      ).toBeGreaterThanOrEqual(6);
      const RUNNER_PROVIDED = new Set(['GITHUB_REPOSITORY', 'GITHUB_REPOSITORY_OWNER']);
      // The `[\s;]` class catches the second of `;`-joined assignments.
      const assigned = new Set(
        [...mark.matchAll(/(?:^|[\s;])([A-Za-z_][A-Za-z0-9_]*)=/gm)].map((m) => m[1]!)
      );
      for (const name of referenced) {
        expect(
          Object.keys(step.env ?? {}).includes(name) ||
            RUNNER_PROVIDED.has(name) ||
            assigned.has(name),
          `\${${name}} is read but neither declared in env:, assigned by the step, nor provided by the runner`
        ).toBe(true);
      }
      expect(mark, 'the verdict marker text is hardcoded in the shell').not.toContain(
        '<!-- BEGIN generated'
      );
      expect(mark).toContain('"${VERDICT_BEGIN}"');
      expect(mark).toContain('"${VERDICT_END}"');
    });

    it('re-checks the PR is still OPEN before marking it', () => {
      const mark = shellOf(MARK_STEP);
      expect(mark).toMatch(/state=\$\(gh pr view "\$\{pr\}" --json state --jq \.state\)/);
      const arm = guardArm(mark, 'if [ "${state}" != "OPEN" ]; then');
      expect(arm, 'the non-OPEN case marks the PR anyway').toContain('exit 0');
      expect(arm, 'the non-OPEN arm writes to the PR').not.toContain('gh pr edit');
      expect(arm, 'the non-OPEN arm writes to the PR').not.toContain('gh api');
      const stateAt = mark.indexOf('state=$(gh pr view');
      for (const write of ['gh api -X PATCH', 'gh pr edit']) {
        const at = mark.indexOf(write);
        expect(at, `${write} is gone — this case guards nothing`).toBeGreaterThan(-1);
        expect(at, `${write} runs before the OPEN re-check`).toBeGreaterThan(stateAt);
      }
    });

    it('leaves an outstanding count alone on a day with no drift', () => {
      const mark = shellOf(MARK_STEP);
      const arm = guardArm(
        mark,
        'if [ -z "${PUBLISHED_PR}" ] && [ "${decisions}" != "0" ]; then'
      );
      expect(arm, 'the no-drift arm re-marks from an incomparable count').toContain('exit 0');
      expect(arm, 'the no-drift arm still writes to the PR').not.toContain('gh pr edit');
      expect(arm, 'the no-drift arm still writes to the PR').not.toContain('gh api');
      expect(mark.indexOf('current=$(gh pr view')).toBeGreaterThan(
        mark.indexOf('if [ -z "${PUBLISHED_PR}" ] && [ "${decisions}" != "0" ]; then')
      );
    });

    it('refuses to CLEAR on a no-drift day whose regeneration changed files', () => {
      const mark = shellOf(MARK_STEP);
      // Must list the same paths `Publish the refresh` commits.
      expect(mark).toContain(
        'regen=$(git status --porcelain -- src/provisioning/ src/analyzer/replacement-rules/ docs/ tests/fixtures/cfn-schemas/ tests/fixtures/cfn-registry-create-only-paths.json tests/fixtures/cfn-registry-conditional-create-only-paths.json tests/fixtures/cfn-registry-read-only-paths.json tests/fixtures/cfn-registry-top-level-required.json tests/fixtures/cfn-registry-top-level-properties.json tests/fixtures/cfn-registry-nested-required.json tests/fixtures/cfn-registry-unreached-nested-required.json tests/fixtures/cfn-registry-closed-objects.json tests/fixtures/cfn-registry-property-shapes.json tests/fixtures/cfn-registry-top-level-defaults.json tests/fixtures/cfn-registry-top-level-deprecated.json tests/fixtures/cfn-registry-primary-identifiers.json tests/fixtures/cfn-registry-handler-timeouts.json tests/fixtures/cfn-registry-handlers.json tests/fixtures/cfn-registry-replacement-strategies.json tests/fixtures/cfn-registry-tag-schemas.json tests/fixtures/cfn-registry-secret-paths.json tests/fixtures/cfn-registry-unordered-paths.json tests/fixtures/cfn-registry-positional-set-paths.json tests/fixtures/cfn-registry-scalar-types.json tests/fixtures/cfn-registry-optional-names.json tests/fixtures/cfn-docs-updates-not-supported.json scripts/cc-update-unmeasured-baseline.txt scripts/registry-spec-gap-baseline.txt)'
      );
      const publish = shellOf('Publish the refresh');
      for (const path of [
        'src/provisioning/',
        'src/analyzer/replacement-rules/',
        'docs/',
        'tests/fixtures/cfn-schemas/',
        'tests/fixtures/cfn-registry-create-only-paths.json',
        'tests/fixtures/cfn-registry-conditional-create-only-paths.json',
        'tests/fixtures/cfn-registry-read-only-paths.json',
        'tests/fixtures/cfn-registry-top-level-required.json',
        'tests/fixtures/cfn-registry-top-level-properties.json',
        'tests/fixtures/cfn-registry-nested-required.json',
        'tests/fixtures/cfn-registry-unreached-nested-required.json',
        'tests/fixtures/cfn-registry-closed-objects.json',
        'tests/fixtures/cfn-registry-property-shapes.json',
        'tests/fixtures/cfn-registry-top-level-defaults.json',
        'tests/fixtures/cfn-registry-top-level-deprecated.json',
        'tests/fixtures/cfn-registry-primary-identifiers.json',
        'tests/fixtures/cfn-registry-handler-timeouts.json',
        'tests/fixtures/cfn-registry-handlers.json',
        'tests/fixtures/cfn-registry-replacement-strategies.json',
        'tests/fixtures/cfn-registry-tag-schemas.json',
        'tests/fixtures/cfn-registry-secret-paths.json',
        'tests/fixtures/cfn-registry-unordered-paths.json',
        'tests/fixtures/cfn-registry-positional-set-paths.json',
        'tests/fixtures/cfn-registry-scalar-types.json',
        'tests/fixtures/cfn-registry-optional-names.json',
        'scripts/cc-update-unmeasured-baseline.txt',
        'scripts/registry-spec-gap-baseline.txt',
      ]) {
        expect(publish, `${path} is no longer committed — the clean-tree probe is now wrong`).toContain(
          path
        );
      }
      const noPublish = guardArm(mark, 'if [ -z "${PUBLISHED_PR}" ]; then');
      expect(noPublish, 'the clean-tree probe escaped its no-publish guard').toContain(
        'git status --porcelain -- src/provisioning/ src/analyzer/replacement-rules/ docs/ tests/fixtures/cfn-schemas/ tests/fixtures/cfn-registry-create-only-paths.json tests/fixtures/cfn-registry-conditional-create-only-paths.json tests/fixtures/cfn-registry-read-only-paths.json tests/fixtures/cfn-registry-top-level-required.json tests/fixtures/cfn-registry-top-level-properties.json tests/fixtures/cfn-registry-nested-required.json tests/fixtures/cfn-registry-unreached-nested-required.json tests/fixtures/cfn-registry-closed-objects.json tests/fixtures/cfn-registry-property-shapes.json tests/fixtures/cfn-registry-top-level-defaults.json tests/fixtures/cfn-registry-top-level-deprecated.json tests/fixtures/cfn-registry-primary-identifiers.json tests/fixtures/cfn-registry-handler-timeouts.json tests/fixtures/cfn-registry-handlers.json tests/fixtures/cfn-registry-replacement-strategies.json tests/fixtures/cfn-registry-tag-schemas.json tests/fixtures/cfn-registry-secret-paths.json tests/fixtures/cfn-registry-unordered-paths.json tests/fixtures/cfn-registry-positional-set-paths.json tests/fixtures/cfn-registry-scalar-types.json tests/fixtures/cfn-registry-optional-names.json'
      );
      const dirty = guardArm(mark, 'if [ -n "${regen}" ]; then');
      expect(dirty, 'a dirty tree still gets its marking cleared').toContain('exit 0');
      expect(dirty, 'the dirty-tree refusal is silent').toContain('::warning::');
      expect(dirty, 'the dirty-tree arm writes to the PR').not.toContain('gh pr edit');
    });

    it('PATCHes the title only when it actually changed, through the API endpoint', () => {
      const mark = shellOf(MARK_STEP);
      const arm = guardArm(mark, 'if [ "${title}" != "${current}" ]; then');
      expect(arm, 'the title PATCH escaped its changed-title guard').toContain(
        'gh api -X PATCH "repos/${GITHUB_REPOSITORY}/pulls/${pr}" -f title="${title}"'
      );
      expect(
        [...mark.matchAll(/-f title=/g)].length,
        'more than one title write — only the guarded one is fenced'
      ).toBe(1);
      expect(mark).toContain('/pulls/${pr}"');
      expect(mark, 'the title is threaded through gh pr edit again').not.toMatch(
        /gh pr edit[^\n]*--title/
      );
    });

    it('derives the base title from the PR, not from a value threaded into the step', () => {
      const mark = shellOf(MARK_STEP);
      const currentAt = mark.indexOf('current=$(gh pr view "${pr}" --json title --jq .title)');
      expect(currentAt, 'the current title is no longer read off the PR').toBeGreaterThan(-1);
      const baseAt = mark.indexOf('base=$(printf \'%s\' "${current}" | sed -E');
      expect(baseAt, 'the base is no longer derived from the current title').toBeGreaterThan(-1);
      expect(baseAt, 'the base is derived before the title it derives from is read').toBeGreaterThan(
        currentAt
      );
      expect(Object.keys(byName(MARK_STEP).env ?? {}), 'a title is threaded in through env').not.toContain(
        'BASE_TITLE'
      );
      expect(mark, 'the base is rebuilt from a literal instead of the PR').not.toMatch(
        /base="chore/
      );
    });

    it('maintains ONE verdict block at the top of the body, and refuses to guess', () => {
      const mark = shellOf(MARK_STEP);
      const guard =
        'if [ "${vb_count}" = "1" ] && [ "${ve_count}" = "1" ] && [ "${ve}" -gt "${vb}" ]; then';
      expect(mark, 'the unambiguous-block guard is gone').toContain(guard);
      const block = guardArm(mark, guard);
      const elifAt = block.indexOf('elif [ "${vb_count}" = "0" ] && [ "${ve_count}" = "0" ]');
      expect(elifAt, 'the insert arm is gone — a body with no block is never given one').toBeGreaterThan(-1);
      const elseAt = block.search(/\n\s*else\s*\n/);
      expect(elseAt, 'the ambiguous arm is gone').toBeGreaterThan(elifAt);

      // `sed -n '1,/re/p'` cannot close on line 1, where the marker sits, so the splice goes by
      // line number.
      const replaceArm = block.slice(0, elifAt);
      expect(replaceArm).toContain('head -n "${vb}" "${B}" > "${NB}"');
      expect(replaceArm).toContain('printf \'%s\\n\' "${verdict}" >> "${NB}"');
      expect(replaceArm).toContain('tail -n "+${ve}" "${B}" >> "${NB}"');
      expect(replaceArm, 'the block is addressed by regex again, not by line').not.toContain(
        'sed -n'
      );

      const insertArm = block.slice(elifAt, elseAt);
      expect(insertArm).toContain('"${VERDICT_BEGIN}" "${verdict}" "${VERDICT_END}"');
      expect(insertArm, 'the existing body is dropped when the block is inserted').toContain(
        'cat "${B}"'
      );
      expect(
        insertArm.indexOf('printf'),
        'the block is appended after the body instead of inserted at the top'
      ).toBeLessThan(insertArm.indexOf('cat "${B}"'));

      const warnArm = block.slice(elseAt);
      expect(warnArm, 'the ambiguous body is rewritten anyway').toContain('::warning::');
      expect(warnArm).toContain('cp "${B}" "${NB}"');
      expect(warnArm, 'the ambiguous arm writes the body').not.toContain('gh api');

      const writeArm = guardArm(mark, 'if ! cmp -s "${B}" "${NB}"; then');
      expect(writeArm).toContain(
        'gh api -X PATCH "repos/${GITHUB_REPOSITORY}/pulls/${pr}" --field "body=@${NB}"'
      );
      expect(
        [...mark.matchAll(/--field "body=@/g)].length,
        'more than one body write — only the guarded one is fenced'
      ).toBe(1);

      expect(mark).toMatch(
        /if gh pr view "\$\{pr\}" --json body --jq \.body \| tr -d '\\r' > "\$\{B\}" && \[ -s "\$\{B\}" \]; then/
      );
      expect(mark).toContain('Could not read PR ${pr}\'s body; refusing to write one');
    });

    it('keeps the drift probe between the refresh and the regeneration', () => {
      const order = steps.map((s) => s.name).filter(Boolean) as string[];
      expect(order.indexOf('Refresh fixtures from the public schema bundle')).toBeLessThan(
        order.indexOf('Detect drift')
      );
      expect(order.indexOf('Detect drift')).toBeLessThan(
        order.indexOf('Regenerate the derived artifacts')
      );
      expect(order.indexOf('Regenerate the derived artifacts')).toBeLessThan(
        order.indexOf('Publish the refresh')
      );
    });

    it('checks out WITHOUT persisting the write-scoped token', () => {
      const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@')) as
        | { with?: Record<string, unknown> }
        | undefined;
      expect(checkout, 'no checkout step found').toBeDefined();
      expect(checkout!.with?.['persist-credentials']).toBe(false);
    });

    it('filters the open-PR guard to branches in THIS repo, not forks', () => {
      const guard = byName('Look for an open refresh PR');
      expect(guard.run).toContain('headRepositoryOwner');
      expect(guard.run).toContain('github.repository_owner');
    });

    it('detects drift with a form that SEES untracked files, and fails closed', () => {
      const drift = shellOf('Detect drift');
      expect(drift).toContain('git status --porcelain');
      expect(drift).not.toContain('git diff --quiet');
      expect(drift).toMatch(/changes=\$\(git status --porcelain/);
      expect(drift).toContain('set -euo pipefail');
    });

    it('regenerates under set -e so a failed generator cannot open a half-done PR', () => {
      expect(byName('Regenerate the derived artifacts').run).toContain('set -euo pipefail');
    });

    it('pushes with an EXPLICIT token, since credentials are not persisted', () => {
      const push = shellOf('Publish the refresh');
      expect(push).toContain('x-access-token:${GH_TOKEN}');
      expect(push).not.toMatch(/git push\s+origin\s/);
    });

    it('re-dispatch uses the EXPLICIT force-with-lease form, not the bare one', () => {
      const push = shellOf('Publish the refresh');
      expect(push).toContain('--force-with-lease=refs/heads/');
      expect(push).not.toMatch(/--force-with-lease(?!=)/);
    });

    it('searches a window wide enough that unrelated PRs cannot hide the bot PR', () => {
      const guard = shellOf('Look for an open refresh PR');
      expect(guard).toContain('--limit 1000');
      // `--author` routes gh through eventually consistent search, so the guard can miss a new PR
      // and fail open.
      expect(guard).not.toContain('--author');
    });


    it('stamps the branch per DAY, matching the daily cadence', () => {
      const publish = shellOf('Publish the refresh');
      expect(publish).toContain('cycle=$(date -u +%Y-%m-%d)');
      expect(publish).toContain('branch="bot/cfn-schema-refresh/${cycle}"');
    });

    it('keeps the write-scoped token out of the checker and the diagnosis', () => {
      const diagnose = steps.find((st) => st.name === 'Diagnose what needs a decision')!;
      expect(diagnose.env, 'the diagnosis step must hold no token').toBeUndefined();
    });

    it('sets pipefail on the tee\u2019d refresh, or the exit code is lost', () => {
      // A `run:` with no `shell:` is `bash -e`, without pipefail.
      const refresh = shellOf('Refresh fixtures from the public schema bundle');
      const pipefailAt = refresh.indexOf('set -o pipefail');
      const teeAt = refresh.indexOf('tee /tmp/refresh.log');
      expect(teeAt, 'the tee\u2019d refresh is gone \u2014 this case guards nothing').toBeGreaterThan(-1);
      expect(pipefailAt, 'no pipefail in the refresh step').toBeGreaterThan(-1);
      expect(pipefailAt, 'pipefail is set AFTER the pipeline it must guard').toBeLessThan(teeAt);
    });

    it('gives every step that runs a pipeline a pipefail before it', () => {
      for (const step of steps) {
        if (!step.name || !step.run) continue;
        const shell = shellOf(step.name);
        const pipeAt = shell.search(/\S \| \S|\|\s*\n/);
        if (pipeAt === -1) continue;
        const at = shell.indexOf('pipefail');
        expect(at, `${step.name}: runs a pipeline with no pipefail`).toBeGreaterThan(-1);
        expect(at, `${step.name}: pipefail is set after its first pipeline`).toBeLessThan(pipeAt);
      }
    });

    it('fails the step when a push failure is NOT a lost race', () => {
      const publish = shellOf('Publish the refresh');
      expect(publish).toMatch(/if \[ -n "\$\{now\}" \] && \[ "\$\{now\}" != "\$\{base_sha\}" \]; then/);
      const raceAt = publish.search(/::warning::Could not push/);
      const errAt = publish.search(/::error::Push to/);
      expect(raceAt).toBeGreaterThan(-1);
      expect(errAt).toBeGreaterThan(raceAt);
      expect(publish.slice(raceAt, errAt)).toMatch(/exit 0/);
      expect(publish.slice(errAt)).toMatch(/exit 1/);
    });

    it('takes the push baseline from the LOCAL base, not a remote read', () => {
      const publish = shellOf('Publish the refresh');
      expect(publish).toContain('base_sha=$(git rev-parse HEAD)');
      const baseAt = publish.indexOf('base_sha=$(git rev-parse HEAD)');
      const commitAt = publish.indexOf('git commit -m "${subject}"');
      expect(commitAt, 'the additive commit is gone or spelled differently').toBeGreaterThan(-1);
      expect(baseAt, 'the baseline is captured after the commit it describes').toBeLessThan(
        commitAt
      );
      expect(publish, 'the baseline is still read off the remote').not.toMatch(
        /base_sha=\$\(git ls-remote/
      );
    });

    it('does not call a settlement-only cycle a schema drift', () => {
      const publish = shellOf('Publish the refresh');
      const arm = guardArm(publish, 'if [ "${DRIFTED}" = "true" ]; then');
      expect(arm, 'the drifted subject is gone').toContain('additional CFn schema drift');
      expect(arm, 'both cycles claim a drift again').toContain(
        'settle removals the evidence already answers'
      );
      expect(publish).toContain('git commit -m "${subject}"');
      expect(
        publish.indexOf('subject="chore(schemas): additional'),
        'the subject is chosen after the commit that uses it'
      ).toBeLessThan(publish.indexOf('git commit -m "${subject}"'));
    });

    it('passes the checker’s EXIT CODE, not only its output', () => {
      const diagnose = shellOf('Diagnose what needs a decision');
      expect(diagnose).toContain('nested_key_rc=$?');
      expect(diagnose).toMatch(/--nested-key-rc "\$\{nested_key_rc\}"/);
      const lines = diagnose.split('\n').map((l) => l.trim());
      const runAt = lines.findIndex((l) => l.startsWith('vp run audit:nested-key-coverage:check'));
      expect(runAt).toBeGreaterThan(-1);
      expect(lines[runAt + 1], '$? is captured after some other command ran').toBe(
        'nested_key_rc=$?'
      );
    });

    it('collects EVERY fixture-driven check, and the guidance table knows them all', () => {
      const shells = steps
        .map((s) =>
          (s.run ?? '')
            .split('\n')
            .filter((l) => !/^\s*#/.test(l))
            .join('\n')
        )
        .join('\n');
      const collected = [...shells.matchAll(/^\s*run_check (\S+)/gm)].map((m) => m[1]!);
      expect(collected.length, 'no run_check invocations found').toBeGreaterThanOrEqual(3);
      expect(
        collected.length,
        `${(shells.match(/\brun_check\s+\S/g) ?? []).length} run_check invocation(s) in the ` +
          `refresh shell, but only ${collected.length} parsed — put each on its own line`
      ).toBe((shells.match(/\brun_check\s+\S/g) ?? []).length);
      expect(new Set(collected)).toEqual(new Set(Object.keys(CHECK_GUIDANCE)));
      for (const check of collected) {
        const task = check.replace(/^audit:/, '').replace(/:check$/, '');
        const script = ['gen-' + task + '.ts', task + '.ts'].find((f) =>
          existsSync(join(REPO_ROOT, 'scripts', f))
        );
        if (!script) continue;
        expect(
          readFileSync(join(REPO_ROOT, 'scripts', script), 'utf8'),
          `${check} does not read the fixtures — why is it in this list?`
        ).toContain('cfn-schemas');
      }
    });

    it('covers every suite asserting sdkUnwired is empty, and every filter matches something', () => {
      const walk = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]
        );
      const testFiles = [
        ...walk(join(REPO_ROOT, 'tests')),
        ...walk(join(REPO_ROOT, 'src')),
      ].filter((f) => f.endsWith('.test.ts'));
      const zeroHeadroom = testFiles.filter(
        (f) =>
          // Exclude this file: its own matcher literal contains the pattern.
          f !== fileURLToPath(import.meta.url) &&
          /sdkUnwired\.keys\(\)[\s\S]{0,80}?toEqual\(\[\]\)/.test(readFileSync(f, 'utf8'))
      );
      expect(
        zeroHeadroom.length,
        'no zero-headroom suite found — the derivation broke, not the coverage'
      ).toBeGreaterThanOrEqual(5);

      const regen = shellOf('Regenerate the derived artifacts');
      const flat = regen
        .replace(/\\\n\s*/g, ' ')
        .split('\n')
        .map((l) => l.trim())
        .join('\n');
      const line = flat.match(/run_check fixture-consumer-tests\s+vp test run ([^\n]*)/);
      expect(line, 'the fixture-consumer run_check is gone').not.toBeNull();
      const filters = line![1]!.trim().split(/\s+/).filter(Boolean);

      for (const file of zeroHeadroom) {
        const rel = file.slice(REPO_ROOT.length + 1);
        expect(
          filters.some((needle) => rel.includes(needle)),
          `${rel} asserts zero headroom and no filter selects it`
        ).toBe(true);
      }

      for (const needle of filters) {
        expect(
          needle.startsWith('-'),
          `filter ${JSON.stringify(needle)} starts with a dash — vitest reads it as a flag`
        ).toBe(false);
      }

      const guidance = CHECK_GUIDANCE['fixture-consumer-tests']!;
      const open = guidance.indexOf('```bash');
      const close = guidance.indexOf('```', open + 1);
      expect(open, 'the guidance no longer carries a command block').toBeGreaterThan(-1);
      expect(close, 'the command block is unterminated').toBeGreaterThan(open);
      expect(
        guidance.filter((l) => l.trim().startsWith('```')).length,
        'more than one command block — only the first is fenced'
      ).toBe(2);
      // Trim leading space only: a space after a trailing backslash breaks the bash continuation.
      const command = guidance.slice(open + 1, close).map((l) => l.replace(/^\s+/, ''));
      expect(command[0], 'the block does not start with the invocation').toBe('vp test run \\');

      const argLines = command.slice(1);
      argLines.forEach((line, i) => {
        const isLast = i === argLines.length - 1;
        expect(
          line.endsWith('\\'),
          `line ${i + 2} of the command ${isLast ? 'must NOT' : 'must'} continue: ${JSON.stringify(line)}`
        ).toBe(!isLast);
      });

      const guidanceFilters = argLines.map((l) => l.replace(/\s*\\$/, '').trim());
      expect(
        guidanceFilters,
        'the pasted command and the workflow run different filters'
      ).toEqual(filters);

      for (const needle of filters) {
        expect(
          testFiles.some((f) => f.slice(REPO_ROOT.length + 1).includes(needle)),
          `filter ${JSON.stringify(needle)} matches no test file`
        ).toBe(true);
      }
    }, CONTENDED_CASE_TIMEOUT_MS);

    it('names every collected check in the operator runbook', () => {
      const runbook = readFileSync(join(REPO_ROOT, 'docs/schema-refresh-runbook.md'), 'utf8');
      for (const check of Object.keys(CHECK_GUIDANCE)) {
        expect(runbook, `the runbook table does not name ${check}`).toContain(`| \`${check}\` |`);
      }
    });

    it('keeps the sdk-wire log for the diagnosis, and its red reaches the failed list', () => {
      const regen = shellOf('Regenerate the derived artifacts');
      const diagnose = shellOf('Diagnose what needs a decision');
      expect(diagnose).toMatch(/--sdk-wire-log \/tmp\/sdk-wire\.log/);
      const fn = regen.match(/^\s*sdk_wire_suites\(\) \{\n[\s\S]*?^\s*\}\n/m);
      expect(fn, 'the sdk_wire_suites function is gone').not.toBeNull();
      expect(regen).toMatch(/^\s*run_check sdk-wire-coverage sdk_wire_suites$/m);
      const collector = regen.match(/^\s*run_check\(\) \{\n[\s\S]*?^\s*\}\n/m);
      expect(collector, 'the run_check function is gone').not.toBeNull();
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-wire-step-'));
      try {
        for (const [rc, expected] of [
          [1, 'sdk-wire-coverage'],
          [0, ''],
        ] as const) {
          writeFileSync(join(dir, 'vp'), `#!/bin/sh\necho "stub vp $*"\nexit ${rc}\n`, {
            mode: 0o755,
          });
          const script = [
            'set -euo pipefail',
            'failed_checks=""',
            collector![0],
            fn![0].replaceAll('/tmp/sdk-wire.log', join(dir, 'sdk-wire.log')),
            'run_check sdk-wire-coverage sdk_wire_suites',
            'echo "FAILED=${failed_checks}"',
          ].join('\n');
          const out = execFileSync('bash', ['-c', script], {
            encoding: 'utf8',
            env: { ...process.env, PATH: `${dir}:${process.env['PATH']}` },
          });
          expect(out).toContain(`FAILED=${expected}\n`);
          expect(readFileSync(join(dir, 'sdk-wire.log'), 'utf8')).toBe(
            'stub vp test run sdk-wire-coverage\n'
          );
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('carries the failed-check list ACROSS steps', () => {
      const regen = shellOf('Regenerate the derived artifacts');
      expect(regen, 'the list dies with this step\u2019s shell').toMatch(
        /echo "FAILED_CHECKS=\$\{failed_checks\}" >> "\$\{GITHUB_ENV\}"/
      );
      const diagnose = shellOf('Diagnose what needs a decision');
      expect(diagnose).toMatch(/--failed-checks "\$\{FAILED_CHECKS\}"/);
    });

    it('pins the cross-file literals the shell greps for', () => {
      const diagnose = shellOf('Diagnose what needs a decision');
      expect(readFileSync(join(REPO_ROOT, 'scripts/refresh-cfn-schemas.mjs'), 'utf8')).toContain(
        'No entry in the public bundle'
      );
      expect(diagnose).toContain('No entry in the public bundle');
      expect(
        readFileSync(join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs'), 'utf8')
      ).toContain('--decision-count-out');
      expect(diagnose).toContain('--decision-count-out');
    });

    it('re-checks the PR is still OPEN before pushing onto its branch', () => {
      const publish = shellOf('Publish the refresh');
      expect(publish).toContain('--json state');
      expect(publish).toMatch(/!= "OPEN"/);
      const stateIdx = publish.indexOf('--json state');
      const pushIdx = publish.indexOf('git push');
      expect(stateIdx).toBeGreaterThanOrEqual(0);
      expect(stateIdx, 'the OPEN re-check must precede the push').toBeLessThan(pushIdx);
      expect(publish.slice(stateIdx, pushIdx)).toContain('exit 0');
    });

    it('passes the refresh skip list to the diagnosis', () => {
      expect(shellOf('Refresh fixtures from the public schema bundle')).toContain('/tmp/refresh.log');
      expect(shellOf('Diagnose what needs a decision')).toMatch(/--skipped-log \S/);
    });

    it('fails the open-PR guard closed rather than open on a gh error', () => {
      expect(byName('Look for an open refresh PR').run).toContain('set -euo pipefail');
    });
  });

  it('invokes the capture through the Vite+ task, and that task exists', () => {
    expect(workflow).toContain(`vp run ${REFRESH_TASK}`);
    expect(
      readFileSync(VITE_CONFIG_PATH, 'utf8'),
      `${REFRESH_TASK} is invoked by the workflow but not registered in vite.config.ts`
    ).toContain(`'${REFRESH_TASK}'`);
  });

  it('creates its branch in the SAME namespace its open-PR guard searches', () => {
    const occurrences = workflow.split(BRANCH_PREFIX).length - 1;
    expect(
      occurrences,
      `expected the ${BRANCH_PREFIX} prefix in both the open-PR guard and the ` +
        'branch construction; a drift between them lets every cycle open a new PR'
    ).toBeGreaterThanOrEqual(2);
    expect(workflow).toContain(`startswith("${BRANCH_PREFIX}")`);
    expect(workflow).toContain(`branch="${BRANCH_PREFIX}`);
  });

  it('UPDATES an open refresh PR rather than skipping the cycle', () => {
    expect(workflow).toContain("steps.open_pr.outputs.number != ''");
    expect(workflow).toContain('existing_branch');
    expect(workflow).not.toContain('Note the skipped cycle');
  });

  it('commits and titles with a chore( prefix so it cannot advance the release PR', () => {
    expect(workflow).toMatch(/git commit -m "chore\(/);
    expect(workflow).toMatch(/--title "chore\(/);
    expect(workflow).not.toMatch(/git commit -m "(feat|fix|perf)\(/);
  });

  it('RUNS the regenerate step with every check red, and still reaches the end', () => {
    const shell = shellOf('Regenerate the derived artifacts');
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-regen-'));
    try {
      const envFile = join(dir, 'github-env');
      // The stub fails only the checks; failing `gen:all-matrices` too would abort the step.
      const vp = [
        '#!/bin/sh',
        'case "$*" in',
        '  *audit:*:check|*"test run"*) exit 1 ;;',
        '  *) exit 0 ;;',
        'esac',
      ].join('\n');
      writeFileSync(join(dir, 'vp'), `${vp}\n`, { mode: 0o755 });
      writeFileSync(
        join(dir, 'env'),
        '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in *=*) shift ;; *) break ;; esac; done\nexec "$@"\n',
        { mode: 0o755 }
      );
      writeFileSync(
        join(dir, 'run.sh'),
        `export PATH="${dir}:$PATH"\nexport GITHUB_ENV="${envFile}"\n${shell}\necho REACHED_END\n`
      );
      const out = execFileSync('bash', [join(dir, 'run.sh')], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(out, 'a failing check aborted the step').toContain('REACHED_END');
      const written = readFileSync(envFile, 'utf8');
      const line = written.split('\n').find((l) => l.startsWith('FAILED_CHECKS='))!;
      expect(line, 'the failed list never reached GITHUB_ENV').toBeDefined();
      const collected = line.slice('FAILED_CHECKS='.length).split(',').filter(Boolean);
      expect(new Set(collected)).toEqual(new Set(Object.keys(CHECK_GUIDANCE)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('RUNS the regenerate step with every check green, and collects nothing', () => {
    const shell = shellOf('Regenerate the derived artifacts');
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-regen-ok-'));
    try {
      const envFile = join(dir, 'github-env');
      writeFileSync(join(dir, 'vp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      writeFileSync(
        join(dir, 'env'),
        '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in *=*) shift ;; *) break ;; esac; done\nexec "$@"\n',
        { mode: 0o755 }
      );
      writeFileSync(
        join(dir, 'run.sh'),
        `export PATH="${dir}:$PATH"\nexport GITHUB_ENV="${envFile}"\n${shell}\n`
      );
      execFileSync('bash', [join(dir, 'run.sh')], { encoding: 'utf8' });
      const written = readFileSync(envFile, 'utf8');
      expect(written).toContain('FAILED_CHECKS=');
      expect(written.split('\n').find((l) => l.startsWith('FAILED_CHECKS='))).toBe(
        'FAILED_CHECKS='
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('RUNS the marking step: mark, re-mark and clear return the base title byte-for-byte', () => {
    const step = byName(MARK_STEP);
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-mark-'));
    try {
      const bin = join(dir, 'bin');
      const repo = join(dir, 'repo');
      mkdirSync(bin);
      mkdirSync(join(repo, 'docs'), { recursive: true });

      // Redirect the shared `/tmp/` prefix into the sandbox so concurrent suites do not collide.
      const shell = shellOf(MARK_STEP).split('/tmp/').join(`${dir}/`);
      const countPath = shell.match(/\[ ! -s (\S+) \]/)?.[1];
      expect(countPath, 'the step no longer probes a decision-count file').toBeDefined();
      writeFileSync(join(dir, 'mark.sh'), `${shell}\n`);

      const gh = [
        '#!/bin/sh',
        'printf "%s\\n" "$*" >> "$GH_LOG"',
        'case "$1 $2" in',
        '  "pr view")',
        '    case "$*" in',
        '      *"--json state"*) cat "$GH_STATE"; exit 0 ;;',
        '      *"--json title"*) cat "$GH_TITLE"; exit 0 ;;',
        '      *"--json body"*) cat "$GH_BODY"; exit 0 ;;',
        '    esac',
        '    exit 1 ;;',
        '  "api -X")',
        '    for a in "$@"; do',
        '      case "$a" in',
        '        title=*) printf "%s" "${a#title=}" > "$GH_TITLE" ;;',
        '        body=@*) cat "${a#body=@}" > "$GH_BODY" ;;',
        '      esac',
        '    done',
        '    exit 0 ;;',
        'esac',
        'exit 0',
      ].join('\n');
      writeFileSync(join(bin, 'gh'), `${gh}\n`, { mode: 0o755 });

      const git = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: repo,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_SYSTEM: '/dev/null',
          },
        });
      writeFileSync(join(repo, 'docs', 'kept.md'), 'kept\n');
      git('init', '-q', '-b', 'main');
      git('add', '-A');
      git(
        '-c',
        'user.email=bot@example.com',
        '-c',
        'user.name=bot',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'seed'
      );

      const PUBLISHED = '4242';
      const NOTHING_PUBLISHED = '';

      const HARNESS: Record<string, string> = {
        GH_TOKEN: 'stub-token',
        OPEN_PR: '',
      };
      const envFor = (published: string) => {
        const out: Record<string, string> = {};
        for (const [key, value] of Object.entries(step.env ?? {})) {
          if (!value.includes('${{')) {
            out[key] = value;
            continue;
          }
          const supplied = key === 'PUBLISHED_PR' ? published : HARNESS[key];
          expect(
            supplied,
            `env ${key} is expression-valued and this harness has no value for it`
          ).toBeDefined();
          out[key] = supplied!;
        }
        return out;
      };

      const ghLog = join(dir, 'gh.log');
      const stateFile = join(dir, 'state');
      const titleFile = join(dir, 'title');
      const bodyFile = join(dir, 'body');
      const BASE = 'chore(schemas): refresh CFn schema fixtures (2026-09-07)';
      const PREAMBLE = 'The preamble a human wrote.';
      writeFileSync(stateFile, 'OPEN\n');
      writeFileSync(titleFile, BASE);
      writeFileSync(bodyFile, `${PREAMBLE}\n\n## What needs a decision\n\n- something\n`);

      const run = (decisions: string, published: string) => {
        writeFileSync(countPath!, `${decisions}\n`);
        writeFileSync(ghLog, '');
        const res = spawnSync('bash', [join(dir, 'mark.sh')], {
          cwd: repo,
          encoding: 'utf8',
          env: {
            PATH: `${bin}:${process.env['PATH'] ?? ''}`,
            HOME: dir,
            TMPDIR: dir,
            GH_LOG: ghLog,
            GH_STATE: stateFile,
            GH_TITLE: titleFile,
            GH_BODY: bodyFile,
            GITHUB_REPOSITORY: 'go-to-k/cdkd',
            GITHUB_REPOSITORY_OWNER: 'go-to-k',
            ...envFor(published),
          },
        });
        expect(
          res.status,
          `the step exited ${res.status}: ${res.stdout}${res.stderr}`
        ).toBe(0);
        return {
          title: readFileSync(titleFile, 'utf8'),
          body: readFileSync(bodyFile, 'utf8'),
          gh: readFileSync(ghLog, 'utf8').split('\n').filter(Boolean),
        };
      };
      const begin = step.env!['VERDICT_BEGIN']!;
      const end = step.env!['VERDICT_END']!;
      const count = (body: string, line: string) =>
        body.split('\n').filter((l) => l === line).length;

      const two = run('2', PUBLISHED);
      expect(two.title).toBe(`${BASE} — 2 decisions needed`);
      expect(two.body.split('\n')[0], 'the verdict block is not at the top').toBe(begin);
      expect(two.body).toContain('2 decisions need your call');
      expect(two.body, 'the human half of the body was overwritten').toContain(PREAMBLE);
      const assignAt = two.gh.findIndex((l) => l.includes('--add-assignee'));
      const labelAt = two.gh.findIndex((l) => l.includes('--add-label'));
      expect(assignAt, 'no assignment was issued at 2 decisions').toBeGreaterThan(-1);
      expect(labelAt, 'no label was added at 2 decisions').toBeGreaterThan(-1);
      expect(assignAt, 'the label call ran before the assignment').toBeLessThan(labelAt);

      const one = run('1', PUBLISHED);
      expect(one.title).toBe(`${BASE} — 1 decision needed`);
      expect(one.body).toContain('1 decision needs your call');
      expect(one.body, 'the stale verdict survived the re-mark').not.toContain(
        '2 decisions need your call'
      );
      expect(count(one.body, begin), 'the verdict block accumulated').toBe(1);
      expect(count(one.body, end), 'the verdict block accumulated').toBe(1);
      expect(one.body, 'the human half was lost on the second write').toContain(PREAMBLE);

      const zero = run('0', PUBLISHED);
      expect(zero.title, 'the round trip did not restore the base title').toBe(BASE);
      expect(zero.body).toContain('No decisions outstanding');
      expect(count(zero.body, begin)).toBe(1);
      expect(
        zero.gh.some((l) => l.includes('--remove-label')),
        'the label was not cleared at zero'
      ).toBe(true);
      expect(
        zero.gh.some((l) => l.includes('--add-assignee')),
        'a settled PR was assigned again'
      ).toBe(false);
      expect(
        zero.gh.some((l) => l.includes('--add-label')),
        'a settled PR was labelled again'
      ).toBe(false);

      writeFileSync(join(repo, 'docs', 'regenerated.md'), 'changed\n');
      const dirty = run('0', NOTHING_PUBLISHED);
      expect(
        dirty.gh.filter((l) => l.startsWith('pr edit') || l.startsWith('api ')),
        'the un-regenerated tree was marked anyway'
      ).toEqual([]);
      rmSync(join(repo, 'docs', 'regenerated.md'));
      const clean = run('0', NOTHING_PUBLISHED);
      expect(
        clean.gh.some((l) => l.includes('--remove-label')),
        'the clean no-publish arm never reaches the marking'
      ).toBe(true);

      // GitHub stores CRLF after a web UI edit, and `grep -Fx` markers then miss unless `\r` is
      // stripped.
      const crlf = `${begin}\r\n> **9 decisions need your call.** stale\r\n${end}\r\n\r\n## Summary\r\n\r\nHuman prose.\r\n`;
      writeFileSync(bodyFile, crlf);
      writeFileSync(titleFile, `${BASE}\n`);
      const crlfRun = run('2', PUBLISHED);
      // Trim before counting: an unstripped old marker keeps `\r`, making an untrimmed count
      // vacuously 1.
      expect(
        crlfRun.body.split('\n').filter((l) => l.trim() === begin).length,
        'a CRLF body grew a second verdict block'
      ).toBe(1);
      expect(crlfRun.body, 'the CR survived into the written body').not.toContain('\r');
      expect(crlfRun.body, 'the stale verdict survived a CRLF body').not.toContain('stale');
      expect(crlfRun.body, 'the human half of a CRLF body was lost').toContain('Human prose.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('denies permissions at the top level and grants them per job', () => {
    expect(workflow).toMatch(/^permissions: \{\}$/m);
    expect(workflow).toMatch(/^\s+contents: write$/m);
    expect(workflow).toMatch(/^\s+pull-requests: write$/m);
    // Scan shell bodies, not the raw file, whose comments mention `gh issue` and an issues URL.
    const named = steps.filter((st) => st.name && st.run);
    const bodies = named.map((st) => shellOf(st.name!));
    expect(named.length, 'no named shell steps found — the parse broke, not the workflow').toBeGreaterThanOrEqual(6);
    for (const st of named) {
      expect(
        shellOf(st.name!).trim().length,
        `${st.name}: its shell reads as empty — shellOf is stripping everything`
      ).toBeGreaterThan(0);
    }
    const shellBodies = bodies.join('\n');
    expect(
      shellBodies.length,
      'the collected shell bodies are too small to be this job'
    ).toBeGreaterThan(2000);
    expect(shellBodies, 'the open-PR guard is not among the scanned bodies').toContain('gh pr list');
    expect(shellBodies, 'the publish step is not among the scanned bodies').toContain(
      'gh pr create'
    );
    const usesIssueApi = /gh issue |\/issues\//.test(shellBodies);
    expect(
      usesIssueApi,
      'a step calls the issue API again — it needs issues: write back, or it belongs in backfill-issues-sync.yml'
    ).toBe(false);
    expect(workflow, 'issues: write is back without a caller').not.toMatch(/^\s+issues: write$/m);
  });

  it('pins every action to a full commit SHA', () => {
    const uses = [...workflow.matchAll(/^\s*(?:- )?uses:\s+(\S+)/gm)].map((m) => m[1]!);
    expect(uses.length, 'no `uses:` lines found — the parser stopped seeing the file').toBeGreaterThanOrEqual(2);
    for (const ref of uses) {
      expect(ref, `${ref} is not pinned to a 40-character commit SHA`).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it('never asks for AWS credentials — the public bundle is the whole point', () => {
    expect(workflow).not.toContain('aws-actions/configure-aws-credentials');
    expect(workflow).not.toContain('AWS_SECRET_ACCESS_KEY');
    expect(workflow).not.toContain('role-to-assume');
  });

  it('writes the diagnosis into the BODY only at creation, and as a COMMENT thereafter', () => {
    const body = workflow.match(/gh pr create[\s\S]{0,400}?--body-file (\S+)/);
    expect(body, 'the PR is no longer created with a --body-file').not.toBeNull();
    expect(body![1]).toBe('/tmp/pr-body.md');
    expect(workflow, 'the created body no longer carries the diagnosis').toContain(
      'cat /tmp/diagnosis.md'
    );

    expect([...workflow.matchAll(/gh pr comment/g)].length, 'not exactly one poster').toBe(1);
    const publish = shellOf('Publish the refresh');
    const pushAt = publish.indexOf('if git push');
    expect(pushAt, 'the push guard is gone').toBeGreaterThan(-1);
    const thenAt = publish.indexOf('then', pushAt);
    expect(thenAt, 'the push guard opens no arm').toBeGreaterThan(-1);
    // Not `guardArm`: the first `fi` is the inner one in the failure arm, so the slice would span
    // both arms.
    const elseOffset = publish.slice(thenAt).search(/\n\s*else\b/);
    expect(elseOffset, 'the push guard has no else arm to bound the success half').toBeGreaterThan(
      -1
    );
    const successArm = publish.slice(thenAt, thenAt + elseOffset);
    expect(successArm, 'the diagnosis comment left the push-SUCCESS arm').toContain('gh pr comment');
    expect(
      successArm.slice(0, successArm.indexOf('gh pr comment')),
      'the diagnosis comment picked up a condition of its own'
    ).not.toMatch(/&&|\|\||\bif\b/);
    const comment = workflow.match(/gh pr comment[\s\S]{0,200}?--body-file (\S+)/);
    expect(comment, 'the later-cycle diagnosis is no longer posted as a comment').not.toBeNull();
    expect(comment![1]).toBe('/tmp/diagnosis.md');

    const mark = shellOf('Mark whether the PR needs a decision');
    expect(mark, 'the marking step now reads the diagnosis — it would rewrite it in place').not.toContain(
      '/tmp/diagnosis.md'
    );
    expect(mark, 'the splice no longer takes the head of the FETCHED body').toContain(
      'head -n "${vb}" "${B}"'
    );
    expect(mark, 'the splice no longer takes the tail of the FETCHED body').toContain(
      'tail -n "+${ve}" "${B}"'
    );
    expect(mark, 'the marking step no longer fetches the body it edits').toContain(
      'gh pr view "${pr}" --json body'
    );

    // Allow-list every `gh` call, quote-aware: ways to rewrite a body in place cannot be
    // enumerated.
    const ghCalls = (shell: string) => {
      const src = shell.replace(/\\\n\s*/g, ' ');
      const calls: string[] = [];
      let quote: string | null = null;
      let start = -1;
      const flush = (end: number) => {
        if (start === -1) return;
        calls.push(src.slice(start, end).replace(/\s+/g, ' ').trim());
        start = -1;
      };
      for (let i = 0; i < src.length; i++) {
        const c = src[i]!;
        if (quote) {
          if (c === '\\' && quote === '"') i++;
          else if (c === quote) quote = null;
          continue;
        }
        if (c === '"' || c === "'") {
          quote = c;
          continue;
        }
        if (start === -1 && src.startsWith('gh ', i) && (i === 0 || /[\s;&|(]/.test(src[i - 1]!))) {
          start = i;
          i += 2;
          continue;
        }
        if (start !== -1 && (c === '\n' || c === '|' || c === ';' || c === '&')) flush(i);
      }
      flush(src.length);
      return calls.sort();
    };

    expect(ghCalls(publish), 'the publish step gained, lost or altered a gh call').toEqual([
      'gh pr comment "${PR_NUMBER}" --body-file /tmp/diagnosis.md',
      'gh pr create --title "chore(schemas): refresh CFn schema fixtures (${cycle})" --body-file /tmp/pr-body.md --head "${branch}" --base main',
      'gh pr list --head "${branch}" --state open --json number --jq \'.[0].number // empty\')',
      'gh pr view "${PR_NUMBER}" --json state --jq .state)',
    ]);
    expect(ghCalls(mark), 'the marking step gained, lost or altered a gh call').toEqual([
      'gh api -X PATCH "repos/${GITHUB_REPOSITORY}/pulls/${pr}" --field "body=@${NB}" > /dev/null',
      'gh api -X PATCH "repos/${GITHUB_REPOSITORY}/pulls/${pr}" -f title="${title}" > /dev/null',
      'gh pr edit "${pr}" --add-assignee "${GITHUB_REPOSITORY_OWNER}"',
      'gh pr edit "${pr}" --add-label "${DECISION_LABEL}"',
      'gh pr edit "${pr}" --remove-label "${DECISION_LABEL}"',
      'gh pr view "${pr}" --json body --jq .body',
      'gh pr view "${pr}" --json state --jq .state)',
      'gh pr view "${pr}" --json title --jq .title)',
    ]);
  });
});
