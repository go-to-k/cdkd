/**
 * BSD `wc` (macOS) pads its count with spaces, so every `wc` in integ shell files must pipe
 * straight into a trimming `tr`.
 */

export type WcInputForm = 'pipe' | 'here-string' | 'redirect' | 'argument';

export type WcTrim = 'space' | 'posix-space-class' | null;

export interface WcInvocation {
  line: number;
  offset: number;
  wordEnd: number;
  stage: string;
  inputForm: WcInputForm;
  trim: WcTrim;
  quotedSubstitution: boolean;
  allowed: boolean;
}

export interface WcTrimClassification {
  invocations: WcInvocation[];
  violations: WcInvocation[];
  malformedAllowMarkers: number[];
  commentOffsets: number[];
  dataHeredocBodies: Array<[number, number]>;
}

export const ALLOW_MARKER = 'allow-untrimmed-wc';

const MAX_STAGE_CHARS = 200;

export const MIN_ALLOW_REASON_LENGTH = 10;

const ALLOW_RE = new RegExp(`^#\\s*${ALLOW_MARKER}\\s*:\\s*(.*)$`);
const ALLOW_WORD_RE = new RegExp(`(^|[^A-Za-z0-9_-])${ALLOW_MARKER}(?![A-Za-z0-9_-])`);

/** Only an unquoted reserved word is reserved: `'if' wc` runs a command named `if`. */
const RESERVED_PREFIX_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);

/** `command -v wc` / `command -V wc` only describe `wc`, so those options end command position. */
const COMMAND_RUNNERS = new Set(['command', 'exec', 'nohup', 'env', 'time']);
const RUNNER_OPTION_WITH_VALUE: Record<string, RegExp> = {
  exec: /^-[cl]*a$/,
  env: /^-[i0v]*[uCS]$/,
};

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;


const GAP = String.raw`(?:[ \t]|\\\n)+`;
const TRIM_RE = new RegExp(`^tr${GAP}-d${GAP}('[ ]'|"[ ]"|'\\[:space:\\]'|"\\[:space:\\]")`);

function trimAfter(
  src: string,
  end: number,
  terminator: string,
  inBacktick: boolean,
  heredocBodies: ReadonlyMap<number, number>,
): WcTrim {
  if (terminator !== '|') return null;
  let i = end + 1;
  if (src[i] === '&') i++;
  for (;;) {
    const bodyEnd = heredocBodies.get(i);
    if (bodyEnd !== undefined) i = bodyEnd;
    else if (src[i] === ' ' || src[i] === '\t' || src[i] === '\n') i++;
    else if (src[i] === '\\' && src[i + 1] === '\n') i += 2;
    else if (src[i] === '#') {
      const nl = src.indexOf('\n', i);
      if (nl === -1) return null;
      i = nl;
    } else break;
  }
  const m = TRIM_RE.exec(src.slice(i));
  if (!m) return null;
  i += m[0].length;
  /**
   * Bash removes backslash-newline before word splitting, so a continuation alone does not
   * separate words.
   */
  const skipBlanks = () => {
    let blank = false;
    for (;;) {
      if (src[i] === ' ' || src[i] === '\t') {
        blank = true;
        i++;
      } else if (src[i] === '\\' && src[i + 1] === '\n') i += 2;
      else return blank;
    }
  };
  let separated = skipBlanks();
  for (;;) {
    const r =
      /^(?:(\{[A-Za-z_][A-Za-z0-9_]*\})|(\d*))(?:(<<-|<<<|<<|<>|>>|>\||>|<)|(&>>|&>))(&[ \t]*(?:\d+-?|-))?/.exec(
        src.slice(i),
      );
    if (!r) break;
    const prefixed = r[1] !== undefined || r[2] !== '';
    // A descriptor with no blank after the argument joins that word: `tr -d ' '2>x` deletes " 2".
    if (!separated && prefixed) return null;
    // `&>` is an operator only at the start of a word: `2&>R` hands `tr` the argument `2`.
    if (r[4] !== undefined && prefixed) return null;
    const op = r[3] ?? r[4]!;
    const dup = r[5];
    // `{name}<&0` opens a new descriptor, but `{name}<&-` closes the one the variable holds,
    // possibly fd 0.
    const closesNamed = r[1] !== undefined && dup !== undefined && /^&[ \t]*-$/.test(dup);
    const fd = r[1] ? (closesNamed ? 0 : -1) : r[2] ? Number(r[2]) : op.startsWith('<') ? 0 : 1;
    const dupFd = dup === undefined ? null : /^&[ \t]*(\d+)(-?)$/.exec(dup);
    const fromStdin = dupFd !== null && Number(dupFd[1]) === 0;
    // A trailing `-` moves the descriptor, closing the source behind it.
    const movesStdin = fromStdin && dupFd![2] === '-' && fd !== 0;
    if ((fd === 0 && !fromStdin) || movesStdin) return null;
    i += r[0].length;
    if (!dup) {
      skipBlanks();
      // Bash splits words on space, tab and newline only; `#` opens a comment only at the start of
      // a word.
      const target =
        /^(?:'[^']*'|"(?:\\.|[^"\\])*"|\\[\s\S]|[^ \t\n;&|()<>`#'"\\])(?:'[^']*'|"(?:\\.|[^"\\])*"|\\[\s\S]|[^ \t\n;&|()<>`'"\\])*/.exec(
          src.slice(i),
        );
      if (!target) return null;
      i += target[0].length;
    }
    skipBlanks();
    separated = true;
  }
  const next = src[i];
  const endsStage =
    next === undefined ||
    /[|;)\n]/.test(next) ||
    (next === '&' && src[i + 1] !== '>') ||
    (next === '`' && inBacktick) ||
    (next === '#' && /[ \t]/.test(src[i - 1]!));
  if (!endsStage) return null;
  return m[1]!.includes('space:') ? 'posix-space-class' : 'space';
}

interface CommentInfo {
  text: string;
  fullLine: boolean;
}

interface Word {
  start: number;
  line: number;
  literal: string | null;
  quoted: boolean;
  commandPosition: boolean;
  afterPipe: boolean;
  redirectTarget: boolean;
}

interface CodeFrame {
  kind: 'code' | 'sub' | 'bt' | 'arr';
  parens: number;
  commandPosition: boolean;
  afterPipe: boolean;
  pendingRedirect: boolean;
  leadInput: 'redirect' | 'here-string' | null;
  leadStdout: boolean;
  runner: string | null;
  runnerValue: boolean;
  cond: boolean;
  functionName: boolean;
  coproc: boolean;
  open: { index: number; start: number } | null;
  word: Word | null;
}

type Frame =
  | CodeFrame
  | { kind: 'dq' }
  | { kind: 'param'; inDq: boolean }
  | { kind: 'hd'; termStart: number; bodyEnd: number };

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
  /**
   * A heredoc body starts after the next newline in the frame that wrote `<<`, not one inside a
   * nested substitution.
   */
  frame: object;
}

const isCode = (f: Frame): f is CodeFrame =>
  f.kind === 'code' || f.kind === 'sub' || f.kind === 'bt' || f.kind === 'arr';

/**
 * A dup target must end the word (`>&1file` names a file). Keep one forward pass: backtracking is
 * quadratic on continuations.
 */
function readDupTarget(src: string, from: number): { text: string; end: number } | null {
  let k = from;
  const skipContinuations = () => {
    while (src[k] === '\\' && src[k + 1] === '\n') k += 2;
  };
  while (src[k] === ' ' || src[k] === '\t' || (src[k] === '\\' && src[k + 1] === '\n')) k += src[k] === '\\' ? 2 : 1;
  let text = '';
  if (src[k] === '-') {
    text = '-';
    k++;
  } else {
    for (;;) {
      skipContinuations();
      const c = src[k];
      if (c === undefined || c < '0' || c > '9') break;
      text += c;
      k++;
    }
    if (text === '') return null;
    if (src[k] === '-') {
      text += '-';
      k++;
    }
  }
  skipContinuations();
  const c = src[k];
  const endsWord =
    c === undefined || c === ' ' || c === '\t' || c === '\n' || c === '|' || c === ';' || c === '&' || c === ')' ||
    ((c === '<' || c === '>') && src[k + 1] !== '(');
  return endsWord ? { text, end: k } : null;
}

function skipArithmetic(src: string, open: number): number {
  let depth = 0;
  for (let k = open; k < src.length; k++) {
    if (src[k] === '(') depth++;
    else if (src[k] === ')' && --depth === 0) return k + 1;
  }
  return src.length;
}

function readHeredocDelimiter(
  src: string,
  from: number,
  inBacktick: boolean,
): { delimiter: string; quoted: boolean; end: number } {
  let k = from;
  let delimiter = '';
  let quoted = false;
  // Inside backticks a backtick ends the delimiter; elsewhere it is part of it.
  while (k < src.length && !/[ \t\n;&|()<>]/.test(src[k]!) && !(inBacktick && src[k] === '`')) {
    let c = src[k]!;
    if (c === '$' && (src[k + 1] === "'" || src[k + 1] === '"')) {
      k++;
      c = src[k]!;
    }
    if (c === "'" || c === '"') {
      const close = src.indexOf(c, k + 1);
      const stop = close === -1 ? src.length : close;
      delimiter += src.slice(k + 1, stop);
      quoted = true;
      k = stop + 1;
    } else if (c === '\\') {
      delimiter += src[k + 1] ?? '';
      quoted = true;
      k += 2;
    } else {
      delimiter += c;
      k++;
    }
  }
  return { delimiter, quoted, end: k };
}

export function classifyWcTrim(content: string): WcTrimClassification {
  const src = content;
  const invocations: Array<Omit<WcInvocation, 'allowed'>> = [];
  const comments = new Map<number, CommentInfo>();
  const commentOffsets: number[] = [];
  const dataHeredocBodies: Array<[number, number]> = [];
  const heredocBodies = new Map<number, number>();
  // Record only non-empty extents, so a lookup always moves forward.
  const recordBody = (start: number, end: number) => {
    if (end > start) heredocBodies.set(start, end);
  };
  const deferredTrims: Array<{ index: number; stageEnd: number; terminator: string; inBacktick: boolean }> = [];
  const stdoutAway = new Set<number>();

  const newCode = (kind: CodeFrame['kind']): CodeFrame => ({
    kind,
    parens: 0,
    commandPosition: true,
    afterPipe: false,
    pendingRedirect: false,
    leadInput: null,
    leadStdout: false,
    runner: null,
    runnerValue: false,
    cond: false,
    functionName: false,
    coproc: false,
    open: null,
    word: null,
  });
  const stack: Frame[] = [newCode('code')];
  const codeFrames: CodeFrame[] = [stack[0] as CodeFrame];
  const pending: PendingHeredoc[] = [];
  let line = 1;
  let lineStart = 0;

  const top = () => stack[stack.length - 1]!;
  const wordOwner = (): CodeFrame | null => codeFrames[codeFrames.length - 1] ?? null;
  let dqDepth = 0;
  const dqAncestor = () => dqDepth > 0;

  const wordAt = (f: CodeFrame, i: number): Word => {
    if (!f.word) {
      f.word = {
        start: i,
        line,
        literal: '',
        quoted: false,
        commandPosition: f.pendingRedirect ? false : f.commandPosition,
        afterPipe: f.afterPipe,
        redirectTarget: f.pendingRedirect,
      };
      if (!f.pendingRedirect) f.commandPosition = false;
      f.pendingRedirect = false;
    }
    return f.word;
  };
  const appendLiteral = (f: CodeFrame, i: number, text: string) => {
    const w = wordAt(f, i);
    if (w.literal !== null) w.literal += text;
  };
  const markExpansion = (f: CodeFrame, i: number) => {
    wordAt(f, i).literal = null;
  };
  const appendQuoted = (f: CodeFrame, i: number, text: string) => {
    appendLiteral(f, i, text);
    wordAt(f, i).quoted = true;
  };

  const endWord = (f: CodeFrame, end: number) => {
    const w = f.word;
    if (!w) return;
    f.word = null;
    if (f.cond) {
      if (w.literal === ']]' && !w.quoted) f.cond = false;
      return;
    }
    if (w.redirectTarget || !w.commandPosition) return;
    if (f.functionName) {
      f.functionName = false;
      f.commandPosition = true;
      return;
    }
    if (f.coproc) {
      f.coproc = false;
      let j = end;
      while (src[j] === ' ' || src[j] === '\t') j++;
      if (src[j] === '{') {
        f.commandPosition = true;
        return;
      }
    }
    const raw = src.slice(w.start, end);
    const runner = f.runner;
    f.runner = null;
    if (f.runnerValue) {
      f.runnerValue = false;
      f.runner = runner;
      f.commandPosition = true;
      return;
    }
    if (runner !== null && w.literal !== null && w.literal.startsWith('-')) {
      if (runner === 'command' && /[vV]/.test(w.literal)) {
        f.afterPipe = false;
        f.leadInput = null;
        return;
      }
      f.runner = runner;
      f.runnerValue = RUNNER_OPTION_WITH_VALUE[runner]?.test(w.literal) ?? false;
      f.commandPosition = true;
      return;
    }
    if (w.literal === 'coproc' && !w.quoted) {
      f.coproc = true;
      f.commandPosition = true;
      return;
    }
    if (w.literal === 'function' && !w.quoted) {
      f.functionName = true;
      f.commandPosition = true;
      return;
    }
    if (w.literal === '[[' && !w.quoted) {
      f.cond = true;
      f.afterPipe = false;
      f.leadInput = null;
      return;
    }
    if (w.literal !== null && (w.literal === 'wc' || w.literal.endsWith('/wc'))) {
      let j = end;
      while (src[j] === ' ' || src[j] === '\t') j++;
      if (src[j] === '(') {
        f.afterPipe = false;
        return;
      }
      // Read the stage incrementally: re-walking from each `wc` is quadratic on nested `wc $(wc
      // $(...))`.
      f.open = { index: invocations.length, start: w.start };
      invocations.push({
        line: w.line,
        offset: w.start,
        wordEnd: end,
        stage: '',
        inputForm: f.leadInput ?? (w.afterPipe ? 'pipe' : 'argument'),
        trim: null,
        quotedSubstitution: dqAncestor(),
      });
      if (f.leadStdout) stdoutAway.add(f.open.index);
      f.afterPipe = false;
      f.leadInput = null;
    } else if (ASSIGNMENT_RE.test(raw) || (w.literal !== null && !w.quoted && RESERVED_PREFIX_WORDS.has(w.literal))) {
      f.commandPosition = true;
    } else if (w.literal !== null && COMMAND_RUNNERS.has(w.literal)) {
      f.runner = w.literal;
      f.commandPosition = true;
    } else {
      f.afterPipe = false;
      f.leadInput = null;
    }
  };

  const nextSolid = new Int32Array(src.length + 1);
  nextSolid[src.length] = src.length;
  for (let k = src.length - 1; k >= 0; k--) nextSolid[k] = /\s/.test(src[k]!) ? nextSolid[k + 1]! : k;

  const markStdoutAway = (f: CodeFrame) => {
    if (f.open) stdoutAway.add(f.open.index);
    else f.leadStdout = true;
  };

  const closeStage = (f: CodeFrame, end: number, terminator: string) => {
    const open = f.open;
    if (!open) return;
    f.open = null;
    // Slice only what is reported: slicing each whole nested stage is quadratic.
    const cut = open.start + MAX_STAGE_CHARS;
    const capped = cut < src.length && nextSolid[cut]! < end;
    const keep = capped && /[\uD800-\uDBFF]/.test(src[cut - 1]!) ? cut - 1 : cut;
    const text = src.slice(open.start, Math.min(end, keep)).trim();
    invocations[open.index]!.stage = capped ? `${text}...` : text;
    deferredTrims.push({ index: open.index, stageEnd: end, terminator, inBacktick: f.kind === 'bt' });
  };

  const lineStarts = [0];
  for (let k = 0; k < src.length; k++) if (src[k] === '\n') lineStarts.push(k + 1);
  const lineAt = (offset: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const CONTINUED = /(^|[^\\])(\\\\)*\\$/;
  interface TerminatorLine {
    start: number;
    bodyEnd: number;
  }
  const terminatorIndexes = new Map<string, Map<string, TerminatorLine[]>>();
  /** Indexed once per variant, so finding N terminators does not cost N scans to end of file. */
  const terminatorIndex = (joined: boolean, stripTabs: boolean): Map<string, TerminatorLine[]> => {
    const key = `${joined ? 'j' : 'p'}${stripTabs ? 't' : 'n'}`;
    const cached = terminatorIndexes.get(key);
    if (cached) return cached;
    const index = new Map<string, TerminatorLine[]>();
    let at = 0;
    let logical: string | null = null;
    let start = 0;
    while (at < src.length) {
      const nl = src.indexOf('\n', at);
      const next = nl === -1 ? src.length : nl + 1;
      const raw = src.slice(at, nl === -1 ? src.length : nl);
      if (logical === null) start = at;
      if (joined && CONTINUED.test(raw) && nl !== -1) {
        logical = (logical ?? '') + raw.slice(0, -1);
        at = next;
        continue;
      }
      const text0 = (logical ?? '') + raw;
      logical = null;
      const text = stripTabs ? text0.replace(/^\t+/, '') : text0;
      const entry = { start, bodyEnd: next };
      const list = index.get(text);
      if (list) list.push(entry);
      else index.set(text, [entry]);
      at = next;
    }
    terminatorIndexes.set(key, index);
    return index;
  };

  /**
   * As bash does, find the terminator by line before reading the body, so body contents cannot
   * move where it ends.
   */
  const findTerminator = (pos: number, h: PendingHeredoc): { termStart: number; bodyEnd: number } => {
    const joined = !h.quoted;
    // The index may glue a preceding non-continuation `\` line onto the body's first line, so
    // decide here whether that first line is the terminator.
    if (joined && pos > 0) {
      const prevStart = src.lastIndexOf('\n', pos - 2) + 1;
      if (CONTINUED.test(src.slice(prevStart, pos - 1))) {
        let at = pos;
        let compared = '';
        // Strip `<<-` tabs only while the text is all tabs; re-stripping the accumulator each
        // round is quadratic.
        let leadingTabs = h.stripTabs;
        for (;;) {
          const nl = src.indexOf('\n', at);
          const next = nl === -1 ? src.length : nl + 1;
          const raw = src.slice(at, nl === -1 ? src.length : nl);
          const continued = CONTINUED.test(raw) && nl !== -1;
          let segment = continued ? raw.slice(0, -1) : raw;
          if (leadingTabs) {
            segment = segment.replace(/^\t+/, '');
            if (segment !== '') leadingTabs = false;
          }
          compared += segment;
          if (!continued) {
            if (compared === h.delimiter) return { termStart: pos, bodyEnd: next };
            break;
          }
          if (compared.length > h.delimiter.length) break;
          at = next;
        }
      }
    }
    const starts = terminatorIndex(joined, h.stripTabs).get(h.delimiter);
    if (starts !== undefined) {
      let lo = 0;
      let hi = starts.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid]!.start < pos) lo = mid + 1;
        else hi = mid;
      }
      const hit = starts[lo];
      if (hit !== undefined) return { termStart: hit.start, bodyEnd: hit.bodyEnd };
    }
    return { termStart: src.length, bodyEnd: src.length };
  };

  const startHeredocs = (pos: number, owner: object): number => {
    for (;;) {
      const index = pending.findIndex((p) => p.frame === owner);
      if (index === -1) break;
      const h = pending.splice(index, 1)[0]!;
      const { termStart, bodyEnd } = findTerminator(pos, h);
      recordBody(pos, bodyEnd);
      if (!h.quoted) {
        const hd = { kind: 'hd' as const, termStart, bodyEnd };
        stack.push(hd);
        openBodies.push(hd);
        return pos;
      }
      dataHeredocBodies.push([pos, bodyEnd]);
      pos = bodyEnd;
      line = lineAt(pos);
      lineStart = pos;
    }
    return pos;
  };

  const openBodies: Array<{ kind: 'hd'; termStart: number; bodyEnd: number }> = [];

  /**
   * If a frame closes before its `<<` line ends, its pending heredocs wait for the enclosing
   * frame's newline.
   */
  const closeFrame = (closed: object) => {
    const outer = wordOwner() ?? stack[0]!;
    for (const p of pending) if (p.frame === closed) p.frame = outer;
  };

  const pushCode = (f: CodeFrame) => {
    stack.push(f);
    codeFrames.push(f);
  };
  const pushSub = (kind: 'sub' | 'bt') => pushCode(newCode(kind));
  const popCode = (f: CodeFrame, at: number, terminator: string) => {
    closeStage(f, at, terminator);
    stack.pop();
    codeFrames.pop();
    closeFrame(f);
  };

  const skipArith = (open: number): number => {
    const end = skipArithmetic(src, open);
    for (let k = open; k < end; k++) {
      if (src[k] === '\n') {
        line++;
        lineStart = k + 1;
      }
    }
    return end;
  };

  // No loop bound: a handler may jump to end of file, and open heredoc bodies must still close.
  for (let i = 0; ; i++) {
    if (i > src.length) i = src.length;
    const hd = openBodies[openBodies.length - 1];
    if (hd !== undefined && i >= hd.termStart) {
      openBodies.pop();
      const hdIndex = stack.lastIndexOf(hd);
      let codeFramesLeft = codeFrames.length;
      for (let s = stack.length - 1; s > hdIndex; s--) {
        const f = stack[s]!;
        if (isCode(f)) {
          closeStage(f, hd.termStart, '\n');
          codeFramesLeft--;
        } else if (f.kind === 'dq') dqDepth--;
      }
      stack.length = hdIndex;
      codeFrames.length = codeFramesLeft;
      line = lineAt(hd.bodyEnd);
      lineStart = hd.bodyEnd;
      i = startHeredocs(hd.bodyEnd, top()) - 1;
      continue;
    }
    if (i >= src.length) break;
    const c = src[i]!;
    const frame = top();

    if (frame.kind === 'hd') {
      if (c === '\\') {
        if (src[i + 1] === '\n') {
          line++;
          lineStart = i + 2;
        }
        i++;
      } else if (c === '$' && src[i + 1] === '(' && src[i + 2] === '(') {
        i = skipArith(i + 1) - 1;
      } else if (c === '$' && src[i + 1] === '(') {
        pushSub('sub');
        i++;
      } else if (c === '`') {
        pushSub('bt');
      } else if (c === '\n') {
        line++;
        lineStart = i + 1;
      }
      continue;
    }

    if (frame.kind === 'param') {
      if (c === '\\') {
        if (src[i + 1] === '\n') {
          line++;
          lineStart = i + 2;
        }
        i++;
      } else if (c === '$' && src[i + 1] === '{') {
        stack.push({ kind: 'param', inDq: frame.inDq });
        i++;
      } else if (c === '}') {
        stack.pop();
      } else if (c === '"') {
        const owner = wordOwner();
        if (owner) wordAt(owner, i).quoted = true;
        stack.push({ kind: 'dq' });
        dqDepth++;
      } else if (c === "'" && !frame.inDq) {
        const close = src.indexOf("'", i + 1);
        const stop = close === -1 ? src.length : close;
        for (let k = i + 1; k < stop; k++) {
          if (src[k] === '\n') {
            line++;
            lineStart = k + 1;
          }
        }
        i = stop;
      } else if (c === '$' && src[i + 1] === '(' && src[i + 2] !== '(') {
        pushSub('sub');
        i++;
      } else if (c === '`') {
        pushSub('bt');
      } else if (c === '\n') {
        line++;
        lineStart = i + 1;
      }
      continue;
    }

    if (frame.kind === 'dq') {
      const owner = wordOwner();
      const appendText = (text: string) => owner && appendQuoted(owner, i, text);
      const expansion = () => owner && markExpansion(owner, i);
      if (c === '"') {
        stack.pop();
        dqDepth--;
      } else if (c === '\\') {
        if (src[i + 1] === '\n') {
          line++;
          lineStart = i + 2;
        } else if (/[$`"\\]/.test(src[i + 1] ?? '')) {
          appendText(src[i + 1]!);
        } else {
          appendText(`\\${src[i + 1] ?? ''}`);
        }
        i++;
      } else if (c === '$' && src[i + 1] === '(' && src[i + 2] === '(') {
        expansion();
        i = skipArith(i + 1) - 1;
      } else if (c === '$' && src[i + 1] === '(') {
        expansion();
        pushSub('sub');
        i++;
      } else if (c === '$' && src[i + 1] === '{') {
        expansion();
        stack.push({ kind: 'param', inDq: true });
        i++;
      } else if (c === '$') {
        expansion();
      } else if (c === '`') {
        expansion();
        pushSub('bt');
      } else {
        if (c === '\n') {
          line++;
          lineStart = i + 1;
        }
        appendText(c);
      }
      continue;
    }

    const f = frame as CodeFrame;

    if (c === '\\') {
      if (src[i + 1] === '\n') {
        line++;
        lineStart = i + 2;
      } else {
        appendQuoted(f, i, src[i + 1] ?? '');
      }
      i++;
      continue;
    }
    if (c === ' ' || c === '\t') {
      endWord(f, i);
      continue;
    }
    if (c === '\n') {
      endWord(f, i);
      closeStage(f, i, '\n');
      line++;
      lineStart = i + 1;
      f.afterPipe = f.afterPipe && f.commandPosition;
      f.commandPosition = f.kind !== 'arr';
      f.pendingRedirect = false;
      f.leadInput = null;
      f.leadStdout = false;
      f.runner = null;
      f.runnerValue = false;
      i = startHeredocs(i + 1, f) - 1;
      continue;
    }
    if (c === '#' && !f.word) {
      closeStage(f, i, '#');
      const nl = src.indexOf('\n', i);
      const end = nl === -1 ? src.length : nl;
      comments.set(line, { text: src.slice(i, end), fullLine: src.slice(lineStart, i).trim() === '' });
      commentOffsets.push(i);
      i = end - 1;
      continue;
    }
    if (c === "'") {
      const close = src.indexOf("'", i + 1);
      const stop = close === -1 ? src.length : close;
      appendQuoted(f, i, src.slice(i + 1, stop));
      for (let k = i + 1; k < stop; k++) {
        if (src[k] === '\n') {
          line++;
          lineStart = k + 1;
        }
      }
      i = stop;
      continue;
    }
    if (c === '$' && src[i + 1] === "'") {
      let text = '';
      let k = i + 2;
      while (k < src.length && src[k] !== "'") {
        if (src[k] === '\\') k++;
        if (src[k] === '\n') {
          line++;
          lineStart = k + 1;
        }
        text += src[k] ?? '';
        k++;
      }
      appendQuoted(f, i, text);
      i = k;
      continue;
    }
    if (c === '"') {
      wordAt(f, i).quoted = true;
      stack.push({ kind: 'dq' });
      dqDepth++;
      continue;
    }
    if (c === '$' && src[i + 1] === '(' && src[i + 2] === '(') {
      markExpansion(f, i);
      i = skipArith(i + 1) - 1;
      continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      markExpansion(f, i);
      pushSub('sub');
      i++;
      continue;
    }
    if (c === '$' && src[i + 1] === '{') {
      markExpansion(f, i);
      stack.push({ kind: 'param', inDq: false });
      i++;
      continue;
    }
    if (c === '$') {
      markExpansion(f, i);
      continue;
    }
    if (c === '`') {
      if (f.kind === 'bt') {
        endWord(f, i);
        popCode(f, i, '`');
      } else {
        markExpansion(f, i);
        pushSub('bt');
      }
      continue;
    }
    if ((c === '<' || c === '>') && src[i + 1] === '(') {
      markExpansion(f, i);
      pushSub('sub');
      i++;
      continue;
    }
    if (c === '(') {
      if (f.word && /=$/.test(src.slice(f.word.start, i))) {
        markExpansion(f, i);
        pushCode({ ...newCode('arr'), commandPosition: false });
        continue;
      }
      endWord(f, i);
      if (f.commandPosition && src[i + 1] === '(') {
        i = skipArith(i) - 1;
        f.commandPosition = false;
        continue;
      }
      if (f.kind === 'sub') f.parens++;
      f.commandPosition = true;
      f.afterPipe = false;
      f.leadInput = null;
      continue;
    }
    if (c === ')') {
      endWord(f, i);
      if (f.kind === 'arr') {
        popCode(f, i, ')');
        continue;
      }
      if (f.kind === 'sub') {
        if (f.parens > 0) f.parens--;
        else {
          popCode(f, i, ')');
          continue;
        }
      }
      closeStage(f, i, ')');
      f.commandPosition = true;
      f.afterPipe = false;
      f.leadInput = null;
      continue;
    }
    if (c === '|') {
      endWord(f, i);
      const double = src[i + 1] === '|';
      closeStage(f, i, double ? '||' : '|');
      if (double || src[i + 1] === '&') i++;
      f.afterPipe = !double;
      f.commandPosition = true;
      f.leadInput = null;
      f.leadStdout = false;
      continue;
    }
    if (c === '&') {
      if (src[i + 1] === '>') {
        endWord(f, i);
        markStdoutAway(f);
        i++;
        if (src[i + 1] === '>') i++;
        f.pendingRedirect = true;
        continue;
      }
      endWord(f, i);
      closeStage(f, i, '&');
      if (src[i + 1] === '&') i++;
      f.commandPosition = true;
      f.afterPipe = false;
      f.leadInput = null;
      f.leadStdout = false;
      continue;
    }
    if (c === ';') {
      endWord(f, i);
      closeStage(f, i, ';');
      if (src[i + 1] === ';') i++;
      f.commandPosition = true;
      f.afterPipe = false;
      f.leadInput = null;
      f.leadStdout = false;
      continue;
    }
    if (c === '<' || c === '>') {
      const w = f.word;
      const descriptor =
        w !== null && !w.redirectTarget && !w.quoted && w.literal !== null && /^(\d+|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(w.literal)
          ? w.literal
          : null;
      const onStdin = c === '<' && (descriptor === null || Number(descriptor) === 0);
      const namedFd = descriptor !== null && descriptor.startsWith('{');
      const fd = descriptor === null ? (c === '<' ? 0 : 1) : Number(descriptor);
      if (w && descriptor !== null) {
        f.word = null;
        f.commandPosition = w.commandPosition;
        f.afterPipe = w.afterPipe;
      } else {
        endWord(f, i);
      }
      if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
        let k = i + 2;
        let stripTabs = false;
        if (src[k] === '-') {
          stripTabs = true;
          k++;
        }
        while (src[k] === ' ' || src[k] === '\t') k++;
        if (fd === 1) markStdoutAway(f);
        const d = readHeredocDelimiter(src, k, f.kind === 'bt');
        if (d.end > k) {
          pending.push({ delimiter: d.delimiter, stripTabs, quoted: d.quoted, frame: f });
          i = d.end - 1;
        } else {
          i++;
        }
        continue;
      }
      if (onStdin && f.commandPosition && src[i + 1] !== '>') {
        f.leadInput = src.startsWith('<<<', i) ? 'here-string' : 'redirect';
      }
      if (onStdin && f.open) {
        invocations[f.open.index]!.inputForm = src.startsWith('<<<', i) ? 'here-string' : 'redirect';
      }
      let k = i + 1;
      while (src[k] === '<' || src[k] === '>' || src[k] === '|') k++;
      // A dup target that is not a bare descriptor may expand to anything, so it counts as
      // redirecting stdout.
      const isDup = src[k] === '&';
      const dupRead = isDup ? readDupTarget(src, k + 1) : null;
      const dupTarget = dupRead?.text ?? null;
      const fromFd = dupTarget !== null && dupTarget !== '-' ? Number.parseInt(dupTarget, 10) : null;
      const movesFromStdout = fromFd === 1 && dupTarget!.endsWith('-') && fd !== 1;
      const unreadTarget = isDup && dupTarget === null;
      if ((fd === 1 && fromFd !== 1) || movesFromStdout || (namedFd && dupTarget === '-') || unreadTarget) {
        markStdoutAway(f);
      }
      if (isDup) {
        if (dupRead) {
          for (let n = k + 1; n < dupRead.end; n++) {
            if (src[n] === '\n') {
              line++;
              lineStart = n + 1;
            }
          }
          i = dupRead.end - 1;
        } else {
          i = k;
          f.pendingRedirect = true;
        }
        continue;
      }
      i = k - 1;
      f.pendingRedirect = true;
      continue;
    }

    appendLiteral(f, i, c);
  }
  for (let s = stack.length - 1; s >= 0; s--) {
    const f = stack[s]!;
    if (isCode(f)) {
      endWord(f, src.length);
      closeStage(f, src.length, '');
    }
  }
  for (const d of deferredTrims) {
    invocations[d.index]!.trim = stdoutAway.has(d.index)
      ? null
      : trimAfter(src, d.stageEnd, d.terminator, d.inBacktick, heredocBodies);
  }

  const markerState = (info: CommentInfo | undefined): 'valid' | 'malformed' | 'absent' => {
    if (!info) return 'absent';
    const m = ALLOW_RE.exec(info.text);
    if (!m) return ALLOW_WORD_RE.test(info.text) ? 'malformed' : 'absent';
    return m[1]!.trim().length >= MIN_ALLOW_REASON_LENGTH ? 'valid' : 'malformed';
  };
  const malformedAllowMarkers = [...comments.entries()]
    .filter(([, info]) => markerState(info) === 'malformed')
    .map(([l]) => l)
    .sort((a, b) => a - b);

  const withAllowed: WcInvocation[] = invocations.map((inv) => {
    if (inv.trim !== null) return { ...inv, allowed: false };
    const same = comments.get(inv.line);
    const above = comments.get(inv.line - 1);
    const allowed =
      markerState(same) === 'valid' || (above?.fullLine === true && markerState(above) === 'valid');
    return { ...inv, allowed };
  });

  return {
    invocations: withAllowed,
    violations: withAllowed.filter((i) => i.trim === null && !i.allowed),
    malformedAllowMarkers,
    commentOffsets,
    dataHeredocBodies,
  };
}
