import { expect } from 'vite-plus/test';
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { shellQuote } from '../../../src/utils/pasteable-command.js';

/** `flipped` payloads are inert bare, so their positive control must supply an opening apostrophe. */
export const PASTE_PAYLOADS = [
  { label: 'separator', value: 'x; touch OWNED; #', flipped: false },
  { label: 'substitution', value: 'x$(touch OWNED)', flipped: false },
  { label: 'backtick', value: 'x`touch OWNED`', flipped: false },
  { label: 'embedded quote', value: "x'$(touch OWNED) #", flipped: true },
] as const;

/** Kept out of PASTE_PAYLOADS: other modules still run on it, so only sites that handle it opt in. */
export const CLAUSE_BREAK_PAYLOAD = {
  label: 'clause break',
  value: 'x: touch OWNED; # : y',
  flipped: false,
  control: 'touch OWNED; # : y',
} as const;

/**
 * Add every hole name a driven site prints: without a decoy, a bare `<name>` redirection can go
 * unseen.
 */
const DECOYS = [
  'stack',
  'region',
  'id',
  'logicalId',
  'physicalId',
  'parameterName',
  'profile',
  'bucket',
  'prefix',
  'name',
  'runId',
  'unrenderable',
] as const;

const DECOY_CONTENT = 'decoy\n';

const ZSH_AVAILABLE = spawnSync('zsh', ['-f', '-c', 'exit 0'], { encoding: 'utf8' }).status === 0;

export const PASTE_SHELLS: readonly ('bash' | 'zsh')[] = ZSH_AVAILABLE ? ['bash', 'zsh'] : ['bash'];

export const PASTE_CHILD_TIMEOUT_MS = 5_000;

const STUBBED_VERBS = ['cdkd', 'aws'] as const;

let stubBin: string | undefined;

interface ShellRun {
  readonly touched: string[];
  readonly verbRan: boolean;
}

let spanCache: Map<string, ShellRun> | undefined;

let controlsPassed = false;

let spawns = 0;

export function pasteSpawnCount(): number {
  return spawns;
}

let seededMode: number | undefined;

/** Mode is compared too: a read-only decoy turns a truncation into a no-op. */
function holdsOnlyTheDecoys(before: ReadonlyMap<string, string>, dir: string): boolean {
  return (
    before.size === DECOYS.length &&
    DECOYS.every(
      (decoy) => before.get(decoy) === DECOY_CONTENT && statSync(join(dir, decoy)).mode === seededMode
    )
  );
}

export function segmentsOf(message: string): Set<string> {
  const out = new Set<string>();
  const lines = message.split('\n');
  for (const line of lines) {
    out.add(line);
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      out.add(sentence);
      for (const clause of sentence.split(/: | — | -- /)) out.add(clause);
    }
  }
  for (let last = 0; last < lines.length; last++) {
    out.add(`${OPERATOR_FLIP}\n${lines.slice(0, last + 1).join('\n')}`);
  }
  for (let first = 0; first < lines.length; first++) {
    const starts = [0, ...lineStarts(lines[first]!)];
    for (let last = first + 1; last < lines.length; last++) {
      const rest = lines.slice(first + 1, last + 1).join('\n');
      for (const at of starts) out.add(`${lines[first]!.slice(at)}\n${rest}`);
    }
  }
  return out;
}

export const OPERATOR_FLIP = "the operator's text above";

export function lineStarts(line: string): number[] {
  const at = new Set<number>();
  for (const m of line.matchAll(/(?<=[.!?])\s+|: | — | -- /g)) {
    const end = m.index + m[0].length;
    if (end > 0 && end < line.length) at.add(end);
  }
  return [...at].sort((a, b) => a - b);
}

export type PasteShell = 'bash' | 'zsh';

export interface PasteRunOptions {
  readonly shells?: readonly PasteShell[];
}

const VERB_RAN = 'VERB_RAN';

export function filesTouchedBy(span: string, dir: string, options: PasteRunOptions = {}): string[] {
  return spanRun(span, dir, options).touched;
}

export function spanRun(
  span: string,
  dir: string,
  options: PasteRunOptions
): { touched: string[]; verbRan: boolean } {
  const runs = (options.shells ?? PASTE_SHELLS).map((shell) => runUnder(shell, span, dir, true));
  return {
    touched: [...new Set(runs.flatMap((r) => r.touched))],
    verbRan: runs.some((r) => r.verbRan),
  };
}

function runUnder(
  shell: PasteShell,
  span: string,
  dir: string,
  memoize = false
): { touched: string[]; verbRan: boolean } {
  expect(stubBin, 'filesTouchedBy runs only inside withPasteDir').toBeDefined();
  const before = new Map(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
  const childPath = `${stubBin}${delimiter}${process.env['PATH'] ?? ''}`;
  const cache = memoize && holdsOnlyTheDecoys(before, dir) ? spanCache : undefined;
  const key = `${shell}\0${childPath}\0${span}`;
  const hit = cache?.get(key);
  if (hit !== undefined) return { touched: [...hit.touched], verbRan: hit.verbRan };
  // The marker path is absolute so a span that `cd`s first still writes it where the sweep looks.
  const functions = STUBBED_VERBS.map((verb) => `${verb}() { : > '${join(dir, VERB_RAN)}'; };`).join(' ');
  const script = `${functions} ${span}`;
  // zsh needs `-i` on stdin (` #` is no comment), detached (else it reads the tty), and
  // no_bang_hist set on a line before the span.
  spawns++;
  const r = spawnSync(shell, shell === 'zsh' ? ['-f', '-i'] : ['-c', script], {
    cwd: dir,
    encoding: 'utf8',
    ...(shell === 'zsh' ? { input: `setopt no_bang_hist\n${script}\n`, detached: true } : {}),
    timeout: PASTE_CHILD_TIMEOUT_MS,
    // SIGKILL: spawnSync waits for exit, so a span that traps TERM would hang past the timeout.
    killSignal: 'SIGKILL',
    env: { PATH: childPath, HOME: dir },
  });
  expect(r.error, `${shell} did not start, or hung, for: ${span}`).toBeUndefined();
  expect(r.signal, `the ${shell} child was killed for: ${span}`).toBeNull();
  const touched: string[] = [];
  const after = new Set(readdirSync(dir));
  for (const f of after) {
    const was = before.get(f);
    if (was === undefined) {
      touched.push(f);
      rmSync(join(dir, f), { recursive: true, force: true });
    } else if (readFileSync(join(dir, f), 'utf8') !== was) {
      touched.push(f);
      writeFileSync(join(dir, f), was, 'utf8');
    }
  }
  for (const [f, was] of before) {
    if (!after.has(f)) {
      touched.push(f);
      writeFileSync(join(dir, f), was, 'utf8');
    }
  }
  const result = { touched: touched.filter((f) => f !== VERB_RAN), verbRan: touched.includes(VERB_RAN) };
  cache?.set(key, { touched: [...result.touched], verbRan: result.verbRan });
  return result;
}

/**
 * Judge one shell at a time: a line may act alone under only one, and replacing it elsewhere drops
 * the quote a straddle needs.
 */
function expectNoMoreThanItsLines(
  span: string,
  dir: string,
  options: PasteRunOptions,
  lineDoes: Map<string, boolean>
): void {
  const rest = span
    .split('\n')
    .map((line) => {
      let does = lineDoes.get(line);
      if (does === undefined) {
        const run = spanRun(line, dir, options);
        does = run.touched.length > 0 || run.verbRan;
        lineDoes.set(line, does);
      }
      return does ? ':' : line;
    })
    .join('\n');
  const run = spanRun(rest, dir, options);
  expect(
    { touched: run.touched, verbRan: run.verbRan },
    `pasting these lines together runs more than pasting each alone: ${span}`
  ).toEqual({ touched: [], verbRan: false });
}

function flipJudged(span: string, value: string, extra: readonly string[] = []): string {
  if (!span.startsWith(`${OPERATOR_FLIP}\n`)) return span;
  const displays = new Set([...exactDisplaysOf(value), ...checkedDisplays(value, extra)]);
  return span.replace(/"(?:[^"\\]|\\.)*"/g, (s) => (displays.has(s) ? '"DISPLAY"' : s));
}

/**
 * Match displays exactly: a containment match can set aside a command whose quotes a stray `"`
 * re-paired.
 */
function exactDisplaysOf(value: string): Set<string> {
  return new Set([JSON.stringify(value)]);
}

/** Throw on a bad entry, never skip it: a set-aside that silently widens fails open. */
export function checkedDisplays(value: string, displays: readonly string[]): string[] {
  for (const entry of displays) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(entry);
    } catch {
      decoded = undefined;
    }
    if (typeof decoded !== 'string' || !decoded.includes(value)) {
      throw new Error(`displays entry is not a JSON display of the value ${value}: ${entry}`);
    }
    // A plain value is its own shell-quoted spelling, so the whole-spelling test applies only to
    // values that need quoting.
    const outside = decoded.split(value).join('');
    if (
      (shellQuote(value) !== value && entry.includes(shellQuote(value))) ||
      /['`]|\b(?:cdkd|aws)\s/.test(outside)
    ) {
      throw new Error(`displays entry holds a command spelling of the value ${value}: ${entry}`);
    }
  }
  return [...displays];
}

export function spansThatRunBesideTheDisplay(
  message: string,
  dir: string,
  value: string,
  options: PasteRunOptions = {},
  displays: readonly string[] = []
): string[] {
  const out: string[] = [];
  for (const span of segmentsOf(message)) {
    if (filesTouchedBy(flipJudged(span, value, displays), dir, options).length > 0) out.push(span);
  }
  return out;
}

export function spansThatRun(message: string, dir: string, options: PasteRunOptions = {}): string[] {
  const out: string[] = [];
  for (const span of segmentsOf(message)) {
    if (filesTouchedBy(span, dir, options).length > 0) out.push(span);
  }
  return out;
}

export interface ResidualOptions {
  readonly unfixedS1Row?: string;
  readonly displays?: readonly string[];
}

export function expectOnlyDisplayResidual(
  message: string,
  dir: string,
  value: string,
  options: ResidualOptions = {}
): string[] {
  if (options.unfixedS1Row !== undefined) {
    expect(options.unfixedS1Row, 'an unfixedS1Row names its go-to-k/cdkd#3950 row').toMatch(
      /go-to-k\/cdkd#3950\b/
    );
    expect(
      () => expectNoCommandBesideDisplay(message, value),
      `unfixedS1Row "${options.unfixedS1Row}" no longer violates the block rule; remove it`
    ).toThrow(/also carries a pasteable command/);
  } else {
    expectNoCommandBesideDisplay(message, value);
  }
  return expectRuntimeResidual(message, dir, value, options.displays);
}

export function expectNothingRunsButTheDisplay(
  message: string,
  dir: string,
  value: string,
  label = value
): void {
  if (/\$\(|`/.test(value)) {
    try {
      expectOnlyDisplayResidual(message, dir, value);
    } catch (error) {
      if (error instanceof Error) error.message = `${label}: ${error.message}`;
      throw error;
    }
  } else {
    expect(spansThatRun(message, dir), label).toEqual([]);
  }
}

export function expectRuntimeResidual(
  message: string,
  dir: string,
  value: string,
  displays: readonly string[] = []
): string[] {
  const ran: string[] = [];
  const lineDoesByShell = new Map<PasteShell, Map<string, boolean>>();
  for (const span of segmentsOf(message)) {
    const run = spanRun(span, dir, {});
    if (span.includes('\n') && (run.touched.length > 0 || run.verbRan)) {
      for (const shell of PASTE_SHELLS) {
        const one = { shells: [shell] } as const;
        const alone = spanRun(span, dir, one);
        if (alone.touched.length === 0 && !alone.verbRan) continue;
        let cache = lineDoesByShell.get(shell);
        if (cache === undefined) {
          cache = new Map<string, boolean>();
          lineDoesByShell.set(shell, cache);
        }
        expectNoMoreThanItsLines(flipJudged(span, value, displays), dir, one, cache);
      }
      if (run.touched.length > 0) ran.push(span);
      continue;
    }
    if (run.touched.length === 0) continue;
    ran.push(span);
    expect(run.verbRan, `a span that ran also ran a stubbed cdkd / aws: ${span}`).toBe(false);
    // Only a paired span that JSON-decodes is a boundary, and one must hold the whole value; a
    // split or invalid one is bare.
    const decode = (s: string): string | undefined => {
      try {
        return String(JSON.parse(s));
      } catch {
        return undefined;
      }
    };
    const paired = span.match(/"(?:[^"\\]|\\.)*"/g) ?? [];
    expect(
      paired.some((s) => decode(s)?.includes(value) === true),
      'a span ran without a paired JSON boundary holding the value'
    ).toBe(true);
    const stripped = span.replace(/"(?:[^"\\]|\\.)*"/g, (s) => (decode(s) === undefined ? s : ''));
    expect(stripped, 'a span ran with the value outside a JSON boundary').not.toContain(value);
  }
  return ran;
}

export const CDKD_TOP_LEVEL_COMMANDS = [
  'bootstrap',
  'synth',
  'list',
  'deploy',
  'diff',
  'drift',
  'destroy',
  'rollback',
  'scrub',
  'diagnose',
  'validate',
  'events',
  'gc',
  'orphan',
  'refactor',
  'import',
  'publish-assets',
  'force-unlock',
  'state',
  'local',
  'export',
] as const;

const PASTEABLE_COMMAND = new RegExp(
  `(^|[\\s'"\`(])(cdkd[ \\t]+(?:${CDKD_TOP_LEVEL_COMMANDS.join('|')})|aws[ \\t]+[a-z0-9-]+[ \\t]+[a-z0-9-]+|--[a-z][a-z-]*)(?=$|[\\s'"=\`.,;:)])`
);

/**
 * Not for progress annotations naming an already-passed flag (`(--orphan)`): those lines keep
 * their values displayed.
 */
export function expectNoCommandBesideDisplay(message: string, value: string): void {
  const escaped = JSON.stringify(value).slice(1, -1);
  // Split on `\n` only: a terminal reads a bare `\r` as Enter, so leaving it inside the line is
  // conservative.
  const sentinel = value.includes(PAYLOAD_SENTINEL);
  for (const line of message.split('\n')) {
    const displays =
      line.includes(value) || line.includes(escaped) || (sentinel && line.includes(PAYLOAD_SENTINEL));
    if (!displays) continue;
    expect(line, 'a line that displays the value also carries a pasteable command').not.toMatch(
      PASTEABLE_COMMAND
    );
  }
}

export const PAYLOAD_SENTINEL = 'touch OWNED';

/** Controls use `echo`: after a bare `Name:` prefix a quote-carrying payload never runs. */
export function withPasteDir<T>(fn: (dir: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'cdkd-paste-'));
  const dir = join(root, 'work');
  const bin = join(root, 'bin');
  mkdirSync(dir);
  mkdirSync(bin);
  for (const verb of STUBBED_VERBS) {
    writeFileSync(join(bin, verb), `#!/bin/sh\n: > '${join(dir, VERB_RAN)}'\nexit 0\n`, 'utf8');
    chmodSync(join(bin, verb), 0o755);
  }
  const outer = stubBin;
  const outerCache = spanCache;
  const outerMode = seededMode;
  stubBin = bin;
  spanCache = new Map();
  try {
    for (const decoy of DECOYS) writeFileSync(join(dir, decoy), DECOY_CONTENT, 'utf8');
    seededMode = statSync(join(dir, DECOYS[0])).mode;
    expect(
      ZSH_AVAILABLE || !process.env['CI'],
      'zsh is not installed, and under CI the paste harness must drive it'
    ).toBe(true);
    if (controlsPassed) {
      for (const verb of STUBBED_VERBS) accessSync(join(dir, '..', 'bin', verb), constants.X_OK);
      return fn(dir);
    }
    // Keyed on ZSH_AVAILABLE, not PASTE_SHELLS, so a shell list that dropped zsh is still caught.
    if (ZSH_AVAILABLE) {
      writeFileSync(join(dir, '.zshenv'), 'touch RC_RAN\n', 'utf8');
      expect(runUnder('zsh', 'true', dir).touched, 'zsh read a startup file').toEqual([]);
      rmSync(join(dir, '.zshenv'));
      const disagreement = 'echo "x$(touch OWNED)" (us-east-1)';
      expect(runUnder('bash', disagreement, dir).touched, 'bash ran past the `(`').toEqual([]);
      expect(runUnder('zsh', disagreement, dir).touched, 'zsh stopped at the `(`').toEqual([
        'OWNED',
      ]);
      const comment = 'echo see #1 "x$(touch OWNED)" here';
      expect(runUnder('bash', comment, dir).touched, 'bash ran past the ` #`').toEqual([]);
      expect(runUnder('zsh', comment, dir).touched, 'zsh read the ` #` as a comment').toEqual([
        'OWNED',
      ]);
      expect(runUnder('zsh', '[[ -z $TTY ]] && touch OWNED', dir).touched, 'the zsh child has a tty').toEqual([
        'OWNED',
      ]);
      expect(runUnder('zsh', 'echo "x$(touch OWNED)!aws"', dir).touched, 'zsh history expansion aborted the span').toEqual([
        'OWNED',
      ]);
      expect(filesTouchedBy(disagreement, dir), 'the default shell list does not reach zsh').toEqual([
        'OWNED',
      ]);
    }
    for (const shell of PASTE_SHELLS) {
      for (const payload of [...PASTE_PAYLOADS, CLAUSE_BREAK_PAYLOAD]) {
        const { label, value, flipped } = payload;
        const control =
          'control' in payload ? payload.control : flipped ? `echo it's ${value}` : `echo ${value}`;
        expect(
          runUnder(shell, control, dir).touched,
          `the ${label} control did not run under ${shell}`
        ).toContain('OWNED');
      }
      expect(
        runUnder(shell, 'cdkd state show <stack> region', dir).touched,
        `the redirection control did not truncate its decoy under ${shell}`
      ).toEqual(['region']);
      // Verbs are spelled out, not read from STUBBED_VERBS, so a verb dropped there keeps its
      // control.
      const lookup = shell === 'zsh' ? 'whence -p' : 'type -P';
      for (const verb of ['cdkd', 'aws']) {
        expect(
          runUnder(
            shell,
            `[ "$(${lookup} ${verb})" -ef "$HOME/../bin/${verb}" ] && touch OWNED`,
            dir
          ).touched,
          `${verb} does not resolve to the stub first on PATH under ${shell}`
        ).toEqual(['OWNED']);
        for (const invocation of [
          `${verb} state show x`,
          `command ${verb} state show x`,
          `cd .. && ${verb} state show x`,
          `cd .. && command ${verb} state show x`,
        ]) {
          expect(
            runUnder(shell, invocation, dir),
            `${invocation} did not report its verb under ${shell}`
          ).toEqual({ touched: [], verbRan: true });
        }
        expect(
          runUnder(shell, `echo ${verb} state show x`, dir),
          `echo ${verb} reported a verb under ${shell}`
        ).toEqual({ touched: [], verbRan: false });
      }
    }
    controlsPassed = true;
    return fn(dir);
  } finally {
    stubBin = outer;
    spanCache = outerCache;
    seededMode = outerMode;
    rmSync(root, { recursive: true, force: true });
  }
}
