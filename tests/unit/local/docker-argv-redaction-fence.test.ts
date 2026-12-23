import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

// The walk reads all of `src/`; the generous timeout tolerates a loaded machine.
const SRC_WALK_TIMEOUT_MS = 60_000;

/**
 * Backstop only: the guarantee is that the `docker-cmd` composers require `args` and redact
 * internally.
 */
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

const SPAWN_HELPER_DECLARATION =
  /^export (async )?function (runDockerStreaming|runDockerForeground|spawnStreaming)\(/m;

const COMPOSERS = [
  'describeDockerFailure(',
  'describeDockerExecFailure(',
  'describeDockerCapturedOutput(',
];

const REDACTING_CALLS = [...COMPOSERS, 'redactDockerArgvInText(', 'redactDockerArgvValues('];

const DOCKER_EXEC_CALLS = [
  'execFileAsync(',
  'runDockerStreaming(',
  'runDockerForeground(',
  'spawnStreaming(',
];

const SWEPT_DIRS = ['src/local', 'src/assets'];

function deriveDockerExecModules(): string[] {
  return SWEPT_DIRS.flatMap((relDir) =>
    readdirSync(join(REPO_ROOT, relDir), { recursive: true, encoding: 'utf-8' })
      .map((f) => f.split('\\').join('/'))
      .filter((f) => f.endsWith('.ts'))
      .map((f) => `${relDir}/${f}`)
      .filter((rel) => {
        const src = readFileSync(join(REPO_ROOT, rel), 'utf-8');
        const promisifiedDockerExec =
          /promisify\([\w$.]*execFile/.test(src) && src.includes('getDockerCmd');
        const sharedSpawnHelper = /\b(runDockerStreaming|runDockerForeground|spawnStreaming)\(/.test(
          src
        );
        return promisifiedDockerExec || sharedSpawnHelper;
      })
  ).sort();
}

const FENCED_MODULES = deriveDockerExecModules();

/** Literals on purpose: these floors must not be derived from anything the fence reads. */
const MIN_REDACTION_SITES: Record<string, number> = {
  'src/assets/docker-asset-publisher.ts': 3,
  'src/assets/docker-build.ts': 4,
  'src/local/docker-runner.ts': 7,
  'src/local/ecr-puller.ts': 2,
  'src/local/detached-health.ts': 2,
  'src/local/detached-tasks.ts': 1,
  'src/local/ecs-network.ts': 4,
  'src/local/ecs-task-runner.ts': 1,
  'src/local/ecs-task-runner/cleanup.ts': 3,
  'src/local/ecs-task-runner/containers.ts': 2,
  'src/local/ecs-task-runner/images.ts': 3,
  'src/local/ecs-task-runner/loopback-forwarder.ts': 1,
  'src/local/invoke-agentcore-watch-loop.ts': 3,
  'src/local/rie-mount.ts': 4,
};

function read(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), 'utf-8');
}

/**
 * A state machine, not regexes, because `//` occurs inside strings. Offsets are preserved for line
 * numbers.
 */
function neutralize(source: string): string {
  const out = source.split('');
  const blank = (i: number): void => {
    if (out[i] !== '\n') out[i] = ' ';
  };
  const stack: { kind: string; depth: number }[] = [{ kind: 'code', depth: 0 }];
  const top = (): { kind: string; depth: number } => stack[stack.length - 1]!;
  let prevSignificant = '';
  let prevTwo = '';
  let prevWord = '';
  for (let i = 0; i < source.length; i++) {
    const frame = top();
    // Capture before the frame changes: a char consumed in a comment or string must not become
    // `prevSignificant`.
    const inCode = frame.kind === 'code';
    const ch = source[i]!;
    const next = source[i + 1];
    if (frame.kind === 'line') {
      if (ch === '\n') stack.pop();
      else blank(i);
    } else if (frame.kind === 'block') {
      if (ch === '*' && next === '/') {
        blank(i);
        blank(i + 1);
        i++;
        stack.pop();
      } else blank(i);
    } else if (frame.kind === "'" || frame.kind === '"') {
      if (ch === '\\') {
        blank(i);
        blank(i + 1);
        i++;
      } else if (ch === frame.kind) stack.pop();
      else blank(i);
    } else if (frame.kind === 'regex') {
      if (ch === '\\') {
        blank(i);
        blank(i + 1);
        i++;
      } else if (ch === '[') frame.depth = 1;
      else if (ch === ']') frame.depth = 0;
      else if (ch === '/' && frame.depth === 0) stack.pop();
      else blank(i);
    } else if (frame.kind === 'tpl') {
      if (ch === '\\') {
        blank(i);
        blank(i + 1);
        i++;
      } else if (ch === '`') stack.pop();
      else if (ch === '$' && next === '{') {
        stack.push({ kind: 'code', depth: 0 });
        i++;
        prevSignificant = '$';
        prevTwo = '${';
        prevWord = '';
      } else blank(i);
    } else {
      if (ch === '/' && next === '/') stack.push({ kind: 'line', depth: 0 });
      else if (ch === '/' && next === '*') stack.push({ kind: 'block', depth: 0 });
      else if (
        ch === '/' &&
        prevTwo !== '++' &&
        prevTwo !== '--' &&
        (REGEX_MAY_START_AFTER_CHAR.test(prevSignificant) ||
          REGEX_MAY_START_AFTER_WORD.test(prevWord))
      ) {
        stack.push({ kind: 'regex', depth: 0 });
      } else if (ch === "'" || ch === '"') stack.push({ kind: ch, depth: 0 });
      else if (ch === '`') stack.push({ kind: 'tpl', depth: 0 });
      else if (ch === '{') frame.depth++;
      else if (ch === '}') {
        if (frame.depth > 0) frame.depth--;
        else if (stack.length > 1) stack.pop();
      }
    }
    if (inCode && !/\s/.test(ch)) {
      prevTwo = (prevSignificant + ch).slice(-2);
      prevSignificant = ch;
    }
    if (inCode) {
      // Whitespace must not clear the word, or `return /re/` is missed.
      if (/[\w$]/.test(ch)) prevWord += ch;
      else if (ch === '.') prevWord = PROPERTY_ACCESS_SEED;
      else if (!/\s/.test(ch)) prevWord = '';
    }
  }
  return out.join('');
}

/**
 * Errs toward regex: a missed regex such as `/it's/` can blank the rest of the file and hide a
 * leak.
 */
const REGEX_MAY_START_AFTER_CHAR = /^$|[(,=:[!&|?{};+\-*%<>~^$]/;
/** The seed must be a word character so `a.in / 2` fails the `\b` match and reads as division. */
const PROPERTY_ACCESS_SEED = 'x';
const REGEX_MAY_START_AFTER_WORD =
  /\b(return|typeof|case|in|of|yield|void|await|do|else|instanceof|new|delete|throw)$/;

function matchBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return i + 1;
  }
  return src.length;
}

interface TryCatch {
  readonly binding: string;
  readonly tryBody: string;
  readonly catchBody: string;
  readonly line: number;
}

function scanTryCatch(src: string): TryCatch[] {
  const found: TryCatch[] = [];
  const tryRe = /\btry\s*\{/g;
  for (const m of src.matchAll(tryRe)) {
    const tryOpen = src.indexOf('{', m.index);
    const tryEnd = matchBrace(src, tryOpen);
    const after = src.slice(tryEnd, tryEnd + 40);
    const catchMatch = /^\s*catch\s*\(\s*([\w$]+)\s*(?::[^)]*)?\)\s*\{/.exec(after);
    if (!catchMatch) continue;
    const catchOpen = src.indexOf('{', tryEnd + catchMatch[0].length - 1);
    found.push({
      binding: catchMatch[1]!,
      tryBody: src.slice(tryOpen, tryEnd),
      catchBody: src.slice(catchOpen, matchBrace(src, catchOpen)),
      line: src.slice(0, m.index).split('\n').length,
    });
  }
  return found;
}

const isDockerExec = (block: TryCatch): boolean =>
  DOCKER_EXEC_CALLS.some((c) => block.tryBody.includes(c));
const composes = (body: string): boolean => COMPOSERS.some((c) => body.includes(c));

/**
 * Not gated on composing: `err.cmd` and `message` carry the argv, so a leak beside a composed
 * throw still counts.
 */
function argvBearingRenderings(rawBody: string, binding: string): string[] {
  const b = binding.replace(/[$]/g, '\\$&');
  // Collapse `(err as T).cmd` casts first; T may contain one level of parens, as in function
  // types.
  const body = rawBody.replace(
    new RegExp(`\\(\\s*${b}\\s+as\\s(?:[^()]|\\([^()]*\\))*\\)`, 'g'),
    binding
  );
  const patterns: [string, RegExp][] = [
    ['bare interpolation', new RegExp(`\\$\\{\\s*${b}(?:\\s+as\\s+[^}]*?)?\\s*\\}`)],
    ['String()', new RegExp(`\\bString\\(\\s*${b}\\s*\\)`)],
    ['JSON.stringify()', new RegExp(`\\bJSON\\.stringify\\(\\s*${b}\\s*[,)]`)],
    ['inspect()', new RegExp(`\\binspect\\(\\s*${b}\\s*[,)]`)],
    ['spread', new RegExp(`\\.\\.\\.\\s*${b}\\b`)],
    // `.cmd` is not anchored on the binding: any read of it leaks, however the receiver is
    // spelled.
    ['.cmd', /\.\s*cmd\b/],
    // Any computed access, because `neutralize` blanks string contents and `err['cmd']` loses its
    // key.
    ['bracket read', new RegExp(`\\b${b}\\s*\\[`)],
    ['cmd destructure', new RegExp(`\\{[^}]*\\bcmd\\b[^}]*\\}\\s*=[^;\\n]*\\b${b}\\b`)],
    ['Object copy', new RegExp(`\\bObject\\.(assign|values|entries)\\([^)]*\\b${b}\\b`)],
    ['structuredClone()', new RegExp(`\\bstructuredClone\\(\\s*${b}\\s*[,)]`)],
  ];
  const found = patterns.filter(([, re]) => re.test(body)).map(([name]) => name);
  // An `instanceof`-guarded rethrow re-raises a cdkd error, not the docker rejection.
  for (const line of body.split('\n')) {
    if (new RegExp(`^\\s*throw\\s+${b}\\s*;`).test(line) && !line.includes('instanceof')) {
      found.push('bare rethrow');
    }
  }
  return found;
}

/** Literal floors: every rule asserts an empty list, so a shrunken scan would otherwise pass. */
const MIN_DOCKER_EXEC_CATCHES: Record<string, number> = {
  'src/assets/docker-asset-publisher.ts': 3,
  'src/assets/docker-build.ts': 2,
  'src/local/docker-runner.ts': 5,
  'src/local/ecr-puller.ts': 2,
  'src/local/detached-health.ts': 2,
  'src/local/detached-tasks.ts': 1,
  'src/local/ecs-network.ts': 4,
  'src/local/ecs-task-runner.ts': 1,
  'src/local/ecs-task-runner/cleanup.ts': 1,
  'src/local/ecs-task-runner/containers.ts': 2,
  'src/local/ecs-task-runner/images.ts': 2,
  'src/local/ecs-task-runner/loopback-forwarder.ts': 1,
  'src/local/invoke-agentcore-watch-loop.ts': 3,
  'src/local/rie-mount.ts': 4,
};

describe('docker argv redaction fence (issue #2440)', () => {
  it('no module spawns docker from OUTSIDE the swept directories', () => {
    const offenders: string[] = [];
    const definers: string[] = [];
    const walk = (relDir: string): void => {
      for (const entry of readdirSync(join(REPO_ROOT, relDir), { withFileTypes: true })) {
        const rel = `${relDir}/${entry.name}`;
        if (entry.isDirectory()) {
          walk(rel);
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        if (SWEPT_DIRS.some((dir) => rel.startsWith(`${dir}/`))) continue;
        const src = neutralize(readFileSync(join(REPO_ROOT, rel), 'utf-8'));
        if (rel.startsWith('src/utils/docker-cmd/') && SPAWN_HELPER_DECLARATION.test(src)) {
          definers.push(rel);
          continue;
        }
        if (/\b(runDockerStreaming|runDockerForeground|spawnStreaming)\(/.test(src)) {
          offenders.push(rel);
        }
      }
    };
    walk('src');
    expect(definers).toEqual(['src/utils/docker-cmd/spawn.ts']);
    expect(
      offenders,
      'This module spawns docker but sits outside SWEPT_DIRS, so the fence below cannot see it. Add its directory to SWEPT_DIRS (and the module to both floor tables).'
    ).toEqual([]);
  }, SRC_WALK_TIMEOUT_MS);

  it('derives its module set from the code, and the set is neither empty nor drifted', () => {
    expect(FENCED_MODULES).toEqual([
      'src/assets/docker-asset-publisher.ts',
      'src/assets/docker-build.ts',
      'src/local/detached-health.ts',
      'src/local/detached-tasks.ts',
      'src/local/docker-runner.ts',
      'src/local/ecr-puller.ts',
      'src/local/ecs-network.ts',
      'src/local/ecs-task-runner.ts',
      'src/local/ecs-task-runner/cleanup.ts',
      'src/local/ecs-task-runner/containers.ts',
      'src/local/ecs-task-runner/images.ts',
      'src/local/ecs-task-runner/loopback-forwarder.ts',
      'src/local/invoke-agentcore-watch-loop.ts',
      'src/local/rie-mount.ts',
    ]);
    for (const dir of SWEPT_DIRS) {
      expect(FENCED_MODULES.some((m) => m.startsWith(`${dir}/`))).toBe(true);
    }
    expect(FENCED_MODULES).toEqual(Object.keys(MIN_REDACTION_SITES).sort());
    expect(FENCED_MODULES).toEqual(Object.keys(MIN_DOCKER_EXEC_CATCHES).sort());
  });

  it.each(FENCED_MODULES)('%s: every docker-exec catch composes its failure text', (relPath) => {
    const blocks = scanTryCatch(neutralize(read(relPath))).filter(isDockerExec);
    expect(blocks.length).toBeGreaterThanOrEqual(MIN_DOCKER_EXEC_CATCHES[relPath]!);
    const offenders = blocks
      .filter((b) => !composes(b.catchBody))
      .map((b) => `${relPath}: try at line ${b.line} runs docker, catch (${b.binding}) composes nothing`);
    expect(
      offenders,
      'Build the text with describeDockerFailure(error, args) from src/utils/docker-cmd.ts.'
    ).toEqual([]);
  });

  it.each(FENCED_MODULES)('%s: no docker-exec catch puts the argv in front of a user by hand', (relPath) => {
    const blocks = scanTryCatch(neutralize(read(relPath))).filter(isDockerExec);
    expect(blocks.length).toBeGreaterThanOrEqual(MIN_DOCKER_EXEC_CATCHES[relPath]!);
    const offenders = blocks.flatMap((b) =>
      argvBearingRenderings(b.catchBody, b.binding).map(
        (how) => `${relPath}: catch (${b.binding}) at line ${b.line} leaks the argv via ${how}`
      )
    );
    expect(offenders).toEqual([]);
  });

  it.each(FENCED_MODULES)('%s: keeps at least its floor of redaction sites', (relPath) => {
    const source = neutralize(read(relPath));
    const calls = REDACTING_CALLS.reduce((n, call) => n + source.split(call).length - 1, 0);
    expect(calls).toBeGreaterThanOrEqual(MIN_REDACTION_SITES[relPath]!);
  });

  it('ARGV_VALUE_BEARING_FLAGS holds exactly one SHORT flag (issue #2623 round 4)', () => {
    // Adding a second short flag needs a `['-lKEY=va=e=b']` case: the leftmost flag letter must
    // win.
    const src = read('src/utils/docker-cmd/argv-redaction.ts');
    const decl = /const ARGV_VALUE_BEARING_FLAGS: ReadonlySet<string> = new Set\(\[([\s\S]*?)\]\)/.exec(
      src
    );
    expect(decl, 'ARGV_VALUE_BEARING_FLAGS is not declared in the shape this reads').not.toBeNull();
    const flags = [...decl![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    expect(flags).toContain('--build-arg');
    expect(flags.filter((f) => f.length === 2 && f.startsWith('-'))).toEqual(['-e']);
  });

  it('every composer keeps its argv REQUIRED — that is the guarantee, not this file', () => {
    const src = read('src/utils/docker-cmd/failure.ts');
    const entry = read('src/utils/docker-cmd.ts');
    const reExported = /export \{([^}]*)\} from '\.\/docker-cmd\/failure\.js';/.exec(entry);
    expect(reExported, 'docker-cmd.ts does not re-export from ./docker-cmd/failure.js').not.toBeNull();
    for (const fn of COMPOSERS.map((c) => c.slice(0, -1))) {
      expect(reExported![1]!.split(',').map((s) => s.trim())).toContain(fn);
      const decl = new RegExp(`export function ${fn}\\(([\\s\\S]{0,200}?)\\)\\s*:\\s*string`);
      const match = decl.exec(src);
      expect(match, `${fn} is not exported from docker-cmd/failure.ts`).not.toBeNull();
      expect(match![1]).toContain('args: readonly string[]');
      expect(match![1]).not.toContain('args?:');
    }
  });

  describe('positive controls', () => {
    const leaks = (body: string) =>
      `async function f() {\n  try {\n    await execFileAsync(getDockerCmd(), args);\n  } catch (err) {\n    ${body}\n  }\n}\n`;

    it.each([
      ['bare interpolation', 'throw new Error(`boom: ${err}`);', 'bare interpolation'],
      ['String()', 'throw new Error("boom: " + String(err));', 'String()'],
      ['JSON.stringify()', 'throw new Error(JSON.stringify(err));', 'JSON.stringify()'],
      ['spread', 'const c = { ...err }; throw new Error(c.message);', 'spread'],
    ])('detects a whole-error rendering: %s', (_name, body, how) => {
      const [block] = scanTryCatch(neutralize(leaks(body))).filter(isDockerExec);
      expect(block).toBeDefined();
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toContain(how);
    });

    it.each([
      ['.cmd read', 'log(`${err.cmd}`);', '.cmd'],
      ['.cmd bracket read', "log(err['cmd']);", 'bracket read'],
      ['Object.assign copy', 'const c = Object.assign({}, err); log(c.cmd);', 'Object copy'],
      ['structuredClone', 'log(structuredClone(err).message);', 'structuredClone()'],
      ['bare rethrow', 'throw err;', 'bare rethrow'],
      ['.cmd behind an inline cast', 'log(`${(err as { cmd?: string }).cmd}`);', '.cmd'],
      ['bracket read behind a cast', "log((err as Record<string, string>)['cmd']);", 'bracket read'],
      ['whole render behind a cast', 'log(`${err as unknown as string}`);', 'bare interpolation'],
    ])('detects an argv-bearing read that is NOT a whole rendering: %s', (_n, body, how) => {
      const [block] = scanTryCatch(neutralize(leaks(body))).filter(isDockerExec);
      expect(block).toBeDefined();
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toContain(how);
    });

    it('flags a leak even when the SAME catch also composes — the #2440 shape itself', () => {
      const body =
        'log(`${err.cmd}`);\n    throw new Error(`boom: ${describeDockerFailure(err, args)}`);';
      const [block] = scanTryCatch(neutralize(leaks(body))).filter(isDockerExec);
      expect(composes(block!.catchBody)).toBe(true);
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toContain('.cmd');
    });

    it('leaves a rethrow GUARDED by instanceof alone — it re-raises a cdkd error', () => {
      const body = 'if (err instanceof Error) throw err;\n    log(describeDockerFailure(err, args));';
      const [block] = scanTryCatch(neutralize(leaks(body))).filter(isDockerExec);
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toEqual([]);
    });

    it('reads a catch binding that carries a type annotation', () => {
      const src =
        'try {\n  await execFileAsync(getDockerCmd(), a);\n} catch (err: unknown) {\n  log(`${err}`);\n}\n';
      const [block] = scanTryCatch(neutralize(src)).filter(isDockerExec);
      expect(block).toBeDefined();
      expect(block!.binding).toBe('err');
    });

    it.each([
      ["regex with an apostrophe", "const re = /it's/;"],
      ['regex with a slash', 'const re = /https:\\/\\//;'],
      ['regex with a quote class', 'const re = /["\']/;'],
    ])('neutralize() survives a regex literal: %s', (_n, prelude) => {
      const src = `${prelude}\n` + leaks('throw new Error(`boom: ${err}`);');
      const [block] = scanTryCatch(neutralize(src)).filter(isDockerExec);
      expect(block).toBeDefined();
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toContain(
        'bare interpolation'
      );
    });

    it.each([
      ['after return', "return /it's/.test(x);"],
      ['after typeof', "if (typeof /it's/ === 'object') x();"],
      ['after case', "switch (v) { case /it's/.source: break; }"],
      ['at a template hole head', "const t = `${/it's/.test('a')}`;"],
      ['after a division', 'const n = i++ / 2;'],
      ['after a property named like a keyword', 'const n = a.in / 2;'],
      ['after a block comment', '/* note */ const n = z / 2;'],
    ])('neutralize() lexes a regex correctly: %s', (_n, prelude) => {
      const src = `${prelude}\n` + leaks('throw new Error(`boom: ${err}`);');
      const [block] = scanTryCatch(neutralize(src)).filter(isDockerExec);
      expect(block, 'the try/catch was blanked away').toBeDefined();
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toContain(
        'bare interpolation'
      );
    });

    it.each([
      ['cast whose type carries parens', 'log((err as Record<string, (a: string) => void>)["cmd"]);', 'bracket read'],
      ['destructured cmd', 'const { cmd } = err as { cmd: string }; log(cmd);', 'cmd destructure'],
    ])('detects a leak behind %s', (_n, body, how) => {
      const [block] = scanTryCatch(neutralize(leaks(body))).filter(isDockerExec);
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toContain(how);
    });

    it('does NOT flag a cmd destructure of something unrelated to the caught value', () => {
      const body = 'const { cmd } = buildPlan; log(`${describeDockerFailure(err, args)} ${cmd}`);';
      const [block] = scanTryCatch(neutralize(leaks(body))).filter(isDockerExec);
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toEqual([]);
    });

    it('neutralize() keeps code after an object literal inside a template hole', () => {
      const body = 'log(`${JSON.stringify({ a: 1 })} then ${err.cmd}`);';
      const [block] = scanTryCatch(neutralize(leaks(body))).filter(isDockerExec);
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toContain('.cmd');
    });

    it('detects a docker-exec catch that composes nothing', () => {
      const [block] = scanTryCatch(neutralize(leaks('throw new Error("boom");'))).filter(
        isDockerExec
      );
      expect(block).toBeDefined();
      expect(composes(block!.catchBody)).toBe(false);
    });

    it('accepts the composed form — the fence is not simply always-red', () => {
      const ok = leaks('throw new Error(`boom: ${describeDockerFailure(err, args)}`);');
      const [block] = scanTryCatch(neutralize(ok)).filter(isDockerExec);
      expect(composes(block!.catchBody)).toBe(true);
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toEqual([]);
    });

    it('leaves a catch whose try never ran docker alone', () => {
      const src = 'try {\n  stop();\n} catch (err) {\n  log(`${err}`);\n}\n';
      expect(scanTryCatch(neutralize(src)).filter(isDockerExec)).toEqual([]);
    });

    it('neutralize() blanks a comment and a string body, and keeps template expressions', () => {
      const src = 'const a = "http://x"; foo(bar); // baz(qux)\nconst b = `v=${zap(1)}`;';
      const n = neutralize(src);
      expect(n).toContain('foo(bar)');
      expect(n).toContain('zap(1)');
      expect(n).not.toContain('baz(qux)');
      expect(n).not.toContain('http');
      expect(n.length).toBe(src.length);
    });

    it('scanTryCatch survives a multi-line destructure and nested braces', () => {
      const src =
        'try {\n  const {\n    stdout,\n  } = await execFileAsync(getDockerCmd(), a);\n} catch (e) {\n  if (x) { y(); }\n  throw new Error(`${e}`);\n}\n';
      const [block] = scanTryCatch(neutralize(src)).filter(isDockerExec);
      expect(block).toBeDefined();
      expect(block!.binding).toBe('e');
      expect(argvBearingRenderings(block!.catchBody, block!.binding)).toContain('bare interpolation');
    });
  });
});
