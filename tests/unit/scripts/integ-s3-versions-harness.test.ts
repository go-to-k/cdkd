import { describe, it, expect, beforeAll, afterAll, vi } from 'vite-plus/test';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  chmodSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';

/**
 * The fake `aws` must apply `--query` PER PAGE like the real CLI, or the multi-page `length()`
 * trap is unreachable.
 */

const INTEG_ROOT = join(import.meta.dirname, '../../../tests/integration');
const HELPER_PATH = join(INTEG_ROOT, 's3-versions.sh');
/** Pinned to the system bash: macOS ships 3.2, the oldest version the helper must run on. */
const BASH = '/bin/bash';

const slowIt = (name: string, fn: () => void): void => {
  it(name, fn, 120_000);
};
// Spawning bash can exceed vitest's 5 s default under load; `slowIt` keeps its own larger bound.
vi.setConfig({ testTimeout: 60_000 });

interface StoreObject {
  Key: string;
  VersionId: string | null;
  IsLatest: boolean;
  IsDeleteMarker: boolean;
}

interface Store {
  objects: StoreObject[];
  pageSize: number;
  /** 1-based index of the list call that must fail; 0 means none. */
  failListOnCall: number;
  perObjectErrorKeys: string[];
  listCalls: number;
  deleteCalls: { op: string; Key: string; VersionId: string }[];
  failDeleteObjectKeys: string[];
}

const FAKE_AWS = `#!/usr/bin/env node
// Fake \`aws\` for the s3-versions.sh harness. Emulates ONLY the calls the
// helper makes, and emulates the CLI behaviours the helper's traps are about:
// per-page --query application, text output, and the flatten-projection quirk.
'use strict';
const { readFileSync, writeFileSync } = require('node:fs');

const STORE = process.env.S3V_STORE;
const argv = process.argv.slice(2);

function die(msg, code) {
  process.stderr.write(msg + '\\n');
  process.exit(code);
}
function loadStore() {
  return JSON.parse(readFileSync(STORE, 'utf8'));
}
function saveStore(s) {
  writeFileSync(STORE, JSON.stringify(s, null, 2));
}
function flag(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

// --- a JMESPath subset covering exactly the shapes this helper emits -------
// Plus the BROKEN twins the mutation probes need, so a probe can reintroduce a
// trap and be seen to fail.
function evalPred(pred, o) {
  return pred.split('&&').every(function (partRaw) {
    const part = partRaw.trim();
    let m = /^Key\\s*==\\s*'([^']*)'$/.exec(part);
    if (m) return o.Key === m[1];
    m = /^IsLatest\\s*==\\s*\\x60(true|false)\\x60$/.exec(part);
    if (m) return Boolean(o.IsLatest) === (m[1] === 'true');
    throw new Error('fake-aws: unsupported predicate: ' + part);
  });
}

function evalList(exprRaw, resp) {
  const expr = exprRaw.trim();
  let parenthesised = false;
  let m = /^\\(\\s*\\[Versions,\\s*DeleteMarkers\\]\\[\\]\\s*\\)([\\s\\S]*)$/.exec(expr);
  if (m) {
    parenthesised = true;
  } else {
    m = /^\\[Versions,\\s*DeleteMarkers\\]\\[\\]([\\s\\S]*)$/.exec(expr);
    if (!m) throw new Error('fake-aws: unsupported query: ' + expr);
  }
  let tail = m[1].trim();
  // \`[Versions, DeleteMarkers]\` builds a two-element list; a key AWS omitted
  // yields null there, and the \`[]\` flatten drops it.
  let items = [].concat(resp.Versions || [], resp.DeleteMarkers || []);

  const fm = /^\\[\\?([^\\]]*)\\]([\\s\\S]*)$/.exec(tail);
  if (fm) {
    tail = fm[2].trim();
    if (parenthesised) {
      items = items.filter(function (o) {
        return evalPred(fm[1], o);
      });
    } else {
      // MEASURED, not inferred: the helper's header records that the
      // unparenthesised flatten projection SWALLOWS the filter -- the CLI
      // reported 0 where the parenthesised form reported 347. Reproducing the
      // observation is what makes the parentheses testable.
      items = [];
    }
  }
  const flat = /^\\[\\]([\\s\\S]*)$/.exec(tail);
  if (flat) tail = flat[1].trim();

  if (tail === '.[Key,VersionId]' || tail === '.[Key, VersionId]') {
    return items.map(function (o) {
      return [o.Key, o.VersionId];
    });
  }
  if (tail === '') return items;
  throw new Error('fake-aws: unsupported query tail: ' + tail);
}

function evalQuery(query, page) {
  const versions = page.filter(function (o) {
    return !o.IsDeleteMarker;
  });
  const markers = page.filter(function (o) {
    return o.IsDeleteMarker;
  });
  // AWS OMITS the key entirely when the list is empty; that omission is what
  // the \`[]\` flatten has to cope with, so do not emit empty arrays.
  const resp = {};
  if (versions.length) resp.Versions = versions;
  if (markers.length) resp.DeleteMarkers = markers;

  const lm = /^length\\(([\\s\\S]*)\\)$/.exec(query.trim());
  if (lm) return { kind: 'scalar', value: evalList(lm[1], resp).length };
  return { kind: 'rows', value: evalList(query, resp) };
}

function chunk(arr, size) {
  if (arr.length === 0) return [[]];
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

const service = argv[0];
const verb = argv[1];
if (service !== 's3api') die('fake-aws: unsupported service ' + String(service), 2);

if (verb === 'list-object-versions') {
  const store = loadStore();
  store.listCalls = (store.listCalls || 0) + 1;
  saveStore(store);
  // KNOWN DIVERGENCE, recorded rather than emulated. The real CLI streams
  // page 1's rows to stdout and THEN exits non-zero when page 2 fails; this
  // fake dies before emitting anything. The helper treats both identically --
  // \`_s3v_rows\` captures stdout in a command substitution and discards it
  // whenever the exit status is non-zero, so partial output cannot reach the
  // delete path either way. Emulating the flush would add a second path to the
  // fake and change nothing it can detect.
  if (store.failListOnCall && store.listCalls === store.failListOnCall) {
    die(
      'An error occurred (SlowDown) when calling the ListObjectVersions operation: Please reduce your request rate.',
      254
    );
  }
  const prefix = flag('--prefix') || '';
  const query = flag('--query');
  const output = flag('--output');
  if (output !== 'text') {
    die('fake-aws: list-object-versions is only emulated for --output text (got ' + String(output) + ')', 2);
  }
  const matched = store.objects.filter(function (o) {
    return o.Key.indexOf(prefix) === 0;
  });
  // PER PAGE -- this is trap 3. Do not hoist the query out of this loop.
  const lines = [];
  chunk(matched, store.pageSize || 1000).forEach(function (page) {
    const r = evalQuery(query, page);
    if (r.kind === 'scalar') {
      lines.push(String(r.value));
    } else {
      r.value.forEach(function (row) {
        lines.push(
          row
            .map(function (v) {
              return v === null || v === undefined ? 'None' : String(v);
            })
            .join('\\t')
        );
      });
    }
  });
  // NOT \`process.exit(0)\` -- Node does not flush an async pipe write before
  // exiting, and a 2300-row listing came back TRUNCATED to 1515 rows. Top-level
  // \`return\` is valid in a CJS module and lets the stream drain.
  if (lines.length) process.stdout.write(lines.join('\\n') + '\\n');
  process.exitCode = 0;
  return;
}

if (verb === 'delete-objects') {
  const store = loadStore();
  if (flag('--output') !== 'json') {
    die('fake-aws: delete-objects must pin --output json (got ' + String(flag('--output')) + ')', 2);
  }
  const body = JSON.parse(flag('--delete'));
  const errors = [];
  // RECORD every requested deletion, before any filtering. Without this the
  // "skips a None version id" case could not tell "the helper refused to ask"
  // from "the store had nothing to remove" -- the fake dropped the row either
  // way, so deleting the helper's guard left the test green.
  store.deleteCalls = (store.deleteCalls || []).concat(
    body.Objects.map(function (o) {
      return { op: 'delete-objects', Key: o.Key, VersionId: String(o.VersionId) };
    })
  );
  body.Objects.forEach(function (o) {
    if ((store.perObjectErrorKeys || []).indexOf(o.Key) >= 0) {
      errors.push({ Key: o.Key, VersionId: o.VersionId, Code: 'AccessDenied' });
      return;
    }
    store.objects = store.objects.filter(function (v) {
      return !(v.Key === o.Key && String(v.VersionId) === String(o.VersionId));
    });
  });
  saveStore(store);
  // Quiet:true -> a fully successful call returns {} and lists ONLY failures.
  process.stdout.write(errors.length ? JSON.stringify({ Errors: errors }) + '\\n' : '{}\\n');
  process.exitCode = 0;
  return;
}

if (verb === 'delete-object') {
  const store = loadStore();
  const key = flag('--key');
  const vid = flag('--version-id');
  if ((store.failDeleteObjectKeys || []).indexOf(key) >= 0) {
    die('An error occurred (AccessDenied) when calling the DeleteObject operation', 254);
  }
  store.deleteCalls = (store.deleteCalls || []).concat([
    { op: 'delete-object', Key: key, VersionId: String(vid) },
  ]);
  store.objects = store.objects.filter(function (v) {
    return !(v.Key === key && String(v.VersionId) === String(vid));
  });
  saveStore(store);
  process.stdout.write('{}\\n');
  process.exitCode = 0;
  return;
}

die('fake-aws: unsupported verb ' + String(verb), 2);
`;

const DRIVER = `#!/bin/bash
set -u
. "\${HELPER}"
op="\$1"; shift
case "\${op}" in
  count)     s3_count_versions "\${BUCKET}" "\$1" "\${2:-all}" ;;
  purge)     s3_purge_prefix_versions "\${BUCKET}" "\$1" "\${2:-all}" ;;
  purge_key) s3_purge_key_versions "\${BUCKET}" "\$1" "\${2:-all}" ;;
  count_key) s3_count_key_versions "\${BUCKET}" "\$1" "\${2:-all}" ;;
  assert_key) s3_assert_key_versions_swept "\${BUCKET}" "\$1" "\${2:-noncurrent}" "\${3:-key teardown}" ;;
  assert)    s3_assert_versions_swept "\${BUCKET}" "\$1" "\${2:-teardown}" ;;
  prefix)    s3_stack_prefix "\$1" "\$2" ;;
  *) echo "driver: unknown op \${op}" >&2; exit 99 ;;
esac
`;

let workdir: string;

const SCRATCH_ROOT = process.env['CDKD_TEST_SCRATCH_DIR'] ?? tmpdir();

beforeAll(() => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  workdir = mkdtempSync(join(SCRATCH_ROOT, `cdkd-s3v-${process.pid}-`));
  process.stdout.write(`[s3-versions harness] scratch dir: ${workdir}\n`);
  mkdirSync(join(workdir, 'bin'), { recursive: true });
  writeFileSync(join(workdir, 'fake-aws.cjs'), FAKE_AWS);
  writeFileSync(
    join(workdir, 'bin', 'aws'),
    `#!/bin/sh\nexec "${process.execPath}" "${join(workdir, 'fake-aws.cjs')}" "$@"\n`
  );
  chmodSync(join(workdir, 'bin', 'aws'), 0o755);
  writeFileSync(join(workdir, 'driver.sh'), DRIVER);
});

afterAll(() => {
  if (workdir) rmSync(workdir, { recursive: true, force: true });
});

let storeSeq = 0;

function writeStore(objects: StoreObject[], opts: Partial<Store> = {}): string {
  const path = join(workdir, `store-${storeSeq++}.json`);
  const store: Store = {
    objects,
    pageSize: opts.pageSize ?? 1000,
    failListOnCall: opts.failListOnCall ?? 0,
    perObjectErrorKeys: opts.perObjectErrorKeys ?? [],
    listCalls: 0,
    deleteCalls: [],
    failDeleteObjectKeys: opts.failDeleteObjectKeys ?? [],
  };
  writeFileSync(path, JSON.stringify(store, null, 2));
  return path;
}

function readStore(path: string): Store {
  return JSON.parse(readFileSync(path, 'utf8')) as Store;
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Subtracts a control spawn because platforms and sandboxes inject variables into every child; do
 * not require an exact allow-list match.
 */
function leakedNames(
  actual: readonly string[],
  control: readonly string[],
  allowed: ReadonlySet<string>
): string[] {
  const platform = new Set(control);
  return actual.filter((n) => n !== '' && !platform.has(n) && !allowed.has(n)).sort();
}

/** Never derive this from `childEnv`'s output, or a leaked variable would allow itself. */
const PIN_NAMES = ['PATH', 'HOME', 'TMPDIR', 'BASH_ENV', 'ENV', 'LC_ALL', 'LANG', 'TZ'] as const;

const NON_PIN_ALLOWED = new Set(['S3V_STORE', 'HELPER', 'BUCKET', 'PWD', 'SHLVL', '_', 'OLDPWD']);

// Allow-list, never a `process.env` spread: ambient AWS_*, shell rc hooks and locale must not
// reach the helper.
function childEnv(extra: Record<string, string>): Record<string, string> {
  const pins: Record<string, string> = {
    PATH: `${join(workdir, 'bin')}:/usr/bin:/bin`,
    HOME: workdir,
    TMPDIR: workdir,
    BASH_ENV: '',
    ENV: '',
    LC_ALL: 'C',
    LANG: 'C',
    TZ: 'UTC',
  };
  for (const k of Object.keys(extra)) {
    if (k in pins) throw new Error(`childEnv: '${k}' would shadow a pinned variable`);
  }
  return { ...pins, ...extra };
}

function runBash(snippet: string, storePath: string, args: string[] = []): RunResult {
  const r = spawnSync(BASH, ['-c', snippet, '_', ...args], {
    env: childEnv({ S3V_STORE: storePath }),
    cwd: workdir,
    encoding: 'utf8',
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function run(storePath: string, args: string[], helper = HELPER_PATH): RunResult {
  const r = spawnSync(BASH, [join(workdir, 'driver.sh'), ...args], {
    env: childEnv({
      S3V_STORE: storePath,
      HELPER: helper,
      BUCKET: 'cdkd-state-000000000000',
    }),
    cwd: workdir,
    encoding: 'utf8',
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function versions(
  prefix: string,
  file: string,
  n: number,
  opts: { latestIsDeleteMarker?: boolean } = {}
): StoreObject[] {
  const out: StoreObject[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ Key: `${prefix}${file}`, VersionId: `v${i}`, IsLatest: false, IsDeleteMarker: false });
  }
  out.push({
    Key: `${prefix}${file}`,
    VersionId: `v${n}`,
    IsLatest: true,
    IsDeleteMarker: opts.latestIsDeleteMarker ?? false,
  });
  return out;
}

const P = 'cdkd/CdkdExample/us-east-1/';

describe('s3-versions.sh: the fake aws reproduces the measured real-AWS shapes', () => {
  const big: StoreObject[] = [];
  for (let i = 0; i < 1064; i++) {
    big.push({ Key: `${P}k${i % 9}.json`, VersionId: `v${i}`, IsLatest: false, IsDeleteMarker: i % 7 === 0 });
  }
  for (let i = 0; i < 125; i++) {
    big.push({ Key: `${P}k${i % 9}.json`, VersionId: `L${i}`, IsLatest: true, IsDeleteMarker: i % 5 === 0 });
  }

  slowIt('counts 1189 all / 1064 noncurrent over a multi-page prefix (header, 2026-08-20)', () => {
    const s = writeStore(big, { pageSize: 1000 });
    expect(run(s, ['count', P, 'all']).stdout.trim()).toBe('1189');
    const s2 = writeStore(big, { pageSize: 1000 });
    expect(run(s2, ['count', P, 'noncurrent']).stdout.trim()).toBe('1064');
    expect(1064 + 125).toBe(1189);
  });

  slowIt('is page-size independent for the ROW projection (auto-pagination is relied upon)', () => {
    for (const pageSize of [1, 7, 50, 999, 1000, 5000]) {
      const s = writeStore(big, { pageSize });
      expect(run(s, ['count', P, 'all']).stdout.trim(), `pageSize=${pageSize}`).toBe('1189');
    }
  });

  slowIt('reproduces trap 3: `length(...)` under --output text prints ONE NUMBER PER PAGE', () => {
    const s = writeStore(big, { pageSize: 1000 });
    const r = runBash(
      'aws s3api list-object-versions --bucket b --prefix "$1" --query "length(([Versions, DeleteMarkers][])[])" --output text',
      s,
      [P]
    );
    expect(r.stdout.trim().split('\n')).toEqual(['1000', '189']);
  });

  slowIt('reproduces the QUERY SHAPE finding: the unparenthesised flatten swallows the filter', () => {
    const s = writeStore(big, { pageSize: 1000 });
    const call = (q: string) =>
      runBash(
        'aws s3api list-object-versions --bucket b --prefix "$1" --query "$2" --output text | grep -c . || true',
        s,
        [P, q]
      ).stdout.trim();
    expect(call("([Versions, DeleteMarkers][])[?IsLatest==`false`][].[Key,VersionId]")).toBe('1064');
    expect(call("[Versions, DeleteMarkers][][?IsLatest==`false`][].[Key,VersionId]")).toBe('0');
  });
});

describe('s3-versions.sh: counting and sweeping', () => {
  it('zero versions counts 0 and the assertion passes', () => {
    const s = writeStore([]);
    const c = run(s, ['count', P, 'all']);
    expect(c.status).toBe(0);
    expect(c.stdout.trim()).toBe('0');
    expect(run(writeStore([]), ['assert', P]).status).toBe(0);
  });

  it('ONE version is counted and swept -- the exact off-by-one trap 2 produces', () => {
    const s = writeStore([{ Key: `${P}state.json`, VersionId: 'v0', IsLatest: true, IsDeleteMarker: false }]);
    expect(run(s, ['count', P, 'all']).stdout.trim()).toBe('1');
    expect(run(s, ['purge', P, 'all']).status).toBe(0);
    expect(readStore(s).objects).toEqual([]);
  });

  slowIt('many versions across several keys are swept to zero', () => {
    const objs = [
      ...versions(P, 'state.json', 40),
      ...versions(P, 'lock.json', 60),
      ...versions(P, 'rollback-journal.json', 3),
      ...versions(P, 'deployments/index.json', 5),
    ];
    const s = writeStore(objs, { pageSize: 1000 });
    expect(run(s, ['count', P, 'all']).stdout.trim()).toBe(String(objs.length));
    expect(run(s, ['purge', P, 'all']).status).toBe(0);
    expect(readStore(s).objects).toEqual([]);
    expect(run(s, ['assert', P]).status).toBe(0);
  });

  slowIt('sweeps across a FORCED page boundary (batching + pagination interact)', () => {
    const objs = versions(P, 'state.json', 2299);
    const s = writeStore(objs, { pageSize: 50 });
    expect(run(s, ['count', P, 'all']).stdout.trim()).toBe('2300');
    expect(run(s, ['purge', P, 'all']).status).toBe(0);
    expect(readStore(s).objects).toEqual([]);
  });

  it('the noncurrent/all split leaves the CURRENT entry alone, and `all` takes it', () => {
    const objs = versions(P, 'state.json', 5);
    const sn = writeStore(objs, {});
    expect(run(sn, ['count', P, 'noncurrent']).stdout.trim()).toBe('5');
    expect(run(sn, ['purge', P, 'noncurrent']).status).toBe(0);
    expect(readStore(sn).objects).toEqual([
      { Key: `${P}state.json`, VersionId: 'v5', IsLatest: true, IsDeleteMarker: false },
    ]);
    expect(run(sn, ['assert', P]).status).toBe(1);

    const sa = writeStore(objs, {});
    expect(run(sa, ['purge', P, 'all']).status).toBe(0);
    expect(readStore(sa).objects).toEqual([]);
  });

  it('DELETE-MARKER-LATEST: `all` removes the marker a noncurrent sweep would strand', () => {
    const objs = versions(P, 'state.json', 4, { latestIsDeleteMarker: true });
    const sn = writeStore(objs, {});
    expect(run(sn, ['purge', P, 'noncurrent']).status).toBe(0);
    const left = readStore(sn).objects;
    expect(left).toHaveLength(1);
    expect(left[0]!.IsDeleteMarker).toBe(true);
    expect(run(sn, ['assert', P]).status).toBe(1);
    expect(run(sn, ['assert', P]).stderr).toContain('delete marker(s) survive');

    const sa = writeStore(objs, {});
    expect(run(sa, ['purge', P, 'all']).status).toBe(0);
    expect(readStore(sa).objects).toEqual([]);
    expect(run(sa, ['assert', P]).status).toBe(0);
  });

  it('skips `None` (an ABSENT id) but deletes the literal "null" version', () => {
    // `None` is the CLI's text for an absent id; "null" is a real version id (written while
    // versioning was suspended).
    const s = writeStore([
      { Key: `${P}state.json`, VersionId: null, IsLatest: true, IsDeleteMarker: false },
      { Key: `${P}state.json`, VersionId: 'null', IsLatest: false, IsDeleteMarker: false },
      { Key: `${P}state.json`, VersionId: 'v1', IsLatest: false, IsDeleteMarker: false },
    ]);
    expect(run(s, ['purge', P, 'all']).status).toBe(0);
    const asked = readStore(s).deleteCalls;
    expect(
      asked.filter((c) => c.VersionId === 'None'),
      'the helper asked S3 to delete version id "None", which is an absent key, not an id'
    ).toEqual([]);
    expect(asked.map((c) => c.VersionId).sort()).toEqual(['null', 'v1']);
  });
});

describe('s3-versions.sh: scoping', () => {
  it('EXACT-KEY scoping does not take a sibling key under the same prefix', () => {
    const objs = [
      ...versions(P, 'state.json', 3),
      ...versions(P, 'state.json.bak', 3),
      ...versions(P, 'state.json.tmp', 2),
    ];
    const s = writeStore(objs);
    expect(run(s, ['purge_key', `${P}state.json`, 'all']).status).toBe(0);
    const left = readStore(s).objects.map((o) => o.Key);
    expect(left.filter((k) => k === `${P}state.json`)).toEqual([]);
    expect(left.filter((k) => k === `${P}state.json.bak`)).toHaveLength(4);
    expect(left.filter((k) => k === `${P}state.json.tmp`)).toHaveLength(3);
  });

  it('the stack prefix keeps CdkdFoo from matching CdkdFooBar', () => {
    const r = run(writeStore([]), ['prefix', 'CdkdFoo', 'us-east-1']);
    expect(r.stdout.trim()).toBe('cdkd/CdkdFoo/us-east-1/');
    const objs = [
      ...versions('cdkd/CdkdFoo/us-east-1/', 'state.json', 2),
      ...versions('cdkd/CdkdFooBar/us-east-1/', 'state.json', 2),
    ];
    const s = writeStore(objs);
    expect(run(s, ['purge', 'cdkd/CdkdFoo/us-east-1/', 'all']).status).toBe(0);
    expect(readStore(s).objects.every((o) => o.Key.startsWith('cdkd/CdkdFooBar/'))).toBe(true);
    expect(readStore(s).objects).toHaveLength(3);
  });

  it.each([
    ['whole bucket', ''],
    ['no cdkd/ root', 'foo/bar/'],
    ['no trailing slash', 'cdkd/CdkdFoo/us-east-1'],
    ['empty stack segment', 'cdkd//us-east-1/'],
    ['empty region segment', 'cdkd/CdkdFoo//'],
    ['stack only', 'cdkd/CdkdFoo/'],
  ])('refuses the malformed prefix (%s) and DELETES NOTHING', (_label, prefix) => {
    const objs = [...versions('cdkd/CdkdFoo/us-east-1/', 'state.json', 3)];
    const s = writeStore(objs);
    const purge = run(s, ['purge', prefix, 'all']);
    expect(purge.status).not.toBe(0);
    expect(readStore(s).objects).toHaveLength(4);
    const a = run(s, ['assert', prefix]);
    expect(a.status).toBe(1);
    expect(a.stderr).toContain('malformed prefix');
  });
});

describe('s3-versions.sh: the paths only reachable through s3_purge_key_versions', () => {
  it('purge_key noncurrent removes the historical versions and KEEPS the current one', () => {
    const objs = [...versions(P, 'state.json', 5), ...versions(P, 'state.json.bak', 2)];
    const s = writeStore(objs);
    expect(run(s, ['purge_key', `${P}state.json`, 'noncurrent']).status).toBe(0);
    const left = readStore(s).objects;
    expect(left.filter((o) => o.Key === `${P}state.json.bak`)).toHaveLength(3);
    const target = left.filter((o) => o.Key === `${P}state.json`);
    expect(target).toHaveLength(1);
    expect(target[0]!.IsLatest).toBe(true);
    expect(target[0]!.VersionId).toBe('v5');
  });

  it('purge_key noncurrent leaves a delete-marker-latest in place (mode really filters)', () => {
    const objs = versions(P, 'state.json', 3, { latestIsDeleteMarker: true });
    const s = writeStore(objs);
    expect(run(s, ['purge_key', `${P}state.json`, 'noncurrent']).status).toBe(0);
    const left = readStore(s).objects;
    expect(left).toHaveLength(1);
    expect(left[0]!.IsDeleteMarker).toBe(true);
    const sa = writeStore(objs);
    expect(run(sa, ['purge_key', `${P}state.json`, 'all']).status).toBe(0);
    expect(readStore(sa).objects).toEqual([]);
  });

  it('a key or version id carrying a quote falls back to single-object delete', () => {
    const quoted = `${P}state".json`;
    const s = writeStore([
      { Key: quoted, VersionId: 'v0', IsLatest: false, IsDeleteMarker: false },
      { Key: `${P}state.json`, VersionId: 'v1', IsLatest: false, IsDeleteMarker: false },
    ]);
    expect(run(s, ['purge', P, 'all']).status).toBe(0);
    const calls = readStore(s).deleteCalls;
    expect(calls.find((c) => c.Key === quoted)?.op).toBe('delete-object');
    expect(calls.find((c) => c.Key === `${P}state.json`)?.op).toBe('delete-objects');
    expect(readStore(s).objects).toEqual([]);
  });

  it('a failing single-object delete WARNs rather than passing in silence', () => {
    const quoted = `${P}state".json`;
    const s = writeStore([{ Key: quoted, VersionId: 'v0', IsLatest: false, IsDeleteMarker: false }], {
      failDeleteObjectKeys: [quoted],
    });
    const r = run(s, ['purge', P, 'all']);
    expect(r.stderr).toContain('single-object delete failed');
  });

  it('s3_purge_key_versions with an EMPTY key FAILs instead of sweeping the prefix', () => {
    const s = writeStore(versions(P, 'state.json', 3));
    const r = run(s, ['purge_key', '', 'all']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('s3_purge_key_versions needs a key');
    expect(readStore(s).objects).toHaveLength(4);
  });
});

describe('s3-versions.sh: the KEY-scoped count and assertion (shared keys)', () => {
  const IDX = 'cdkd/_index/us-east-1/exports.json';

  it('counts noncurrent versions of one key, ignoring siblings and the current object', () => {
    const objs = [
      ...versions(IDX, '', 4),
      ...versions('cdkd/_index/us-east-1/exports.json.bak', '', 3),
    ];
    const s = writeStore(objs);
    expect(run(s, ['count_key', IDX, 'noncurrent']).stdout.trim()).toBe('4');
    expect(run(s, ['count_key', IDX, 'all']).stdout.trim()).toBe('5');
  });

  it('the assertion DEFAULTS to noncurrent, so a live shared index passes', () => {
    const s = writeStore(versions(IDX, '', 3));
    expect(run(s, ['purge_key', IDX, 'noncurrent']).status).toBe(0);
    const r = run(s, ['assert_key', IDX]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('0 noncurrent versions');
    expect(readStore(s).objects).toHaveLength(1);
    expect(readStore(s).objects[0]!.IsLatest).toBe(true);
  });

  it('FAILS when historical versions survive', () => {
    const s = writeStore(versions(IDX, '', 3));
    const r = run(s, ['assert_key', IDX, 'noncurrent', 'exports-index teardown']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('3 noncurrent version(s) survive');
    expect(r.stderr).toContain('exports-index teardown');
  });

  it('FAILS rather than reading a failed LIST as zero', () => {
    const s = writeStore(versions(IDX, '', 3), { failListOnCall: 1 });
    const r = run(s, ['assert_key', IDX]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not count');
  });

  it('refuses an EMPTY key instead of counting the whole bucket', () => {
    const s = writeStore(versions(IDX, '', 3));
    const r = run(s, ['count_key', '', 'all']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('s3_count_key_versions needs a key');
  });
});

describe('s3-versions.sh: a listing failure must FAIL, never read as zero', () => {
  it('s3_count_versions returns non-zero (not "0") when the LIST itself fails', () => {
    const objs = versions(P, 'state.json', 9);
    const s = writeStore(objs, { failListOnCall: 1 });
    const r = run(s, ['count', P, 'all']);
    expect(r.status).not.toBe(0);
    expect(r.stdout.trim()).not.toBe('0');
    expect(r.stderr).toContain('could not list versions');
  });

  it('s3_assert_versions_swept FAILS the run rather than certifying an unverified sweep', () => {
    const s = writeStore(versions(P, 'state.json', 9), { failListOnCall: 1 });
    const r = run(s, ['assert', P, 'demo teardown']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not list object versions');
    expect(r.stderr).toContain('An unverified sweep is not a clean teardown');
  });

  it('a throttle mid-sweep aborts the purge instead of silently purging nothing', () => {
    const s = writeStore(versions(P, 'state.json', 9), { failListOnCall: 2 });
    const r = run(s, ['purge', P, 'all']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('could not list versions');
  });

  it('per-object DeleteObjects errors surface as a WARN and leave the assertion red', () => {
    const s = writeStore(versions(P, 'state.json', 2), { perObjectErrorKeys: [`${P}state.json`] });
    const r = run(s, ['purge', P, 'all']);
    expect(r.stderr).toContain('delete-objects reported per-object errors');
    expect(readStore(s).objects).toHaveLength(3);
    expect(run(s, ['assert', P]).status).toBe(1);
  });
});


describe('the harness is hermetic on every axis it could depend on', () => {
  it('records the interpreter it actually ran under (receipt, not an assertion)', () => {
    const r = runBash(
      'echo "shell=${BASH_VERSION:-<not bash>}"; echo "argv0=$0"; command -v awk mktemp',
      writeStore([])
    );
    process.stdout.write(`[s3-versions harness] interpreter: ${BASH}\n${r.stdout}`);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/\/awk/);
    expect(r.stdout).toMatch(/mktemp/);
  });

  it('PATH is pinned: a real `aws` earlier in the AMBIENT PATH cannot win', () => {
    const decoy = join(workdir, 'decoy');
    mkdirSync(decoy, { recursive: true });
    writeFileSync(join(decoy, 'aws'), '#!/bin/sh\necho "DECOY AWS" >&2\nexit 7\n');
    chmodSync(join(decoy, 'aws'), 0o755);
    const savedPath = process.env['PATH'];
    try {
      process.env['PATH'] = `${decoy}:${savedPath ?? ''}`;
      // Positive control: proves the decoy shadows `aws` on an inherited PATH; without it, no
      // DECOY output could just mean the decoy is not executable.
      const inherited = spawnSync('/bin/sh', ['-c', 'aws s3api list-object-versions'], {
        encoding: 'utf8',
      });
      expect(inherited.stderr, 'decoy is not actually shadowing aws — probe is inert').toContain(
        'DECOY AWS'
      );
      const s = writeStore(versions(P, 'state.json', 2));
      const r = run(s, ['count', P, 'all']);
      expect(r.stderr).not.toContain('DECOY AWS');
      expect(r.stdout.trim()).toBe('3');
    } finally {
      if (savedPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = savedPath;
    }
  });

  it('ambient AWS_* cannot change the helper behaviour it pins `--output` against', () => {
    const s = writeStore(versions(P, 'state.json', 4));
    const r = spawnSync(BASH, [join(workdir, 'driver.sh'), 'count', P, 'all'], {
      env: {
        ...childEnv({ S3V_STORE: s, HELPER: HELPER_PATH, BUCKET: 'b' }),
        AWS_DEFAULT_OUTPUT: 'yaml',
        AWS_PROFILE: 'nonexistent-profile',
        AWS_REGION: 'eu-central-1',
        AWS_DEFAULT_REGION: 'eu-central-1',
      },
      cwd: workdir,
      encoding: 'utf8',
    });
    expect((r.stdout ?? '').trim()).toBe('5');
  });

  it('HOME / BASH_ENV / ENV are pinned, so no dotfile can redefine `aws`', () => {
    writeFileSync(join(workdir, '.bashrc'), 'aws() { echo "RC AWS" >&2; return 9; }\n');
    writeFileSync(join(workdir, 'hostile-env.sh'), 'aws() { echo "BASH_ENV AWS" >&2; return 9; }\n');
    const s = writeStore(versions(P, 'state.json', 1));
    const r = run(s, ['count', P, 'all']);
    expect(r.stderr).not.toContain('RC AWS');
    expect(r.stderr).not.toContain('BASH_ENV AWS');
    expect(r.stdout.trim()).toBe('2');
  });

  it('cwd is pinned: the helper works from a directory that is not the repo', () => {
    const s = writeStore(versions(P, 'state.json', 3));
    expect(run(s, ['count', P, 'all']).stdout.trim()).toBe('4');
  });

  it('EVERY pinned variable is asserted from inside the child, not just listed', () => {
    const pins = childEnv({});
    const names = Object.keys(pins).sort();
    expect(names.length, 'childEnv pins nothing — the fence would be vacuous').toBeGreaterThanOrEqual(8);

    const script = names
      .map((n) => `printf '%s=%s\\n' ${JSON.stringify(n)} "\${${n}-<UNSET>}"`)
      .join('\n');
    const r = runBash(script, writeStore([]));
    expect(r.status).toBe(0);
    const seen = Object.fromEntries(
      r.stdout
        .trim()
        .split('\n')
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
    );
    for (const n of names) {
      expect(seen[n], `${n} is declared in childEnv but does not reach the child with its pinned value`).toBe(
        pins[n]
      );
    }
    const leakedAws = runBash('env | sed -n "s/^\\(AWS_[A-Z_]*\\)=.*/\\1/p" | sort', writeStore([]));
    expect(leakedAws.stdout.trim(), 'an AWS_* variable reached the child').toBe('');

    const NAMES_CMD = 'env | sed -n "s/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p" | sort';
    const envNames = (r: RunResult): string[] => r.stdout.trim().split('\n').filter((n) => n !== '');
    const control = spawnSync(BASH, ['-c', NAMES_CMD], {
      env: { PATH: '/usr/bin:/bin' },
      cwd: workdir,
      encoding: 'utf8',
    });
    expect(control.status, 'the control spawn failed, so the subtraction is unsound').toBe(0);
    const controlNames = envNames({
      status: control.status ?? -1,
      stdout: control.stdout ?? '',
      stderr: control.stderr ?? '',
    });
    expect(controlNames, 'control spawn reported no PATH — subtraction would be inert').toContain('PATH');

    const allowed = new Set<string>([...PIN_NAMES, ...NON_PIN_ALLOWED]);
    const leaked = leakedNames(envNames(runBash(NAMES_CMD, writeStore([]))), controlNames, allowed);
    expect(leaked, "a variable the PARENT carries reached the child — childEnv is not sealing it").toEqual(
      []
    );
  });

  it('the pin contract and childEnv agree (neither may drift from the other)', () => {
    expect(Object.keys(childEnv({})).sort()).toEqual([...PIN_NAMES].sort());
  });

  it('leakedNames: a supervisor injection is out of scope, a parent leak is not', () => {
    const SUPERVISOR = ['DYLD_INSERT_LIBRARIES', 'FSPY_PAYLOAD', '__CF_USER_TEXT_ENCODING'];
    const allowed = new Set(['PATH', 'HOME']);

    expect(
      leakedNames(['PATH', 'HOME', ...SUPERVISOR], ['PATH', ...SUPERVISOR], allowed)
    ).toEqual([]);

    expect(
      leakedNames(['PATH', 'HOME', 'AWS_PROFILE', ...SUPERVISOR], ['PATH', ...SUPERVISOR], allowed)
    ).toEqual(['AWS_PROFILE']);

    expect(
      leakedNames(
        ['PATH', 'HOME', 'AWS_REGION', 'NVM_DIR', 'EDITOR', ...SUPERVISOR],
        ['PATH', ...SUPERVISOR],
        allowed
      )
    ).toEqual(['AWS_REGION', 'EDITOR', 'NVM_DIR']);

    expect(leakedNames(['PATH', 'HOME', 'FSPY_PAYLOAD'], [], allowed)).toEqual(['FSPY_PAYLOAD']);
  });

  it('MEASURED NEGATIVE: the helper needs no `jq`, `python3`, or any clock', () => {
    const body = readFileSync(HELPER_PATH, 'utf8')
      .split('\n')
      .map((l) => l.replace(/(^|\s)#.*$/, ''))
      .join('\n');
    for (const tool of ['jq', 'python3', 'python', 'perl', 'date', 'gdate']) {
      expect(new RegExp(`(^|[|;&(\\s])${tool}\\b`).test(body), `helper now shells out to ${tool}`).toBe(
        false
      );
    }
    expect(/\$SECONDS|\$EPOCHSECONDS|\bdate\s+\+/.test(body)).toBe(false);
  });

  it('MEASURED NEGATIVE: the suite writes nothing outside its own scratch dir', () => {
    expect(workdir.startsWith(SCRATCH_ROOT)).toBe(true);
    for (const entry of readdirSync(workdir)) {
      expect(join(workdir, entry).startsWith(workdir)).toBe(true);
    }
    const s = writeStore(versions(P, 'state.json', 1));
    const r = runBash('. "$1"; echo "TMPDIR=${TMPDIR}"', s, [HELPER_PATH]);
    expect(r.stdout.trim()).toBe(`TMPDIR=${workdir}`);
  });
});

describe('s3-versions.sh: mutation probes reintroducing each documented trap', () => {
  /**
   * Replacements must be functions: in a replacement string, the `$'` in `IFS=$'\t'` splices in
   * the rest of the file.
   */
  function mutant(name: string, edit: (src: string) => string): string {
    const src = readFileSync(HELPER_PATH, 'utf8');
    const out = edit(src);
    expect(out, `mutation "${name}" did not change the helper -- the probe is vacuous`).not.toBe(src);
    const path = join(workdir, `mutant-${name}.sh`);
    writeFileSync(path, out);
    const syntax = spawnSync(BASH, ['-n', path], { encoding: 'utf8' });
    expect(syntax.status, `mutant "${name}" does not parse: ${syntax.stderr}`).toBe(0);
    return path;
  }

  const dropNewlineGuard = (s: string): string =>
    s.replace(/printf '%s\\n' "\$\{rows\}" \| _s3v_delete_rows/g, () => `printf '%s' "\${rows}" | _s3v_delete_rows`);
  const dropReadGuard = (s: string): string =>
    s.replace(
      /while IFS=\$'\\t' read -r key vid \|\| \[ -n "\$\{key\}" \]; do/,
      () => `while IFS=$'\\t' read -r key vid; do`
    );

  const ONE_VERSION: StoreObject[] = [
    { Key: `${P}state.json`, VersionId: 'v0', IsLatest: true, IsDeleteMarker: false },
  ];

  it('trap 2 (both guards removed): the LAST version is dropped -- 0 of 1 swept', () => {
    const m = mutant('trap2-both', (s) => dropReadGuard(dropNewlineGuard(s)));
    const s = writeStore(ONE_VERSION);
    const r = run(s, ['purge', P, 'all'], m);
    expect(r.status).toBe(0);
    expect(readStore(s).objects).toHaveLength(1);
    expect(run(s, ['assert', P], m).status).toBe(1);
  });

  it('trap 2 (newline guard alone) still sweeps -- proving the probe above needed BOTH', () => {
    const m = mutant('trap2-printf-only', dropNewlineGuard);
    const s = writeStore(ONE_VERSION);
    expect(run(s, ['purge', P, 'all'], m).status).toBe(0);
    expect(readStore(s).objects).toEqual([]);
  });

  it('trap 2 (read guard alone) still sweeps -- the other half of the same point', () => {
    const m = mutant('trap2-read-only', dropReadGuard);
    const s = writeStore(ONE_VERSION);
    expect(run(s, ['purge', P, 'all'], m).status).toBe(0);
    expect(readStore(s).objects).toEqual([]);
  });

  slowIt('trap 2 at scale: a 347-entry listing sweeps 346 with both guards gone', () => {
    const m = mutant('trap2-both-scale', (s) => dropReadGuard(dropNewlineGuard(s)));
    const objs = versions(P, 'state.json', 346);
    expect(objs).toHaveLength(347);
    const s = writeStore(objs, { pageSize: 1000 });
    expect(run(s, ['purge', P, 'all'], m).status).toBe(0);
    expect(readStore(s).objects).toHaveLength(1);
  });

  slowIt('trap 3 (length() instead of row counting): a multi-page count is not a number', () => {
    const m = mutant('trap3-length', (s) =>
      s.replace(
        /rows="\$\(_s3v_rows "\$\{bucket\}" "\$\{prefix\}" "\$\(_s3v_prefix_query "\$\{mode\}"\)"\)" \|\| return 1\n  printf '%s\\n' "\$\{rows\}" \| awk 'NF\{n\+\+\} END\{print n\+0\}'/,
        () =>
          `rows="$(_s3v_rows "\${bucket}" "\${prefix}" "length(([Versions, DeleteMarkers][])[])")" || return 1\n  printf '%s\\n' "\${rows}"`
      )
    );
    const objs = versions(P, 'state.json', 1188);
    expect(objs).toHaveLength(1189);
    const s = writeStore(objs, { pageSize: 1000 });
    expect(run(s, ['count', P, 'all']).stdout.trim()).toBe('1189');
    const bad = run(s, ['count', P, 'all'], m);
    expect(bad.stdout.trim()).not.toBe('1189');
    expect(bad.stdout.trim().split('\n')).toEqual(['1000', '189']);
    // Exit 0 is the vacuous green being shown. Do not match stderr wording: it differs between
    // shells.
    const badAssert = run(s, ['assert', P], m);
    expect(badAssert.status).toBe(0);
    expect(badAssert.stdout).toContain('OK:');
    expect(badAssert.stdout).toContain('0 surviving object versions');
    expect(
      badAssert.stderr.trim(),
      'no shell accepts a two-line value as an integer, so it must have complained'
    ).not.toBe('');
    const goodAssert = run(s, ['assert', P]);
    expect(goodAssert.status).toBe(1);
    expect(goodAssert.stderr).toContain('1189 object version(s)/delete marker(s) survive');
  });

  it('trap 1 backstop: the assertion is the only thing that makes a partial sweep loud', () => {
    const s = writeStore(versions(P, 'state.json', 30));
    const r = run(s, ['assert', P, 'sibling key teardown']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('31 object version(s)/delete marker(s) survive');
    expect(r.stderr).toContain('sibling key teardown');
    expect(r.stderr).toContain('list-object-versions');
  });
});

interface Fixture {
  name: string;
  script: string;
}

/**
 * Backslash continuations must be joined, or a destroy and its `| tail || true` land on different
 * lines and neither matches.
 */
function logicalLines(script: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = [];
  let buf = '';
  let start = 0;
  script.split('\n').forEach((l, i) => {
    if (buf === '') start = i + 1;
    if (/\\$/.test(l)) {
      buf += l.replace(/\\$/, ' ');
      return;
    }
    out.push({ text: buf + l, line: start });
    buf = '';
  });
  if (buf !== '') out.push({ text: buf, line: start });
  return out;
}

const uncomment = (text: string): string => text.replace(/(^|\s)#.*$/, '');

const CDKD_INVOCATION_MARKERS = [
  /\$\{?(CDKD|CLI|LOCAL_DIST)\}?\b/,
  /\bcdkd\b/,
  /dist\/cli\.js/,
] as const;

function stripQuoted(code: string): string {
  // Strip single-quoted spans first: double-first mis-pairs quotes inside jq programs.
  return code.replace(/'(?:[^'\\]|\\.)*'/g, ' ').replace(/"(?:[^"\\]|\\.)*"/g, ' ');
}

function looksLikeDestroyInvocation(text: string): boolean {
  const code = uncomment(text);
  if (code.trim() === '') return false;
  if (/^\s*(echo|printf)\b/.test(code)) return false;
  // Not `\bdestroy\b`, which also matches `destroy-blocked.log` and jq's `"destroy"`.
  return /(^|\s)destroy(\s|$)/.test(stripQuoted(code));
}

function isCdkdDestroy(text: string): boolean {
  if (!looksLikeDestroyInvocation(text)) return false;
  const code = uncomment(text);
  return CDKD_INVOCATION_MARKERS.some((re) => re.test(code));
}

/**
 * `cdk destroy` is the AWS CDK CLI, not cdkd: its status says nothing about whether cdkd state is
 * still needed.
 */
const NON_CDKD_DESTROY = /(^|\s)(npx\s+)?cdk\s+destroy\b/;

function swallowsStatus(text: string): boolean {
  const code = uncomment(text);
  return /\|[^|]/.test(code) || /\|\|\s*true\s*$/.test(code);
}

function capturedStatusVar(text: string): string | undefined {
  // Keep the two spellings separate: optional braces would also accept `$PIPESTATUS[0]`, which is
  // a different expansion.
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(?:\$\{PIPESTATUS\[0\]\}|\$\?)\s*$/.exec(uncomment(text));
  return m ? m[1] : undefined;
}

const capturesPipestatus = (text: string): boolean => /=\$\{PIPESTATUS\[0\]\}/.test(uncomment(text));

function nextExecuting(
  body: { text: string; line: number }[],
  idx: number
): { text: string; line: number } | undefined {
  for (let i = idx + 1; i < body.length; i++) {
    const c = uncomment(body[i]!.text).trim();
    if (c !== '') return body[i];
  }
  return undefined;
}

function cleanupBody(lines: { text: string; line: number }[]): { text: string; line: number }[] | undefined {
  const start = lines.findIndex((l) => /^\s*cleanup\(\)\s*\{/.test(l.text));
  if (start < 0) return undefined;
  let depth = 1;
  for (let i = start + 1; i < lines.length; i++) {
    const c = uncomment(lines[i]!.text);
    if (/^\s*\}\s*$/.test(c)) {
      depth -= 1;
      if (depth === 0) return lines.slice(start, i);
      continue;
    }
    if (/\{\s*$/.test(c)) depth += 1;
  }
  return lines.slice(start);
}

function enclosingGuard(
  body: { text: string; line: number }[],
  idx: number
): { text: string; idx: number } | undefined {
  let depth = 0;
  for (let i = idx - 1; i >= 0; i--) {
    const c = uncomment(body[i]!.text);
    if (/^\s*fi\b/.test(c)) {
      depth += 1;
      continue;
    }
    if (/^\s*if\s/.test(c)) {
      if (depth === 0) return { text: c, idx: i };
      depth -= 1;
      continue;
    }
    if (depth === 0 && /^\s*el(se\b|if\s)/.test(c)) return { text: c, idx: i };
  }
  return undefined;
}

interface DestroyRecord {
  readonly line: number;
  readonly varName: string;
  readonly captureLine: number;
}

// Only `cleanup()` is judged: it runs under `set +e`, while success-path purges are already
// protected by `set -e`.
function purgeModeViolations(name: string, script: string): string[] {
  const body = cleanupBody(logicalLines(script));
  if (body === undefined) return [];
  const allPurges = body.filter((l) => /s3_purge_prefix_versions[^\n]*\ball\b/.test(uncomment(l.text)));
  if (allPurges.length === 0) return [];

  const out: string[] = [];
  const destroys: DestroyRecord[] = [];

  for (const [idx, l] of body.entries()) {
    if (!looksLikeDestroyInvocation(l.text)) continue;
    if (NON_CDKD_DESTROY.test(uncomment(l.text))) continue;
    if (!isCdkdDestroy(l.text)) {
      out.push(
        `${name}/verify.sh:${l.line}: cleanup() purges in 'all' mode and this line invokes a destroy, but ` +
          `isCdkdDestroy() does not RECOGNISE the spelling, so its exit status would go unchecked. ` +
          `Extend CDKD_INVOCATION_MARKERS rather than editing the fixture's guard.`
      );
      continue;
    }
    // Only comments and blanks may sit before the capture; any executed command overwrites
    // PIPESTATUS.
    const next = nextExecuting(body, idx);
    const v = next ? capturedStatusVar(next.text) : undefined;
    if (v === undefined) {
      out.push(
        `${name}/verify.sh:${l.line}: cleanup() purges in 'all' mode, but this cdkd destroy's exit status is ` +
          `never captured. Add \`destroy_rc=\${PIPESTATUS[0]}\` on the next line and gate the purge MODE on it. ` +
          `Gating on the SCRIPT's rc lets a run that passed every assertion and then FAILED to destroy take the ` +
          `'all' branch, deleting the state.json a later \`cdkd state destroy\` needs. ` +
          `See tests/integration/s3-versions.sh -> "MODE matters".`
      );
      continue;
    }
    if (swallowsStatus(l.text) && !capturesPipestatus(next!.text)) {
      out.push(
        `${name}/verify.sh:${next!.line}: '${v}=$?' after a PIPED destroy reads the status of the LAST stage ` +
          `of the pipe (tail), not the destroy -- which is the very thing that hid the failure. ` +
          `Use \${PIPESTATUS[0]}.`
      );
      continue;
    }
    destroys.push({ line: l.line, varName: v, captureLine: next!.line });
  }
  if (out.length > 0) return out;

  if (destroys.length === 0) {
    return [
      `${name}/verify.sh: cleanup() purges in 'all' mode but no cdkd destroy invocation was RECOGNISED ` +
        `in it. Either the teardown really is missing, or this fixture spells the invocation in a way ` +
        `isCdkdDestroy() does not know yet — extend CDKD_INVOCATION_MARKERS rather than editing the guard.`,
    ];
  }

  const byVar = new Map<string, DestroyRecord>();
  for (const d of destroys) {
    const prev = byVar.get(d.varName);
    if (prev !== undefined) {
      out.push(
        `${name}/verify.sh:${prev.line}: this destroy's exit status is CLOBBERED before any guard reads it — ` +
          `the destroy at line ${d.line} captures into the SAME variable \`${d.varName}\` at line ` +
          `${d.captureLine}, so only the LAST destroy's status survives. Give each destroy its own variable ` +
          `(e.g. \`consumer_destroy_rc\` / \`producer_destroy_rc\`) and read every one of them in the guard.`
      );
    }
    byVar.set(d.varName, d);
  }
  if (out.length > 0) return out;

  const firstGuard = enclosingGuard(body, body.indexOf(allPurges[0]!));

  // `aws s3 rm` above the guard turns live state.json noncurrent (delete marker), so the
  // `noncurrent` purge then deletes it.
  if (firstGuard !== undefined && firstGuard.idx > 0) {
    for (const l of body.slice(0, firstGuard.idx)) {
      const code = uncomment(l.text);
      if (!/aws\s+s3\s+rm\b/.test(code)) continue;
      if (!/cdkd\//.test(code) && !/STATE_BUCKET/.test(code)) continue;
      out.push(
        `${name}/verify.sh:${l.line}: this \`aws s3 rm\` over a cdkd prefix runs UNCONDITIONALLY, above the ` +
          `purge-mode branch. It writes a delete marker over the live state.json, demoting it to a NONCURRENT ` +
          `version that the 'noncurrent' arm then deletes -- so the safe mode is inert and the failure path ` +
          `loses the record a later \`cdkd state destroy\` needs. Move it inside the success branch.`
      );
    }
  }
  if (out.length > 0) return out;

  for (const purge of allPurges) {
    const guard = enclosingGuard(body, body.indexOf(purge));
    const guardText = guard?.text ?? '';
    const unread = destroys.filter((d) => !new RegExp(`\\b${d.varName}\\b`).test(guardText));
    if (guard === undefined || unread.length > 0) {
      out.push(
        `${name}/verify.sh:${purge.line}: this 'all'-mode purge inside cleanup() ` +
          `${guard === undefined ? 'is not inside any if/else block at all' : `does not read every destroy's status (unread: ${unread.map((d) => `${d.varName} (destroy at line ${d.line})`).join(', ')})`} ` +
          `(guard: ${guardText.trim() || '<none>'}). 'all' removes every version AND every delete marker, so a run ` +
          `whose assertions passed but whose destroy FAILED would delete the state.json needed to recover. ` +
          `Gate on the script rc AND every destroy rc.`
      );
    }
  }
  return out;
}

describe('the #2225 predicate, probed in every spelling a person would write', () => {
  function inCleanup(destroy: string, capture: string, guard: string): string {
    return `
cleanup() {
  rc=$?
  set +e
  ${destroy}
${capture === '' ? '' : `  ${capture}\n`}  if [ "\${rc}" -eq 0 ]${guard}; then
    s3_purge_prefix_versions "\${B}" "\${P}" all || true
    s3_assert_versions_swept "\${B}" "\${P}" "x"
  else
    s3_purge_prefix_versions "\${B}" "\${P}" noncurrent || true
  fi
}
`;
  }

  const PIPED = '${CDKD} destroy "${STACK}" --force 2>&1 | tail -5 || true';
  const GOOD_GUARD = ' && [ "${destroy_rc}" -eq 0 ]';

  it.each([
    ['pipe to tail plus || true', PIPED],
    ['pipe to tail alone', '${CDKD} destroy "${STACK}" --force 2>&1 | tail -5'],
    ['pipe to head', '${CDKD} destroy "${STACK}" --force | head -20'],
    ['pipe to grep', 'cdkd destroy "${STACK}" --force | grep -v Progress'],
    ['bare || true', 'cdkd destroy "${STACK}" --force || true'],
    ['node ${LOCAL_DIST} form', 'node "${LOCAL_DIST}" destroy "${STACK}" --force 2>&1 | tail -5 || true'],
    ['${CLI} form', '${CLI} destroy "${STACK}" --force 2>&1 | tail -5 || true'],
    [
      '${CLI} with a leading AWS_REGION assignment',
      'AWS_REGION="${CONSUMER_REGION}" ${CLI} destroy "${STACK}" --force 2>&1 | tail -5 || true',
    ],
    ['bare "${LOCAL_DIST}" form', '"${LOCAL_DIST}" destroy "${STACK}" --force | tail -5'],
    ['state destroy form', '${CDKD} state destroy "${STACK}" --yes 2>&1 | tail -3 || true'],
    ['redirect, no pipe', 'node "${LOCAL_DIST}" destroy "${STACK}" --force >/dev/null 2>&1'],
    [
      'backslash continuation',
      '${CDKD} destroy "${STACK}" \\\n    --state-bucket "${STATE_BUCKET}" --force 2>&1 | tail -5 || true',
    ],
    [
      'continuation with the pipe on the last line only',
      'node "${LOCAL_DIST}" destroy "${STACK}" \\\n    --region "${REGION}" \\\n    --force | tail -5',
    ],
  ])('flags an uncaptured destroy in a cleanup that purges `all` (%s)', (_label, destroy) => {
    expect(purgeModeViolations('f', inCleanup(destroy, '', '')).join('\n')).toMatch(
      /exit status is never captured/
    );
  });

  it('flags `$?` after a PIPED destroy -- the wrong status, which is the bug in the fix', () => {
    expect(purgeModeViolations('f', inCleanup(PIPED, 'destroy_rc=$?', GOOD_GUARD)).join('\n')).toMatch(
      /reads the status of the LAST stage of the pipe/
    );
  });

  it('flags an `all` purge whose guard never reads the captured status', () => {
    expect(
      purgeModeViolations('f', inCleanup(PIPED, 'destroy_rc=${PIPESTATUS[0]}', '')).join('\n')
    ).toMatch(/does not read every destroy's status \(unread: destroy_rc \(destroy at line \d+\)\)/);
  });

  function twoDestroys(guard: string): string {
    return `
cleanup() {
  rc=$?
  set +e
  AWS_REGION="\${CONSUMER_REGION}" \${CLI} destroy "\${CONSUMER_STACK}" --force >/dev/null 2>&1
  consumer_destroy_rc=$?
  AWS_REGION="\${PRODUCER_REGION}" \${CLI} destroy "\${PRODUCER_STACK}" --force >/dev/null 2>&1
  producer_destroy_rc=$?
  if [ "\${rc}" -eq 0 ]${guard}; then
    s3_purge_prefix_versions "\${B}" "\${CONSUMER_PREFIX}" all || true
    s3_purge_prefix_versions "\${B}" "\${PRODUCER_PREFIX}" all || true
  else
    s3_purge_prefix_versions "\${B}" "\${CONSUMER_PREFIX}" noncurrent || true
  fi
  exit "\${rc}"
}
`;
  }

  it.each([
    ['reads NEITHER status', ''],
    ['reads only the consumer status', ' && [ "${consumer_destroy_rc}" -eq 0 ]'],
    ['reads only the producer status', ' && [ "${producer_destroy_rc}" -eq 0 ]'],
  ])('with two destroys, a guard that %s is a violation', (_label, guard) => {
    const v = purgeModeViolations('f', twoDestroys(guard)).join('\n');
    expect(v).toMatch(/does not read/);
    if (guard !== '') {
      const missing = guard.includes('consumer') ? 'producer_destroy_rc' : 'consumer_destroy_rc';
      expect(v, `must name the status the guard forgot (${missing})`).toContain(missing);
    }
  });

  it('two destroys capturing into the SAME variable is a clobber, not a pass', () => {
    const script = `
cleanup() {
  rc=$?
  set +e
  \${CLI} destroy "\${CONSUMER_STACK}" --force >/dev/null 2>&1
  destroy_rc=$?
  \${CLI} destroy "\${PRODUCER_STACK}" --force >/dev/null 2>&1
  destroy_rc=$?
  if [ "\${rc}" -eq 0 ] && [ "\${destroy_rc}" -eq 0 ]; then
    s3_purge_prefix_versions "\${B}" "\${P}" all || true
  else
    s3_purge_prefix_versions "\${B}" "\${P}" noncurrent || true
  fi
}
`;
    const v = purgeModeViolations('f', script).join('\n');
    expect(v).toMatch(/CLOBBERED before any guard reads it/);
    expect(v).toContain('destroy_rc');
  });

  it('an `all` purge AFTER a closed `if … fi` is unguarded, not guarded by it', () => {
    const script = `
cleanup() {
  rc=$?
  set +e
  \${CLI} destroy "\${S}" --force >/dev/null 2>&1
  destroy_rc=$?
  if [ "\${rc}" -eq 0 ] && [ "\${destroy_rc}" -eq 0 ]; then
    echo "teardown ok"
  fi
  s3_purge_prefix_versions "\${B}" "\${P}" all || true
}
`;
    expect(purgeModeViolations('f', script).join('\n')).toMatch(
      /is not inside any if\/else block at all/
    );
  });

  it('a NESTED closed block does not hide the real enclosing guard', () => {
    const script = `
cleanup() {
  rc=$?
  set +e
  \${CLI} destroy "\${S}" --force >/dev/null 2>&1
  destroy_rc=$?
  if [ "\${rc}" -eq 0 ] && [ "\${destroy_rc}" -eq 0 ]; then
    if [ -n "\${q_url}" ]; then
      aws sqs delete-queue --queue-url "\${q_url}" >/dev/null 2>&1
    fi
    s3_purge_prefix_versions "\${B}" "\${P}" all || true
  else
    s3_purge_prefix_versions "\${B}" "\${P}" noncurrent || true
  fi
}
`;
    expect(purgeModeViolations('f', script)).toEqual([]);
  });

  it('with two destroys, a guard reading BOTH statuses is accepted', () => {
    expect(
      purgeModeViolations(
        'f',
        twoDestroys(' && [ "${consumer_destroy_rc}" -eq 0 ] && [ "${producer_destroy_rc}" -eq 0 ]')
      )
    ).toEqual([]);
  });

  it('with two destroys, an UNRECOGNISED sibling is not covered by the recognised one', () => {
    const script = twoDestroys(
      ' && [ "${consumer_destroy_rc}" -eq 0 ] && [ "${producer_destroy_rc}" -eq 0 ]'
    ).replace('AWS_REGION="${PRODUCER_REGION}" ${CLI} destroy', 'AWS_REGION="${PRODUCER_REGION}" ${SOME_NEW_TOOL} destroy');
    expect(purgeModeViolations('f', script).join('\n')).toMatch(/does not RECOGNISE the spelling/);
  });

  it('flags an `all` purge with no guard at all inside cleanup', () => {
    const script = `
cleanup() {
  rc=$?
  \${CDKD} destroy "\${STACK}" --force 2>&1 | tail -5 || true
  destroy_rc=\${PIPESTATUS[0]}
  s3_purge_prefix_versions "\${B}" "\${P}" all || true
}
`;
    expect(purgeModeViolations('f', script).join('\n')).toMatch(/guard: <none>/);
  });

  it('ACCEPTS an explaining COMMENT between the pipeline and the capture', () => {
    const script = `
cleanup() {
  rc=$?
  set +e
  \${CDKD} destroy "\${STACK}" --force 2>&1 | tail -5 || true
  # PIPESTATUS[0], not $?: the pipe to tail is what hides the failure.

  destroy_rc=\${PIPESTATUS[0]}
  if [ "\${rc}" -eq 0 ] && [ "\${destroy_rc}" -eq 0 ]; then
    s3_purge_prefix_versions "\${B}" "\${P}" all || true
  else
    s3_purge_prefix_versions "\${B}" "\${P}" noncurrent || true
  fi
}
`;
    expect(purgeModeViolations('f', script)).toEqual([]);
  });

  it('REJECTS an executing command between the pipeline and the capture', () => {
    const script = `
cleanup() {
  rc=$?
  set +e
  \${CDKD} destroy "\${STACK}" --force 2>&1 | tail -5 || true
  echo "destroy attempted"
  destroy_rc=\${PIPESTATUS[0]}
  if [ "\${rc}" -eq 0 ] && [ "\${destroy_rc}" -eq 0 ]; then
    s3_purge_prefix_versions "\${B}" "\${P}" all || true
  else
    s3_purge_prefix_versions "\${B}" "\${P}" noncurrent || true
  fi
}
`;
    expect(purgeModeViolations('f', script).join('\n')).toMatch(/exit status is never captured/);
  });

  it('ACCEPTS the corrected form (PIPESTATUS captured AND read by the guard)', () => {
    expect(purgeModeViolations('f', inCleanup(PIPED, 'destroy_rc=${PIPESTATUS[0]}', GOOD_GUARD))).toEqual(
      []
    );
  });

  it('ACCEPTS `$?` after an UNPIPED destroy (there is no pipe to read past)', () => {
    expect(
      purgeModeViolations(
        'f',
        inCleanup('node "${LOCAL_DIST}" state destroy "${STACK}" --yes >/dev/null 2>&1', 'destroy_rc=$?', GOOD_GUARD)
      )
    ).toEqual([]);
  });

  it('flags an unconditional `aws s3 rm` that makes the noncurrent arm inert', () => {
    const script = `
cleanup() {
  rc=$?
  if [ "\${cleaned}" -eq 1 ]; then
    exit "\${rc}"
  fi
  cleaned=1
  \${CLI} destroy "\${S}" --force >/dev/null 2>&1
  destroy_rc=$?
  aws s3 rm "s3://\${B}/cdkd/\${S}/" --recursive >/dev/null 2>&1
  if [ "\${rc}" -eq 0 ] && [ "\${destroy_rc}" -eq 0 ]; then
    s3_purge_prefix_versions "\${B}" "\${P}" all || true
  else
    s3_purge_prefix_versions "\${B}" "\${P}" noncurrent || true
  fi
}
`;
    expect(purgeModeViolations('f', script).join('\n')).toMatch(/runs UNCONDITIONALLY, above the purge-mode branch/);
  });

  it('flags an unconditional `aws s3 rm` whose path is built from a VARIABLE', () => {
    const script = `
cleanup() {
  rc=$?
  \${CLI} destroy "\${S}" --force >/dev/null 2>&1
  destroy_rc=$?
  aws s3 rm "s3://\${STATE_BUCKET}/\${STATE_PREFIX}" --recursive >/dev/null 2>&1
  if [ "\${rc}" -eq 0 ] && [ "\${destroy_rc}" -eq 0 ]; then
    s3_purge_prefix_versions "\${B}" "\${P}" all || true
  else
    s3_purge_prefix_versions "\${B}" "\${P}" noncurrent || true
  fi
}
`;
    expect(purgeModeViolations('f', script).join('\n')).toMatch(/runs UNCONDITIONALLY/);
  });

  it('ACCEPTS the same `aws s3 rm` once it is inside the success branch', () => {
    const script = `
cleanup() {
  rc=$?
  \${CLI} destroy "\${S}" --force >/dev/null 2>&1
  destroy_rc=$?
  if [ "\${rc}" -eq 0 ] && [ "\${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://\${B}/cdkd/\${S}/" --recursive >/dev/null 2>&1
    s3_purge_prefix_versions "\${B}" "\${P}" all || true
  else
    s3_purge_prefix_versions "\${B}" "\${P}" noncurrent || true
  fi
}
`;
    expect(purgeModeViolations('f', script)).toEqual([]);
  });

  it('ACCEPTS a cleanup that only ever purges `noncurrent` (the safe mode)', () => {
    const script = `
cleanup() {
  rc=$?
  node "\${LOCAL_DIST}" state destroy "\${STACK}" --yes >/dev/null 2>&1
  s3_purge_prefix_versions "\${B}" "\${P}" noncurrent || true
}
`;
    expect(purgeModeViolations('f', script)).toEqual([]);
  });

  it('ACCEPTS an `all` purge on the SUCCESS PATH, outside cleanup', () => {
    const script = `
cleanup() {
  s3_purge_prefix_versions "\${B}" "\${P}" noncurrent || true
}
trap cleanup EXIT
node "\${LOCAL_DIST}" destroy "\${STACK}" --force
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "\${B}" "\${P}" all || true
s3_assert_versions_swept "\${B}" "\${P}" "x"
`;
    expect(purgeModeViolations('f', script)).toEqual([]);
  });

  it('classifies the AWS CDK CLI as NOT a cdkd destroy', () => {
    for (const line of ['npx cdk destroy --force', '(cd "${TEST_DIR}" && cdk destroy --force)']) {
      expect(isCdkdDestroy(line), line).toBe(false);
      expect(NON_CDKD_DESTROY.test(line), line).toBe(true);
    }
    expect(isCdkdDestroy('${CLI} destroy "${S}" --force')).toBe(true);
    expect(NON_CDKD_DESTROY.test('${CLI} destroy "${S}" --force')).toBe(false);
  });

  it('reports an UNRECOGNISED invocation as such, not as a missing guard', () => {
    const script = `
cleanup() {
  rc=$?
  \${SOME_NEW_SPELLING} destroy "\${STACK}" --force
  if [ "\${rc}" -eq 0 ]; then
    s3_purge_prefix_versions "\${B}" "\${P}" all || true
  fi
}
`;
    expect(purgeModeViolations('f', script).join('\n')).toMatch(/does not RECOGNISE the spelling/);
  });

  it('a cleanup with NO destroy line at all still reports the missing teardown', () => {
    const script = `
cleanup() {
  rc=$?
  aws s3 rm "s3://\${B}/\${K}" >/dev/null 2>&1 || true
  if [ "\${rc}" -eq 0 ]; then
    s3_purge_prefix_versions "\${B}" "\${P}" all || true
  fi
}
`;
    expect(purgeModeViolations('f', script).join('\n')).toMatch(
      /no cdkd destroy invocation was RECOGNISED/
    );
  });

  it('the marker list has no DEAD entries and covers every spelling in the tree', () => {
    const unclassified: string[] = [];
    let cdkdCount = 0;
    for (const e of readdirSync(INTEG_ROOT, { withFileTypes: true })) {
      const f = join(INTEG_ROOT, e.name, 'verify.sh');
      if (!e.isDirectory() || !existsSync(f)) continue;
      for (const l of logicalLines(readFileSync(f, 'utf8'))) {
        if (!looksLikeDestroyInvocation(l.text)) continue;
        const code = uncomment(l.text);
        if (NON_CDKD_DESTROY.test(code)) continue;
        if (isCdkdDestroy(l.text)) {
          cdkdCount += 1;
          continue;
        }
        if (/^\s*[A-Za-z_"'`$(\[]/.test(code.trim())) unclassified.push(`${e.name}: ${code.trim().slice(0, 100)}`);
      }
    }
    expect(cdkdCount, 'no cdkd destroy invocations found — the classifier is inert').toBeGreaterThan(150);
    expect(unclassified.sort()).toEqual([]);
    const allScripts = readdirSync(INTEG_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(INTEG_ROOT, e.name, 'verify.sh')))
      .map((e) => readFileSync(join(INTEG_ROOT, e.name, 'verify.sh'), 'utf8'))
      .join('\n');
    const dead = CDKD_INVOCATION_MARKERS.filter((re) => !re.test(allScripts));
    expect(dead.map(String), 'marker matches nothing in the tree — drop it or measure it').toEqual([]);
  });

  it('does NOT fire on prose, comments, or a non-cdkd teardown command', () => {
    for (const line of [
      '# ${CDKD} destroy "${STACK}" --force 2>&1 | tail -5 || true',
      'echo "then run cdkd destroy | tail -5"',
      'aws secretsmanager delete-secret --secret-id "${S}" 2>&1 | tail -1 || true',
      'aws s3 rm "s3://${B}/${K}" >/dev/null 2>&1 || true',
      'docker ps -a --filter name=x | xargs -r docker rm -f || true',
    ]) {
      expect(
        purgeModeViolations('f', inCleanup(`${line}\n  node "\${LOCAL_DIST}" destroy "\${S}" --force\n  destroy_rc=$?`, '', GOOD_GUARD)),
        line
      ).toEqual([]);
    }
  });
});

/**
 * Select callers by the `source` line, not by the defect, or each fixed fixture drops out of the
 * population.
 */
function helperCallers(): Fixture[] {
  return readdirSync(INTEG_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(INTEG_ROOT, e.name, 'verify.sh')))
    .map((e) => ({ name: e.name, script: readFileSync(join(INTEG_ROOT, e.name, 'verify.sh'), 'utf8') }))
    .filter((f) => /^[ \t]*(\.|source)[ \t]+.*s3-versions\.sh/m.test(f.script));
}

/** Claims measured false. On failure, correct the new prose site; do not narrow the pattern. */
const FALSIFIED_CLAIMS: readonly {
  readonly why: string;
  readonly re: RegExp;
  readonly retired: string;
}[] = [
  {
    retired: 'and since every caller wraps the purge in `|| true`, a mis-derived prefix',
    why:
      'FALSE: three call sites omit `|| true` (nested-stack-secret twice, stack-lock-renewal). ' +
      'They are safe because they sit inside `cleanup` under `set +e`, which is what the prose must say.',
    re: /every caller wrap(s|ping) the purge in/i,
  },
  {
    retired: 'sibling catches and masks the same shape',
    why:
      'FALSE: that catch masks the caught message with the BAGS alone — `maskSecretsForLog` over a ' +
      'composed AWS sentence finds no registered twin and falls to the needle pass, whose substring ' +
      'arm has a four-character floor — so the POSITIONAL half of the class is open there too. ' +
      'go-to-k/cdkd#3176 shipped THIS sentence to main as a residual-list note, and ' +
      'go-to-k/cdkd#3275 inherited it and then stated the same claim AGAIN at its own catch ' +
      '("this site was simply missed") as the reason that site was catching up; that PR\'s review ' +
      'removed both. The sibling is an INSTANCE of the gap, not the pattern to copy.',
    // Matched per line, so the subject (which wraps) is omitted; `case` is excluded because it
    // hits a true sentence.
    re: /\b(mask|redact|cover|handle)(s|es)? the same (shape|class)\b/i,
  },
  {
    retired: 'not reached — no fixture in the swept set has one today; tracked',
    why:
      'FALSE since nested-stack-secret joined the swept set: it builds a real cdk.NestedStack and ' +
      'already sweeps both PARENT_PREFIX and CHILD_PREFIX.',
    re: /no fixture in the swept set (has|creates) one today/i,
  },
  {
    retired: 'a bash-4-ism in a file twelve fixtures source is where it does the most damage',
    why:
      'STALE COUNT: eighteen fixtures source the helper. The population GROWS -- it was ' +
      'twelve, then fifteen, then sixteen, and issue #2346 took it to eighteen -- so this ' +
      'entry is re-falsified by every lane that adds a caller.',
    // Omits the current count on purpose; the lookaheads skip other fixture populations and counts
    // that wrap at end of line.
    re: /\b(ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|nineteen|twenty) fixtures\b(?!\s+(do|legitimately)\b)(?!\s*$)/i,
  },
  {
    retired: 'Fourteen of the sixteen callers purge `all` on the SUCCESS path',
    why:
      'STALE COUNT: the caller population is EIGHTEEN. Two different claims share that ' +
      'denominator -- fifteen purge `all` on the SUCCESS path, and sixteen have a cleanup ' +
      'that purges only `noncurrent` -- and both were 14 at the merge base, which is how ' +
      'they were kept in step by accident and then moved together by mistake.',
    // Omits the current caller count on purpose, so adding a caller reds this and forces both
    // numerators to be re-checked.
    re: /\bof the (ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|nineteen|twenty) callers\b/i,
  },
  {
    retired: 'On today\'s code the plaintext does NOT reach state -- the GHSA-p5qg-v9gv-hc7w fix',
    why:
      'FALSE on the DEPLOY path: `secret-redaction/readback-certification.ts`\'s own table carries three `LEAK (#2012)` rows ' +
      'reachable by a plain `cdkd deploy`, whose `drainObservedCaptures` baseline reaches the persist ' +
      'choke point with an empty secrets map. The redaction substitutes only where it can certify the ' +
      'position; say that, rather than asserting the outcome. This sentence had THREE verbatim copies.',
    re: /plaintext does\s+(not|n't)\s+reach\s+state/i,
  },
  {
    retired: 'persisted as the UNRESOLVED expression, so no plaintext reaches `state.json` / the rollback journal',
    why:
      'FALSE on all three destinations, and it sat in `docs/architecture.md`, which AGENTS.md tells ' +
      'every session to trust. `state.json` and the journal: the three `LEAK (#2012)` rows above. CLI ' +
      'output: `maskSecretsInText` only SCANS for substrings of at least `MIN_NEEDLE_LENGTH`, so a ' +
      'shorter secret survives inside a larger echoed string.',
    re: /no plaintext reach(es)?\s/i,
  },
  {
    retired: 'an S3 write from a command that performs no AWS mutation, so the scan is the only route',
    why:
      'FALSE since issue #2667: `cdkd scrub` writes the region-wide exports index via ' +
      '`repairExportIndexForStack`. It was ALSO false before that -- `scrubStack` PUTs the stack lock ' +
      'and the state object. Say "mutates no AWS RESOURCE" and name the S3 writes. This is the ' +
      'proposition that beat five successive vocabularies (two tree lists, a line-oriented grep, a ' +
      'normalised grep, an independently derived synonym set) across six sites, which is why it is ' +
      'fenced here rather than swept again.',
    re: /performs?\s+no\s+AWS\s+mutation/i,
  },
];

describe('claims this lane corrected stay corrected TREE-WIDE', () => {
  const ROOTS = ['docs', '.claude/rules', 'tests/unit/scripts', 'tests/integration', 'src', 'plugins'];

  // Tracked files only: a disk walk picks up gitignored files, so local and CI corpora would
  // differ.
  function proseFiles(): { path: string; text: string }[] {
    const repo = join(import.meta.dirname, '../../..');
    return execFileSync('git', ['ls-files', '-z', '--', ...ROOTS], {
      cwd: repo,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    })
      .split('\0')
      .filter((p) => p !== '' && /\.(md|sh|ts)$/.test(p) && p !== SELF)
      .map((p) => ({ path: p, text: readFileSync(join(repo, p), 'utf8') }));
  }

  // This file quotes every retired claim by design, so exempt this one path from the scan.
  const SELF = 'tests/unit/scripts/integ-s3-versions-harness.test.ts';

  const files = proseFiles();

  const ROOT_ANCHORS: readonly [string, string][] = [
    ['docs', 'docs/testing.md'],
    ['.claude/rules', '.claude/rules/testing.md'],
    ['tests/unit/scripts', 'tests/unit/scripts/integ-secret-fixture-sweep.test.ts'],
    ['tests/integration', 'tests/integration/s3-versions.sh'],
    ['src', 'src/deployment/secret-redaction/rules.ts'],
    ['plugins', 'plugins/cdkd-skills/skills/cdkd/SKILL.md'],
  ];

  it('scans a real corpus (guards against passing by reading nothing)', () => {
    expect(ROOT_ANCHORS.map(([r]) => r)).toEqual([...ROOTS]);
    for (const [root, anchor] of ROOT_ANCHORS) {
      expect(
        files.some((f) => f.path === anchor),
        `root '${root}' contributed nothing: '${anchor}' is missing, so this fence is blind to that tree`
      ).toBe(true);
    }
    expect(files.length).toBeGreaterThan(300);
  });

  const RETIREMENT_MARKER = /used to|no longer|falsified|\bFALSE\b/;
  const ISSUE_CITATION = /#\d{3,5}\b|go-to-k\/[a-z-]+#\d+/;
  /**
   * The issue citation may wrap several lines away from the marker, so it is searched for in a
   * window.
   */
  const CITATION_WINDOW = 6;
  const isRetiredQuotation = (lines: readonly string[], i: number): boolean => {
    if (!RETIREMENT_MARKER.test(lines[i]!)) return false;
    const from = Math.max(0, i - CITATION_WINDOW);
    return ISSUE_CITATION.test(lines.slice(from, i + CITATION_WINDOW + 1).join(' '));
  };

  it('the quotation escape stays BOUNDED and enumerated', () => {
    const silenced = files
      .flatMap((f) => {
        const lines = f.text.split('\n');
        return lines
          .map((line, i) => ({ line, i }))
          .filter(({ line, i }) => FALSIFIED_CLAIMS.some((c) => c.re.test(line)) && isRetiredQuotation(lines, i))
          .map(({ i }) => `${f.path}:${i + 1}`);
      })
      .sort();
    // A literal on purpose, so any newly silenced line shows up in review.
    expect(
      silenced.length,
      `the retired-quotation escape now covers ${silenced.length} line(s):\n  ${silenced.join('\n  ')}\n` +
        'If that is intended, raise the literal here in the same commit and say why. ' +
        'If it is not, the new line is silencing a live claim.'
    ).toBe(0);
  });

  it.each(FALSIFIED_CLAIMS.map((c) => [c.re.source, c] as const))(
    'no file still asserts /%s/',
    (_src, claim) => {
      const hits = files
        .flatMap((f) => {
          const lines = f.text.split('\n');
          return lines
            .map((line, i) => ({ line, i }))
            .filter(({ line, i }) => claim.re.test(line) && !isRetiredQuotation(lines, i))
            .map(({ i }) => `${f.path}:${i + 1}`);
        })
        .sort();
      expect(hits, claim.why).toEqual([]);
    }
  );

  it('the patterns are LIVE: each still matches the sentence it retired', () => {
    for (const claim of FALSIFIED_CLAIMS) {
      expect(claim.retired.trim().length, `claim /${claim.re.source}/ has no retired sample`).toBeGreaterThan(20);
      expect(claim.re.test(claim.retired), `pattern /${claim.re.source}/ no longer matches its own subject`).toBe(
        true
      );
    }
  });
});

describe('helper callers: the purge MODE must follow the DESTROY, not the script (#2225)', () => {
  const callers = helperCallers();

  it('finds the caller population', () => {
    expect(callers.length).toBeGreaterThanOrEqual(18);
    const names = callers.map((f) => f.name);
    for (const required of [
      'local-run-task-from-state',
      'secrets-dynamic-ref',
      'cross-stack-secret-import',
      'dynamic-ref-cross-region',
      'nested-stack-secret',
      'stack-lock-renewal',
      'apigw-usage-plan-key',
      'deletion-policy-snapshot-heavy',
      'iam-access-key',
      'lambda-esm-self-managed-kafka',
      'rollback-cross-region-secret',
    ]) {
      expect(names, `${required} stopped sourcing the sweep helper`).toContain(required);
    }
  });

  it('the rule has a SUBJECT: callers purge, and at least one does so inside cleanup', () => {
    const purging = callers.filter((f) =>
      logicalLines(f.script).some((l) => /s3_purge_prefix_versions[^\n]*\ball\b/.test(uncomment(l.text)))
    );
    expect(purging.length).toBeGreaterThanOrEqual(17);
    const inCleanupBody = callers.filter((f) => {
      const b = cleanupBody(logicalLines(f.script));
      return b !== undefined && b.some((l) => /s3_purge_prefix_versions[^\n]*\ball\b/.test(uncomment(l.text)));
    });
    for (const n of ['local-run-task-from-state', 'rollback-cross-region-secret']) {
      expect(
        inCleanupBody.map((f) => f.name),
        `${n} no longer purges \`all\` from cleanup, so the #2225 rule covers less than it did`
      ).toContain(n);
    }
  });

  it('no caller gates a version purge on the wrong exit status', () => {
    expect(callers.flatMap((f) => purgeModeViolations(f.name, f.script)).sort()).toEqual([]);
  });

  it('a fixture that DISARMS its trap must assert AFTER the disarm (trap 1)', () => {
    const violations: string[] = [];
    for (const f of callers) {
      const lines = f.script.split('\n');
      const disarm = lines.findIndex((l) => /^[^\n#]*\btrap\b[ \t]+-[ \t]+.*EXIT/.test(l));
      if (disarm < 0) continue;
      const after = lines.slice(disarm + 1).join('\n');
      if (!/^[^\n#]*\bs3_assert_versions_swept[ \t]+\S/m.test(after)) {
        violations.push(
          `${f.name}/verify.sh:${disarm + 1}: disarms its EXIT trap but never calls s3_assert_versions_swept ` +
            `afterwards -- a trap-only sweep runs on the FAILURE path and never on the normal one (trap 1).`
        );
      }
    }
    expect(violations.sort()).toEqual([]);
  });
});
