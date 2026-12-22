/**
 * The CLI reads CDKD_STATE_BUCKET, not the harness's STATE_BUCKET, so `state destroy` needs
 * --state-bucket.
 */

const PROSE_COMMANDS = /^(?:echo|printf|grep|egrep|fgrep|cat|sed|awk|jq|comm|read)\b/;

const CDKD_CLI = /^(?:node\s+)?["']?\$\{(?:LOCAL_DIST|CLI|CDKD)(?::-[^}]*)?\}["']?\s+/;

export interface StateDestroyInvocation {
  command: string;
  passesStateBucket: boolean;
  shape: 'plain' | 'guarded' | 'env-prefixed';
}

function joinContinuations(script: string): string {
  return script.replace(/\\\n\s*/g, ' ');
}

/**
 * `<<<` is not a heredoc (both lookarounds needed). Input must be comment-stripped, or `<<EOF` in
 * prose matches.
 */
function stripHeredocs(script: string): string {
  const out: string[] = [];
  const lines = script.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    out.push(lines[i]!);
    const m = lines[i]!.match(/(?<!<)<<-?(?!<)\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
    if (!m) continue;
    const endRe = new RegExp(`^\\s*${m[1]!}\\s*$`);
    i += 1;
    while (i < lines.length && !endRe.test(lines[i]!)) i += 1;
    if (i < lines.length) out.push(lines[i]!);
  }
  return out.join('\n');
}

/**
 * Order matters: strip comments before joining, since bash does not continue a comment across a
 * trailing `\`.
 */
function normalizeScript(script: string): string {
  const commentStripped = script.split('\n').map(stripComment).join('\n');
  return joinContinuations(stripHeredocs(commentStripped));
}

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '\\' && inDouble) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1]!)) return line.slice(0, i);
    }
  }
  return line;
}

function commandSegments(line: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '\\' && inDouble) {
      current += ch + (line[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble && ch === '$' && line[i + 1] === '(') {
      segments.push(current);
      current = '';
      i += 1;
      continue;
    }
    if (!inSingle && !inDouble && /[;&|()`]/.test(ch)) {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

function stripToCommandWord(segment: string): { command: string; shape: StateDestroyInvocation['shape'] } {
  let s = segment;
  let shape: StateDestroyInvocation['shape'] = 'plain';
  let prev;
  do {
    prev = s;
    s = s.replace(/^\{\s+/, '');
    const guard = s.replace(/^(?:!|if|then|else|elif|do|while|until|time)\s+/, '');
    if (guard !== s) {
      shape = 'guarded';
      s = guard;
    }
    s = s.replace(/^timeout\s+(?:-\S+\s+)*\d+\S*\s+/, '');
    const env = s
      .replace(/^env\s+(?:-[iu]\s+[A-Za-z_][A-Za-z0-9_]*\s+|-[iu]\s+)+/, '')
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '');
    if (env !== s) {
      shape = 'env-prefixed';
      s = env;
    }
  } while (s !== prev);
  return { command: s, shape };
}

export function collectStateDestroyInvocations(script: string): StateDestroyScan {
  const found: StateDestroyInvocation[] = [];
  const unrecognized: string[] = [];

  for (const line of normalizeScript(script).split('\n')) {
    if (!line.includes('state destroy')) continue;

    for (const segment of commandSegments(line)) {
      if (!segment.includes('state destroy')) continue;
      const { command, shape } = stripToCommandWord(segment);
      if (PROSE_COMMANDS.test(command)) continue;
      const isSubcommand = /^\S+\s+(?:\S+\s+)?state\s+destroy\b/.test(command);
      if (!CDKD_CLI.test(command) || !isSubcommand) {
        if (isSubcommand || /(?:^|\s)state\s+destroy\b/.test(command)) {
          unrecognized.push(command);
        }
        continue;
      }
      found.push({
        command,
        passesStateBucket: /(?:^|\s)--state-bucket(?:=|\s)/.test(command),
        shape,
      });
    }
  }

  return { invocations: found, unrecognized };
}

export interface StateDestroyScan {
  invocations: StateDestroyInvocation[];
  /** Non-empty means CDKD_CLI needs a new binary spelling, not that the fixture is exempt. */
  unrecognized: string[];
}

export interface FixtureVerdict extends StateDestroyScan {
  offenders: StateDestroyInvocation[];
}

export function checkFixture(script: string): FixtureVerdict {
  const scan = collectStateDestroyInvocations(script);
  return { ...scan, offenders: scan.invocations.filter((i) => !i.passesStateBucket) };
}
