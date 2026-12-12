/**
 * Renders `.codex/agents/<name>.toml` from `.claude/agents/<name>.md`.
 *
 * `.claude/agents/*.md` is the canonical reviewer definition; Codex reads custom
 * agents only as TOML (`name`, `description`, `developer_instructions`), so the
 * TOML is a generated copy. No `model` is written: a repo agent file must not
 * pick a model for every contributor, so each client inherits its session's.
 *
 *   vp run gen:codex-agents          # rewrite the TOML files
 *   vp run gen:codex-agents --check  # exit 1 on drift (also a unit test)
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');
export const CLAUDE_AGENTS_DIR = join(repoRoot, '.claude', 'agents');
export const CODEX_AGENTS_DIR = join(repoRoot, '.codex', 'agents');

/** Codex rejects an agent name outside this set; keeping it equal to Claude's keeps one name per reviewer. */
const NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** A TOML basic string. JSON's escapes (`\"`, `\\`, `\n`, `\uXXXX`) are all valid TOML. */
function tomlString(s: string): string {
  return JSON.stringify(s);
}

export function renderCodexAgent(markdown: string, file = '<input>'): { name: string; toml: string } {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(markdown);
  if (!m) throw new Error(`${file}: no YAML frontmatter`);
  const front = m[1]!;
  const field = (key: string): string => {
    const f = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(front);
    if (!f || !f[1]!.trim()) throw new Error(`${file}: frontmatter has no \`${key}\``);
    const v = f[1]!.trim();
    // Only a plain YAML scalar is read; a quoted or block one would be copied raw.
    if (/^['"|>]/.test(v)) throw new Error(`${file}: \`${key}\` must be a plain (unquoted, single-line) scalar`);
    return v;
  };
  const name = field('name');
  if (!NAME.test(name)) throw new Error(`${file}: agent name \`${name}\` is not a valid Codex agent name`);
  const description = field('description');
  const body = m[2]!.replace(/^\n+/, '');
  // A literal multi-line string carries the body byte-for-byte (no escapes),
  // and is the one form that cannot hold its own delimiter.
  if (body.includes("'''")) throw new Error(`${file}: body contains ''' and cannot be a TOML literal string`);
  const toml =
    `${HEADER}${name}.md by \`vp run gen:codex-agents\` -- edit that file, not this one.\n` +
    `name = ${tomlString(name)}\n` +
    `description = ${tomlString(description)}\n` +
    `developer_instructions = '''\n${body}'''\n`;
  return { name, toml };
}

const HEADER = '# GENERATED from .claude/agents/';
function isGenerated(path: string): boolean {
  return readFileSync(path, 'utf8').startsWith(HEADER);
}

/** Expected `<file name> -> content` for every Claude agent. */
export function expectedCodexAgents(): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of readdirSync(CLAUDE_AGENTS_DIR).filter((x) => x.endsWith('.md')).sort()) {
    const { name, toml } = renderCodexAgent(readFileSync(join(CLAUDE_AGENTS_DIR, f), 'utf8'), f);
    if (`${name}.md` !== f) throw new Error(`${f}: frontmatter name \`${name}\` differs from the file name`);
    out.set(`${name}.toml`, toml);
  }
  return out;
}

/** Drift between the generated set and `.codex/agents/` (stale, missing, or orphaned files). */
export function codexAgentDrift(): string[] {
  const expected = expectedCodexAgents();
  const present = existsSync(CODEX_AGENTS_DIR)
    ? readdirSync(CODEX_AGENTS_DIR).filter((x) => x.endsWith('.toml'))
    : [];
  const drift: string[] = [];
  for (const [f, toml] of expected) {
    const p = join(CODEX_AGENTS_DIR, f);
    if (!existsSync(p)) drift.push(`missing .codex/agents/${f}`);
    else if (readFileSync(p, 'utf8') !== toml) drift.push(`stale .codex/agents/${f}`);
  }
  for (const f of present) {
    if (!expected.has(f) && isGenerated(join(CODEX_AGENTS_DIR, f))) drift.push(`orphan .codex/agents/${f}`);
  }
  return drift;
}

function main(): void {
  if (process.argv.includes('--check')) {
    const drift = codexAgentDrift();
    if (drift.length) {
      console.error(`gen-codex-agents: drift -- run \`vp run gen:codex-agents\`:\n  ${drift.join('\n  ')}`);
      process.exit(1);
    }
    console.log('gen-codex-agents: OK');
    return;
  }
  const expected = expectedCodexAgents();
  mkdirSync(CODEX_AGENTS_DIR, { recursive: true });
  for (const f of readdirSync(CODEX_AGENTS_DIR)) {
    // Only this script's own output is removed; a hand-written agent stays.
    if (f.endsWith('.toml') && !expected.has(f) && isGenerated(join(CODEX_AGENTS_DIR, f))) {
      rmSync(join(CODEX_AGENTS_DIR, f));
    }
  }
  for (const [f, toml] of expected) writeFileSync(join(CODEX_AGENTS_DIR, f), toml);
  console.log(`Wrote ${expected.size} Codex agents to ${CODEX_AGENTS_DIR}`);
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) main();
