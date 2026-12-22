import { readFileSync } from 'node:fs';

/** Every fixture carries this block byte-for-byte; edit it here and in each verify.sh together. */
export const CANONICAL_CAPTURE_BLOCK = `# --- capture ---------------------------------------------------------------
# Under \`set -euo pipefail\` the shape
#     VAR=$(\${CDKD} local invoke ... 2>/dev/null | tail -1)
# aborts the WHOLE script at the ASSIGNMENT when the CLI exits non-zero:
# pipefail fails the pipeline, the substitution fails, \`set -e\` kills the
# script BEFORE the assertion, and the CLI's stderr is already gone -- a log
# that ends at \`[2/4] Invoking ...\` with no error text (issue #3106's lane
# paid a re-run to learn a transient had hit; issue #3126 swept the shape).
# \`capture\` runs the command with its exit status captured EXPLICITLY. On a
# non-zero exit it prints the status, the last stdout line and the tail of
# the captured stderr, and emits NOTHING on stdout -- the assertion still
# runs and FAILS with its own text, and a response that happened to look
# right never passes a failed invoke (the old shape's one merit, kept). On
# success it emits the last stdout line. The stderr file is per call and
# removed here, so the EXIT trap chain carries no entry for it. Every
# fixture that uses this block carries it byte-for-byte (copy
# CANONICAL_CAPTURE_BLOCK from scripts/check-integ-capture-shape.ts); the
# fence is tests/unit/scripts/integ-verify-capture-shape.test.ts.
capture() {
  local out err rc=0
  err="$(mktemp)"
  out="$("$@" 2>"\${err}")" || rc=$?
  if [ "\${rc}" -ne 0 ]; then
    echo "[verify] command exited \${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\\n' "\${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "\${err}" >&2
    rm -f "\${err}"
    return 0
  fi
  rm -f "\${err}"
  printf '%s\\n' "\${out}" | tail -1
}
`;

export interface FlaggedCapture {
  line: number;
  body: string;
}

export interface CaptureShapeClassification {
  setsPipefail: boolean;
  abortShapedCaptures: FlaggedCapture[];
  definesCapture: boolean;
  hasCanonicalCaptureBlock: boolean;
  callsCapture: boolean;
}

function openSubstitutions(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (depth === 0) {
      if (text[i] === '$' && text[i + 1] === '(') {
        depth = 1;
        i++;
      }
      continue;
    }
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
  }
  return depth;
}

export const HEREDOC_OPENER = /(?<!<)<<-?(?!<)\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/;

/**
 * Detect heredocs per physical line before joining (even inside an open `$(`), or the skip blanks
 * real code.
 */
export function codeLines(content: string): Array<{ line: number; text: string }> {
  const raw = content.split('\n');
  const out: Array<{ line: number; text: string }> = [];
  const continues = (text: string) =>
    /(\\|\||&&)\s*$/.test(text) || openSubstitutions(text) > 0;
  const skipHeredoc = (at: number): number => {
    const here = HEREDOC_OPENER.exec(raw[at]!);
    if (!here) return at;
    const end = new RegExp(`^\\s*${here[1]}\\s*$`);
    const stop = raw.findIndex((l, k) => k > at && end.test(l));
    if (stop === -1) return at;
    for (let k = at + 1; k <= stop; k++) out.push({ line: k + 1, text: '' });
    return stop;
  };
  for (let i = 0; i < raw.length; i++) {
    const start = i;
    let text = raw[i]!;
    if (/^\s*#/.test(text)) {
      out.push({ line: start + 1, text: '' });
      continue;
    }
    i = skipHeredoc(i);
    while (continues(text) && i + 1 < raw.length) {
      i++;
      const next = raw[i]!;
      if (/^\s*#/.test(next)) {
        out.push({ line: i + 1, text: '' });
        continue;
      }
      text = /\\$/.test(text) ? text.replace(/\\$/, ' ') + next.trim() : `${text} ${next.trim()}`;
      i = skipHeredoc(i);
    }
    out.push({ line: start + 1, text });
  }
  return out.sort((x, y) => x.line - y.line);
}

export function substitutionBodies(text: string): string[] {
  const bodies: string[] = [];
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] !== '$' || text[i + 1] !== '(') continue;
    let depth = 1;
    let j = i + 2;
    for (; j < text.length && depth > 0; j++) {
      if (text[j] === '(') depth++;
      else if (text[j] === ')') depth--;
    }
    if (depth !== 0) continue;
    const body = text.slice(i + 2, j - 1);
    let masked = '';
    let d = 0;
    for (let k = 0; k < body.length; k++) {
      if (d === 0 && body[k] === '$' && body[k + 1] === '(') {
        d = 1;
        k++;
        masked += '__NESTED__';
        continue;
      }
      if (d > 0) {
        if (body[k] === '(') d++;
        else if (body[k] === ')') d--;
        continue;
      }
      masked += body[k];
    }
    bodies.push(masked);
  }
  return bodies;
}

const ABORT_SHAPE = /(?:2>\s*\/dev\/null|&>\s*\/dev\/null|2>&1\s*>\s*\/dev\/null)[\s\S]*?\|\s*(?:tail|head)\b(?![\s\S]*\|\|)/;

export function classifyCaptureShape(content: string): CaptureShapeClassification {
  const lines = codeLines(content);
  const abortShapedCaptures: FlaggedCapture[] = [];
  let callsCapture = false;
  for (const { line, text } of lines) {
    for (const body of substitutionBodies(text)) {
      if (ABORT_SHAPE.test(body)) abortShapedCaptures.push({ line, body });
    }
    if (/(?:^|\$\(|[;|&]\s*)\s*(?:[A-Z0-9_]+=\S+\s+)*capture\s+\S/.test(text)) callsCapture = true;
  }
  return {
    setsPipefail: lines.some(({ text }) => /^\s*set\s+(?:-[a-zA-Z]*o|.*\s-o)\s+pipefail\b/.test(text)),
    abortShapedCaptures,
    definesCapture: /^capture\(\)\s*\{/m.test(content),
    hasCanonicalCaptureBlock: content.includes(CANONICAL_CAPTURE_BLOCK),
    callsCapture,
  };
}

export function classifyVerifyFile(path: string): CaptureShapeClassification {
  return classifyCaptureShape(readFileSync(path, 'utf8'));
}
