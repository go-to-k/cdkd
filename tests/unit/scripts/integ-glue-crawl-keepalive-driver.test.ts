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
 * `tests/integration/glue-update-hardening/verify.sh`'s Phase 3a crawl
 * helpers (issues #7398, #7646), executed against a stub `aws`.
 *
 * `crawl_start_until_running` is the RUNNING precondition: the script starts
 * the crawl and launches the destroy only once a read said RUNNING, so the
 * destroy's speed cannot decide whether the crawl runs at delete time. The
 * driver then runs in a background subshell during the destroy: it re-starts
 * the crawl on READY until the crawler's delete line appears, and must then
 * leave the crawler alone, since a restart after that line would re-start a
 * crawl the provider just stopped. It must also end on its own (stop file,
 * parent gone, budget), or a script killed without its cleanup leaves it
 * re-starting the crawler forever. Those are behaviours, so they are run
 * rather than grepped: the functions are extracted from the committed script,
 * with a stub `aws` on PATH. Nothing here talks to AWS.
 */

const VERIFY_SH = join(
  import.meta.dirname,
  '../../../tests/integration/glue-update-hardening/verify.sh'
);
const PRE_AT = '12:00:00';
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
          `${extractFunction('crawl_start_until_running')}\n` +
          `${extractFunction('crawl_delete_verdict')}\n` +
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

const DRIVER = (preAt: string, budget = ''): string =>
  `crawl_keepalive_driver "$D/log" ${JSON.stringify(DELETE_LINE)} "$D/ev" "$D/stop" ${JSON.stringify(preAt)}${budget === '' ? '' : ` ${budget}`}`;
const DELETE_ECHO = `echo ${JSON.stringify(`[GlueCrawlerProvider] ${DELETE_LINE}`)} >>"$D/log"`;

describe('verify.sh crawl_start_until_running (issue #7646)', () => {
  it(
    'starts the crawl and returns only after a read says RUNNING',
    () =>
      withSandbox((dir, run) => {
        const rc = run(
          `AT="$(crawl_start_until_running "$D/ev" 3)"\n` + `echo "$AT" >"$D/at"\n`
        );
        expect(rc).toBe(0);
        expect(startCalls(dir)).toBe(1);
        const at = readFileSync(join(dir, 'at'), 'utf8').trim();
        expect(at).toMatch(/^[0-9]{2}:[0-9]{2}:[0-9]{2}$/);
        expect(events(dir)).toEqual([
          expect.stringMatching(/^[0-9:]+ start-crawler pre-destroy$/),
          `${at} RUNNING pre-destroy`,
        ]);
      }),
    60_000
  );

  it(
    'fails, with no RUNNING event, when no read says RUNNING',
    () =>
      withSandbox((dir, run) => {
        // Every crawl ends at once: StartCrawler succeeds, each read is READY.
        writeFileSync(join(dir, 'instant-crawl'), '');
        const rc = run(
          `if crawl_start_until_running "$D/ev" 2 >/dev/null; then exit 3; fi\n`
        );
        expect(rc).toBe(0);
        const ev = events(dir);
        expect(ev.some((l) => / RUNNING pre-destroy$/.test(l))).toBe(false);
        expect(ev.at(-1)).toMatch(/ never-running pre-destroy \(last read READY\)$/);
      }),
    60_000
  );

  it(
    'fails at once when StartCrawler is refused',
    () =>
      withSandbox((dir, run) => {
        // Already RUNNING: the stub refuses StartCrawler.
        writeFileSync(join(dir, 'state'), 'RUNNING\n');
        const rc = run(
          `if crawl_start_until_running "$D/ev" 5 >/dev/null; then exit 3; fi\n`
        );
        expect(rc).toBe(0);
        const ev = events(dir);
        expect(ev).toHaveLength(1);
        expect(ev[0]).toMatch(/ start-crawler refused pre-destroy: CrawlerRunningException$/);
      }),
    60_000
  );
});

describe('verify.sh crawl_keepalive_driver (issues #7398, #7646)', () => {
  // The class #7398 and #7646 share: whether the crawl runs at delete time
  // must not depend on when the destroy's delete lands. Each case lands it at
  // a different point of the driver's life, the crawl having been read
  // RUNNING before the destroy; the last read before the delete must be
  // RUNNING in every one (verify.sh counts nothing else as RUNNING).
  it.each([
    {
      name: 'before the driver makes any read (a destroy faster than one get-crawler)',
      deleteFirst: true,
      script: '',
      starts: 0,
    },
    {
      name: 'while the first crawl is still running',
      deleteFirst: false,
      script: `sleep 2.5; ${DELETE_ECHO}\n`,
      starts: 0,
    },
    {
      name: 'after the crawl ended and the driver re-started it (a destroy slower than a crawl)',
      deleteFirst: false,
      script: `sleep 1; echo READY >"$D/state"\nsleep 3.5; ${DELETE_ECHO}\n`,
      starts: 1,
    },
  ])('a delete landing $name follows a RUNNING read', ({ deleteFirst, script, starts }) =>
    withSandbox((dir, run) => {
      writeFileSync(join(dir, 'state'), 'RUNNING\n');
      if (deleteFirst) writeFileSync(join(dir, 'log'), `[GlueCrawlerProvider] ${DELETE_LINE}\n`);
      const rc = run(
        `${DRIVER(PRE_AT)} &\n` +
          `P=$!; echo "$P" >"$D/pid"\n` +
          script +
          // The provider's stop settles to READY: no restart may follow.
          `echo READY >"$D/state"\n` +
          `sleep 2; wait "$P"\n`
      );
      expect(rc).toBe(0);
      expect(startCalls(dir)).toBe(starts);
      expect(readFileSync(join(dir, 'state'), 'utf8').trim()).toBe('READY');
      const ev = events(dir);
      expect(ev.some((l) => / delete-reached$/.test(l))).toBe(true);
      expect(ev.at(-1)).toMatch(/^last-read [0-9:]+ RUNNING$/);
    }),
    60_000
  );

  it(
    'with no pre-destroy RUNNING read, a delete before any read leaves last-read none',
    () =>
      withSandbox((dir, run) => {
        // The precondition removed: nothing the driver read says RUNNING, so
        // verify.sh's assertion must report the timing miss.
        writeFileSync(join(dir, 'log'), `[GlueCrawlerProvider] ${DELETE_LINE}\n`);
        const rc = run(`${DRIVER('')}\n`);
        expect(rc).toBe(0);
        expect(startCalls(dir)).toBe(0);
        expect(events(dir)).toEqual([
          expect.stringMatching(/ delete-reached$/),
          'last-read none none',
        ]);
      }),
    60_000
  );

  it(
    'does not re-start a READY crawl it read after the delete line landed',
    () =>
      withSandbox((dir, run) => {
        writeFileSync(join(dir, 'delete-on-read'), '');
        const rc = run(`${DRIVER('', '10')}\n`);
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
    'stop_crawl_driver lets an in-flight aws call finish, then reaps the driver',
    () =>
      withSandbox((dir, run) => {
        // Every read takes 2 s, so the stop lands mid-call: a plain kill would
        // orphan that call's process.
        writeFileSync(join(dir, 'state'), 'RUNNING\n');
        writeFileSync(join(dir, 'slow-read'), '');
        const rc = run(
          `CRAWL_STOP="$D/stop"\n` +
            `${DRIVER(PRE_AT)} &\n` +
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
    'ends on the stop file',
    () =>
      withSandbox((dir, run) => {
        writeFileSync(join(dir, 'state'), 'RUNNING\n');
        const rc = run(
          `${DRIVER(PRE_AT)} &\n` +
            `P=$!; echo "$P" >"$D/pid"\nsleep 1; touch "$D/stop"; wait "$P"\n`
        );
        expect(rc).toBe(0);
        expect(events(dir).at(-1)).toMatch(/ stopped$/);
        expect(startCalls(dir)).toBe(0);
      }),
    60_000
  );

  it(
    'ends when its budget runs out',
    () =>
      withSandbox((dir, run) => {
        writeFileSync(join(dir, 'state'), 'RUNNING\n');
        expect(run(`${DRIVER(PRE_AT, '2')}\n`)).toBe(0);
        expect(events(dir).at(-1)).toMatch(/ budget-exhausted$/);
      }),
    60_000
  );

  it(
    'ends once the script that started it is gone',
    () =>
      withSandbox((dir, run) => {
        // The harness exits at once, as a SIGKILLed verify.sh would, without
        // touching the stop file. Every crawl ends at once, so a driver that
        // keeps going would start it on every iteration.
        writeFileSync(join(dir, 'instant-crawl'), '');
        const rc = run(`${DRIVER('')} >/dev/null 2>&1 &\n` + `echo $! >"$D/pid"\n`);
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

describe('verify.sh crawl_delete_verdict (issues #6752, #7398, #7646)', () => {
  const verdict = (evLines: string[], seen: 'yes' | 'no') =>
    withSandbox((dir, run) => {
      writeFileSync(join(dir, 'ev'), evLines.map((l) => `${l}\n`).join(''));
      const rc = run(
        `if crawl_delete_verdict "$D/ev" ${seen} 2>"$D/err"; then echo 0 >"$D/rc"; else echo 1 >"$D/rc"; fi\n`
      );
      expect(rc).toBe(0);
      return {
        rc: readFileSync(join(dir, 'rc'), 'utf8').trim(),
        err: readFileSync(join(dir, 'err'), 'utf8'),
      };
    });
  const PRE = ['12:00:00 start-crawler pre-destroy', '12:00:01 RUNNING pre-destroy'];

  it('passes on the provider stop line, whatever the events say', () => {
    expect(verdict([], 'yes')).toEqual({ rc: '0', err: '' });
  });

  it('reports a missing RUNNING precondition as the timing miss', () => {
    const v = verdict(['12:00:02 READY', '12:00:03 delete-reached', 'last-read 12:00:02 READY'], 'no');
    expect(v.rc).toBe('1');
    expect(v.err).toContain('FAIL: issues #7398/#7646 — no read of the crawler RUNNING');
  });

  it.each(['STOPPING', 'READY', 'start-crawler'])(
    'reports a last read of %s before the delete as a timing miss, not a provider regression',
    (state) => {
      const v = verdict(
        [...PRE, `12:00:50 ${state}`, '12:00:51 delete-reached', `last-read 12:00:50 ${state}`],
        'no'
      );
      expect(v.rc).toBe('1');
      expect(v.err).toContain(`FAIL: issue #7398 — the last crawler read before the delete was '${state}'`);
      expect(v.err).not.toContain('#6752');
    }
  );

  it('names how the driver ended when it wrote no last-read line', () => {
    const v = verdict([...PRE, '12:00:05 budget-exhausted'], 'no');
    expect(v.rc).toBe('1');
    expect(v.err).toContain("was 'none' (at driver ended: 12:00:05 budget-exhausted)");
  });

  it('reports a RUNNING last read with no stop line as the provider regression', () => {
    const v = verdict([...PRE, '12:00:03 delete-reached', 'last-read 12:00:01 RUNNING'], 'no');
    expect(v.rc).toBe('1');
    expect(v.err).toContain('FAIL: issue #6752 — DeleteCrawler was not refused as running');
  });
});
