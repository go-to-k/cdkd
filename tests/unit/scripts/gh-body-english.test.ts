import { marked } from 'marked';
import { describe, it, expect, vi } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fencedQuote,
  isBotSender,
  MAX_REPORT,
  NON_ENGLISH_RE,
  containsNonEnglish,
  formatReport,
  formatSessionLinkReport,
  offendingCharacters,
  scanField,
  scanSessionLinks,
  scanSubject,
  scanSubjectSessionLinks,
} from '../../../scripts/check-gh-body-english.js';
import { parseSubject } from '../../../scripts/gh-subject.js';

// These cases spawn Node with type stripping, which can exceed the 5 s default on a loaded CI
// runner.
vi.setConfig({ testTimeout: 60_000 });


/** Keep non-English literals as \uXXXX escapes: the PR-diff language gate scans this whole file. */

const HIRAGANA = '\u3042\u308A\u304C\u3068\u3046';
const KATAKANA = '\u30C6\u30B9\u30C8';
const KANJI = '\u4FEE\u6B63';
const HANGUL = '\uD14C\uC2A4\uD2B8';
const CJK_COMMA = '\u3001';
const IDEOGRAPHIC_SPACE = '\u3000';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const SCRIPT = join(REPO_ROOT, 'scripts/check-gh-body-english.ts');

function subject(fields: Record<string, unknown>) {
  return parseSubject(JSON.stringify({ kind: 'issue', number: 1, ...fields }));
}

function runCli(
  doc: unknown,
  env: Record<string, string> = {},
): { status: number; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gh-body-english-'));
  const file = join(dir, 'subject.json');
  writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc));
  try {
    const stdout = execFileSync('node', [SCRIPT, file], {
      encoding: 'utf8',
      // `SENDER_TYPE: ''` overrides an ambient value, which would let status-0 cases pass by
      // skipping.
      env: { ...process.env, SENDER_TYPE: '', ...env },
    });
    return { status: 0, stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string };
    return { status: e.status ?? -1, stdout: e.stdout ?? '' };
  }
}

describe('the character class', () => {
  it('blocks hiragana alone', () => {
    expect(containsNonEnglish(HIRAGANA)).toBe(true);
  });

  it('blocks katakana alone', () => {
    expect(containsNonEnglish(KATAKANA)).toBe(true);
  });

  it('blocks kanji / Chinese alone', () => {
    expect(containsNonEnglish(KANJI)).toBe(true);
  });

  it('blocks hangul alone', () => {
    expect(containsNonEnglish(HANGUL)).toBe(true);
  });

  it('blocks CJK punctuation alone', () => {
    expect(containsNonEnglish(`hello${CJK_COMMA}world`)).toBe(true);
    expect(containsNonEnglish(`a${IDEOGRAPHIC_SPACE}b`)).toBe(true);
  });

  it('includes both endpoints of all five declared ranges', () => {
    const endpoints = [
      0x3000, 0x303f,
      0x3040, 0x309f,
      0x30a0, 0x30ff,
      0x4e00, 0x9fff,
      0xac00, 0xd7af,
    ];
    for (const cp of endpoints) {
      expect(containsNonEnglish(String.fromCodePoint(cp))).toBe(true);
    }
  });

  it('excludes the code points immediately outside each block', () => {
    const outside = [0x2fff, 0x3100, 0x4dff, 0xa000, 0xabff, 0xd7b0];
    for (const cp of outside) {
      expect(containsNonEnglish(String.fromCodePoint(cp))).toBe(false);
    }
  });

  it('is not a global regex', () => {
    expect(NON_ENGLISH_RE.global).toBe(false);
    expect(containsNonEnglish(HIRAGANA)).toBe(true);
    expect(containsNonEnglish(HIRAGANA)).toBe(true);
  });
});

describe('false positives the class must not produce', () => {
  it('passes em-dashes, en-dashes and curly quotes', () => {
    expect(containsNonEnglish('a — b – c')).toBe(false);
    expect(containsNonEnglish('“quoted” and ‘single’')).toBe(false);
    expect(containsNonEnglish('ellipsis…')).toBe(false);
  });

  it('passes box-drawing characters', () => {
    expect(containsNonEnglish('┌─┐│└┘')).toBe(false);
  });

  it('passes arrows', () => {
    expect(containsNonEnglish('a → b ← c ⇒ d')).toBe(false);
  });

  it('passes accented Latin', () => {
    expect(containsNonEnglish('café naïve résumé')).toBe(false);
  });

  it('passes emoji', () => {
    expect(containsNonEnglish('ship it \u{1f680}')).toBe(false);
  });

  it('passes an ordinary English body and an empty one', () => {
    expect(containsNonEnglish('All English content here.')).toBe(false);
    expect(containsNonEnglish('')).toBe(false);
  });
});

describe('known limits of the class, pinned so they cannot change silently', () => {
  // Widening the character class requires the same change in the sibling PR-diff check.
  it('passes halfwidth katakana (U+FF65-U+FF9F)', () => {
    expect(containsNonEnglish('ｱｲｳ')).toBe(false);
  });

  it('passes fullwidth forms (U+FF01-U+FF60)', () => {
    expect(containsNonEnglish('！？［')).toBe(false);
  });

  it('passes Kana Supplement, which is outside the BMP ranges', () => {
    expect(containsNonEnglish('\u{1b000}')).toBe(false);
  });
});

describe('which fields are scanned', () => {
  it('scans an issue title', () => {
    const found = scanSubject(subject({ title: KANJI, body: 'English body.' }));
    expect(found).toHaveLength(1);
    expect(found[0]!.field).toBe('title');
  });

  it('scans an issue body', () => {
    const found = scanSubject(subject({ title: 'fix(deploy): a real bug', body: HIRAGANA }));
    expect(found).toHaveLength(1);
    expect(found[0]!.field).toBe('body');
  });

  it('scans a pull request title and body', () => {
    const found = scanSubject(
      parseSubject(
        JSON.stringify({ kind: 'pull_request', number: 7, title: KANJI, body: KATAKANA }),
      ),
    );
    expect(found.map((o) => o.field)).toEqual(['title', 'body']);
  });

  it('scans a comment body', () => {
    const found = scanSubject(
      parseSubject(JSON.stringify({ kind: 'issue_comment', number: 5, body: HIRAGANA })),
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.field).toBe('body');
  });

  it('does not invent a title for a comment', () => {
    // Assert both layers: either one alone drops the title, so an outcome-only check hides a
    // broken one.
    const parsed = parseSubject(
      JSON.stringify({ kind: 'issue_comment', number: 5, title: KANJI, body: 'English.' }),
    );
    expect(parsed.title).toBeUndefined();
    expect(scanSubject(parsed)).toEqual([]);
    expect(scanSubject({ kind: 'issue_comment', number: 5, title: KANJI, body: 'English.', labels: [] }))
      .toEqual([]);
  });

  it('does not scan labels, url or any other payload field', () => {
    const found = scanSubject(
      subject({
        title: 'English title',
        body: 'English body.',
        labels: [KANJI, 'bug'],
        url: `https://example.invalid/${encodeURIComponent(KANJI)}`,
      }),
    );
    expect(found).toEqual([]);
  });

  it('passes a null body (GitHub sends null for an empty body)', () => {
    const found = scanSubject(subject({ title: 'English title', body: null }));
    expect(found).toEqual([]);
  });
});

describe('the report', () => {
  it('reports 1-based line numbers', () => {
    const found = scanField('body', `line one\nline two\nline three ${KANJI}\nline four`);
    expect(found).toHaveLength(1);
    expect(found[0]!.line).toBe(3);
  });

  it('finds non-English on the LAST line of a multi-line body', () => {
    const found = scanField('body', `english\nenglish\n${KANJI}`);
    expect(found).toHaveLength(1);
    expect(found[0]!.line).toBe(3);
  });

  it('names the offending characters, de-duplicated and in order', () => {
    expect(offendingCharacters(`a${CJK_COMMA}b${CJK_COMMA}c\u3002`)).toEqual([
      CJK_COMMA,
      '\u3002',
    ]);
    expect(offendingCharacters('all english')).toEqual([]);
  });

  it('caps the reported lines at MAX_REPORT per field', () => {
    const body = Array.from({ length: MAX_REPORT + 5 }, () => KANJI).join('\n');
    expect(scanField('body', body)).toHaveLength(MAX_REPORT);
  });

  it('blocks a localized Session-fit gloss', () => {
    const body = `Session-fit: next (\u4ECA\u56DE\u306F\u3084\u3089\u306A\u3044)`;
    const found = scanField('body', body);
    expect(found).toHaveLength(1);
  });

  it('carries the fix guidance and the rule pointer', () => {
    const s = subject({ title: 'English title', body: KANJI });
    const report = formatReport(s, scanSubject(s));
    expect(report).toContain('Session-fit: next (not this session)');
    expect(report).toContain('hiragana / katakana / kanji / Chinese / hangul / CJK punctuation');
    expect(report).toContain('AGENTS.md -> Rules you cannot recover from -> English-only');
    expect(report).toContain('only what gets PUBLISHED');
  });

  it('truncates a very long offending line', () => {
    const found = scanField('body', `${'x'.repeat(300)}${KANJI}`);
    expect(found[0]!.text.length).toBeLessThanOrEqual(121);
  });
});

describe('CRLF, which the hook never saw', () => {
  it('normalises CRLF so line numbers are still right', () => {
    const s = parseSubject(
      JSON.stringify({ kind: 'issue', number: 1, title: 'x', body: `a\r\nb\r\n${KANJI}` }),
    );
    const found = scanSubject(s);
    expect(found).toHaveLength(1);
    expect(found[0]!.line).toBe(3);
  });
});

describe('the CLI, as the workflow invokes it', () => {
  it('exits 1 and prints the report on a real violation', () => {
    const { status, stdout } = runCli({ kind: 'issue', number: 9, title: 'x', body: HANGUL });
    expect(status).toBe(1);
    expect(stdout).toContain('Non-English text');
    expect(stdout).toContain('English-only');
  });

  it('exits 0 on a clean subject', () => {
    const { status, stdout } = runCli({
      kind: 'issue',
      number: 9,
      title: 'fix(deploy): a real bug',
      body: 'All English content here — including an em-dash.',
    });
    expect(status).toBe(0);
    expect(stdout).toContain('English-only');
  });

  it('exits 2, never 0, when the subject cannot be read', () => {
    expect(runCli('{ not json').status).toBe(2);
    expect(runCli({ kind: 'nonsense', number: 1, body: '' }).status).toBe(2);
  });
});

describe('Claude session links', () => {
  const LINK = 'https://claude.ai/code/session_01AbCdEf';

  it('flags a session link and a Claude-Session trailer, naming field and line', () => {
    const found = scanSubjectSessionLinks(
      subject({ title: 'fix(x): y', body: `Summary.\n\n${LINK}\n\nClaude-Session: ${LINK}` }),
    );
    expect(found.map((o) => [o.field, o.line])).toEqual([
      ['body', 3],
      ['body', 5],
    ]);
  });

  it('flags a bare trailer line with no URL, and a link in a title', () => {
    expect(scanSessionLinks('body', '  claude-session: abc')).toHaveLength(1);
    expect(scanSubjectSessionLinks(subject({ title: `see ${LINK}`, body: 'x' }))).toHaveLength(1);
  });

  it('passes other claude.ai links and a mid-line mention of the trailer name', () => {
    expect(
      scanSessionLinks(
        'body',
        'https://claude.ai/code/artifact/abc\nclaude.ai\nthe Claude-Session: trailer is forbidden',
      ),
    ).toEqual([]);
  });

  it('passes text that NAMES the pattern, so a description of the rule does not fail', () => {
    expect(
      scanSessionLinks(
        'body',
        'refuses a `claude.ai/code/session_` link\nno `claude.ai/code/session_...` link\nclaude.ai/code/session_',
      ),
    ).toEqual([]);
  });

  it('does not flag its own report, so a quoted bot comment cannot loop', () => {
    const s = subject({ title: 't', body: `${LINK}\nClaude-Session: ${LINK}` });
    const report = formatSessionLinkReport(s, scanSubjectSessionLinks(s));
    expect(scanSessionLinks('body', report)).toEqual([]);
  });

  it('withholds the session id from the report the bot posts', () => {
    const s = subject({ title: 't', body: `see ${LINK}\nClaude-Session: ${LINK}` });
    const report = formatSessionLinkReport(s, scanSubjectSessionLinks(s));
    expect(report).not.toContain('01AbCdEf');
    expect(report).toContain('claude.ai/code/session_<redacted>');
    expect(report).toContain('Claude-Session <redacted trailer>');
  });

  it('withholds the id from the ENGLISH report when one line carries both violations', () => {
    const { status, stdout } = runCli({ kind: 'issue', number: 9, title: 'x', body: `${HANGUL} ${LINK}` });
    expect(status).toBe(1);
    expect(stdout).toContain('Non-English text');
    expect(stdout).not.toContain('01AbCdEf');
  });

  it('withholds a bare copy of the id elsewhere on the line', () => {
    const s = subject({ title: 't', body: `${LINK} (id session_01AbCdEf)` });
    expect(formatSessionLinkReport(s, scanSubjectSessionLinks(s))).not.toContain('01AbCdEf');
  });

  it('flags a trailer behind a quote or list marker, a spaced colon, and one after a lone CR', () => {
    expect(scanSessionLinks('body', '> Claude-Session: x')).toHaveLength(1);
    expect(scanSessionLinks('body', '- Claude-Session: x')).toHaveLength(1);
    expect(scanSessionLinks('body', 'Claude-Session : x')).toHaveLength(1);
    expect(scanSessionLinks('body', 'x\rClaude-Session: y').map((o) => o.line)).toEqual([2]);
  });

  it('skips a comment title, like the English scan', () => {
    expect(
      scanSubjectSessionLinks({ kind: 'issue_comment', number: 5, title: LINK, body: 'x', labels: [] }),
    ).toEqual([]);
  });

  it('fences the offending line in the report', () => {
    const s = subject({ title: 't', body: `${LINK} [x](http://evil)` });
    const report = formatSessionLinkReport(s, scanSubjectSessionLinks(s));
    expect(report).toContain('Claude session link');
    expect(marked.lexer(report).some((t) => JSON.stringify(t).includes('"type":"link"'))).toBe(false);
  });

  it('the CLI exits 1 on an English body carrying a session link, and prints only that report', () => {
    const { status, stdout } = runCli({ kind: 'pull_request', number: 9, title: 'fix(x): y', body: `Body.\n${LINK}` });
    expect(status).toBe(1);
    expect(stdout).toContain('Claude session link');
    expect(stdout).not.toContain('Non-English text');
  });

  it('the CLI prints both reports when both violations are present', () => {
    const { status, stdout } = runCli({ kind: 'issue', number: 9, title: 'x', body: `${HANGUL}\n${LINK}` });
    expect(status).toBe(1);
    expect(stdout).toContain('Non-English text');
    expect(stdout).toContain('Claude session link');
  });
});

describe('attacker text cannot become Markdown in the comment the bot posts', () => {
  const escapes = (quoted: string): boolean => {
    const ls = quoted.split('\n');
    if (ls.length !== 3) return true;
    const fence = ls[0];
    return [...ls[1].matchAll(/`+/g)].some((m) => m[0].length >= fence.length);
  };

  it.each([
    ['a single backtick closing the span', 'harmless \u65E5 ` **X** [c](https://e.example) @o `'],
    ['a triple fence', '\u65E5 ``` **X** [c](https://e.example)'],
    ['a quadruple fence', '\u65E5 ```` **X** @o'],
    ['a newline forging a second report row', '\u65E5 X\nharmless - `body` line 9: **FAKE**'],
    ['a bare carriage return', '\u65E5 A\rB'],
  ])('contains %s', (_name, payload) => {
    expect(escapes(fencedQuote(payload))).toBe(false);
  });

  it('keeps the offending text readable rather than deleting it', () => {
    expect(fencedQuote('\u65E5 hello')).toContain('hello');
  });

  it('folds a multi-line payload to ONE line, so one offence is one row', () => {
    expect(fencedQuote('a\nb\nc').split('\n')).toHaveLength(3);
  });
});

describe('the RENDERED report contains attacker text (marked, not string shapes)', () => {
  const render = (text: string): string =>
    marked.parse(
      formatReport({ kind: 'issue', number: 1, title: 't', body: 'x', labels: [] }, [
        { field: 'body', line: 1, characters: ['U+65E5'], text },
      ]),
    ) as string;

  // Scoped to `Found:` to skip the report's own markup; inline tags are needed to catch some
  // payloads.
  const liveMarkupOutsideCode = (html: string): boolean => {
    const found = html.slice(html.indexOf('Found:'), html.indexOf('(hiragana'));
    return /<a |<img |<script|href=|onerror=|<strong|<em|<h[1-6]|<blockquote|<hr/.test(
      found.replace(/<pre><code>[\s\S]*?<\/code><\/pre>/g, ''),
    );
  };

  it.each([
    ['a backtick closing the span', 'a backtick + link + mention'],
    ['a triple fence', 'triple fence + link'],
    ['a quadruple fence with an img tag', 'quad fence + img onerror'],
    ['a CommonMark autolink', 'autolink'],
    ['a tilde fence', 'tilde fence'],
    ['an HTML breakout attempt', 'code/pre close + script'],
    ['a forged list item', 'newline + list marker + link'],
  ])('publishes no live markup for %s', (_name, kind) => {
    const CJK = String.fromCodePoint(0x65e5);
    const payloads: Record<string, string> = {
      'a backtick + link + mention': `x ${CJK} \` closes \` **B** [c](https://e.example) @o`,
      'triple fence + link': `${CJK} \`\`\` **B** [c](https://e.example)`,
      'quad fence + img onerror': `${CJK} \`\`\`\` <img src=x onerror=alert(1)>`,
      autolink: `${CJK} <https://e.example>`,
      'tilde fence': `${CJK} ~~~ **B**`,
      'all backticks': '\`\`\`\`\`\`',
      'code/pre close + script': `${CJK} </code></pre><script>alert(1)</script>`,
      'newline + list marker + link': `${CJK}\n\n- forged [c](https://e.example)`,
    };
    expect(liveMarkupOutsideCode(render(payloads[kind]!))).toBe(false);
  });

  it('renders an all-backtick payload as exactly one code block', () => {
    const html = marked.parse(
      formatReport({ kind: 'issue', number: 1, title: 't', body: 'x', labels: [] }, [
        { field: 'body', line: 1, characters: ['U+65E5'], text: '``````' },
      ]),
    ) as string;
    const found = html.slice(html.indexOf('Found:'), html.indexOf('(hiragana'));
    expect((found.match(/<pre>/g) ?? []).length, 'exactly one code block').toBe(1);
    expect(found).toContain('``````');
  });

  it('keeps every offender in ONE list', () => {
    const CJK = String.fromCodePoint(0x65e5);
    const html = marked.parse(
      formatReport({ kind: 'issue', number: 1, title: 't', body: 'x', labels: [] }, [
        { field: 'body', line: 1, characters: ['U+65E5'], text: `${CJK} a` },
        { field: 'title', line: 1, characters: ['U+65E5'], text: `${CJK} b` },
      ]),
    ) as string;
    const found = html.slice(html.indexOf('Found:'), html.indexOf('(hiragana'));
    expect((found.match(/<ul>/g) ?? []).length, 'one list, not one per offender').toBe(1);
    expect((found.match(/<li>/g) ?? []).length).toBe(2);
  });
});

describe('the Bot-sender filter', () => {
  it.each([['Bot'], ['bot'], ['  Bot  ']])('treats %j as a bot', (t) => {
    expect(isBotSender(t)).toBe(true);
  });

  it.each([['User'], ['Organization'], [''], ['   '], [undefined]])(
    'treats %j as a human',
    (t) => {
      expect(isBotSender(t)).toBe(false);
    },
  );

  it('skips a violating subject when SENDER_TYPE is Bot', () => {
    const doc = { kind: 'issue', number: 9, title: 'x', body: HANGUL };
    const { status, stdout } = runCli(doc, { SENDER_TYPE: 'Bot' });
    expect(status).toBe(0);
    expect(stdout).toContain('sender type is Bot');
  });

  it('still fails the same subject when SENDER_TYPE is User', () => {
    const doc = { kind: 'issue', number: 9, title: 'x', body: HANGUL };
    expect(runCli(doc, { SENDER_TYPE: 'User' }).status).toBe(1);
  });

  it('skips BEFORE reading the subject, so an unreadable one still exits 0', () => {
    expect(runCli('{ not json', { SENDER_TYPE: 'Bot' }).status).toBe(0);
    expect(runCli('{ not json').status).toBe(2);
  });
});
