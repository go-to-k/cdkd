import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';

export interface CommandSpec {
  path: string;
  longFlags: Set<string>;
  shortFlags: Set<string>;
  children: Set<string>;
}

export function collectCommandSpecs(program: Command): Map<string, CommandSpec> {
  const specs = new Map<string, CommandSpec>();

  const walk = (cmd: Command, path: string[]): void => {
    const longFlags = new Set<string>();
    const shortFlags = new Set<string>();

    // Commander matches long flags exactly (no derived `--no-` forms); `cmd.options` includes
    // hidden ones, unlike `--help`.
    for (const opt of cmd.options) {
      if (opt.long) longFlags.add(opt.long);
      if (opt.short) shortFlags.add(opt.short);
    }

    const children = new Set<string>();
    for (const sub of cmd.commands) {
      children.add(sub.name());
      for (const alias of sub.aliases()) children.add(alias);
    }

    // Commander's built-in help/version options are not in `cmd.options`.
    longFlags.add('--help');
    shortFlags.add('-h');
    if (path.length === 0) {
      longFlags.add('--version');
      shortFlags.add('-V');
    }

    specs.set(path.join(' '), { path: path.join(' '), longFlags, shortFlags, children });

    for (const sub of cmd.commands) {
      walk(sub, [...path, sub.name()]);
      for (const alias of sub.aliases()) {
        walk(sub, [...path, alias]);
      }
    }
  };

  walk(program, []);
  return specs;
}

export interface Invocation {
  line: number;
  commandPath: string;
  longFlags: string[];
  raw: string;
}

export function joinContinuedLines(content: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = [];
  const lines = content.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const startLine = i + 1;
    let text = lines[i]!;
    while (text.trimEnd().endsWith('\\') && i + 1 < lines.length) {
      text = `${text.trimEnd().slice(0, -1)} ${lines[++i]!}`;
    }
    out.push({ text, line: startLine });
  }

  return out;
}

/** Keep this permissive: a missed assignment silently mutes every invocation in that fixture. */
export function findCliVariables(content: string): Set<string> {
  const vars = new Set<string>();
  const assignment =
    /^\s*(?:export\s+|readonly\s+|declare\s+(?:-\w+\s+)?|local\s+)?([A-Za-z_][A-Za-z0-9_]*)=(["']?)(.*?)\2\s*(?:#.*)?$/gm;
  for (const m of content.matchAll(assignment)) {
    const rhs = m[3]!;
    if (!/cli\.js/.test(rhs)) continue;
    // A published, version-pinned cdkd binary must not be judged against today's option set.
    if (/node_modules\/@go-to-k\/cdkd/.test(rhs)) continue;
    vars.add(m[1]!);
  }
  return vars;
}

export function splitShellCommands(line: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: string | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;

    if (quote === '"' && ch === '\\' && i + 1 < line.length) {
      current += ch + line[++i]!;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }

    const two = line.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      parts.push(current);
      current = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|') {
      parts.push(current);
      current = '';
      continue;
    }
    if (ch === '&' && !/[>\d]/.test(line[i - 1] ?? '')) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);

  return parts.filter((p) => p.trim().length > 0);
}

export function stripTrailingComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
  }
  return line;
}

const KNOWN_SUBCOMMAND_START = /^[a-z][a-z0-9-]*$/;

const ENV_PREFIX = String.raw`(?:\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)|env(?:\s+-[iu]?\s*\S+)*)\s+)*`;
const CMD_START =
  String.raw`(?:^|[;&|(]|&&|\|\||\bif\b|\belif\b|\bthen\b|\bdo\b|\bwhile\b|\buntil\b|\$\()` +
  ENV_PREFIX;

function stripShellPunctuation(token: string): string {
  return token.replace(/[)\];&|"'`]+$/, '');
}

export function extractInvocations(content: string, specs: Map<string, CommandSpec>): Invocation[] {
  const cliVars = findCliVariables(content);
  const invocations: Invocation[] = [];

  for (const { text, line } of joinContinuedLines(content)) {
    const stripped = stripTrailingComment(text);

    for (const segment of splitShellCommands(stripped)) {
      let rest: string | null = null;

      const nodeMatch = new RegExp(
        `${CMD_START}\\s*node\\s+("[^"]*"|'[^']*'|\\S+)\\s+(.*)$`,
      ).exec(segment);
      if (nodeMatch) {
        const scriptToken = nodeMatch[1]!;
        const referencesCliVar = [...cliVars].some((v) =>
          new RegExp(`\\$\\{${v}\\}|\\$${v}\\b`).test(scriptToken),
        );
        if (/cli\.js/.test(scriptToken) || referencesCliVar) rest = nodeMatch[2]!;
      }

      if (rest === null) {
        for (const v of cliVars) {
          const varMatch = new RegExp(
            `${CMD_START}\\s*(?:"?\\$\\{${v}\\}"?|"?\\$${v}"?)\\s+(.*)$`,
          ).exec(segment);
          if (varMatch) {
            rest = varMatch[1]!;
            break;
          }
        }
      }
      if (rest === null) continue;

      const tokens = rest.split(/\s+/).map(stripShellPunctuation).filter(Boolean);
      if (tokens.length === 0) continue;

      const pathParts: string[] = [];
      let idx = 0;
      while (idx < tokens.length) {
        const token = tokens[idx]!;
        if (!KNOWN_SUBCOMMAND_START.test(token)) break;
        const parent = specs.get(pathParts.join(' '));
        if (!parent || !parent.children.has(token)) break;
        pathParts.push(token);
        idx++;
      }
      if (pathParts.length === 0) continue;

      const longFlags = tokens
        .slice(idx)
        .filter((t) => t.startsWith('--') && t !== '--')
        .map((t) => t.split('=')[0]!)
        .filter((t) => !t.includes('$'));

      invocations.push({
        line,
        commandPath: pathParts.join(' '),
        longFlags,
        raw: segment.trim(),
      });
    }
  }

  return invocations;
}

export interface Violation {
  fixture: string;
  line: number;
  commandPath: string;
  flag: string;
  declaredOn: string[];
  raw: string;
}

/** Commander subcommands also accept options declared on any ancestor command. */
export function acceptedFlagsFor(
  commandPath: string,
  specs: Map<string, CommandSpec>,
): Set<string> {
  const accepted = new Set<string>();
  const parts = commandPath === '' ? [] : commandPath.split(' ');

  for (let i = 0; i <= parts.length; i++) {
    const ancestor = parts.slice(0, i).join(' ');
    for (const flag of specs.get(ancestor)?.longFlags ?? []) accepted.add(flag);
  }

  return accepted;
}

export function lintScript(
  fixture: string,
  content: string,
  specs: Map<string, CommandSpec>,
): Violation[] {
  const violations: Violation[] = [];

  for (const inv of extractInvocations(content, specs)) {
    const spec = specs.get(inv.commandPath);
    if (!spec) continue;
    const accepted = acceptedFlagsFor(inv.commandPath, specs);

    for (const flag of inv.longFlags) {
      if (accepted.has(flag)) continue;

      const declaredOn = [...specs.entries()]
        .filter(([path, s]) => path !== '' && s.longFlags.has(flag))
        .map(([path]) => path)
        .sort();

      violations.push({
        fixture,
        line: inv.line,
        commandPath: inv.commandPath,
        flag,
        declaredOn,
        raw: inv.raw,
      });
    }
  }

  return violations;
}

export function lintFixtureTree(integRoot: string, specs: Map<string, CommandSpec>): Violation[] {
  return readdirSync(integRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(integRoot, e.name, 'verify.sh')))
    .flatMap((e) =>
      lintScript(e.name, readFileSync(join(integRoot, e.name, 'verify.sh'), 'utf8'), specs),
    );
}

export function formatViolation(v: Violation): string {
  const hint =
    v.declaredOn.length > 0
      ? `declared on: ${v.declaredOn.join(', ')} -- but NOT on \`${v.commandPath}\``
      : `not declared on any subcommand`;
  return `tests/integration/${v.fixture}/verify.sh:${v.line}\n  \`cdkd ${v.commandPath}\` does not accept \`${v.flag}\` (${hint})\n    ${v.raw}`;
}
