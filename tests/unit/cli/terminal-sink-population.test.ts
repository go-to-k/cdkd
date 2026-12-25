import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';

/**
 * Every direct terminal write in src/ that bypasses the logger. Human text goes through
 * `writeStdout` / `writeStderr` (or `terminalSafe(...)` inline), a --json payload through
 * `stringifyJsonPayload` / `stringifyJsonLine`; anything else is listed here with its reason.
 * An aliased stream (`const out = process.stdout`) is invisible to this scan.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC_ROOT = join(REPO_ROOT, 'src');

const SINK =
  /^(?![ \t]*(?:\*|\/\/)).*?(?<![\w.$])(?:process\.(?:stdout|stderr)\.write|console\.(?:log|info|warn|error|debug)|[\w$]+\.question)\s*\(\s*/gm;
const SANITIZED_ARGUMENT = /^(?:terminalSafe\(|`\$\{stringifyJson(?:Payload|Line)\()/;

const RAW: Readonly<Record<string, { readonly sites: number; readonly why: string }>> = {
  'src/utils/logger.ts': {
    sites: 5,
    why: 'ConsoleLogger itself: every message is terminalSafe-d while it is formatted.',
  },
  'src/utils/aws-client-defaults.ts': {
    sites: 2,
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
  'src/local/ecs-task-runner/containers.ts': {
    sites: 2,
    why: "Container output bytes (the operator's code); the container-name prefix is displaySafe-d.",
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
  'src/cli/commands/bootstrap-destroy.ts': { sites: 1, why: 'Constant prompt.' },
  'src/cli/commands/gc/candidates.ts': { sites: 1, why: 'Constant prompt.' },
  'src/cli/commands/recreate-confirm-prompt.ts': { sites: 1, why: 'Constant prompt.' },
  'src/cli/commands/prefix-migration-check.ts': { sites: 1, why: 'Constant prompt.' },
  'src/cli/commands/stack-lock-guard.ts': {
    sites: 2,
    why:
      'forceQuitRecoveryClause renders every value itself and must see the RAW one to decide ' +
      'whether the command can be shown.',
  },
  'src/cli/commands/destroy-runner/preflight.ts': {
    sites: 3,
    why:
      'Every interpolated value is displayStackName / describeStack output; the file is in the ' +
      'integ-destroy gate scope.',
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
    for (const match of text.matchAll(SINK)) {
      if (SANITIZED_ARGUMENT.test(text.slice(match.index + match[0].length))) {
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
    expect(Object.values(raw).reduce((a, b) => a + b, 0)).toBe(56);
    expect(Object.keys(RAW)).toHaveLength(28);
    expect(sanitized).toBeGreaterThanOrEqual(19);
  });

  it('the scan sees each sink shape', () => {
    const sample = [
      'process.stdout.write(`${x}`);',
      'process.stderr.write(terminalSafe(x));',
      "console.error('x', y);",
      'await rl.question(prompt);',
      '  // process.stdout.write(x);',
      'process.stdout.write(`${stringifyJsonPayload(x)}\\n`);',
    ].join('\n');
    const hits = [...sample.matchAll(SINK)].map((m) =>
      SANITIZED_ARGUMENT.test(sample.slice(m.index + m[0].length))
    );
    expect(hits).toEqual([false, true, false, false, true]);
  });

});
