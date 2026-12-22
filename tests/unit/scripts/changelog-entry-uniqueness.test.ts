import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOOSE_HEADING, assembleChangelog } from '../../../scripts/assemble-changelog.js';
import { describe, expect, it } from 'vite-plus/test';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const assembled = () => assembleChangelog(REPO_ROOT);

const BULLET = '- ';

/**
 * Matches any non-ASCII marker, not a list: a new marker must not give the same entry a second
 * key.
 */
const MARKER = /^- (?:[^\x00-\x7F]+\s+)?/;

/**
 * Preserves length so offsets index the original; a `**` inside a code span would otherwise
 * truncate the headline.
 */
function maskCodeSpans(text: string): string {
  return text.replace(/`[^`]*`/g, (m) => ' '.repeat(m.length));
}

interface Entry {
  readonly line: number;
  readonly kind: 'headline' | 'whole-text';
  readonly key: string;
}

function keyOf(line: number, text: string): Entry | null {
  if (!text.startsWith(BULLET)) return null;
  const rest = text.slice(MARKER.exec(text)![0].length);
  const masked = maskCodeSpans(rest);
  if (masked.startsWith('**')) {
    const end = masked.indexOf('**', 2);
    if (end !== -1) return { line, kind: 'headline', key: rest.slice(2, end) };
  }
  return { line, kind: 'whole-text', key: rest };
}

/**
 * Key -> exact copy count. Add a row only if the copies need a manual merge: each says something
 * the document would otherwise lose.
 */
const MERGE_PENDING: ReadonlyMap<string, number> = new Map<string, number>([]);

/**
 * A date may repeat (suffixed batch): uniqueness keys the whole heading text, and ordering rejects
 * only an increase.
 */
const STRICT_HEADING = /^\*\*Recently Implemented\*\* \((\d{4}-\d{2}-\d{2})[^)]*\):$/;

/**
 * Must stay looser than STRICT_HEADING. `^` excludes quoted headings; masking code spans would
 * only add false matches.
 */

function looksLikeHeading(text: string): boolean {
  return LOOSE_HEADING.test(text.trimStart().toLowerCase());
}

interface Heading {
  readonly line: number;
  readonly date: string;
  readonly text: string;
}

interface HeadingFindings {
  readonly headings: readonly Heading[];
  readonly unparsed: readonly string[];
  readonly repeated: readonly string[];
  readonly rising: readonly string[];
  /**
   * Length of the array passed in, so a caller can detect that it handed over a truncated
   * document.
   */
  readonly linesGiven: number;
  readonly claimed: ReadonlySet<number | string>;
}

function analyzeHeadings(lines: readonly string[]): HeadingFindings {
  const headings: Heading[] = [];
  for (const [i, text] of lines.entries()) {
    const m = STRICT_HEADING.exec(text);
    if (m) headings.push({ line: i + 1, date: m[1]!, text });
  }

  // Take the complement of collected line numbers; re-testing the strict regex or keying by text
  // hides a narrowed collect loop.
  const claimed = new Set(headings.map((h) => h.line));
  const unparsed = lines.flatMap((text, i) =>
    looksLikeHeading(text) && !claimed.has(i + 1) ? [`L${i + 1}: ${text}`] : []
  );

  const byText = new Map<string, number[]>();
  for (const h of headings) byText.set(h.text, [...(byText.get(h.text) ?? []), h.line]);
  const repeated = [...byText.entries()]
    .filter(([, ls]) => ls.length > 1)
    .map(([text, ls]) => `${ls.map((l) => `L${l}`).join(' / ')}: ${text}`);

  const rising = headings
    .slice(1)
    .flatMap((h, i) =>
      h.date > headings[i]!.date
        ? [`L${headings[i]!.line} ${headings[i]!.date} -> L${h.line} ${h.date}`]
        : []
    );

  return { headings, unparsed, repeated, rising, linesGiven: lines.length, claimed };
}

const HEADING_PROBES: readonly {
  readonly name: string;
  readonly kills: string;
  readonly lines: readonly string[];
  readonly expect: { headings: number; unparsed: number; repeated: number; rising: number };
}[] = [
  {
    name: 'ACCEPT one day split across two differently-spelled headings',
    kills: 'keying uniqueness on the DATE instead of the whole heading text',
    lines: ['**Recently Implemented** (2026-07-02, second batch):', '**Recently Implemented** (2026-07-02):'],
    expect: { headings: 2, unparsed: 0, repeated: 0, rising: 0 },
  },
  {
    name: 'ACCEPT an equal date is not a rise, with a descending tail still ordered',
    kills: 'relaxing the ordering compare from `>` to `>=`',
    lines: [
      '**Recently Implemented** (2026-08-20, morning):',
      '**Recently Implemented** (2026-08-20):',
      '**Recently Implemented** (2026-08-19):',
    ],
    expect: { headings: 3, unparsed: 0, repeated: 0, rising: 0 },
  },
  {
    name: 'ACCEPT a suffixed heading still parses as one',
    kills: 'tightening `[^)]*` out of the strict regex',
    lines: ['**Recently Implemented** (2026-07-02, second batch):'],
    expect: { headings: 1, unparsed: 0, repeated: 0, rising: 0 },
  },
  {
    name: 'ACCEPT a heading QUOTED mid-sentence is not a heading',
    kills: 'the `^` anchor on the loose predicate -- the only thing keeping the contract prose above, and every entry that quotes a heading, out of `unparsed`',
    lines: ['See `**Recently Implemented** (2026-08-18):` above for the shape.'],
    expect: { headings: 0, unparsed: 0, repeated: 0, rising: 0 },
  },
  {
    name: 'REFUSE a repeated heading',
    kills: 'the uniqueness verdict entirely',
    lines: [
      '**Recently Implemented** (2026-08-18):',
      '- an entry',
      '**Recently Implemented** (2026-08-18):',
    ],
    expect: { headings: 2, unparsed: 0, repeated: 1, rising: 0 },
  },
  {
    name: 'REFUSE a rising date',
    kills: 'the ordering verdict entirely',
    lines: ['**Recently Implemented** (2026-08-24):', '**Recently Implemented** (2026-08-25):'],
    expect: { headings: 2, unparsed: 0, repeated: 0, rising: 1 },
  },
  {
    name: 'REFUSE an INDENTED heading',
    kills: 'the `trimStart()` in `looksLikeHeading` -- the anchor alone rejects an indented line either way',
    lines: ['  **Recently Implemented** (2026-08-18):'],
    expect: { headings: 0, unparsed: 1, repeated: 0, rising: 0 },
  },
  {
    name: 'REFUSE a BLOCK-QUOTED heading',
    kills: 'the `>` character of the loose predicate\'s leading-noise class',
    lines: ['> **Recently Implemented** (2026-08-18):'],
    expect: { headings: 0, unparsed: 1, repeated: 0, rising: 0 },
  },
  {
    name: 'REFUSE a heading pasted in as a `- ` BULLET',
    kills: 'the `-` character of the leading-noise class -- the likeliest real mistake, since every entry around a heading starts that way',
    lines: ['- **Recently Implemented** (2026-08-18):'],
    expect: { headings: 0, unparsed: 1, repeated: 0, rising: 0 },
  },
  {
    name: 'REFUSE a heading pasted in as a `* ` BULLET',
    kills: 'the `*` character of the leading-noise class',
    lines: ['* **Recently Implemented** (2026-08-18):'],
    expect: { headings: 0, unparsed: 1, repeated: 0, rising: 0 },
  },
  {
    name: 'REFUSE a heading pasted in as a `+ ` BULLET',
    kills: "the `+` character of the leading-noise class -- CommonMark's third bullet marker, added with `-` and `*` rather than after the next report",
    lines: ['+ **Recently Implemented** (2026-08-18):'],
    expect: { headings: 0, unparsed: 1, repeated: 0, rising: 0 },
  },
  {
    name: 'REFUSE a heading behind an ATX `### ` prefix',
    kills: 'the `#` character of the leading-noise class',
    lines: ['### **Recently Implemented** (2026-08-18):'],
    expect: { headings: 0, unparsed: 1, repeated: 0, rising: 0 },
  },
  {
    name: 'REFUSE a heading differing only in CASE',
    kills: 'the `toLowerCase()` in `looksLikeHeading` -- measured to red 8 of the cases here, itself included, so this one is nowhere near its sole witness',
    lines: ['**Recently implemented** (2026-08-18):'],
    expect: { headings: 0, unparsed: 1, repeated: 0, rising: 0 },
  },
  {
    name: 'REFUSE a heading whose date shape is broken',
    kills: 'the strict regex, leaving the heading outside every verdict',
    lines: ['**Recently Implemented** (2026-08-18:'],
    expect: { headings: 0, unparsed: 1, repeated: 0, rising: 0 },
  },
];

describe('changelog entry uniqueness', () => {
  const lines = assembled().split('\n');
  const bullets = lines.flatMap((text, i) => (text.startsWith(BULLET) ? [{ line: i + 1, text }] : []));
  const entries = bullets.flatMap((b) => {
    const e = keyOf(b.line, b.text);
    return e ? [e] : [];
  });
  const byKey = new Map<string, Entry[]>();
  for (const e of entries) {
    const bucket = byKey.get(e.key);
    if (bucket) bucket.push(e);
    else byKey.set(e.key, [e]);
  }
  const headings = analyzeHeadings(lines);

  it('keys the whole population, by both kinds', () => {
    expect(bullets.length).toBeGreaterThanOrEqual(565);
    const kinds = { headline: 0, 'whole-text': 0 };
    for (const e of entries) kinds[e.kind]++;
    expect(kinds.headline).toBeGreaterThanOrEqual(545);
    expect(kinds['whole-text']).toBeGreaterThanOrEqual(18);
    // Keep this cap slightly above the measured count: narrowing MARKER moves only a few entries
    // into `whole-text`, and only this bound catches it.
    expect(kinds['whole-text']).toBeLessThanOrEqual(22);
    const allowedSurplus = [...MERGE_PENDING.values()].reduce((n, copies) => n + copies - 1, 0);
    expect(
      byKey.size,
      'keys stopped discriminating, OR a MERGE_PENDING row does not describe the file -- a row whose key matches ' +
        'no bullet reaches this bare-number assertion before the allowlist verdict that would name it, so check ' +
        'MERGE_PENDING against the changelog before suspecting `keyOf`.'
    ).toBe(bullets.length - allowedSurplus);
    const unkeyed = bullets.filter((b) => keyOf(b.line, b.text) === null).map((b) => `L${b.line}`);
    expect(unkeyed, 'keyOf grew a null arm; the bullets it rejects are now unfenced').toEqual([]);
  });

  it('keeps the code-span mask load-bearing', () => {
    const unmasked = bullets.flatMap((b) => {
      const rest = b.text.slice(MARKER.exec(b.text)![0].length);
      if (rest.startsWith('**')) {
        const end = rest.indexOf('**', 2);
        if (end !== -1) return [rest.slice(2, end)];
      }
      return [rest];
    });
    const changed = entries.filter((e, i) => e.key !== unmasked[i]).map((e) => `L${e.line}`);
    expect(
      changed.length,
      'no key depends on maskCodeSpans any more, so removing it would be undetectable here'
    ).toBeGreaterThanOrEqual(1);
  });

  it('carries each entry once', () => {
    const offenders = [...byKey.entries()]
      .filter(([key, es]) => es.length > 1 && !MERGE_PENDING.has(key))
      .map(([key, es]) => `${es.map((e) => `L${e.line}`).join(' / ')} [${es[0]!.kind}]: ${key.slice(0, 100)}`);
    expect(
      offenders,
      'A rebase resolved "keep both" on an entry that a later commit had already rewritten. ' +
        'Read the diverging text before concluding there is no superset: a superseded count, a ' +
        'shorter file list, or a claim the rewrite RETRACTS all read as divergence to a word-set ' +
        'comparison, and of the three clusters that have ever looked unmergeable that way, two were plain ' +
        'rewrite chains and the third was a retraction plus a pointer to the entry beside it. ' +
        'Delete the superseded copies. Only when the copies genuinely contradict each other does a ' +
        'row belong in MERGE_PENDING, with a matching checklist row on go-to-k/cdkd#1837.'
    ).toEqual([]);
  });

  it('keeps the merge-pending allowlist honest', () => {
    const stale = [...MERGE_PENDING.entries()]
      .map(([key, expected]) => ({ key, expected, actual: byKey.get(key)?.length ?? 0 }))
      .filter((r) => r.actual !== r.expected)
      .map((r) => `expected ${r.expected} copies, found ${r.actual}: ${r.key.slice(0, 100)}`);
    expect(
      stale,
      'MERGE_PENDING no longer describes the file. If a cluster was merged, delete its row ' +
        '(and tick it off on go-to-k/cdkd#1837); if a copy was added, that is the bug this file exists to catch.'
    ).toEqual([]);
  });

  it('reads every dated section heading', () => {
    expect(headings.headings.length).toBeGreaterThanOrEqual(49);
    expect(
      headings.linesGiven,
      'the changelog got shorter than any pruning policy allows, or analyzeHeadings was handed a slice of it'
    ).toBeGreaterThanOrEqual(1500);
    // A ceiling, not equality: a backfilled, older section is legitimate.
    const oldest = Number((headings.headings.at(-1)?.date ?? '9999-99-99').replaceAll('-', ''));
    expect(
      oldest,
      'the oldest section heading moved FORWARD, so the tail of the document was not read'
    ).toBeLessThanOrEqual(20_260_531);
    expect(
      [...headings.claimed].map((k) => typeof k),
      '`claimed` is no longer keyed by line number, which silently restores the strict re-derivation'
    ).toEqual(headings.headings.map(() => 'number'));
    expect(
      headings.unparsed,
      'a line that reads as a section heading but does not parse as one is fenced by no verdict here'
    ).toEqual([]);
  });

  it('carries each dated section heading once', () => {
    expect(
      headings.repeated,
      'A rebase resolved "keep both" on a SECTION HEADING, so one day\'s entries are split across two places a ' +
        'reader has to find. Merge the sections and delete the second heading. A split that is DELIBERATE is fine ' +
        'and needs no exemption -- distinguish it in the heading text the way "(2026-07-02, second batch)" does, ' +
        'which this verdict accepts because it keys the whole text rather than the date.'
    ).toEqual([]);
  });

  it('keeps the section dates non-rising', () => {
    expect(
      headings.rising,
      'The changelog is newest-first, so a date that RISES going down the file means a section landed at the ' +
        'wrong anchor -- on the live instance this fenced, the other half of a duplicated 2026-08-25 heading sat ' +
        'below a 2026-08-24 section. MOVE the misplaced entries under the section that already carries their ' +
        'date; do not re-date them, and do not reorder a section to make the dates fit.'
    ).toEqual([]);
  });

  it('probes its own heading verdicts against fixed corpora', () => {
    const actual = HEADING_PROBES.map((p) => {
      const f = analyzeHeadings(p.lines);
      return {
        name: p.name,
        headings: f.headings.length,
        unparsed: f.unparsed.length,
        repeated: f.repeated.length,
        rising: f.rising.length,
      };
    });
    expect(
      actual,
      'A heading verdict stopped agreeing with a fixed corpus whose answer is known. An ACCEPT case that now ' +
        'fires means an arm stopped accepting something the changelog is allowed to do; a REFUSE case that went ' +
        'quiet means the arm it names has degraded. Each case records the degradation it kills in its `kills` ' +
        'field -- documentation, not an assertion, so read it against what the case actually exercises. ' +
        'NEVER resolve a failure here by editing a case\'s `expect`: that is the one edit that greens a red ' +
        'probe while removing the only thing watching the arm. Fix the analyzer, or delete the case and say why.'
    ).toEqual(HEADING_PROBES.map((p) => ({ name: p.name, ...p.expect })));
    // These two catch an emptied or one-sided corpus and sit at the current split; update them
    // when adding or removing a case.
    const refusing = HEADING_PROBES.filter((p) => p.expect.unparsed + p.expect.repeated + p.expect.rising > 0);
    expect(refusing.length).toBeGreaterThanOrEqual(10);
    expect(HEADING_PROBES.length - refusing.length).toBeGreaterThanOrEqual(4);
  });
});
