/** The workflow must not trigger on `unlabeled`, or it would re-add labels a human just removed. */

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseSubject, type Subject } from './gh-subject.ts';

export type ClassificationField = 'severity' | 'effort';

export const TOKENS: Record<ClassificationField, readonly string[]> = {
  severity: ['high', 'medium', 'low'],
  effort: ['small', 'medium', 'large'],
};

export const FIELDS: readonly ClassificationField[] = ['severity', 'effort'];

/**
 * Require a space after the colon (mentioned `severity:high` labels are not statements); key and
 * value share a line.
 */
export function classificationValue(text: string, field: ClassificationField): string | null {
  const allowed = TOKENS[field].join('|');
  const re = new RegExp(`${field}:[^\\S\\n]+(${allowed})(?![A-Za-z0-9])`, 'i');
  const m = re.exec(text);
  return m ? m[1]!.toLowerCase() : null;
}

export function labelFor(field: ClassificationField, value: string): string {
  return `${field}:${value}`;
}

export type Action =
  | 'satisfied'
  | 'apply'
  | 'conflict';

export interface Decision {
  field: ClassificationField;
  stated: string;
  label: string;
  action: Action;
  existing: string[];
}

/**
 * Case-insensitive on purpose (satisfaction is exact): `Severity:High` must conflict, not get a
 * near-duplicate label.
 */
function familyMembers(labels: string[], field: ClassificationField): string[] {
  const prefix = `${field}:`;
  return labels.filter((l) => l.toLowerCase().startsWith(prefix));
}

export function decide(body: string, labels: string[]): Decision[] {
  const out: Decision[] = [];
  for (const field of FIELDS) {
    const stated = classificationValue(body, field);
    if (!stated) continue;
    const label = labelFor(field, stated);
    const existing = familyMembers(labels, field);
    let action: Action;
    if (labels.includes(label)) action = 'satisfied';
    else if (existing.length > 0) action = 'conflict';
    else action = 'apply';
    out.push({ field, stated, label, action, existing });
  }
  return out;
}

export function labelsToApply(decisions: Decision[]): string[] {
  return decisions.filter((d) => d.action === 'apply').map((d) => d.label);
}

export function conflicts(decisions: Decision[]): Decision[] {
  return decisions.filter((d) => d.action === 'conflict');
}

export function formatConflictComment(decisions: Decision[]): string {
  const bad = conflicts(decisions);
  const lines: string[] = [];
  lines.push('**Classification body and labels disagree.**');
  lines.push('');
  for (const d of bad) {
    const key = d.field === 'severity' ? 'Severity' : 'Effort';
    lines.push(
      `- body says \`${key}: ${d.stated}\` (implying \`${d.label}\`), but this issue carries ` +
        `${d.existing.map((l) => `\`${l}\``).join(', ')}`,
    );
  }
  lines.push('');
  lines.push(
    'The label was NOT changed. A label someone chose deliberately is not overwritten from the body — ' +
      'this is the one case where applying the derived label would be wrong.',
  );
  lines.push('');
  lines.push('Fix whichever is stale:');
  lines.push('');
  lines.push('- edit the body line, or');
  lines.push('- swap the label (`gh issue edit <n> --remove-label ... --add-label ...`).');
  lines.push('');
  lines.push(
    'Only `Severity` and `Effort` are mirrored: `Session-fit` is re-decided at claim time and a stale ' +
      'label would be worse than none, and `Estimate` is a free-form duration with no closed value set.',
  );
  lines.push('');
  lines.push(
    'Rule: AGENTS.md -> Reporting; field semantics in .claude/rules/session-report.md.',
  );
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
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const commentOnly = args.includes('--comment');
  const path = args.find((a) => !a.startsWith('--'));
  if (!path) {
    console.error('usage: issue-classification-labels.ts <subject.json> [--json|--comment]');
    process.exit(2);
  }
  let subject: Subject;
  try {
    subject = parseSubject(readFileSync(path, 'utf8'));
  } catch (err) {
    console.error(`issue-classification-labels: cannot read subject: ${(err as Error).message}`);
    process.exit(2);
  }
  // Scan the body only: a `Severity:` in the title is not the issue's classification.
  const decisions = decide(subject.body, subject.labels);
  if (commentOnly) {
    // Print nothing without a conflict: an empty file makes `gh api -F body=@` fail rather than
    // post an empty comment.
    if (conflicts(decisions).length > 0) console.log(formatConflictComment(decisions));
    process.exit(conflicts(decisions).length > 0 ? 1 : 0);
  }
  if (json) {
    console.log(
      JSON.stringify({
        apply: labelsToApply(decisions),
        conflicts: conflicts(decisions),
        decisions,
      }),
    );
  } else {
    for (const d of decisions) {
      console.log(`${d.field}: body says ${d.stated} -> ${d.label} [${d.action}]`);
    }
    if (decisions.length === 0) console.log('No Severity / Effort line in the body — nothing to do.');
  }
  process.exit(conflicts(decisions).length > 0 ? 1 : 0);
}
