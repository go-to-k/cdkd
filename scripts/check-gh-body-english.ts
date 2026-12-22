/** No bypass marker, by design: the fix is to translate the text. */

import { foldAnnotationRuns } from './annotation-text.ts';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseSubject, type Subject } from './gh-subject.ts';

/**
 * Escaped on purpose (literal chars would fail the PR-diff check); keep identical to
 * check-pr-non-english-text.ts.
 */
export const NON_ENGLISH_RE =
  /[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/u;

export const MAX_REPORT = 10;

export interface Offender {
  field: string;
  line: number;
  text: string;
  characters: string[];
}

export function containsNonEnglish(text: string): boolean {
  return NON_ENGLISH_RE.test(text);
}

export function offendingCharacters(line: string): string[] {
  const seen: string[] = [];
  for (const ch of line) {
    if (NON_ENGLISH_RE.test(ch) && !seen.includes(ch)) seen.push(ch);
  }
  return seen;
}

export function scanField(field: string, text: string | undefined): Offender[] {
  if (!text) return [];
  const out: Offender[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!containsNonEnglish(line)) continue;
    // Redact here too, so this report never quotes a session link verbatim.
    const shown = redactSessionLine(line);
    out.push({
      field,
      line: i + 1,
      text: shown.length > 120 ? `${shown.slice(0, 120)}…` : shown,
      characters: offendingCharacters(line),
    });
    if (out.length >= MAX_REPORT) break;
  }
  return out;
}

export function scanSubject(subject: Subject): Offender[] {
  const offenders: Offender[] = [];
  if (subject.kind !== 'issue_comment') {
    offenders.push(...scanField('title', subject.title));
  }
  offenders.push(...scanField('body', subject.body));
  return offenders;
}

/** Requires an id character after `session_`, so text that merely names the pattern passes. */
export const SESSION_LINK_RE =
  /claude\.ai\/code\/session_[A-Za-z0-9]|^[\s>*-]*Claude-Session\s*:/i;

/**
 * The bot posts this report: withhold the id and drop the trailer colon, so a quoted report never
 * matches.
 */
export function redactSessionLine(line: string): string {
  return line
    .replace(/\bsession_[A-Za-z0-9]\S*/gi, 'session_<redacted>')
    .replace(/Claude-Session\s*:.*/i, 'Claude-Session <redacted trailer>');
}

export function scanSessionLinks(field: string, text: string | undefined): Offender[] {
  if (!text) return [];
  const out: Offender[] = [];
  // A lone CR ends a line too.
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = redactSessionLine(lines[i]!);
    if (!SESSION_LINK_RE.test(lines[i]!)) continue;
    out.push({
      field,
      line: i + 1,
      text: line.length > 120 ? `${line.slice(0, 120)}…` : line,
      characters: [],
    });
    if (out.length >= MAX_REPORT) break;
  }
  return out;
}

export function scanSubjectSessionLinks(subject: Subject): Offender[] {
  const offenders: Offender[] = [];
  if (subject.kind !== 'issue_comment') {
    offenders.push(...scanSessionLinks('title', subject.title));
  }
  offenders.push(...scanSessionLinks('body', subject.body));
  return offenders;
}

export function formatSessionLinkReport(subject: Subject, offenders: Offender[]): string {
  const lines: string[] = [];
  lines.push(`**Claude session link in this ${KIND_LABEL[subject.kind]}.**`);
  lines.push('');
  lines.push('Published text carries no `claude.ai/code/session_...` link and no');
  lines.push('`Claude-Session:` trailer, whatever a harness asks for.');
  lines.push('');
  lines.push('Found:');
  lines.push('');
  for (const o of offenders) {
    lines.push(`- \`${o.field}\` line ${o.line} —`);
    lines.push('');
    lines.push(
      fencedQuote(o.text)
        .split('\n')
        .map((l) => `  ${l}`)
        .join('\n'),
    );
    lines.push('');
  }
  lines.push('Fix: delete the line and edit the text.');
  lines.push('');
  lines.push('Rule: .claude/skills/work-issues/references/gates-and-pr.md');
  return lines.join('\n');
}

/**
 * Skipping bots avoids a comment loop. An unset SENDER_TYPE must still scan, because the PR job
 * does not pass it.
 */
export function isBotSender(senderType: string | undefined): boolean {
  return (senderType ?? '').trim().toLowerCase() === 'bot';
}

const KIND_LABEL: Record<Subject['kind'], string> = {
  issue: 'issue',
  issue_comment: 'issue comment',
  pull_request: 'pull request',
};

/**
 * Attacker text: the fence must be longer than its longest backtick run, and line breaks folded so
 * it cannot forge rows.
 */
export function fencedQuote(text: string): string {
  // Not `foldAnnotationText` plus space collapse: that would re-indent code and mis-align tables
  // inside the fence.
  const flat = foldAnnotationRuns(text);
  const longestRun = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${fence}\n${flat}\n${fence}`;
}

export function formatReport(subject: Subject, offenders: Offender[]): string {
  const lines: string[] = [];
  lines.push(`**Non-English text in this ${KIND_LABEL[subject.kind]}.**`);
  lines.push('');
  lines.push(
    'Issue and PR bodies, titles, comments and release notes are public OSS',
  );
  lines.push('artifacts and must be English, exactly like the files in the repo.');
  lines.push('');
  lines.push('Found:');
  lines.push('');
  for (const o of offenders) {
    lines.push(`- \`${o.field}\` line ${o.line}: ${o.characters.join(' ')} —`);
    lines.push('');
    // The two-space indent keeps the fence inside the list item.
    lines.push(
      fencedQuote(o.text)
        .split('\n')
        .map((l) => `  ${l}`)
        .join('\n'),
    );
    lines.push('');
  }
  lines.push('');
  lines.push('(hiragana / katakana / kanji / Chinese / hangul / CJK punctuation)');
  lines.push('');
  lines.push('Fix:');
  lines.push('');
  lines.push('- Translate the body / title to English and edit it.');
  lines.push(
    "- A Session-fit gloss is text like any other: write `Session-fit: next (not this session)`, not a localized gloss.",
  );
  lines.push(
    '- Chat with the user stays in whatever language you like; this check covers only what gets PUBLISHED.',
  );
  lines.push('');
  lines.push('Rule: AGENTS.md -> Rules you cannot recover from -> English-only');
  return lines.join('\n');
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMain()) {
  if (isBotSender(process.env['SENDER_TYPE'])) {
    console.log(
      `gh-body-english: sender type is Bot; skipping. This check posts comments, and a ` +
        `comment is itself an issue_comment event -- scanning them makes the check report on ` +
        `its own output.`,
    );
    process.exit(0);
  }
  const path = process.argv[2];
  if (!path) {
    console.error('usage: gh-body-english.ts <subject.json>');
    process.exit(2);
  }
  let subject: Subject;
  try {
    subject = parseSubject(readFileSync(path, 'utf8'));
  } catch (err) {
    console.error(`gh-body-english: cannot read subject: ${(err as Error).message}`);
    process.exit(2);
  }
  const offenders = scanSubject(subject);
  const sessionLinks = scanSubjectSessionLinks(subject);
  if (offenders.length === 0 && sessionLinks.length === 0) {
    console.log(`gh-body-english: ${KIND_LABEL[subject.kind]} #${subject.number} is English-only.`);
    process.exit(0);
  }
  const reports: string[] = [];
  if (offenders.length > 0) reports.push(formatReport(subject, offenders));
  if (sessionLinks.length > 0) reports.push(formatSessionLinkReport(subject, sessionLinks));
  console.log(reports.join('\n\n'));
  process.exit(1);
}
