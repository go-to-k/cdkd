import { describe, it, expect } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript-v6';
import { readScrubSource } from '../cli/_scrub-source.js';

const REPO_ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf-8',
}).trim();

const FIXTURE = 'tests/integration/secrets-dynamic-ref/verify.sh';
const SOURCE = 'src/cli/commands/scrub{,/**}.ts';

function fixtureFallbackStrings(script: string): string[] {
  const line = script.split('\n').find((l) => /^\s*for NAME_FALLBACK in /.test(l));
  if (line === undefined) return [];
  return [...line.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

/**
 * The grep must be positive and reach `exit 1` on a hit; `! grep` and `grep || exit 1` are
 * inverted guards.
 */
function fallbackLoopAsserts(script: string): boolean {
  const lines = script.split('\n');
  const start = lines.findIndex((l) => /^\s*for NAME_FALLBACK in /.test(l));
  if (start < 0) return false;
  const end = lines.findIndex((l, i) => i > start && /^\s*done\b/.test(l));
  if (end < 0) return false;
  const body = lines.slice(start + 1, end).join('\n');
  const POSITIVE_GREP = String.raw`(?<![!]\s{0,4})\bgrep\b(?:\s+-{1,2}[\w-]+)*\s+"\$\{NAME_FALLBACK\}"`;
  const IF_FORM = new RegExp(String.raw`\bif\s+${POSITIVE_GREP}[^|\n]*;?\s*then[\s\S]*?\bexit 1\b`);
  const AND_FORM = new RegExp(String.raw`${POSITIVE_GREP}[^|\n]*&&[^|\n]*\bexit 1\b`);
  return IF_FORM.test(body) || AND_FORM.test(body);
}

/**
 * Runs are not joined: a phrase spanning a substitution is not one the emitted line necessarily
 * carries.
 */
function warnCallLiteralRuns(source: string): string[][] {
  const file = ts.createSourceFile('scrub.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const calls: string[][] = [];
  const literalRuns = (node: ts.Node, out: string[]): void => {
    // Don't descend into calls: a literal argument to a call need not be the emitted text.
    if (ts.isCallExpression(node)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push(node.text);
    } else if (ts.isTemplateExpression(node)) {
      out.push(node.head.text);
      for (const span of node.templateSpans) {
        literalRuns(span.expression, out);
        out.push(span.literal.text);
      }
      return;
    }
    ts.forEachChild(node, (child) => literalRuns(child, out));
  };
  const isLoggerReceiver = (receiver: ts.Expression): boolean =>
    (ts.isIdentifier(receiver) && receiver.text === 'logger') ||
    (ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'logger');
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'warn' &&
      isLoggerReceiver(node.expression.expression)
    ) {
      const out: string[] = [];
      for (const arg of node.arguments) literalRuns(arg, out);
      calls.push(out);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return calls;
}

function exportNameWarnRuns(source: string): string[][] {
  return warnCallLiteralRuns(source).filter((runs) => runs.some((r) => r.includes('Export.Name of output ')));
}

describe('secrets-dynamic-ref Guard 7b greps the scrub name-fallback warnings that exist (issue #2531)', () => {
  const readSubject = (rel: string): string => {
    try {
      return readFileSync(join(REPO_ROOT, rel), 'utf-8');
    } catch (error) {
      throw new Error(`${rel} is missing or unreadable — this fence's subject moved: ${String(error)}`);
    }
  };
  const script = readSubject(FIXTURE);
  const source = readScrubSource();
  const strings = fixtureFallbackStrings(script);
  const nameWarns = exportNameWarnRuns(source);

  it('sees both sides it fences — DISTINCT fixture strings and exactly as many Export.Name warn calls', () => {
    expect(strings.length).toBeGreaterThanOrEqual(2);
    expect(new Set(strings).size).toBe(strings.length);
    for (const s of strings) expect(s.length).toBeGreaterThan(10);
    expect(
      nameWarns.length,
      `${SOURCE} carries ${nameWarns.length} logger.warn call(s) about an Export.Name with a literal message, but ${FIXTURE}'s Guard 7b greps ${strings.length} string(s); a warn Guard 7b does not watch is the drift this fence exists for`,
    ).toBe(strings.length);
  });

  it('each fixture string sits inside one literal run of its own Export.Name warn call, one call per string', () => {
    const owners = strings.map((s) => nameWarns.findIndex((runs) => runs.some((r) => r.includes(s))));
    for (const [i, s] of strings.entries()) {
      expect(owners[i], `fixture greps "${s}" but no logger.warn about an Export.Name in ${SOURCE} carries it inside one literal run`).toBeGreaterThanOrEqual(0);
    }
    expect(new Set(owners).size).toBe(strings.length);
  });

  it("Guard 7b's loop body asserts the polarity: a hit on a fallback string fails the run", () => {
    expect(fallbackLoopAsserts(script), `${FIXTURE}'s NAME_FALLBACK loop no longer greps the string and exits 1 on a hit`).toBe(true);
    expect(fallbackLoopAsserts('for NAME_FALLBACK in "a b c" "d e f"; do\ndone\n')).toBe(false);
    expect(fallbackLoopAsserts('for NAME_FALLBACK in "a b c"; do\n  grep -qF "${NAME_FALLBACK}" <<< "${OUT}" && echo seen\ndone\n')).toBe(false);
    expect(fallbackLoopAsserts('for NAME_FALLBACK in "a b c"; do\n  grep -qF "${NAME_FALLBACK}" <<< "${OUT}" || exit 1\ndone\n')).toBe(false);
    expect(fallbackLoopAsserts('for NAME_FALLBACK in "a b c"; do\n  ! grep -qF "${NAME_FALLBACK}" <<< "${OUT}" && exit 1\ndone\n')).toBe(false);
    expect(fallbackLoopAsserts('for NAME_FALLBACK in "a b c"; do\n  if ! grep -qF "${NAME_FALLBACK}" <<< "${OUT}"; then\n    exit 1\n  fi\ndone\n')).toBe(false);
    expect(fallbackLoopAsserts('  for NAME_FALLBACK in "a b c"; do\n    if grep -qF "${NAME_FALLBACK}" <<< "${OUT}"; then\n      exit 1\n    fi\n  done\n')).toBe(true);
    expect(fallbackLoopAsserts('for NAME_FALLBACK in "a b c"; do\n  grep -qF "${NAME_FALLBACK}" <<< "${OUT}" && exit 1\ndone\n')).toBe(true);
    expect(fallbackLoopAsserts('for NAME_FALLBACK in "a b c"; do\n  if grep -q -F "${NAME_FALLBACK}" <<< "${OUT}"; then\n    exit 1\n  fi\ndone\n')).toBe(true);
  });

  it('keeps exactly the logger.warn calls about an Export.Name, with every literal piece of their arguments', () => {
    const probe = [
      "logger.debug(`Export.Name of output ${name} could not be resolved during scrub`);",
      "other.warn(`Export.Name of output ${name} did not fully resolve during scrub`);",
      "otherlogger.warn(`Export.Name of output ${name} did not fully resolve during scrub`);",
      "this.otherlogger.warn(`Export.Name of output ${name} did not fully resolve during scrub`);",
      "'logger'.warn(`Export.Name of output ${name} did not fully resolve during scrub`);",
      "logger.warn('unrelated: could not be resolved during scrub');",
      "this.logger.warn(",
      "  'lead ' + `Export.Name of output ${name} ${cond ? 'x' : 'y'} during scrub` + ' trail'",
      ");",
    ];
    expect(exportNameWarnRuns(probe.join('\n'))).toEqual([
      ['lead ', 'Export.Name of output ', ' ', 'x', 'y', ' during scrub', ' trail'],
    ]);
    expect(warnCallLiteralRuns(probe.join('\n'))).toHaveLength(2);
    const controls = probe.slice(0, 6);
    expect(controls).toHaveLength(6);
    for (const line of controls) {
      expect(exportNameWarnRuns(line), `negative control must classify as no Export.Name warn: ${line}`).toEqual([]);
    }
    expect(exportNameWarnRuns("logger.warn(truncate('Export.Name of output x could not be resolved during scrub'));")).toEqual([]);
    expect(warnCallLiteralRuns("logger.warn(truncate('Export.Name of output x could not be resolved during scrub'));")).toEqual([[]]);
  });

  it('does not invent a phrase across a substitution the emitted line would interrupt', () => {
    const probe = 'logger.warn(`Export.Name of output ${name} could not be resolved ${name}during scrub`);';
    const [runs] = exportNameWarnRuns(probe);
    expect(runs).toEqual(['Export.Name of output ', ' could not be resolved ', 'during scrub']);
    expect(runs!.some((r) => r.includes('could not be resolved during scrub'))).toBe(false);
  });

  it('reads literal text only — a comment is not a warning', () => {
    const probe = [
      'logger.warn(',
      '  `Export.Name of output ${name} failed to resolve ` + // was: could not be resolved during scrub',
      '  /* did not fully resolve during scrub */ `tail`',
      ');',
    ].join('\n');
    const [runs] = warnCallLiteralRuns(probe);
    expect(runs).toEqual(['Export.Name of output ', ' failed to resolve ', 'tail']);
    for (const r of runs!) {
      expect(r).not.toContain('could not be resolved during scrub');
      expect(r).not.toContain('did not fully resolve during scrub');
    }
  });
});
