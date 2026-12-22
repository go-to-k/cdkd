/**
 * Actions parses `${{ }}` even behind `#` in `run:`, voiding the file; raw text is scanned so YAML
 * comments are refused too, on purpose.
 */
import { describe, expect, it } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const WORKFLOW_DIR = join(REPO_ROOT, '.github', 'workflows');

const TOKEN =
  /\s+|'(?:[^']|'')*'|[A-Za-z_][A-Za-z0-9_-]*(?:\.(?:[A-Za-z_][A-Za-z0-9_-]*|\*))*|[0-9]+(?:\.[0-9]+)?|==|!=|<=|>=|&&|\|\||[<>!(),.[\]*+/%-]/y;

const OPEN = new Set(['(', '[']);
const CLOSE = new Set([')', ']']);
const INFIX = new Set([
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '<',
  '>',
  '*',
  '+',
  '-',
  '/',
  '%',
  ',',
  '.',
]);

/**
 * Add new GitHub roots here. Contexts and functions stay separate: a bare function name is
 * `Unrecognized named-value` to Actions.
 */
const CONTEXT_HEADS = new Set([
  'github',
  'env',
  'vars',
  'job',
  'jobs',
  'steps',
  'runner',
  'secrets',
  'strategy',
  'matrix',
  'needs',
  'inputs',
]);

const FUNCTION_HEADS = new Set([
  'contains',
  'startsWith',
  'endsWith',
  'format',
  'join',
  'toJSON',
  'fromJSON',
  'hashFiles',
  'success',
  'always',
  'cancelled',
  'failure',
]);

const LITERAL_HEADS = new Set(['true', 'false', 'null']);

type Verdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly unknownRoot?: string;
      readonly uncalledFunction?: string;
    };

export const analyseExpression = (
  body: string,
  /**
   * Relaxes all unknown roots in one re-read; retrying per root is quadratic on fork-controlled
   * input.
   */
  treatUnknownRootsAsKnown = false,
): Verdict => {
  let at = 0;
  let expect: 'operand' | 'operator' = 'operand';
  let depth = 0;
  let afterDot = false;
  let seen = 0;
  while (at < body.length) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(body);
    if (m === null) return { ok: false };
    at = TOKEN.lastIndex;
    const tok = m[0];
    if (/^\s+$/.test(tok)) continue;
    const wasAfterDot = afterDot;
    const isFirst = seen === 0;
    seen++;
    // Assign once per token: set per branch, the flag leaks through the arms that `continue`
    // early.
    afterDot = tok === '.';
    if (expect === 'operand') {
      if (tok === '!') continue;
      if (tok === '-' || tok === '+') continue;
      if (tok === '*') {
        expect = 'operator';
        continue;
      }
      if (OPEN.has(tok)) {
        depth++;
        continue;
      }
      if (CLOSE.has(tok)) {
        if (depth === 0) return { ok: false };
        depth--;
        expect = 'operator';
        continue;
      }
      if (INFIX.has(tok)) return { ok: false };
      if (!wasAfterDot && /^[A-Za-z_]/.test(tok)) {
        const root = tok.split('.')[0]!;
        const called = /^\s*\(/.test(body.slice(at));
        const known =
          CONTEXT_HEADS.has(root) ||
          LITERAL_HEADS.has(tok) ||
          (FUNCTION_HEADS.has(tok) && called);
        if (!known) {
          if (FUNCTION_HEADS.has(root)) return { ok: false, uncalledFunction: root };
          // A bare one-word body must read as prose: advising "add the root" would legitimize the
          // very wording this check rejects.
          const bareWord = isFirst && !tok.includes('.') && body.slice(at).trim() === '';
          if (bareWord) return { ok: false };
          if (treatUnknownRootsAsKnown) {
            expect = 'operator';
            continue;
          }
          return { ok: false, unknownRoot: root };
        }
      }
      expect = 'operator';
      continue;
    }
    if (OPEN.has(tok)) {
      depth++;
      expect = 'operand';
      continue;
    }
    if (CLOSE.has(tok)) {
      if (depth === 0) return { ok: false };
      depth--;
      continue;
    }
    if (INFIX.has(tok)) {
      expect = 'operand';
      continue;
    }
    return { ok: false };
  }
  return expect === 'operator' && depth === 0 ? { ok: true } : { ok: false };
};

export const isReadableExpression = (body: string): boolean => analyseExpression(body).ok;

/**
 * Resume after the closer, as Actions does; resuming inside the body falsely flags legal
 * `format('${{', x)`.
 */
const forEachExpression = (
  source: string,
  visit: (at: number, close: number, body: string) => void,
): void => {
  let at = source.indexOf('${{');
  while (at !== -1) {
    const close = source.indexOf('}}', at + 3);
    if (close === -1) {
      visit(at, -1, '');
      return;
    }
    visit(at, close, source.slice(at + 3, close));
    at = source.indexOf('${{', close + 2);
  }
};

/**
 * Needs both `/\s/` and code ranges: ESC, NEL and bidi controls are not `\s`; keep this file free
 * of backslash-u escapes.
 */
const flatten = (s: string): string => {
  let out = '';
  let blank = false;
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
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

/**
 * Constrain names, don't just flatten: a printable ASCII file name can read as a complete finding
 * against another file.
 */
const WORKFLOW_NAME = /^[A-Za-z0-9._-]+\.ya?ml$/;
const safeName = (name: string): string =>
  WORKFLOW_NAME.test(name) ? name : JSON.stringify(flatten(name).slice(0, 120));

/** Every workflow byte or name that gets printed must go through this or `safeName`. */
const safeRender = (s: string): string => {
  const flat = flatten(s);
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
};

/**
 * Do not attach the original error as `cause`: vitest prints cause chains raw, and ENOENT carries
 * the raw path.
 */
export const readWorkflow = (name: string): string => {
  try {
    return readFileSync(join(WORKFLOW_DIR, name), 'utf8');
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code ?? 'no code';
    throw new Error(`could not read workflow ${safeName(name)}: ${code}`);
  }
};

export const setDifference = (
  found: readonly string[],
  tracked: readonly string[],
): { missing: string[]; extra: string[] } => ({
  missing: tracked.filter((t) => !found.includes(t)).map(safeName),
  extra: found.filter((f) => !tracked.includes(f)).map(safeName),
});

const WIRING_FENCE_MARKER = 'the sanitising helpers are actually wired in';

const MAX_RENDERED_OFFENCES = 20;

export const boundedList = (lines: readonly string[]): string[] =>
  lines.length > MAX_RENDERED_OFFENCES
    ? [
        ...lines.slice(0, MAX_RENDERED_OFFENCES),
        `… and ${lines.length - MAX_RENDERED_OFFENCES} more`,
      ]
    : [...lines];

export const renderOffences = (offences: readonly Offence[]): string[] =>
  boundedList(offences.map((o) => `${o.file}:${o.line}: ${o.reason} — ${o.text}`));

interface Offence {
  readonly file: string;
  readonly line: number;
  readonly reason: string;
  readonly text: string;
}

export const findExpressionOffences = (rawFile: string, source: string): Offence[] => {
  const offences: Offence[] = [];
  const file = safeName(rawFile);
  /** Computed once: slicing the source per offence is quadratic on fork-controlled input. */
  const lineStarts = [0];
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) {
    lineStarts.push(i + 1);
  }
  const lineOf = (index: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const excerpt = (from: number, to: number): string => {
    const end = Math.min(to, source.length);
    const raw = flatten(source.slice(from, Math.min(end, from + 120)));
    return end > from + 120 ? `${raw}…` : raw;
  };
  forEachExpression(source, (at, close, body) => {
    if (close === -1) {
      offences.push({
        file,
        line: lineOf(at),
        reason: 'expression opener is never closed',
        text: excerpt(at, source.length),
      });
      return;
    }
    if (body.trim() === '') {
      offences.push({
        file,
        line: lineOf(at),
        reason:
          'empty expression body — inside a `run:` body Actions answers "An expression was expected" and refuses the whole file',
        text: excerpt(at, close + 2),
      });
      return;
    }
    const verdict = analyseExpression(body);
    if (!verdict.ok) {
      // The relaxed second read may only choose the message, never clear an offence.
      let probe: Verdict = verdict;
      let plausibleRoot = false;
      if (verdict.unknownRoot !== undefined) {
        probe = analyseExpression(body, true);
        plausibleRoot = probe.ok;
      }
      const namedFn = probe.ok ? undefined : probe.uncalledFunction;
      const namedRoot = verdict.unknownRoot?.slice(0, 60);
      offences.push({
        file,
        line: lineOf(at),
        reason:
          namedFn !== undefined
            ? `expression body names \`${namedFn}\`, an Actions FUNCTION, which is a value only when called — bare it is "Unrecognized named-value" and refuses the whole file. Write \`${namedFn}(…)\`, or if this is prose in a comment, say it in words`
            : plausibleRoot
              ? `expression body names \`${namedRoot}\`, which is no Actions context or function — Actions answers "Unrecognized named-value" and refuses the whole file. If GitHub has added it, add it to CONTEXT_HEADS or FUNCTION_HEADS`
              : 'expression body is prose, not an expression — inside a `run:` body this refuses the whole file the same way an empty one does',
        text: excerpt(at, close + 2),
      });
    }
  });
  return offences;
};

const workflowFiles = readdirSync(WORKFLOW_DIR).filter((name) => /\.ya?ml$/.test(name));

const bodies = workflowFiles.flatMap((name) => {
  const source = readWorkflow(name);
  const found: string[] = [];
  forEachExpression(source, (_at, close, body) => {
    if (close !== -1) found.push(body);
  });
  return found;
});

describe('workflow expression syntax', () => {
  it('reads every workflow file the repository tracks', () => {
    expect(workflowFiles.length).toBeGreaterThanOrEqual(8);
    const tracked = execFileSync('git', ['ls-files', '--', '.github/workflows'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((p) => /\.ya?ml$/.test(p))
      .map((p) => p.slice(p.lastIndexOf('/') + 1));
    expect(setDifference(workflowFiles, tracked)).toEqual({ missing: [], extra: [] });
  });

  it.each(workflowFiles.map((name) => [safeName(name), name]))(
    '%s carries no unreadable expression',
    (_title, name) => {
      const source = readWorkflow(name);
      const offences = findExpressionOffences(name, source);
      expect(
        renderOffences(offences),
        'an expression Actions cannot read invalidates the ENTIRE workflow file, so the job simply stops being scheduled. A real YAML comment is refused too, deliberately: write "expression" in words there — the header says why',
      ).toEqual([]);
    },
  );

  describe('accepts every expression the repository actually writes', () => {
    it('found a corpus worth checking', () => {
      expect(bodies.length).toBeGreaterThanOrEqual(40);
    });

    it('every one of them is readable', () => {
      expect(boundedList(bodies.filter((b) => !isReadableExpression(b)).map(safeRender))).toEqual(
        [],
      );
    });
  });

  describe('grammar, on shapes outside the corpus', () => {
    it.each([
      "format('{0}-{1}', github.repository, github.sha)",
      'fromJSON(\'{"a":1}\').a',
      "steps.x.outputs.y || 'default: none'",
      "contains(github.event.pull_request.labels.*.name, 'skip')",
      '!cancelled() && needs.build.result == \'success\'',
      "github.event.issue.user.login == 'dependabot[bot]'",
      'matrix.node-version',
      "toJSON(fromJSON(steps.x.outputs.y)['a'])",
      "(github.event_name == 'push') && github.actor != 'dependabot[bot]'",
      "!(github.ref == 'refs/heads/main')",
      'github.run_attempt > -1',
      'github.run_attempt > +1',
      'fromJSON(steps.x.outputs.y).*.name',
      'format(github.sha,)',
      '(github.sha,)',
      'always ()',
      'github.run_number >= 2',
      'github.run_number <= 2',
      'github.run_number % 2',
      'github.run_number / 2',
      "format('{0}', 'it''s')",
      'github.event._private',
      'github.event.commits.*.message',
    ])('accepts %s', (body) => {
      expect(isReadableExpression(` ${body} `)).toBe(true);
    });

    /**
     * Keep these lists literal: derived from the sets, a removed member would silently drop its
     * own case.
     */
    const EXPECTED_CONTEXTS = [
      'github',
      'env',
      'vars',
      'job',
      'jobs',
      'steps',
      'runner',
      'secrets',
      'strategy',
      'matrix',
      'needs',
      'inputs',
    ];
    const EXPECTED_FUNCTIONS = [
      'contains',
      'startsWith',
      'endsWith',
      'format',
      'join',
      'toJSON',
      'fromJSON',
      'hashFiles',
      'success',
      'always',
      'cancelled',
      'failure',
    ];
    const EXPECTED_LITERALS = ['true', 'false', 'null'];

    it('pins both root sets by name', () => {
      expect([...CONTEXT_HEADS].sort()).toEqual([...EXPECTED_CONTEXTS].sort());
      expect([...FUNCTION_HEADS].sort()).toEqual([...EXPECTED_FUNCTIONS].sort());
      expect([...LITERAL_HEADS].sort()).toEqual([...EXPECTED_LITERALS].sort());
    });

    it.each(EXPECTED_CONTEXTS)('accepts the `%s` context', (root) => {
      expect(isReadableExpression(` ${root}.some_property `)).toBe(true);
      expect(isReadableExpression(` ${root} `)).toBe(true);
    });

    it.each(EXPECTED_FUNCTIONS)('accepts `%s` called and refuses it bare', (fn) => {
      expect(isReadableExpression(` ${fn}(github.sha) `)).toBe(true);
      expect(isReadableExpression(` ${fn} `)).toBe(false);
      expect(isReadableExpression(` ${fn}.x(github.sha) `)).toBe(false);
    });

    it.each(EXPECTED_LITERALS)('refuses `%s` as a dotted root', (literal) => {
      expect(isReadableExpression(` ${literal}.foo `)).toBe(false);
    });

    it.each(EXPECTED_LITERALS)('accepts the `%s` literal', (literal) => {
      expect(isReadableExpression(` github.ref == ${literal} `)).toBe(true);
    });

    it.each([
      ['empty', ''],
      ['blank', '   '],
      ['prose, two words', ' github expressions '],
      ['prose, three words', ' the same rule '],
      ['prose, a quoted mention', ' NOT interpolated here '],
      ['one word', ' expression '],
      ['one word that reads like a context', ' opener '],
      ['a dotted path under an unknown root', ' expression.body '],
      ['an underscore-led root, which no context is', ' _private.value '],
      // `true.*` pins the `*` alternative inside the path token: without it the standalone `*` arm
      // accepts this.
      ['a literal with a filter', ' true.* '],
      ['a literal with a dotted filter', ' false.*.name '],
      ['a shell variable', ' ${GH_TOKEN} '],
      ['an unbalanced group', ' format(github.sha '],
      ['a trailing operator', ' github.ref == '],
      ['a close before any open', ' ) ( github.sha '],
      ['a close after an operand', ' github.sha ) ( github.ref '],
      ['a leading comma', ' , '],
      ['a doubled operator', " github.ref && == 'main' "],
      ['a leading empty argument', ' format(,github.sha) '],
      ['a member access reopened by an index', ' fromJSON(steps.x.outputs.y).a[expression] '],
      ['a group opened after a member access', ' github.event . ( expression ) '],
      ['a real path then an em dash', ' github.sha — the same rule '],
      ['a real path then a comment marker', ' github.sha # not interpolated '],
      ['a real path then a shell variable', ' github.sha $GH_TOKEN '],
    ])('rejects %s', (_label, body) => {
      expect(isReadableExpression(body)).toBe(false);
    });

    describe('refusal messages', () => {
      const reasonFor = (body: string): string => {
        const found = findExpressionOffences('x.yml', `on: push\njobs: \${{${body}}}\n`);
        expect(found).toHaveLength(1);
        return found[0]!.reason;
      };

      it.each([' expression ', ' opener ', ' context ', ' the same rule '])(
        'calls %s prose, not a missing root',
        (body) => {
          expect(reasonFor(body)).toContain('prose, not an expression');
        },
      );

      it.each([
        ' newcontext.foo ',
        ' newfn(github.sha) ',
        " github.ref == 'x' && newcontext.foo ",
        ' newctx.a == newctx.b ',
        ' newa.foo && newb.bar ',
        ' github.ref == newcontext ',
        " newcontext == 'x' ",
      ])('calls %s a missing root, not prose', (body) => {
        const reason = reasonFor(body);
        expect(reason).toContain('Unrecognized named-value');
        expect(reason).toContain('CONTEXT_HEADS');
      });

      it.each([
        ' format ',
        ' always.foo ',
        ' newctx.a && format ',
        ' newa.x && newb.y && join ',
      ])(
        'calls %s an uncalled function, naming neither prose nor a missing root',
        (body) => {
          const reason = reasonFor(body);
          expect(reason).toContain('an Actions FUNCTION');
          expect(reason).not.toContain('add it to CONTEXT_HEADS');
          expect(reason).not.toContain('prose, not an expression');
        },
      );

      it('names the token it actually refused, not the first one', () => {
        expect(reasonFor(" github.ref == 'x' && newcontext.foo ")).toContain('`newcontext`');
      });

      it('still names a missing root when the body names many of them', () => {
        const body = Array.from({ length: 14 }, (_, i) => `newctx${i}.a`).join(' && ');
        expect(reasonFor(` ${body} `)).toContain('Unrecognized named-value');
      });

      it('refuses to render a file name that is not one', () => {
        // ASCII hyphens on purpose: an em dash is rejected by the charset regardless, so the colon
        // and space rule goes untested.
        const forged = 'ci.yml:412: empty expression body - and no more - hooks.yml';
        const [offence] = findExpressionOffences(forged, 'a: ${{ prose x }}');
        expect(offence!.file).not.toBe(forged);
        expect(offence!.file.startsWith('"')).toBe(true);
      });

      it('clamps a very long file name, without clamping it away', () => {
        const [offence] = findExpressionOffences(`${'n'.repeat(400)} x.yml`, 'a: ${{ prose x }}');
        expect(offence!.file.length).toBeLessThanOrEqual(125);
        expect(offence!.file.length).toBeGreaterThanOrEqual(120);
      });

      it.each([
        ['a newline', 'evil\nci.yml:1: FORGED.yml'],
        ['an ESC', `evil${String.fromCharCode(0x1b)}[1A[2K.yml`],
        ['a colon and spaces', 'ci.yml:1: empty expression body - see - hooks.yml'],
      ])('renders %s safely when the two listings disagree', (_label, hostile) => {
        const { extra } = setDifference([hostile], []);
        expect(extra).toHaveLength(1);
        expect(extra[0]).not.toBe(hostile);
        expect(extra[0]!.startsWith('"')).toBe(true);
        expect(extra[0]).not.toContain('\n');
        expect(extra[0]).not.toContain(String.fromCharCode(0x1b));
      });

      it('renders the MISSING side safely too', () => {
        const { missing } = setDifference([], ['evil\nci.yml:1: FORGED.yml']);
        expect(missing).toHaveLength(1);
        expect(missing[0]).not.toContain('\n');
        expect(missing[0]!.startsWith('"')).toBe(true);
      });

      it('leaves a legitimate name alone in the difference', () => {
        expect(setDifference(['ci.yml'], [])).toEqual({ missing: [], extra: ['ci.yml'] });
      });

      it('names a workflow it cannot read without forging a line', () => {
        try {
          readWorkflow('evil\nci.yml:1: FORGED.yml');
          expect.unreachable('the read should have failed');
        } catch (error) {
          const { message, cause } = error as Error;
          expect(message).toContain('could not read workflow "evil ci.yml:1: FORGED.yml"');
          expect(message).not.toContain('\n');
          expect(message).toContain('ENOENT');
          expect(cause).toBeUndefined();
        }
      });

      it('renders a corpus body safely', () => {
        const esc = String.fromCharCode(0x1b);
        expect(safeRender(`prose\n${esc}[1A${esc}[2K here`)).toBe('prose [1A [2K here');
        expect(safeRender('z'.repeat(400))).toHaveLength(121);
        expect(safeRender('z'.repeat(400)).endsWith('…')).toBe(true);
      });

      it('reads a body written with no spaces at all', () => {
        expect(findExpressionOffences('x.yml', 'a: ${{github.sha}}')).toEqual([]);
        expect(findExpressionOffences('x.yml', 'a: ${{prose here}}')).toHaveLength(1);
      });

      it('reports the SHIPPED spelling, with no spaces at all', () => {
        const found = findExpressionOffences('x.yml', 'a: ${{}}');
        expect(found).toHaveLength(1);
        expect(found[0]!.reason).toContain('empty expression body');
      });

      it.each([
        [119, false],
        [120, false],
        [121, true],
      ])('safeRender marks a clip at %i characters: %s', (len, marked) => {
        expect(safeRender('z'.repeat(len)).endsWith('…')).toBe(marked);
      });

      it('renders exactly the cap without a remainder line', () => {
        const at = Array.from({ length: 20 }, () => 'a: ${{ }}').join('\n');
        const rendered = renderOffences(findExpressionOffences('x.yml', at));
        expect(rendered).toHaveLength(20);
        expect(rendered.some((line) => line.startsWith('…'))).toBe(false);
      });

      it('bounds how many findings one file prints', () => {
        const many = Array.from({ length: 50 }, () => 'a: ${{ }}').join('\n');
        const rendered = renderOffences(findExpressionOffences('x.yml', many));
        expect(rendered).toHaveLength(21);
        expect(rendered.at(-1)).toBe('… and 30 more');
      });

      it('quotes the closing braces in the excerpt', () => {
        const [empty] = findExpressionOffences('x.yml', 'a: ${{ }}');
        expect(empty!.text).toBe('${{ }}');
        const [prose] = findExpressionOffences('x.yml', 'a: ${{ prose here }}');
        expect(prose!.text).toBe('${{ prose here }}');
      });

      it('collapses a RUN of unsafe characters to one space', () => {
        expect(safeRender('a\n\n\n\nb')).toBe('a b');
        expect(safeRender('a \t \n b')).toBe('a b');
      });

      it('renders every finding when there are few', () => {
        const rendered = renderOffences(findExpressionOffences('x.yml', 'a: ${{ }}\nb: ${{ }}'));
        expect(rendered).toHaveLength(2);
        // Match the whole marker line: `and` alone also occurs inside a reason string.
        expect(rendered.some((line) => /^… and \d+ more$/.test(line))).toBe(false);
      });

      it('renders a legitimate name unquoted', () => {
        const [offence] = findExpressionOffences('ci.yml', 'a: ${{ prose x }}');
        expect(offence!.file).toBe('ci.yml');
      });

      it('strips ESC from the EXCERPT, which no quoting protects', () => {
        const esc = String.fromCharCode(0x1b);
        const [offence] = findExpressionOffences('x.yml', `a: \${{ prose ${esc}[1A${esc}[2K x }}`);
        expect(offence!.text).not.toContain(esc);
      });

      it.each([
        ['a newline', 'evil\nci.yml:1: FORGED.yml'],
        ['a DEL byte', `evil${String.fromCharCode(0x7f)}.yml`],
        ['a NEL byte', `evil${String.fromCharCode(0x85)}.yml`],
        ['a Unicode line separator', `evil${String.fromCharCode(0x2028)}.yml`],
        ['a bidi override', `evil${String.fromCharCode(0x202e)}.yml`],
        ['a bidi isolate', `evil${String.fromCharCode(0x2066)}.yml`],
        ['a bidi mark', `evil${String.fromCharCode(0x200f)}.yml`],
        ['an Arabic letter mark', `evil${String.fromCharCode(0x61c)}.yml`],
      ])('strips %s from a rendered file name', (_label, name) => {
        const [offence] = findExpressionOffences(name, 'a: ${{ prose x }}');
        const dangerous = [...offence!.file].filter((ch) => {
          const code = ch.codePointAt(0)!;
          return (
            code < 0x20 ||
            (code >= 0x7f && code <= 0x9f) ||
            code === 0x61c ||
            (code >= 0x200e && code <= 0x200f) ||
            (code >= 0x2028 && code <= 0x2029) ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069)
          );
        });
        expect(dangerous).toEqual([]);
      });

      it('marks a truncated excerpt on the dangling-opener arm', () => {
        const [offence] = findExpressionOffences('x.yml', `a: \${{ ${'z'.repeat(400)}`);
        expect(offence!.text.endsWith('…')).toBe(true);
        expect(offence!.text.length).toBe(121);
      });

      it.each([
        [119, false],
        [120, false],
        [121, true],
      ])('shows the marker at %i characters of tail: %s', (tail, marked) => {
        const [offence] = findExpressionOffences('x.yml', `\${{ ${'z'.repeat(tail - 4)}`);
        expect(offence!.text.endsWith('…')).toBe(marked);
      });

      it('clamps a very long root in the reason', () => {
        const root = 'n'.repeat(200_000);
        const [offence] = findExpressionOffences('x.yml', `a: \${{ ${root}.foo }}`);
        expect(offence!.reason.length).toBeLessThan(500);
      });

      it('reports ONE dangling opener, not one per opener after it', () => {
        const found = findExpressionOffences('x.yml', 'a: ${{ one\nb: ${{ two\n');
        expect(found).toHaveLength(1);
      });

      it('pairs an opener with the NEXT closer, not with a nested opener', () => {
        const found = findExpressionOffences('x.yml', 'a: ${{ prose ${{ nested }} tail }}');
        expect(found).toHaveLength(1);
      });

      it.each([
        [1, '${{ prose here }}\nb: 2\n'],
        [2, 'a: 1\n${{ prose here }}\nb: 2\n'],
        [3, 'a: 1\nb: 2\n${{ prose here }}'],
      ])('reports line %i for an opener at the start of it', (line, source) => {
        const found = findExpressionOffences('x.yml', source);
        expect(found).toHaveLength(1);
        expect(found[0]!.line).toBe(line);
      });

      it.each([
        [1, '${{ dangling'],
        [3, 'a: 1\nb: 2\n${{ dangling'],
      ])('reports line %i for a DANGLING opener', (line, source) => {
        const found = findExpressionOffences('x.yml', source);
        expect(found).toHaveLength(1);
        expect(found[0]!.line).toBe(line);
      });

      it('clamps and flattens the quoted excerpt', () => {
        const [offence] = findExpressionOffences(
          'x.yml',
          `jobs: \${{ prose here\nci.yml:1: forged ${'x'.repeat(500)} }}\n`,
        );
        expect(offence!.text).not.toContain('\n');
        expect(offence!.text.length).toBeLessThanOrEqual(121);
      });
    });

    it('knows every root the corpus actually leads with', () => {
      const heads = new Set(
        bodies
          .map((b) => /^\s*!?\s*\(?\s*([A-Za-z_][A-Za-z0-9_-]*)/.exec(b)?.[1])
          .filter((h): h is string => h !== undefined),
      );
      expect(heads.size).toBeGreaterThanOrEqual(5);
      expect(
        boundedList(
          [...heads]
            .map(safeRender)
            .filter((h) => !CONTEXT_HEADS.has(h) && !FUNCTION_HEADS.has(h) && !LITERAL_HEADS.has(h)),
        ),
      ).toEqual([]);
    });
  });

  describe('probed by restoring the defect to the file it shipped in', () => {
    const REAL = readWorkflow('cfn-schema-refresh.yml');
    const ANCHOR = '          # Publish left this working tree on the branch it pushed, both on the';

    const mutate = (line: string): string => {
      // `.includes`, not `toContain`: a failing `toContain` prints the whole fork-controlled file.
      expect(REAL.includes(ANCHOR)).toBe(true);
      // A function replacer keeps `$` patterns in the probe line from being expanded.
      const mutated = REAL.replace(ANCHOR, () => `${line}\n${ANCHOR}`);
      expect(mutated).not.toEqual(REAL);
      return mutated;
    };

    it('reports the shell comment that broke the daily job', () => {
      const mutated = mutate('          # output, and NOT interpolated with `${{ }}` — the same rule the');
      const offences = findExpressionOffences('cfn-schema-refresh.yml', mutated);
      expect(offences).toHaveLength(1);
      expect(offences[0]?.reason).toContain('empty expression body');
      expect(mutated.split('\n')[offences[0]!.line - 1]?.includes('NOT interpolated with')).toBe(
        true,
      );
    });

    it('reports the SAME comment with a word inside the braces', () => {
      const mutated = mutate('          # output, and NOT interpolated with `${{ the same rule }}` — so');
      const offences = findExpressionOffences('cfn-schema-refresh.yml', mutated);
      expect(offences).toHaveLength(1);
      expect(offences[0]?.reason).toContain('prose, not an expression');
    });

    it('does NOT report the same comment once it names a real context', () => {
      const mutated = mutate('          # output — see `${{ steps.publish.outputs.pr_number }}` above');
      expect(findExpressionOffences('cfn-schema-refresh.yml', mutated)).toEqual([]);
    });

    it('leaves the unmutated file clean, so the cases above are not reporting everything', () => {
      expect(findExpressionOffences('cfn-schema-refresh.yml', REAL)).toEqual([]);
    });

    it('reports a stray opener mid-file, whichever way it pairs up', () => {
      const mutated = mutate('          # a stray ${{ opener');
      const offences = findExpressionOffences('cfn-schema-refresh.yml', mutated);
      expect(offences).toHaveLength(1);
      expect(mutated.split('\n')[offences[0]!.line - 1]?.includes('a stray')).toBe(true);
    });

    it('reports an opener with nothing after it to close against', () => {
      const offences = findExpressionOffences(
        'cfn-schema-refresh.yml',
        `${REAL}\n# ${'${{'} dangling`,
      );
      expect(offences).toHaveLength(1);
      expect(offences[0]?.reason).toContain('never closed');
    });

    it('accepts the legitimate opener the refresh already carries in a run body', () => {
      expect(REAL.includes('${{ github.repository_owner }}')).toBe(true);
      expect(findExpressionOffences('cfn-schema-refresh.yml', REAL)).toEqual([]);
    });
  });

  describe('the sanitising helpers are actually wired in', () => {
    const SUBJECT = ((): string => {
      const parts = readFileSync(
        join(import.meta.dirname, 'workflow-expression-syntax.test.ts'),
        'utf8',
      ).split(WIRING_FENCE_MARKER);
      // Split on the last occurrence, this block's title; the first is the constant's declaration.
      return parts.slice(0, -1).join(WIRING_FENCE_MARKER);
    })();

    const CODE = SUBJECT.split('\n')
      .filter((line) => {
        const t = line.trim();
        // Do not drop lines starting `/*`: code on such a line would escape the counts.
        return !t.startsWith('*') && !t.startsWith('//');
      })
      .join('\n');

    const countOf = (needle: string): number => CODE.split(needle).length - 1;

    it('found the code to look at', () => {
      // The split must land before this fence and after everything it judges.
      expect(SUBJECT.length).toBeGreaterThan(20_000);
      expect(SUBJECT).toContain('export const renderOffences');
    });

    it('reads a workflow file in exactly one place', () => {
      expect(countOf('readFileSync(')).toBe(1);
      expect(countOf('readWorkflow(')).toBe(4);
    });

    it('renders the corpus bodies through safeRender', () => {
      expect(countOf('.map(safeRender)')).toBe(2);
      expect(countOf('boundedList(')).toBe(3);
      expect(countOf("mutated.split('\\n')[offences[0]!.line - 1]?.includes(")).toBe(2);
      expect(countOf("mutated.split('\\n')[offences[0]!.line - 1]")).toBe(2);
    });

    it('formats an offence line in exactly one place', () => {
      expect(countOf('`${o.file}:${o.line}: ${o.reason} — ${o.text}`')).toBe(1);
      expect(countOf('renderOffences(offences)')).toBe(1);
    });

    it('titles each per-file case through safeName', () => {
      expect(countOf('it.each(workflowFiles)(')).toBe(0);
      expect(countOf('workflowFiles.map((name) => [safeName(name), name])')).toBe(1);
    });
  });
});
