/** S3 head errors read `(404)`; the paren stops a bare 404 in an ARN or request id from matching. */
export const CANONICAL_NOT_FOUND_REGEX =
  "'not ?found|no ?such|does ?not ?exist|non ?existent|\\(404'";

/** Must stay byte-identical to the block in every verify.sh; edit them together. */
export const CANONICAL_HELPER_BLOCK = `# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind \`if aws ...; then\` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# \`assert_gone aws ...\` would exec \`lambda get-function ...\` and the shell's
# "command not found" error would match the signature -- a silent pass.
gone_probe() { # usage: gone_probe aws <service> <read-verb> [args...]
  [ "\${1:-}" = "aws" ] || { echo "FAIL: gone_probe: probe must start with aws (got: \${1:-<empty>})" >&2; exit 1; }
  local out
  if out="$("$@" 2>&1)"; then
    return 1
  fi
  if ! grep -qiE ${CANONICAL_NOT_FOUND_REGEX} <<<"\${out}"; then
    echo "FAIL: gone-probe undetermined ($*): \${out}" >&2
    exit 1
  fi
  return 0
}
assert_gone() { # usage: assert_gone "<leak description>" aws <service> <read-verb> [args...]
  local desc="\$1"
  shift
  if ! gone_probe "$@"; then
    echo "FAIL: \${desc}" >&2
    exit 1
  fi
}
# ---------------------------------------------------------------------------`;

export interface FlaggedProbe {
  line: number;
  text: string;
}

export interface ProbeClassification {
  blindLeakAsserts: FlaggedProbe[];
  blindGoneConcludes: FlaggedProbe[];
  blindProbeLoops: FlaggedProbe[];
  variableVerbProbes: FlaggedProbe[];
  blindCaptureProbes: FlaggedProbe[];
  silencedFunctionProbes: FlaggedProbe[];
  /**
   * Errexit is cleared inside `$( )`, so non-final captures need `|| return`; `local V=$(...)`
   * masks status anyway.
   */
  unpropagatedWrapperCaptures: FlaggedProbe[];
  usesHelpers: boolean;
  hasCanonicalHelperBlock: boolean;
  nonCanonicalNotFoundGreps: FlaggedProbe[];
}

export function joinContinuationLines(content: string): Array<{ line: number; text: string }> {
  const lines = content.split('\n');
  const joined: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let text = lines[i]!;
    while (/\\$/.test(text) && i + 1 < lines.length) {
      i++;
      text = text.replace(/\\$/, ' ') + lines[i]!.trim();
    }
    joined.push({ line: start + 1, text });
  }
  return joined;
}

const READ_VERB = /^(describe|get|head|list|batch-get)/;

function isSilenced(cmd: string): boolean {
  return /(>\s*\/dev\/null\s+2>&1|2>\s*\/dev\/null|&>\s*\/dev\/null|2>&1\s*>\s*\/dev\/null)/.test(
    cmd,
  );
}

function isSilencedReadProbe(cmd: string): boolean {
  const m = /^aws\s+([a-z0-9-]+)\s+([a-z0-9-]+)\b/.exec(cmd);
  if (!m) return false;
  const isRead = m[1] === 's3' ? m[2] === 'ls' : READ_VERB.test(m[2]!);
  if (!isRead) return false;
  return isSilenced(cmd);
}

function isSilencedVariableVerbProbe(cmd: string): boolean {
  if (!/^aws\s/.test(cmd)) return false;
  if (!isSilenced(cmd)) return false;
  return /^aws\s+(?:"?\$|[a-z0-9-]+\s+"?\$)/.test(cmd);
}

function isReadVerbAwsCommand(cmd: string): boolean {
  const m = /^aws\s+([a-z0-9-]+)\s+([a-z0-9-]+)\b/.exec(cmd);
  if (!m) return false;
  return m[1] === 's3' ? m[2] === 'ls' : READ_VERB.test(m[2]!);
}

const SWALLOW_CMD = /(echo\b|true\b|printf\b|:|[A-Za-z_][A-Za-z0-9_]*=)/;

function hasSwallowFallback(cmd: string): boolean {
  return new RegExp(`\\|\\|\\s*${SWALLOW_CMD.source}`).test(cmd);
}

function capturesStderr(cmd: string): boolean {
  return /2>&1/.test(cmd) && !/>\s*\/dev\/null\s+2>&1/.test(cmd);
}

export function extractCommandSubstitutions(
  text: string,
): Array<{ body: string; end: number }> {
  const bodies: Array<{ body: string; end: number }> = [];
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
    bodies.push({ body: masked, end: j });
  }
  return bodies;
}


export function findFunctionRanges(
  joined: Array<{ line: number; text: string }>,
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < joined.length; i++) {
    const m = /^(\s*)(?:function\s+)?[A-Za-z_][A-Za-z0-9_-]*\s*\(\)\s*\{/.exec(joined[i]!.text);
    if (!m) continue;
    if (/\}\s*(#.*)?$/.test(joined[i]!.text.slice(m[0].length))) {
      ranges.push({ start: i, end: i });
      continue;
    }
    const indent = m[1]!;
    for (let j = i + 1; j < joined.length; j++) {
      if (new RegExp(`^${indent}\\}\\s*(#.*)?$`).test(joined[j]!.text)) {
        ranges.push({ start: i, end: j });
        break;
      }
    }
  }
  return ranges;
}

export function computeExemptLines(
  content: string,
  joined: Array<{ line: number; text: string }>,
  functionRanges: Array<{ start: number; end: number }>,
): boolean[] {
  const exempt = new Array<boolean>(joined.length).fill(false);

  const enclosingEnd = (idx: number): number => {
    let best = joined.length - 1;
    for (const { start, end } of functionRanges) {
      if (idx > start && idx < end && end < best) best = end;
    }
    return best;
  };
  for (let i = 0; i < joined.length; i++) {
    if (!/^\s*set\s+\+[a-zA-Z]*e/.test(joined[i]!.text)) continue;
    const bound = enclosingEnd(i);
    for (let j = i; j <= bound; j++) {
      exempt[j] = true;
      if (j > i && /^\s*set\s+-[a-zA-Z]*e/.test(joined[j]!.text)) break;
    }
  }

  const blockStart = content.indexOf(CANONICAL_HELPER_BLOCK);
  if (blockStart !== -1) {
    const firstLine = content.slice(0, blockStart).split('\n').length;
    const blockLines = CANONICAL_HELPER_BLOCK.split('\n').length;
    for (let i = 0; i < joined.length; i++) {
      const n = joined[i]!.line;
      if (n >= firstLine && n < firstLine + blockLines) exempt[i] = true;
    }
  }
  return exempt;
}

const LEAK_WORDING =
  /still (exists|present|remains|reachable|alive)|\bremains\b|orphan|leak(ed|s)?\b|appeared|survived|was created|should not (exist|happen)/i;

const FAILS_LOUDLY = /\bexit 1\b|\bfail\b|\bFAIL\b|\breturn 1\b/;

export function classifyVerifyScript(content: string): ProbeClassification {
  const joined = joinContinuationLines(content);
  const blindLeakAsserts: FlaggedProbe[] = [];
  const blindGoneConcludes: FlaggedProbe[] = [];
  const blindProbeLoops: FlaggedProbe[] = [];
  const variableVerbProbes: FlaggedProbe[] = [];

  for (let i = 0; i < joined.length; i++) {
    const { line, text } = joined[i]!;

    const sm =
      /^\s*(aws\s.*?(?:>\s*\/dev\/null\s+2>&1|2>\s*\/dev\/null|&>\s*\/dev\/null|2>&1\s*>\s*\/dev\/null))\s*(&&|\|\|)\s*(.*)$/.exec(
        text,
      );
    if (sm && isSilencedVariableVerbProbe(sm[1]!.trim())) {
      variableVerbProbes.push({ line, text: text.trim() });
      continue;
    }
    if (sm && isSilencedReadProbe(sm[1]!.trim())) {
      let branch = sm[3]!;
      if (/\{\s*$/.test(branch)) {
        for (let j = i + 1; j < joined.length; j++) {
          branch += '\n' + joined[j]!.text;
          if (/^\s*\}/.test(joined[j]!.text)) break;
        }
      }
      if (sm[2] === '&&') {
        if (LEAK_WORDING.test(branch)) blindLeakAsserts.push({ line, text: text.trim() });
      } else {
        const concludesGone = /\b[A-Za-z_]+=1\b|\bbreak\b|\bcontinue\b/.test(branch) || LEAK_WORDING.test(branch);
        if (concludesGone && !FAILS_LOUDLY.test(branch)) {
          blindGoneConcludes.push({ line, text: text.trim() });
        }
      }
      continue;
    }

    const m = /^\s*(if|elif|while|until)\s+(!\s+)?(aws\s.*?);?\s*(then|do)\s*$/.exec(text);
    if (!m) continue;
    const [, kw, neg, cmd] = m;
    if (!isSilencedReadProbe(cmd!.trim())) {
      if (isSilencedVariableVerbProbe(cmd!.trim())) {
        variableVerbProbes.push({ line, text: text.trim() });
      }
      continue;
    }

    if (kw === 'while' || kw === 'until') {
      blindProbeLoops.push({ line, text: text.trim() });
      continue;
    }

    const body: string[] = [];
    let depth = 0;
    for (let j = i + 1; j < joined.length; j++) {
      const t = joined[j]!.text;
      if (/^\s*if\b/.test(t)) depth++;
      if (/^\s*fi\b/.test(t)) {
        if (depth === 0) break;
        depth--;
      }
      if (depth === 0 && /^\s*(else|elif)\b/.test(t)) break;
      body.push(t);
      if (body.length > 30) break;
    }
    const bodyStr = body.join('\n');

    if (!neg) {
      if (LEAK_WORDING.test(bodyStr)) blindLeakAsserts.push({ line, text: text.trim() });
    } else {
      if (!FAILS_LOUDLY.test(bodyStr)) blindGoneConcludes.push({ line, text: text.trim() });
    }
  }

  const functionRanges = findFunctionRanges(joined);
  const exempt = computeExemptLines(content, joined, functionRanges);

  const blindCaptureProbes: FlaggedProbe[] = [];
  for (let i = 0; i < joined.length; i++) {
    if (exempt[i]) continue;
    const { line, text } = joined[i]!;
    for (const { body, end } of extractCommandSubstitutions(text)) {
      const cmd = body.trim();
      if (!isReadVerbAwsCommand(cmd)) continue;
      const tailAfter = new RegExp(`^\\s*\\|\\|\\s*${SWALLOW_CMD.source}`).test(text.slice(end));
      const swallowed = (hasSwallowFallback(cmd) || tailAfter) && !capturesStderr(cmd);
      if (swallowed) {
        blindCaptureProbes.push({ line, text: text.trim() });
        break;
      }
    }
  }

  const isSilencedWrapperStatement = (raw: string): boolean => {
    const m = /^\s*(aws\s.*)$/.exec(raw);
    if (!m) return false;
    let cmd = m[1]!.trim();
    let hasSwallowTail = false;
    const tail = /^(.*?)(\|\||&&)(.*)$/.exec(cmd);
    if (tail) {
      if (tail[2] === '&&' || !new RegExp(`^\\s*${SWALLOW_CMD.source}`).test(tail[3]!)) {
        return false;
      }
      hasSwallowTail = true;
      cmd = tail[1]!.trim();
    }
    if (!isReadVerbAwsCommand(cmd)) return false;
    const statusWrapper =
      /(>\s*\/dev\/null\s+2>&1|&>\s*\/dev\/null|2>&1\s*>\s*\/dev\/null)/.test(cmd) ||
      (/2>\s*\/dev\/null/.test(cmd) && /(?<![2&])>\s*\/dev\/null/.test(cmd));
    // A tail-less value wrapper is not flagged: as the last statement, its failure still trips
    // `set -e`.
    const swallowedValueWrapper = /2>\s*\/dev\/null/.test(cmd) && hasSwallowTail;
    return statusWrapper || swallowedValueWrapper;
  };

  const silencedFunctionProbes: FlaggedProbe[] = [];
  for (const { start, end } of functionRanges) {
    if (start === end) {
      if (exempt[start]) continue;
      const { line, text } = joined[start]!;
      const body = text.slice(text.indexOf('{') + 1, text.lastIndexOf('}'));
      if (body.split(';').some((seg) => isSilencedWrapperStatement(seg))) {
        silencedFunctionProbes.push({ line, text: text.trim() });
      }
      continue;
    }
    for (let i = start + 1; i < end; i++) {
      if (exempt[i]) continue;
      const { line, text } = joined[i]!;
      if (isSilencedWrapperStatement(text)) {
        silencedFunctionProbes.push({ line, text: text.trim() });
      }
    }
  }

  const unpropagatedWrapperCaptures: FlaggedProbe[] = [];
  for (const { start, end } of functionRanges) {
    if (start === end) continue;
    for (let i = start + 1; i < end; i++) {
      if (exempt[i]) continue;
      const { line, text } = joined[i]!;
      const am = /^\s*(local\s+)?[A-Za-z_][A-Za-z0-9_]*=["']?\$\(/.exec(text);
      if (!am) continue;
      const subs = extractCommandSubstitutions(text);
      if (subs.length === 0 || !isReadVerbAwsCommand(subs[0]!.body.trim())) continue;
      let followed = false;
      for (let j = i + 1; j < end; j++) {
        const t = joined[j]!.text.trim();
        if (t !== '' && !t.startsWith('#')) {
          followed = true;
          break;
        }
      }
      if (!followed) continue;
      if (!am[1] && (/\|\|\s*return\b/.test(text) || /\$\?/.test(text))) continue;
      unpropagatedWrapperCaptures.push({ line, text: text.trim() });
    }
  }

  const nonCanonicalNotFoundGreps: FlaggedProbe[] = [];
  for (const { line, text } of joined) {
    if (/not \?found/.test(text) && !text.includes(CANONICAL_NOT_FOUND_REGEX)) {
      nonCanonicalNotFoundGreps.push({ line, text: text.trim() });
    }
  }

  const usesHelpers = /\b(assert_gone|gone_probe)\s/.test(content);
  return {
    blindLeakAsserts,
    blindGoneConcludes,
    blindProbeLoops,
    variableVerbProbes,
    blindCaptureProbes,
    silencedFunctionProbes,
    unpropagatedWrapperCaptures,
    usesHelpers,
    hasCanonicalHelperBlock: content.includes(CANONICAL_HELPER_BLOCK),
    nonCanonicalNotFoundGreps,
  };
}
