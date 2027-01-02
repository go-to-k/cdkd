import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';

/**
 * Every direct terminal write in src/ that bypasses the logger. Human text goes through
 * `writeStdout` / `writeStderr` (or `terminalSafe(...)` inline), a --json payload through
 * `stringifyJsonPayload` / `stringifyJsonLine`; anything else is listed here with its reason.
 * `writeSync` to fd 1 / 2 (a literal or `process.stdout.fd` / `process.stderr.fd`) is a sink too,
 * sanitized under the same rule for the argument after the fd. Invisible to this scan: an aliased
 * stream (`const out = process.stdout`), a write through an injected stream parameter
 * (`out.write`), a `writeSync` whose fd is a variable or that is imported under an alias; a regex literal holding a paren can mislead
 * the paren match.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC_ROOT = join(REPO_ROOT, 'src');

const SINK =
  /^(?![ \t]*(?:\*|\/\/)).*?(?<![\w.$])(?:[\w$]+\.)*?(?:process\.(?:stdout|stderr)\.write|console\.(?:log|info|warn|error|debug|trace|table|dir)|[\w$]+\.question)\s*\(/gm;
/** Ends after the fd's comma, so the sanitizer rule applies to the data argument alone. */
const WRITE_SYNC =
  /^(?![ \t]*(?:\*|\/\/)).*?(?<![\w$])(?:fs\.)?writeSync\s*\(\s*(?:[12]|process\.(?:stdout|stderr)\.fd)\s*,/gm;
const JSON_PAYLOAD_OPEN = /^`\$\{stringifyJson(?:Payload|Line)\(/;

/** Index of the `)` closing the `(` just before `from`; quotes and template literals are skipped. */
function closeParen(text: string, from: number): number {
  const stack: string[] = ['('];
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    const top = stack[stack.length - 1];
    if (top === "'" || top === '"' || top === '`') {
      if (c === '\\') i++;
      else if (c === top) stack.pop();
      else if (top === '`' && c === '$' && text[i + 1] === '{') {
        stack.push('{');
        i++;
      }
      continue;
    }
    if (c === "'" || c === '"' || c === '`' || c === '(' || c === '{' || c === '[') stack.push(c);
    else if (c === ')' || c === '}' || c === ']') {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** Sanitized only when ONE sanitizer call is the whole argument list. */
function isSanitizedCall(text: string, argStart: number): boolean {
  const end = closeParen(text, argStart);
  if (end < 0) return false;
  const args = text.slice(argStart, end).trim();
  if (args.startsWith('terminalSafe(')) {
    const close = closeParen(args, 'terminalSafe('.length);
    return close === args.length - 1;
  }
  const open = JSON_PAYLOAD_OPEN.exec(args);
  if (open) {
    const close = closeParen(args, open[0].length);
    return close >= 0 && /^\}(?:\\n)?`$/.test(args.slice(close + 1));
  }
  return false;
}

const RAW: Readonly<Record<string, { readonly sites: number; readonly why: string }>> = {
  'src/utils/logger.ts': {
    sites: 5,
    why: 'ConsoleLogger itself: every message is terminalSafe-d while it is formatted.',
  },
  'src/utils/aws-client-defaults.ts': {
    sites: 3,
    why: "The AWS SDK credential chain's own warnings, about the operator's local AWS config.",
  },
  'src/utils/docker-cmd/spawn.ts': {
    sites: 3,
    why: 'Docker CLI output bytes passed through as-is (the operator builds the image).',
  },
  'src/local/docker-runner.ts': {
    sites: 4,
    why: "Container output bytes (the operator's code); one site is JS source run in a container.",
  },
  'src/cli/commands/local-invoke/command.ts': {
    sites: 1,
    why: "The function's response payload, byte for byte (the operator's code).",
  },
  'src/cli/commands/local-invoke-agentcore/command.ts': {
    sites: 4,
    why: "The agent's streamed response, byte for byte (the operator's code).",
  },
  'src/cli/commands/local-invoke-agentcore/output.ts': {
    sites: 5,
    why: "The agent's response payload, byte for byte, and constant newlines.",
  },
  'src/cli/commands/synth.ts': {
    sites: 1,
    why: 'The synthesized template as YAML: a payload, CDK CLI parity.',
  },
  'src/cli/commands/list.ts': {
    sites: 1,
    why: 'The YAML record-set payload; toYaml double-quotes any value that does not round-trip plain.',
  },
  'src/provisioning/providers/lambda-function/inline-response-module.ts': {
    sites: 3,
    why: 'Source code of a Lambda handler, not a cdkd write.',
  },
  'src/cli/index.ts': { sites: 1, why: "cdkd's own version string." },
  'src/cli/run-cli.ts': {
    sites: 2,
    why: 'A constant message, and the fatal-error render, whose inspect() text is terminalSafe-d.',
  },
  'src/cli/options/provisioning-route.ts': { sites: 1, why: 'Constant deprecation notice.' },
  'src/provisioning/interrupt-watch.ts': {
    sites: 1,
    why: 'Constant notice; the command carries a placeholder, not a value.',
  },
  'src/utils/interrupt-signals.ts': {
    sites: 3,
    why: "Constant notices; `opts.command` is cdkd's own command name.",
  },
  'src/deployment/deploy-engine/deploy-flow.ts': { sites: 1, why: 'Constant interrupt notice.' },
  'src/cli/commands/rollback/replay.ts': { sites: 1, why: 'Constant interrupt notice.' },
  'src/cli/commands/rollback-drop-failed.ts': { sites: 1, why: 'Constant interrupt notice.' },
  'src/cli/commands/export/interrupt-put-back.ts': { sites: 1, why: 'Constant interrupt notice.' },
  'src/cli/commands/destroy-runner/under-lock.ts': { sites: 1, why: 'Constant interrupt notice.' },
  'src/cli/commands/confirm-prompt.ts': {
    sites: 2,
    why: '`askQuestion` sanitizes its text first; the second call also takes an options argument.',
  },
  'src/state/lock-interrupt-guard.ts': {
    sites: 2,
    why:
      'A constant notice, and constant text around forceQuitRecoveryClause, which sanitizes each ' +
      'value it renders.',
  },
  'src/cli/commands/stack-lock-guard.ts': {
    sites: 2,
    why:
      'Constant text around forceQuitRecoveryClause, which sanitizes each value it renders and ' +
      'withholds the command when sanitizing altered one.',
  },
  'src/cli/commands/destroy-runner/preflight.ts': {
    sites: 2,
    why:
      'Every interpolated value is displayStackName / describeStack output; the file is in the ' +
      'integ-destroy gate scope.',
  },
  'src/cli/commands/local-profile-credentials-file.ts': {
    sites: 1,
    why:
      'The exit-time notice that a credentials file survived: a constant sentence around a ' +
      'displayIdent-ed path, written with writeSync because it runs in an exit listener.',
  },
  'src/cli/commands/local-start-api/command.ts': {
    sites: 3,
    why:
      'Server banners from formatServerListeningBanner, whose `label` is a template value, and a ' +
      'constant line.',
  },
};

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkTsFiles(full, out);
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

function scan(): { raw: Record<string, number>; sanitized: number } {
  const raw: Record<string, number> = {};
  let sanitized = 0;
  for (const file of walkTsFiles(SRC_ROOT)) {
    const text = readFileSync(file, 'utf-8');
    for (const match of [...text.matchAll(SINK), ...text.matchAll(WRITE_SYNC)]) {
      if (isSanitizedCall(text, match.index + match[0].length)) {
        sanitized++;
        continue;
      }
      const rel = relative(REPO_ROOT, file).split(sep).join('/');
      raw[rel] = (raw[rel] ?? 0) + 1;
    }
  }
  return { raw, sanitized };
}

describe('direct terminal sinks in src/', () => {
  it('every unsanitized one is listed with a reason', () => {
    const expected = Object.fromEntries(Object.entries(RAW).map(([p, e]) => [p, e.sites]));
    expect(scan().raw).toEqual(expected);
  });

  it('holds LITERAL totals, so the table shrinking is visible on its own', () => {
    const { raw, sanitized } = scan();
    expect(Object.values(raw).reduce((a, b) => a + b, 0)).toBe(55);
    expect(Object.keys(RAW)).toHaveLength(26);
    expect(sanitized).toBe(17);
  });

  it('the scan sees each sink shape, and a sanitizer only counts when it is the whole argument', () => {
    const cases: ReadonlyArray<readonly [string, boolean]> = [
      ['process.stdout.write(`${x}`);', false],
      ['process.stderr.write(terminalSafe(x));', true],
      ['process.stderr.write(terminalSafe(`a)${b}`));', true],
      ['process.stdout.write(terminalSafe(a) + b);', false],
      ["console.error('x', y);", false],
      ['globalThis.console.log(y);', false],
      ['console.table(rows);', false],
      ['await rl.question(prompt);', false],
      ['await this.rl.question(prompt);', false],
      ['process.stdout.write(`${stringifyJsonPayload(x)}\\n`);', true],
      ['process.stdout.write(`${stringifyJsonLine(x)}${raw}\\n`);', false],
    ];
    for (const [line, sanitized] of cases) {
      const hits = [...line.matchAll(SINK)];
      expect(hits, line).toHaveLength(1);
      expect(isSanitizedCall(line, hits[0]!.index + hits[0]![0].length), line).toBe(sanitized);
    }
    expect([...'  // process.stdout.write(x);'.matchAll(SINK)]).toHaveLength(0);
  });

  it('sees writeSync to a terminal fd, and applies the same rule to its data argument', () => {
    const cases: ReadonlyArray<readonly [string, boolean]> = [
      ['writeSync(2, `${x}\\n`);', false],
      ['fs.writeSync(1, x);', false],
      ['writeSync(\n  process.stderr.fd,\n  terminalSafe(x)\n);', true],
      ['writeSync(process.stdout.fd, terminalSafe(a) + b);', false],
      ['writeSync(2, `${stringifyJsonLine(x)}\\n`);', true],
    ];
    for (const [line, sanitized] of cases) {
      const hits = [...line.matchAll(WRITE_SYNC)];
      expect(hits, line).toHaveLength(1);
      expect(isSanitizedCall(line, hits[0]!.index + hits[0]![0].length), line).toBe(sanitized);
    }
    expect([...'writeSync(fd, x);'.matchAll(WRITE_SYNC)]).toHaveLength(0);
    expect([...'  // writeSync(2, x);'.matchAll(WRITE_SYNC)]).toHaveLength(0);
  });

});
