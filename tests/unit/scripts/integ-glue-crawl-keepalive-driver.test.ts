import { describe, it, expect } from 'vite-plus/test';
import {
  readFileSync,
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  chmodSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

/**
 * `tests/integration/glue-update-hardening/verify.sh`'s issue #7398 crawl
 * driver, executed against a stub `aws`.
 *
 * The driver runs in a background subshell during a real destroy: it starts
 * the crawler once the destroy prints its lock line, re-starts it on READY
 * until the crawler's delete line appears, and must then leave the crawler
 * alone, since a restart after that line would re-start a crawl the provider
 * just stopped. It must also end on its own (stop file, parent gone, budget),
 * or a script killed without its cleanup leaves it re-starting the crawler
 * forever. Those are behaviours, so they are run rather than grepped: both
 * functions are extracted from the committed script, with a stub `aws` on
 * PATH. Nothing here talks to AWS.
 */

const VERIFY_SH = join(
  import.meta.dirname,
  '../../../tests/integration/glue-update-hardening/verify.sh'
);
const HOOK = 'Acquiring lock for stack S';
const DELETE_LINE = 'Deleting Glue Crawler L: c';

/** One column-0 function, by brace matching, so an edit elsewhere cannot shift it. */
function extractFunction(name: string): string {
  const script = readFileSync(VERIFY_SH, 'utf8');
  const start = script.indexOf(`\n${name}() {`);
  expect(start).toBeGreaterThan(-1);
  const end = script.indexOf('\n}\n', start);
  expect(end).toBeGreaterThan(start);
  return script.slice(start + 1, end + 3);
}

function withSandbox<T>(fn: (dir: string, run: (body: string) => number | null) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-glue-crawl-driver-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const awsStub = join(bin, 'aws');
    // get-crawler prints the state file; start-crawler moves READY -> RUNNING
    // and refuses otherwise, recording every call.
    writeFileSync(
      awsStub,
      `#!/usr/bin/env bash\n` +
        `D=${JSON.stringify(dir)}\n` +
        `case "$2" in\n` +
        // With delete-on-read present, the delete line lands while the read is
        // in flight and the crawl has settled to READY: the window in which a
        // restart would re-start a crawl the provider just stopped.
        `  get-crawler)\n` +
        // With slow-read present, a read takes 2 s and records when it ends:
        // an in-flight call that stop_crawl_driver must let finish.
        `    if [ -e "$D/slow-read" ]; then sleep 2; echo done >>"$D/reads-done"; fi\n` +
        `    if [ -e "$D/delete-on-read" ]; then\n` +
        `      rm -f "$D/delete-on-read"; echo READY >"$D/state"\n` +
        `      echo ${JSON.stringify(`[GlueCrawlerProvider] ${DELETE_LINE}`)} >>"$D/log"\n` +
        `    fi\n` +
        `    cat "$D/state" ;;\n` +
        `  start-crawler)\n` +
        `    echo start >>"$D/calls"\n` +
        // instant-crawl: every crawl ends at once, so each read is READY again.
        `    if [ -e "$D/instant-crawl" ]; then exit 0; fi\n` +
        `    if [ "$(cat "$D/state")" = READY ]; then echo RUNNING >"$D/state"\n` +
        `    else echo 'CrawlerRunningException' >&2; exit 254; fi ;;\n` +
        `esac\n`
    );
    chmodSync(awsStub, 0o755);
    writeFileSync(join(dir, 'state'), 'READY\n');
    writeFileSync(join(dir, 'log'), '');
    writeFileSync(join(dir, 'ev'), '');
    const run = (body: string): number | null => {
      const harness = join(dir, 'harness.sh');
      writeFileSync(
        harness,
        `#!/usr/bin/env bash\nset -euo pipefail\nREGION=us-east-1\nCRAWLER_NAME=c\n` +
          `D=${JSON.stringify(dir)}\n` +
          `${extractFunction('crawl_keepalive_driver')}\n` +
          `${extractFunction('crawl_driver_should_end')}\n` +
          `${extractFunction('stop_crawl_driver')}\n` +
          body
      );
      return spawnSync('bash', [harness], {
        env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
        encoding: 'utf8',
        timeout: 20_000,
      }).status;
    };
    return fn(dir, run);
  } finally {
    // A background driver that never ended (a failing case) must not outlive
    // the test: every background start records its PID.
    killRecordedDriver(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}

function killRecordedDriver(dir: string): void {
  const pidFile = join(dir, 'pid');
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

const events = (dir: string): string[] =>
  readFileSync(join(dir, 'ev'), 'utf8').split('\n').filter(Boolean);
const startCalls = (dir: string): number =>
  existsSync(join(dir, 'calls'))
    ? readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean).length
    : 0;

/** Wait (bounded) for the driver whose PID the harness wrote to end. */
function awaitExit(dir: string, ms: number): boolean {
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8').trim());
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    spawnSync('sleep', ['0.2']);
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
  return false;
}

describe('verify.sh crawl_keepalive_driver (issue #7398)', () => {
  it(
    're-starts the crawl on READY after the hook, and not once the delete line is in the log',
    () =>
      withSandbox((dir, run) => {
        const rc = run(
          `crawl_keepalive_driver "$D/log" ${JSON.stringify(HOOK)} ${JSON.stringify(DELETE_LINE)} "$D/ev" "$D/stop" &\n` +
            `P=$!; echo "$P" >"$D/pid"\n` +
            // Before the hook: no start, whatever the state.
            `sleep 1.5; [ ! -e "$D/calls" ] || { echo 'started before the hook' >&2; exit 3; }\n` +
            `echo "x ${HOOK}..." >>"$D/log"\n` +
            // The crawl ends on its own: the driver must start it again.
            `sleep 3; echo READY >"$D/state"\n` +
            `sleep 3; echo "[GlueCrawlerProvider] ${DELETE_LINE}" >>"$D/log"\n` +
            // The provider's stop settles to READY: no restart may follow.
            `echo READY >"$D/state"\n` +
            `sleep 3; wait "$P"\n`
        );
        expect(rc).toBe(0);
        expect(startCalls(dir)).toBe(2);
        expect(readFileSync(join(dir, 'state'), 'utf8').trim()).toBe('READY');
        const ev = events(dir);
        expect(ev.some((l) => / hook$/.test(l))).toBe(true);
        expect(ev.some((l) => / delete-reached$/.test(l))).toBe(true);
        expect(ev.filter((l) => / start-crawler$/.test(l))).toHaveLength(2);
        expect(ev.at(-1)).toMatch(/^last-read [0-9:]+ (RUNNING|start-crawler)$/);
      }),
    60_000
  );

  it(
    'does not re-start a READY crawl it read after the delete line landed',
    () =>
      withSandbox((dir, run) => {
        writeFileSync(join(dir, 'log'), `x ${HOOK}...\n`);
        writeFileSync(join(dir, 'delete-on-read'), '');
        const rc = run(
          `crawl_keepalive_driver "$D/log" ${JSON.stringify(HOOK)} ${JSON.stringify(DELETE_LINE)} "$D/ev" "$D/stop" 10\n`
        );
        expect(rc).toBe(0);
        expect(startCalls(dir)).toBe(0);
        const ev = events(dir);
        expect(ev.some((l) => / READY after-delete$/.test(l))).toBe(true);
        expect(ev.some((l) => / delete-reached$/.test(l))).toBe(true);
        expect(ev.at(-1)).toBe('last-read none none');
      }),
    60_000
  );

  it(
    "stop_crawl_driver lets an in-flight aws call finish, then reaps the driver",
    () =>
      withSandbox((dir, run) => {
        // The hook is in the log and every read takes 2 s, so the stop lands
        // mid-call: a plain kill would orphan that call's process.
        writeFileSync(join(dir, 'log'), `x ${HOOK}...\n`);
        writeFileSync(join(dir, 'state'), 'RUNNING\n');
        writeFileSync(join(dir, 'slow-read'), '');
        const rc = run(
          `CRAWL_STOP="$D/stop"\n` +
            `crawl_keepalive_driver "$D/log" ${JSON.stringify(HOOK)} ${JSON.stringify(DELETE_LINE)} "$D/ev" "$D/stop" &\n` +
            `CRAWL_DRIVER_PID=$!; echo "$CRAWL_DRIVER_PID" >"$D/pid"\n` +
            `sleep 1; stop_crawl_driver\n` +
            `if kill -0 "$CRAWL_DRIVER_PID" 2>/dev/null; then echo 'driver alive after stop' >&2; exit 3; fi\n`
        );
        expect(rc).toBe(0);
        // The call in flight at the stop finished before stop_crawl_driver
        // returned, and the driver then ended through the stop file.
        expect(existsSync(join(dir, 'reads-done'))).toBe(true);
        expect(events(dir).at(-1)).toMatch(/ stopped$/);
      }),
    60_000
  );

  it(
    'ends on the stop file without starting anything',
    () =>
      withSandbox((dir, run) => {
        const rc = run(
          `crawl_keepalive_driver "$D/log" ${JSON.stringify(HOOK)} ${JSON.stringify(DELETE_LINE)} "$D/ev" "$D/stop" &\n` +
            `P=$!; echo "$P" >"$D/pid"\nsleep 1; touch "$D/stop"; wait "$P"\n`
        );
        expect(rc).toBe(0);
        expect(events(dir).at(-1)).toMatch(/ stopped$/);
        expect(startCalls(dir)).toBe(0);
      }),
    60_000
  );

  it(
    'ends when its budget runs out, before and after the hook',
    () =>
      withSandbox((dir, run) => {
        expect(
          run(
            `crawl_keepalive_driver "$D/log" ${JSON.stringify(HOOK)} ${JSON.stringify(DELETE_LINE)} "$D/ev" "$D/stop" 2\n`
          )
        ).toBe(0);
        expect(events(dir).at(-1)).toMatch(/ budget-exhausted$/);
        writeFileSync(join(dir, 'ev'), '');
        writeFileSync(join(dir, 'log'), `x ${HOOK}...\n`);
        expect(
          run(
            `crawl_keepalive_driver "$D/log" ${JSON.stringify(HOOK)} ${JSON.stringify(DELETE_LINE)} "$D/ev" "$D/stop" 3\n`
          )
        ).toBe(0);
        const ev = events(dir);
        expect(ev.some((l) => / hook$/.test(l))).toBe(true);
        expect(ev.at(-1)).toMatch(/ budget-exhausted$/);
      }),
    60_000
  );

  it(
    'ends once the script that started it is gone',
    () =>
      withSandbox((dir, run) => {
        // The harness exits at once, as a SIGKILLed verify.sh would, without
        // touching the stop file; the hook is already in the log, so a driver
        // that does not notice would start the crawler every second.
        // Every crawl ends at once, so a driver that keeps going would start
        // it on every iteration.
        writeFileSync(join(dir, 'log'), `x ${HOOK}...\n`);
        writeFileSync(join(dir, 'instant-crawl'), '');
        const rc = run(
          `crawl_keepalive_driver "$D/log" ${JSON.stringify(HOOK)} ${JSON.stringify(DELETE_LINE)} "$D/ev" "$D/stop" >/dev/null 2>&1 &\n` +
            `echo $! >"$D/pid"\n`
        );
        expect(rc).toBe(0);
        expect(awaitExit(dir, 10_000)).toBe(true);
        // At most the one start a driver mid-iteration can still issue: it
        // must not keep re-starting the crawler every second.
        expect(startCalls(dir)).toBeLessThanOrEqual(1);
        expect(events(dir).at(-1)).toMatch(/ parent-gone$/);
      }),
    60_000
  );
});
