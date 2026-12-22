import { describe, it, expect, beforeAll, afterAll } from 'vite-plus/test';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  analyze,
  extractTemplates,
  scanTemplateLiterals,
  templateLiteralParts,
  matchesSourceTemplate,
  scanPage,
  collectDocPages,
  runSelfProbe,
  deriveErrorNames,
  FLOORS,
  FOREIGN_ERROR_NAMES,
  SELF_PROBE_CASES,
  MIN_TEMPLATE_LITERAL_CHARS,
  BLOCKING,
} from '../../../scripts/check-docs-error-strings.ts';

const ROOT = join(import.meta.dirname, '../../..');
const SCRIPT = join(ROOT, 'scripts/check-docs-error-strings.ts');

function templatesOf(source: string): ReturnType<typeof extractTemplates> {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-doc-err-'));
  try {
    const f = join(dir, 'sample.ts');
    writeFileSync(f, source, 'utf8');
    return extractTemplates([f]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const fenced = (line: string): string => ['```text', line, '```'].join('\n');

describe('docs error-string checker: escapes in a source template (go-to-k/cdkd#3436)', () => {
  it('collapses a `\\n` escape like the line break it renders as', () => {
    const [t] = templatesOf('const m = `Refused.\\nRetry with: cdkd destroy S`;\n');
    expect(t).toBeDefined();
    expect(t!.re.test('Refused. Retry with: cdkd destroy S')).toBe(true);
  });

  it('does NOT turn an ESCAPED interpolation into a wildcard', () => {
    const [t] = templatesOf('const m = `cdkd refused the literal \\${name} argument`;\n');
    expect(t).toBeDefined();
    expect(t!.re.test('cdkd refused the literal ${name} argument')).toBe(true);
    expect(t!.re.test('cdkd refused the literal FABRICATED argument')).toBe(false);
    expect(t!.re.test('cdkd refused the literal \\FABRICATED argument')).toBe(false);
  });

  it('does not register a template nested inside a hole as its own anchor', () => {
    const t = templatesOf(
      'const m = `cdkd outer ${ `cdkd inner secret text here` } tail`;\n'
    );
    expect(matchesSourceTemplate('cdkd inner secret text here', t)).toBe(false);
    expect(matchesSourceTemplate('cdkd outer ANYTHING tail', t)).toBe(true);
  });

  it('trims the OUTER edges only, keeping a space that sits beside a hole', () => {
    const lead = templatesOf('const m = `\n  cdkd leading space here`;\n');
    expect(matchesSourceTemplate('cdkd leading space here', lead)).toBe(true);
    const trail = templatesOf('const m = `cdkd trailing space here\n  `;\n');
    expect(matchesSourceTemplate('cdkd trailing space here', trail)).toBe(true);
    const beside = templatesOf('const m = `cdkd beside ${x} a hole here`;\n');
    expect(matchesSourceTemplate('cdkd beside VALUE a hole here', beside)).toBe(true);
    expect(matchesSourceTemplate('cdkd besideVALUEa hole here', beside)).toBe(false);
  });

  it('renders every escape the way the running message does, via the parser', () => {
    const tabbed = templatesOf('const m = `cdkd tab\\there is text`;\n')[0];
    expect(tabbed!.re.test('cdkd tab here is text')).toBe(true);
    const cr = templatesOf('const m = `cdkd cr\\rhere is text`;\n')[0];
    expect(cr!.re.test('cdkd cr here is text')).toBe(true);
    const quoted = templatesOf("const m = `cdkd it\\'s a quote here`;\n")[0];
    expect(quoted!.re.test("cdkd it's a quote here")).toBe(true);
    const dquoted = templatesOf('const m = `cdkd said \\" loudly here`;\n')[0];
    expect(dquoted!.re.test('cdkd said " loudly here')).toBe(true);
    const backtick = templatesOf('const m = `cdkd a \\` tick here`;\n')[0];
    expect(backtick!.re.test('cdkd a ` tick here')).toBe(true);
    const unicode = templatesOf('const m = `cdkd unicode \\u0041 here`;\n')[0];
    expect(unicode!.re.test('cdkd unicode A here')).toBe(true);
    expect(unicode!.re.test('cdkd unicode u0041 here')).toBe(false);
    const nested = templatesOf('const m = `cdkd nested ${ {a: 1}.a } here`;\n')[0];
    expect(nested!.re.test('cdkd nested 1 here')).toBe(true);
    expect(nested!.re.test('cdkd nested 1 THERE')).toBe(false);
    const braceInString = templatesOf(
      "const m = `cdkd nested ${ {a: '}}', b: '${x}'}.a } here`;\n"
    )[0];
    expect(braceInString!.re.test('cdkd nested FABRICATED here')).toBe(true);
    expect(braceInString!.re.test('cdkd nested FABRICATED elsewhere')).toBe(false);
  });

  it('keeps a REAL hole that follows an escaped backslash', () => {
    const [t] = templatesOf('const m = `cdkd refused the literal \\\\${name} argument`;\n');
    expect(t).toBeDefined();
    expect(t!.re.test('cdkd refused the literal \\REAL argument')).toBe(true);
    expect(t!.re.test('cdkd refused the literal ${name} argument')).toBe(false);
  });

  it('does NOT collapse an ESCAPED backslash followed by n', () => {
    const [t] = templatesOf('const m = `A literal \\\\n is not a break here in cdkd`;\n');
    expect(t).toBeDefined();
    expect(t!.re.test('A literal \\n is not a break here in cdkd')).toBe(true);
    expect(t!.re.test('A literal  n is not a break here in cdkd')).toBe(false);
  });
});

describe('docs error-string checker: self-probe', () => {
  it('passes its own fixed cases', () => {
    expect(runSelfProbe()).toEqual([]);
  });

  it('does not hard-code the allow-listed name its foreign case relies on', () => {
    const foreignCase = SELF_PROBE_CASES.find((c) => c.expect === 'foreign-allowed');
    expect(foreignCase).toBeDefined();
    const name = foreignCase!.line.split(':')[0]!;
    expect([...FOREIGN_ERROR_NAMES.keys()]).toContain(name);
  });

  it('every self-probe source is valid TypeScript', () => {
    for (const c of SELF_PROBE_CASES) {
      expect(() => scanTemplateLiterals(c.source), c.what).not.toThrow();
    }
  });

  it('covers every verdict, including the failing ones', () => {
    const covered = new Set(SELF_PROBE_CASES.map((c) => c.expect));
    expect(covered).toContain('anchored');
    expect(covered).toContain('no-source-anchor');
    expect(covered).toContain('unknown-class');
    expect(covered).toContain('foreign-allowed');
    expect(covered).toContain('no-finding');
  });

  it('still consults the probe from the shipped binary', () => {
    /** Assert the probe's own wording: other failures also exit non-zero. */
    let out = '';
    let failed = false;
    try {
      execFileSync('node', [SCRIPT], {
        cwd: ROOT,
        env: { ...process.env, CDKD_SELF_PROBE_FORCE_FAIL: '1' },
        stdio: 'pipe',
      });
    } catch (e) {
      const err = e as { stdout?: Buffer; stderr?: Buffer };
      failed = true;
      out = `${err.stdout ?? ''}${err.stderr ?? ''}`;
    }
    expect(failed).toBe(true);
    expect(out).toContain('CDKD_SELF_PROBE_FORCE_FAIL');
    expect(out).toContain('failed its own fixed cases');
  }, 60_000);

  it('exits 0 without the seam (the control that makes the case above mean something)', () => {
    const out = execFileSync('node', [SCRIPT], { cwd: ROOT, stdio: 'pipe' }).toString();
    expect(out).toContain('check OK');
  }, 60_000);
});

describe('docs error-string checker: template extraction', () => {
  it('does not pair backticks across JSDoc prose', () => {
    const tokens = scanTemplateLiterals(
      ['/** Mentions `a` and `b` in prose. */', 'const x = `a real template ${v} here`;'].join('\n')
    );
    expect(tokens.map((t) => t.raw)).toEqual(['a real template ${v} here']);
  });

  it('ignores backticks inside ordinary strings', () => {
    const tokens = scanTemplateLiterals(`const s = 'has a \` tick'; const t = "another \` one";`);
    expect(tokens).toEqual([]);
  });

  it('rejoins literals concatenated with +', () => {
    const t = templatesOf(
      "throw new E(\n  `Failed to acquire lock for stack ` +\n    `'${s}' after ${n} attempts.`\n);"
    );
    expect(matchesSourceTemplate("Failed to acquire lock for stack 'MyStack' after 4 attempts.", t)).toBe(true);
    expect(
      matchesSourceTemplate(
        "Failed to acquire lock for stack FABRICATED 'MyStack' after 4 attempts.",
        t
      )
    ).toBe(false);
    const sided = templatesOf('const m = `${prefix}` + `cdkd refused the operation`;\n');
    expect(matchesSourceTemplate('PREFIX cdkd refused the operation', sided)).toBe(true);
    expect(matchesSourceTemplate('cdkd refused the operation', sided)).toBe(true);
  });

  it('matches a hole in the middle of a phrase, and only the right message', () => {
    const t = templatesOf('throw new E(`Failed to ${verb} resource ${id}`);');
    expect(matchesSourceTemplate('Failed to create resource MyBucket', t)).toBe(true);
    expect(matchesSourceTemplate('Failed to update resource MyBucket', t)).toBe(true);
    expect(matchesSourceTemplate('Failed to publish asset: Access Denied', t)).toBe(false);
  });

  it('refuses a template too weak to vouch for anything, and accepts its twin', () => {
    const weak = templatesOf('throw new E(`${a}: ${b}`);');
    expect(weak).toEqual([]);
    expect(matchesSourceTemplate('literally anything: at all', weak)).toBe(false);

    const strong = templatesOf('throw new E(`${a} failed for the thing: ${b}`);');
    expect(strong.length).toBe(1);
    expect(matchesSourceTemplate('CREATE failed for the thing: boom', strong)).toBe(true);
  });


  it('REFUSES any quotation the author ended with an ellipsis', () => {
    const t = templatesOf('throw new E(`Executing UPDATE changeset...`);');
    expect(matchesSourceTemplate('Executing UPDATE changeset...', t)).toBe(false);
    const u = templatesOf('throw new E(`Executing UPDATE changeset now`);');
    expect(matchesSourceTemplate('Executing UPDATE changeset now', u)).toBe(true);
  });

  it('does not let a trailing HOLE absorb the ellipsis', () => {
    const t = templatesOf('throw new E(`Failed to ${verb} resource ${logicalId}`);');
    expect(
      matchesSourceTemplate('Failed to reach the state bucket and every resource ...', t)
    ).toBe(false);
  });


  it('recognises elisions written with two dots or spaced dots', () => {
    const t = templatesOf('throw new E(`Failed to ${verb} resource ${logicalId}`);');
    for (const tail of ['..', '. . .', '\u2026']) {
      expect(matchesSourceTemplate(`Failed to delete FABRICATION resource ${tail}`, t), tail).toBe(
        false
      );
    }
  });


  it('drops a template longer than the cap, and keeps one just under it', () => {
    const long = 'x'.repeat(700);
    expect(templatesOf(`const a = \`${long}\`;`)).toEqual([]);
    const short = 'y'.repeat(100);
    expect(templatesOf(`const a = \`${short}\`;`).length).toBe(1);
  });

  it('measures the cap on the RAW span, holes included, not on the literal text', () => {
    const hole = '${someExpressionThatIsQuiteLongIndeed}';
    const src = `const a = \`cdkd refused ${hole.repeat(20)} here\`;`;
    expect(src.length).toBeGreaterThan(700);
    expect(templatesOf(src)).toEqual([]);
    expect(templatesOf(`const a = \`cdkd refused ${hole} here\`;`).length).toBe(1);
  });

  it('dedupes identical templates', () => {
    const t = templatesOf('const a = `the same message ${x}`; const b = `the same message ${y}`;');
    expect(t.length).toBe(1);
  });

  it('handles line comments, escapes and hole nesting', () => {
    expect(scanTemplateLiterals('// a `tick` in a line comment\nconst x = 1;')).toEqual([]);
    expect(scanTemplateLiterals('const x = `a \\` still inside`;').map((t) => t.raw)).toEqual([
      'a \\` still inside',
    ]);
    const nested = scanTemplateLiterals('const x = `v=${ {a:1}.a } end`;');
    expect(nested.map((t) => t.raw)).toEqual(['v=${ {a:1}.a } end']);
  });

  it('refuses a file it cannot parse rather than scanning a partial tree', () => {
    expect(() => scanTemplateLiterals('const a = ;;; function (')).toThrow(/parse diagnostic/);
    expect(() => scanTemplateLiterals('const a = `fine ${x}`;')).not.toThrow();
    expect(() => templateLiteralParts('const a = ;;; function (')).toThrow(/parse diagnostic/);
    const badDir = mkdtempSync(join(tmpdir(), 'cdkd-doc-err-bad-'));
    try {
      const bad = join(badDir, 'broken.ts');
      writeFileSync(bad, 'const a = ;;; function (', 'utf8');
      expect(() => extractTemplates([bad])).toThrow(/broken\.ts: refusing to scan/);
    } finally {
      rmSync(badDir, { recursive: true, force: true });
    }
  });

  it('treats an empty or whitespace-only template as no template', () => {
    expect(templatesOf('const a = ``; const b = `   `;')).toEqual([]);
  });

  it('never matches an empty message', () => {
    const t = templatesOf('throw new E(`a perfectly good template ${x}`);');
    expect(matchesSourceTemplate('', t)).toBe(false);
    expect(matchesSourceTemplate('   ', t)).toBe(false);
  });

  it('does not desync on a regex literal containing a quote', () => {
    const src = [
      'const re = /"([^"\\\\]{1,64})"\\s*:/g;',
      'throw new E(`a genuine message template ${x} here`);',
    ].join('\n');
    const t = templatesOf(src);
    expect(matchesSourceTemplate('a genuine message template VALUE here', t)).toBe(true);
  });

  it('does not desync on a regex literal containing an apostrophe', () => {
    const src = [
      "const re = /'args\\[(\\d+)\\]'[^']*?Received /g;",
      'throw new E(`another genuine template ${x} here`);',
    ].join('\n');
    const t = templatesOf(src);
    expect(matchesSourceTemplate('another genuine template VALUE here', t)).toBe(true);
  });

  it('treats a division operator as division, not as a regex start', () => {
    const src = 'const half = total / 2; throw new E(`a template after division ${x}`);';
    const t = templatesOf(src);
    expect(matchesSourceTemplate('a template after division V', t)).toBe(true);
  });

  it('does not end a template at a brace nested inside a hole', () => {
    const src = 'throw new E(`Run: ${ f({ a: 1 }) || `fallback text here` } tail`);';
    const tokens = scanTemplateLiterals(src);
    expect(tokens.map((x) => x.raw)).toEqual(['Run: ${ f({ a: 1 }) || `fallback text here` } tail']);
  });

  it('does not desync on a brace inside a STRING inside a hole', () => {
    const src = 'const a = `pre ${ f("{") } post`; const b = `a second template ${x} here`;';
    const tokens = scanTemplateLiterals(src);
    expect(tokens.map((x) => x.raw)).toEqual([
      'pre ${ f("{") } post',
      'a second template ${x} here',
    ]);
  });







});

describe('docs error-string checker: page scanning', () => {
  const names = new Set(['StateError']);
  const templates = templatesOf('throw new StateError(`State file for stack ${s} is not valid JSON: ${e}`);');

  it('reads only inside fenced blocks', () => {
    const outside = scanPage('p.md', 'StateError: State file for stack x is not valid JSON: y', names, templates);
    expect(outside.findings).toEqual([]);
  });

  it('joins a message wrapped across lines', () => {
    const wrapped = [
      '```text',
      "StateError: State file for stack 'MyStack' is not",
      'valid JSON: Unexpected token',
      '```',
    ].join('\n');
    const scan = scanPage('p.md', wrapped, names, templates);
    expect(scan.findings).toHaveLength(1);
    expect(scan.findings[0]!.verdict).toBe('anchored');
  });

  it('stops absorbing at a Caused by: line', () => {
    const text = [
      '```text',
      "StateError: State file for stack 'MyStack' is not valid JSON: bad",
      'Caused by: bad',
      '```',
    ].join('\n');
    const scan = scanPage('p.md', text, names, templates);
    expect(scan.findings).toHaveLength(1);
    expect(scan.findings[0]!.message).not.toContain('Caused by');
  });

  it('reports a wrapped message at the line it STARTS on', () => {
    const text = [
      'intro',
      '```text',
      "StateError: State file for stack 'MyStack' is not",
      'valid JSON: nope',
      '```',
    ].join('\n');
    const scan = scanPage('p.md', text, names, templates);
    expect(scan.findings).toHaveLength(1);
    expect(scan.findings[0]!.line).toBe(3);
  });

  it('reports an unknown class name', () => {
    const scan = scanPage('p.md', fenced('AssetPublisherError: whatever it says'), names, templates);
    expect(scan.findings[0]!.verdict).toBe('unknown-class');
  });
});

describe('docs error-string checker: the real tree', () => {
  const report = analyze(ROOT);

  it('has no blocking finding', () => {
    const blocking = report.findings.filter((f) => BLOCKING.has(f.verdict));
    if (blocking.length > 0) {
      console.error(blocking.map((f) => `${f.file}:${f.line} ${f.errorName}: ${f.message}`).join('\n'));
    }
    expect(blocking).toEqual([]);
  });

  it('carries no stale allow-list entry', () => {
    expect(report.staleForeignNames).toEqual([]);
  });

  it('clears every floor', () => {
    expect(report.floorViolations).toEqual([]);
  });

  it('pins the floor constants themselves', () => {
    expect(FLOORS).toEqual({
      pages: 40,
      fencedBlocks: 300,
      fencedLines: 2500,
      errorNames: 20,
      templates: 5_000,
    });
  });

  it('really is reading the tree, at magnitudes stated INDEPENDENTLY of the floors', () => {
    // Literals, not `FLOORS.x`: lowering a floor must not loosen these bands.
    expect(report.counts.pages).toBeGreaterThanOrEqual(60);
    expect(report.counts.fencedBlocks).toBeGreaterThanOrEqual(400);
    expect(report.counts.fencedLines).toBeGreaterThanOrEqual(3_500);
    expect(report.counts.errorNames).toBeGreaterThanOrEqual(35);
    expect(report.counts.templates).toBeGreaterThanOrEqual(6_000);
  });

  it('walks past the generated directory rather than into it', () => {
    /**
     * Assert on the walk: generated pages have no `Error:` line, so a findings check passes even
     * without the skip.
     */
    const generated = join(ROOT, 'docs/_generated');
    const rawCount = readdirSync(generated).filter((f) => f.endsWith('.md')).length;
    expect(rawCount).toBeGreaterThan(0);
    const walked = collectDocPages(join(ROOT, 'docs'));
    expect(walked.some((p) => p.includes(`docs${sep}_generated${sep}`))).toBe(false);
    expect(walked.length).toBeGreaterThan(0);
  });

  it('finds its subject on more than one page', () => {
    expect(report.findings.length).toBeGreaterThanOrEqual(10);
    const files = new Set(report.findings.map((f) => f.file));
    expect(files.size).toBeGreaterThanOrEqual(2);
  });

  it('derives the error names from the real tree, not a list', () => {
    const names = deriveErrorNames([join(ROOT, 'src/utils/error-handler/base-errors.ts')]);
    expect(names.has('StateError')).toBe(true);
    expect(names.has('LockError')).toBe(true);
    expect(names.has('ProvisioningError')).toBe(true);
    // Reuse the shared `report`: a second full-tree scan inside a case can exceed the 5 s test
    // timeout on a loaded machine.
    expect(report.counts.errorNames).toBeGreaterThan(names.size);
  });

  it('requires a reason of real length on every allow-list entry', () => {
    for (const [name, reason] of FOREIGN_ERROR_NAMES) {
      expect(reason.length, `${name} needs a real reason`).toBeGreaterThan(40);
    }
  });
});

describe('docs error-string checker: fails against real code', () => {
  /** One copy shared by all probes: a copy per probe intermittently crashes the vitest worker. */
  const MUTABLE = [
    'docs/troubleshooting.md',
    'src/state/s3-state-backend/state-record.ts',
    'src/utils/error-handler/base-errors.ts',
    'scripts/check-docs-error-strings.ts',
  ] as const;

  let dir = '';

  beforeAll(() => {
    /**
     * realpath is required on macOS: otherwise the spawned checker's main() guard fails and it
     * exits 0 without running.
     */
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-doc-err-tree-')));
    for (const sub of ['src', 'docs', 'scripts']) {
      mkdirSync(join(dir, sub), { recursive: true });
      execFileSync('cp', ['-R', join(ROOT, sub) + '/.', join(dir, sub)]);
    }
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  }, 180_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function runOnCopy(mutate: (root: string) => void): { code: number; out: string } {
    // An unbuilt `dir` ('') would make `mutate` write relative paths into the real repository.
    if (!dir) throw new Error('copy tree was not built');
    try {
      mutate(dir);
      try {
        const out = execFileSync('node', [join(dir, 'scripts/check-docs-error-strings.ts')], {
          cwd: dir,
          stdio: 'pipe',
        }).toString();
        return { code: 0, out };
      } catch (e) {
        const err = e as { status?: number; stdout?: Buffer; stderr?: Buffer };
        return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
      }
    } finally {
      for (const rel of MUTABLE) {
        writeFileSync(join(dir, rel), readFileSync(join(ROOT, rel), 'utf8'), 'utf8');
      }
    }
  }

  it('is green on an unmutated copy (the control)', () => {
    const { code } = runOnCopy(() => {});
    expect(code).toBe(0);
  }, 180_000);

  it('reports a page that drifts from the source', () => {
    const { code, out } = runOnCopy((root) => {
      const p = join(root, 'docs/troubleshooting.md');
      const text = readFileSync(p, 'utf8');
      writeFileSync(
        p,
        text.replace(
          'StateError: State has been modified by another process.',
          'StateError: State was modified by another process.'
        ),
        'utf8'
      );
    });
    expect(code).not.toBe(0);
    expect(out).toContain('no-source-anchor');
    expect(out).toContain('State was modified by another process');
  }, 180_000);

  it('reports a source that drifts from the page', () => {
    const { code, out } = runOnCopy((root) => {
      const p = join(root, 'src/state/s3-state-backend/state-record.ts');
      const text = readFileSync(p, 'utf8');
      writeFileSync(
        p,
        text.replace(
          'State has been modified by another process.',
          'State changed underneath this write.'
        ),
        'utf8'
      );
    });
    expect(code).not.toBe(0);
    expect(out).toContain('no-source-anchor');
  }, 180_000);

  it('reports a class name the tree no longer assigns', () => {
    const { code, out } = runOnCopy((root) => {
      const p = join(root, 'src/utils/error-handler/base-errors.ts');
      const text = readFileSync(p, 'utf8');
      writeFileSync(p, text.replace("this.name = 'StateError';", "this.name = 'StateErrorX';"), 'utf8');
    });
    expect(code).not.toBe(0);
    expect(out).toContain('unknown-class');
  }, 180_000);

  function patchChecker(root: string, from: string, to: string): void {
    const p = join(root, 'scripts/check-docs-error-strings.ts');
    const text = readFileSync(p, 'utf8');
    if (!text.includes(from)) throw new Error(`probe needle not found: ${from}`);
    writeFileSync(p, text.replace(from, to), 'utf8');
  }

  it('fails when a floor is not met, rather than reporting a confident zero', () => {
    const { code, out } = runOnCopy((root) => patchChecker(root, 'pages: 40,', 'pages: 40_000,'));
    expect(code).not.toBe(0);
    expect(out).toContain('floor: pages');
  }, 180_000);

  it('fails a stale allow-list entry whose name became a real cdkd error', () => {
    const { code, out } = runOnCopy((root) => {
      const p = join(root, 'src/utils/error-handler/base-errors.ts');
      const text = readFileSync(p, 'utf8');
      writeFileSync(
        p,
        text.replace(
          "this.name = 'StateError';",
          "this.name = 'StateError';\n    void 'CredentialsProviderError';\n    this.name = this.name;"
        ),
        'utf8'
      );
      patchChecker(
        root,
        "const names = new Set<string>(['Error']);",
        "const names = new Set<string>(['Error', 'CredentialsProviderError']);"
      );
    });
    expect(code).not.toBe(0);
    expect(out).toContain('now a real cdkd error name');
  }, 180_000);

  it('fails a stale allow-list entry no page quotes any more', () => {
    const { code, out } = runOnCopy((root) => {
      const p = join(root, 'docs/troubleshooting.md');
      const text = readFileSync(p, 'utf8');
      writeFileSync(p, text.replace('CredentialsProviderError: Error:', 'SomeOther: Error:'), 'utf8');
    });
    expect(code).not.toBe(0);
    expect(out).toContain('no page quotes it any more');
  }, 180_000);
  it('is still green AFTER every probe, and left the copy byte-identical', () => {
    /**
     * Must run last: catches a failed restore, or a probe that touched a file missing from
     * MUTABLE.
     */
    const { code, out } = runOnCopy(() => {});
    expect(code).toBe(0);
    expect(out).toContain('check OK');

    for (const sub of ['src', 'docs', 'scripts']) {
      const r = spawnSync('diff', ['-r', join(ROOT, sub), join(dir, sub)], { encoding: 'utf8' });
      expect(r.stdout, `${sub} differs from ROOT after the probes`).toBe('');
      expect(r.status).toBe(0);
    }
  }, 180_000);

});
