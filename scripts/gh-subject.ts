/**
 * Issue/PR text is untrusted: the workflow passes it in a JSON file, never interpolated into a
 * shell command.
 */

export type SubjectKind = 'issue' | 'issue_comment' | 'pull_request';

export interface Subject {
  kind: SubjectKind;
  number: number;
  title?: string;
  body: string;
  labels: string[];
  url?: string;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : '';
}

/**
 * Missing fields get a fallback so they cannot crash a check, but an unparseable or non-object
 * document, or a missing or unknown `kind`, throws.
 */
export function parseSubject(json: string): Subject {
  const raw: unknown = JSON.parse(json);
  if (raw === null || typeof raw !== 'object') {
    throw new Error('subject document is not a JSON object');
  }
  const o = raw as Record<string, unknown>;
  const kind = o.kind;
  if (kind !== 'issue' && kind !== 'issue_comment' && kind !== 'pull_request') {
    throw new Error(`subject.kind must be issue | issue_comment | pull_request, got ${String(kind)}`);
  }
  const labels = Array.isArray(o.labels)
    ? o.labels.filter((l): l is string => typeof l === 'string')
    : [];
  const subject: Subject = {
    kind,
    number: typeof o.number === 'number' ? o.number : 0,
    body: text(o.body),
    labels,
  };
  // A comment has no title; do not invent one, as the classification check reads the body only.
  if (kind !== 'issue_comment' && typeof o.title === 'string') {
    subject.title = text(o.title);
  }
  if (typeof o.url === 'string') subject.url = o.url;
  return subject;
}
