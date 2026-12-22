import { describe, it, expect } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

const OWNER_FILES = [
  'src/cli/commands/destroy-runner.ts',
  'src/cli/commands/destroy-runner/run.ts',
  'src/cli/commands/destroy-runner/under-lock.ts',
];

const WRITE = new RegExp(
  [
    String.raw`\b[A-Za-z_$][\w$]*\.interrupted\s*(?:\|\|=|\?\?=|&&=|=(?!=))`,
    String.raw`\[\s*['\"\`]interrupted['\"\`]\s*\]\s*(?:\|\|=|\?\?=|&&=|=(?!=))`,
    String.raw`Object\.assign\s*\([^)]*\binterrupted\s*:`,
    String.raw`\binterrupted\??\s*:(?!\s*(?:boolean|undefined)\b)`,
  ].join('|')
);

const ALLOWED: Array<{ statement: string; rationale: string }> = [
  {
    statement: 'result.interrupted = lock.interrupted;',
    rationale:
      'The authoritative in-`try` read, taken AFTER the level loop so a signal ' +
      'that arrived while the final level drained is still observed. This is ' +
      'the assignment; everything else may only ever turn false into true.',
  },
  {
    statement: 'result.interrupted ||= lock.interrupted && statePreserved;',
    rationale:
      'The outer `finally` re-sync, for a signal landing after the in-`try` ' +
      'read (renderer teardown / state flush / lock release). `&& statePreserved` ' +
      'is mandatory: ungated it reported `interrupted` over a stack whose state ' +
      'file was already DELETED, so the caller exited 2 with "State preserved -- ' +
      're-run" over a completed destroy. `||=` keeps the in-`try` read ' +
      'authoritative for every earlier signal.',
  },
  {
    statement: 'interrupted: false,',
    rationale:
      "The result INITIALISER in the runner. Not a publication -- it is the " +
      'field being brought into existence false, before any signal can have ' +
      'been observed. Flipping it to `true` would be a publication, and ' +
      'changing the assigned value drops this entry so the fence reds.',
  },
  {
    statement: 'interrupted: () => lock.interrupted,',
    rationale:
      "A READ: the drain check `runDeletesInDependencyOrder` asks before each " +
      'dispatch (go-to-k/cdkd#7208), an option of the delete walk, never the ' +
      'result field. It writes nothing to the per-stack owner.',
  },
  {
    statement: 'interrupted: stackInterrupted || stackCancelled,',
    rationale:
      'A READ of the per-stack owner passed as an argument to ' +
      '`purgeEventsAfterDestroy`, not a write to it. Listed because the ' +
      'population is derived from a relation the write cannot omit, which ' +
      'necessarily admits reads too. `|| stackCancelled` is load-bearing: ' +
      'without it, declining the per-stack prompt purged the event history of ' +
      'a stack that still exists.',
  },
];

function constructingFiles(): string[] {
  const all = execFileSync('git', ['ls-files', 'src/*.ts', 'src/**/*.ts'], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  })
    .split('\n')
    .filter(Boolean);
  // Do not narrow to the type annotation: consumers hold the result as inferred locals and would
  // drop out.
  return all.filter((rel) => {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf-8');
    return /\bDestroyRunnerResult\b|\brunDestroyForStack\b/.test(src);
  });
}

function writeSites(rel: string): Array<{ line: number; statement: string }> {
  const sites: Array<{ line: number; statement: string }> = [];
  const lines = readFileSync(join(REPO_ROOT, rel), 'utf-8').split('\n');
  lines.forEach((raw, i) => {
    const code = raw
      .replace(/\/\*.*?\*\//g, '')
      .replace(/\/\/.*$/, '')
      .replace(/^\s*\*.*$/, '');
    if (!WRITE.test(code)) return;
    sites.push({ line: i + 1, statement: code.trim().replace(/\s+/g, ' ') });
  });
  return sites;
}

describe('DestroyRunnerResult.interrupted write sites are enumerated mechanically (issue #2117)', () => {
  it('has every write accounted for by an allow-list entry', () => {
    const files = constructingFiles();
    for (const owner of OWNER_FILES) expect(files).toContain(owner);
    // The floor must name consumer files too: a derivation collapsed to the owner files would
    // otherwise pass.
    expect(files).toContain('src/cli/commands/destroy/command.ts');
    expect(files).toContain('src/provisioning/providers/nested-stack/delete.ts');

    const found = files.flatMap((rel) =>
      writeSites(rel).map((s) => ({ ...s, rel }))
    );

    // Raise this floor together with each new allow-list entry.
    expect(found.length).toBeGreaterThanOrEqual(2);

    const allowed = new Set(ALLOWED.map((a) => a.statement));
    const offenders = found
      .filter((s) => !allowed.has(s.statement))
      .map((s) => `${s.rel}:${s.line}  ${s.statement}`);

    expect(
      offenders,
      offenders.length === 0
        ? ''
        : 'Unaccounted write(s) to the PER-STACK interrupt owner.\n' +
            'This flag answers "is there work left in THIS stack?", and four ' +
            'consumers read it (state preservation, the summary line, ' +
            "destroy.ts's --purge-events skip, and NestedStackProvider.delete).\n" +
            'Route the write through the gated re-sync in the outer `finally`, ' +
            'or add an entry to ALLOWED in this file stating why the new site ' +
            'is correct. In particular a write on a path that has DELETED the ' +
            'state record is never correct -- there is no work left to report.\n' +
            `Offenders:\n  ${offenders.join('\n  ')}`
    ).toEqual([]);
  });

  it('every allow-list entry still corresponds to a real site', () => {
    const present = new Set(
      constructingFiles().flatMap((rel) => writeSites(rel).map((s) => s.statement))
    );
    for (const entry of ALLOWED) {
      expect(present, `allow-list entry no longer matches any site: ${entry.statement}`).toContain(
        entry.statement
      );
    }
  });

  it('every allow-list entry carries a rationale', () => {
    for (const entry of ALLOWED) {
      expect(entry.rationale.length, `no rationale for: ${entry.statement}`).toBeGreaterThan(40);
    }
  });

  it('matches every assignment spelling, and no comparison', () => {
    for (const write of [
      'result.interrupted = lock.interrupted;',
      'result.interrupted ||= lock.interrupted && statePreserved;',
      'result.interrupted ??= x;',
      'result.interrupted &&= x;',
      'runResult.interrupted = true;',
      'out.interrupted ||= emptyInterrupted;',
    ]) {
      expect(write, `should be seen as a write: ${write}`).toMatch(WRITE);
    }
    for (const notAWrite of [
      'if (result.interrupted === true) {',
      'if (result.interrupted == true) {',
      'const x = result.interrupted;',
      'if (childResult.interrupted) causes.push(1);',
    ]) {
      expect(WRITE.test(notAWrite), `should NOT be seen as a write: ${notAWrite}`).toBe(false);
    }
  });
});
