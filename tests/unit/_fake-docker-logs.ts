/**
 * Fake `docker` (POSIX-only): after `kill`, `logs -f` emits one late line, which a follower killed
 * without draining loses.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CONTAINER_STDOUT_TOKEN = 'lane2419-container-stdout:';
export const CONTAINER_STDERR_TOKEN = 'lane2419-container-stderr';
export const CONTAINER_LATE_TOKEN = 'lane4480-container-late-line';

export interface FakeDockerLogs {
  restore(): void;
}

export interface FakeDockerLogsOptions {
  neverEnds?: boolean;
  /**
   * Exits 1 like docker's "is not running" for an already-stopped container; the container still
   * counts as stopped.
   */
  killFails?: boolean;
  killHangs?: boolean;
}

export function installFakeDockerLogs(opts: FakeDockerLogsOptions = {}): FakeDockerLogs {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-lane2419-docker-'));
  const script = join(dir, 'docker');
  const killedMarker = (idVar: string): string => `${dir}/killed-${idVar}`;
  writeFileSync(
    script,
    [
      '#!/bin/sh',
      'case "$1" in',
      '  logs)',
      `    printf '%s%s' '${CONTAINER_STDOUT_TOKEN}' "$*"`,
      `    printf '%s' '${CONTAINER_STDERR_TOKEN}' 1>&2`,
      opts.neverEnds === true
        ? '    exec sleep 30'
        : [
            '    i=0',
            `    while [ ! -f "${killedMarker('$3')}" ]; do`,
            '      sleep 0.02',
            '      i=$((i + 1))',
            '      [ "$i" -ge 1500 ] && exit 0',
            '    done',
            `    printf '%s:%s' '${CONTAINER_LATE_TOKEN}' "$3"`,
            '    exit 0',
          ].join('\n'),
      '    ;;',
      opts.killHangs === true
        ? `  kill) exec sleep 30 ;;`
        : opts.killFails === true
        ? `  kill) : > "${killedMarker('$2')}"; echo "Error: container $2 is not running" 1>&2; exit 1 ;;`
        : `  kill) : > "${killedMarker('$2')}" ;;`,
      'esac',
      'exit 0',
      '',
    ].join('\n')
  );
  chmodSync(script, 0o755);
  const before = process.env['CDK_DOCKER'];
  process.env['CDK_DOCKER'] = script;
  return {
    restore(): void {
      if (before === undefined) delete process.env['CDK_DOCKER'];
      else process.env['CDK_DOCKER'] = before;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function waitForContainerOutput(
  seen: () => string,
  timeoutMs = 10_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = seen();
    if (text.includes(CONTAINER_STDOUT_TOKEN) && text.includes(CONTAINER_STDERR_TOKEN)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`fake container output never arrived; saw: ${JSON.stringify(seen())}`);
}
