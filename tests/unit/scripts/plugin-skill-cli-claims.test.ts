import { describe, expect, it } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildProgram } from '../../../src/cli/program.js';
import {
  acceptedFlagsFor,
  collectCommandSpecs,
  joinContinuedLines,
  splitShellCommands,
  stripTrailingComment,
} from '../../../scripts/check-integ-cli-flags.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PLUGIN_SKILL = join(repoRoot, 'plugins', 'cdkd-skills', 'skills', 'cdkd', 'SKILL.md');

const specs = collectCommandSpecs(buildProgram());


function resolveCommand(words: string[]): string {
  const first = words[0] as string;
  if (words.length < 2) return first;
  const pair = words.join(' ');
  if (specs.has(pair)) return pair;
  // When the parent takes subcommands, return an unknown pair as is: falling back to the parent
  // makes every subcommand claim vacuous.
  const parent = specs.get(first);
  if (parent && parent.children.size > 0) return pair;
  return first;
}

interface Claim {
  command: string;
  flag: string | undefined;
  line: number;
  arm: 'fence' | 'inline';
}

function advertisedFlags(text: string): Claim[] {
  const out: Claim[] = [];
  let inFence = false;
  let fenceMarker = '';

  for (const { text: raw, line } of joinContinuedLines(text)) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(raw);
    if (fence) {
      const marker = fence[1] as string;
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker[0] === fenceMarker[0] && marker.length >= fenceMarker.length) {
        inFence = false;
      }
      continue;
    }

    const chunks = inFence ? [raw] : [...raw.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);

    for (const chunk of chunks) {
      for (const segment of splitShellCommands(stripTrailingComment(chunk))) {
        const invocation = /(?<![\w@/-])cdkd\s+([a-z][a-z-]*(?:\s+[a-z][a-z-]*)?)\b([^\n]*)/g;
        let m: RegExpExecArray | null;
        while ((m = invocation.exec(segment)) !== null) {
          const command = resolveCommand((m[1] as string).split(/\s+/));
          const flags = [...(m[2] as string).matchAll(/(?:^|[\s`'"(])(--[a-z][a-z0-9-]*)/g)].map(
            (f) => f[1] as string
          );
          const arm = inFence ? 'fence' : 'inline';
          if (flags.length === 0) out.push({ command, flag: undefined, line, arm });
          for (const flag of flags) out.push({ command, flag, line, arm });
        }
      }
    }
  }
  return out;
}

describe('the distributed plugin skill advertises only flags the CLI has', () => {
  const text = readFileSync(PLUGIN_SKILL, 'utf8');
  const claims = advertisedFlags(text);

  it('sees its input — the page really does advertise commands and flags', () => {
    expect(
      claims.filter((c) => c.flag !== undefined).length,
      'no `cdkd <command> --flag` invocations parsed out of the plugin skill; this test is ' +
        'asserting nothing. Either the page stopped documenting commands, or the extractor ' +
        'stopped matching.'
    ).toBeGreaterThanOrEqual(8);

    const commands = new Set(claims.map((c) => c.command));
    expect(
      commands.size,
      `only ${commands.size} distinct command(s) parsed (${[...commands].join(', ')}); the page ` +
        'documents several, so the extractor is seeing a fraction of its input.'
    ).toBeGreaterThanOrEqual(3);

    // The inline flag floor is deliberately low: most inline flags sit in one bullet block that
    // may be rewritten.
    for (const [arm, minClaims, minFlags] of [
      ['fence', 12, 8],
      ['inline', 12, 2],
    ] as const) {
      const fromArm = claims.filter((c) => c.arm === arm);
      expect(
        fromArm.length,
        `the ${arm} arm parsed ${fromArm.length} claim(s). Each arm reads a different shape ` +
          '(fenced blocks vs inline `code` spans) and an aggregate floor is satisfied by the ' +
          'other one alone, so a dead arm is invisible without this.'
      ).toBeGreaterThanOrEqual(minClaims);
      expect(
        fromArm.filter((c) => c.flag !== undefined).length,
        `the ${arm} arm parsed no FLAGS (it did parse ${fromArm.length} claims). A flagless ` +
          'claim still clears a claims-only floor, so flag extraction can die on one arm while ' +
          'every other floor passes.'
      ).toBeGreaterThanOrEqual(minFlags);
    }

    expect(specs.size, 'buildProgram() produced no command specs').toBeGreaterThanOrEqual(10);
  });

  it('every advertised flag exists on the command it is advertised for', () => {
    const unknown = claims.filter(({ command, flag }) => {
      if (flag === undefined) return false;
      if (!specs.has(command)) return false;
      return !acceptedFlagsFor(command, specs).has(flag);
    });

    expect(
      unknown.map((u) => `${PLUGIN_SKILL.slice(repoRoot.length + 1)}:${u.line} cdkd ${u.command} ${u.flag}`),
      'the distributed plugin skill advertises flags the CLI does not accept on those commands. ' +
        'An agent following the page hits `unknown option` (go-to-k/cdkd#2673). Fix the page: ' +
        'drop the flag, or attach it to a command that declares it.'
    ).toEqual([]);
  });

  it('every flag it names ANYWHERE exists somewhere in the CLI', () => {
    // Require a backtick span, which keeps fenced `npm install --global` out; match flags anywhere
    // inside it.
    const everyFlag = new Set(
      [...text.matchAll(/`[^`\n]*?(--[a-z][a-z0-9-]*)/g)].map((m) => m[1] as string)
    );
    expect(
      everyFlag.size,
      `only ${everyFlag.size} inline flag span(s) parsed; 23 are measured, so the extractor is ` +
        'seeing a fraction of its input.'
    ).toBeGreaterThanOrEqual(18);

    const everyKnownFlag = new Set<string>();
    for (const spec of specs.values()) for (const f of spec.longFlags) everyKnownFlag.add(f);
    const unknown = [...everyFlag].filter((f) => !everyKnownFlag.has(f));
    expect(
      unknown,
      `the plugin skill names flag(s) no cdkd command declares: ${unknown.join(', ')}. A flag ` +
        'removed or renamed in src leaves the page advertising it.'
    ).toEqual([]);
  });

  it('every command it names exists in the CLI', () => {
    const missing = [
      ...new Set(
        claims.filter(({ command }) => !specs.has(command)).map(({ command }) => command)
      ),
    ];
    expect(
      missing,
      `the plugin skill names cdkd command(s) that do not exist: ${missing.join(', ')}. A command ` +
        'removed or renamed in src leaves this page telling an agent to run it.'
    ).toEqual([]);
  });
});
