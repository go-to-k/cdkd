/**
 * `docs/changelog-cdkd.md` is built from `changelog.d/` and stays gitignored: committing it brings
 * back per-lane merge conflicts.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const FRAGMENT_DIR = 'changelog.d';
export const ENTRIES_DIR = 'entries';
export const HEADER_FILE = '_header.md';
export const ARCHIVE_FILE = '_archive.md';

/**
 * Month and day are range-bounded: an impossible date such as 2026-99-99 would sort first and head
 * the document.
 */
export const ENTRY_NAME =
  /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))-(\d+)-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;

export function headingFor(date: string): string {
  return `**Recently Implemented** (${date}):`;
}

export const HEADING = /^\*\*Recently Implemented\*\* \((\d{4}-\d{2}-\d{2})[^)]*\):$/;

export const LOOSE_HEADING = /^(?:[>#*+-]\s*)*\*\*recently implemented\*\*/;

export interface Entry {
  readonly file: string;
  readonly date: string;
  readonly issue: number;
  readonly text: string;
}

export function readEntries(root: string): Entry[] {
  const dir = join(root, FRAGMENT_DIR, ENTRIES_DIR);
  const names = readdirSync(dir).filter((n) => n !== '.gitkeep');

  const bad = names.filter((n) => !ENTRY_NAME.test(n));
  if (bad.length > 0) {
    throw new Error(
      `changelog fragment names must be <YYYY-MM-DD>-<issue>-<slug>.md -- date, issue and slug TOGETHER are ` +
        `what keep two lanes from choosing one path, and the date is where the section heading comes from. ` +
        `Offending: ${bad.join(', ')}`
    );
  }

  return names.map((file) => {
    const m = ENTRY_NAME.exec(file)!;
    const text = readFileSync(join(dir, file), 'utf-8').replace(/\s+$/, '');
    if (!text.startsWith('- ')) {
      throw new Error(`${file}: a fragment is ONE entry and must start with "- " at column 0`);
    }
    // LOOSE_HEADING on purpose: an indented, quoted or bulleted heading is still one the author
    // meant to write.
    if (text.split('\n').some((l) => LOOSE_HEADING.test(l.trimStart().toLowerCase()))) {
      throw new Error(
        `${file}: a fragment must NOT carry a dated heading -- the assembler emits one per date, which is ` +
          `what stops two lanes writing the same heading (issue go-to-k/cdkd#1837)`
      );
    }
    if (text.split('\n').filter((l) => l.startsWith('- ')).length !== 1) {
      throw new Error(`${file}: a fragment is ONE entry -- split a second column-0 bullet into its own file`);
    }
    return { file, date: m[1]!, issue: Number(m[2]), text };
  });
}

/** The filename tiebreak makes the order total: two entries can share both date and issue. */
export function byNewest(a: Entry, b: Entry): number {
  return b.date.localeCompare(a.date) || b.issue - a.issue || a.file.localeCompare(b.file);
}

/**
 * The heading is kept verbatim: variants such as `(2026-07-02, second batch):` cannot be
 * regenerated.
 */
interface Section {
  readonly date: string;
  readonly heading: string;
  readonly body: string[];
}

function splitSections(lines: readonly string[]): { preamble: string[]; sections: Section[] } {
  const first = lines.findIndex((l) => HEADING.test(l));
  if (first === -1) throw new Error(`${ARCHIVE_FILE}: no dated heading found`);
  const preamble = lines.slice(0, first);
  const sections: Section[] = [];
  for (const line of lines.slice(first)) {
    const m = HEADING.exec(line);
    if (m) sections.push({ date: m[1]!, heading: line, body: [] });
    else sections[sections.length - 1]!.body.push(line);
  }
  return { preamble, sections };
}

export function assembleChangelog(root: string): string {
  const header = readFileSync(join(root, FRAGMENT_DIR, HEADER_FILE), 'utf-8').replace(/\s+$/, '');
  const archive = readFileSync(join(root, FRAGMENT_DIR, ARCHIVE_FILE), 'utf-8').replace(/\s+$/, '');
  const entries = [...readEntries(root)].sort(byNewest);

  const { preamble, sections } = splitSections(archive.split('\n'));

  const groups = new Map<string, Entry[]>();
  for (const e of entries) groups.set(e.date, [...(groups.get(e.date) ?? []), e]);

  const merged: Section[] = sections.map((s) => {
    const es = groups.get(s.date);
    if (!es) return s;
    groups.delete(s.date);
    return { ...s, body: [...es.map((e) => e.text), ...s.body] };
  });

  for (const [date, es] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const fresh: Section = { date, heading: headingFor(date), body: es.map((e) => e.text) };
    const at = merged.findIndex((s) => s.date < date);
    if (at === -1) merged.push(fresh);
    else merged.splice(at, 0, fresh);
  }

  // A heading needs a blank line before it or CommonMark absorbs it into the previous block;
  // insert one without re-trimming archive text.
  const out: string[] = [...preamble];
  for (const s of merged) {
    if (out.length > 0 && out[out.length - 1]!.trim() !== '') out.push('');
    out.push(s.heading, ...s.body);
  }

  return [header, '', out.join('\n').replace(/^\n+/, ''), ''].join('\n');
}

export const OUTPUT_PATH = join('docs', 'changelog-cdkd.md');

function main(): void {
  const root = join(import.meta.dirname, '..');
  writeFileSync(join(root, OUTPUT_PATH), assembleChangelog(root));
  process.stdout.write(`assembled ${OUTPUT_PATH}\n`);
}

if (process.argv[1] && import.meta.filename === process.argv[1]) main();
