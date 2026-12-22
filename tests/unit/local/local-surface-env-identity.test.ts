import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vite-plus/test';

import {
  clientChannelFiles,
  EXTRA_SURFACE_FILES,
  hasAnnotationAbove,
  isAnnotationCommentLine,
  isCommentLine,
  isInSurface,
  stripComments,
  surfaceFiles,
} from './_local-surface-scope.js';

/**
 * Quoted keys only: a bare mention in a template literal is an error message, not a credential
 * site.
 */
const CREDENTIAL_KEY_SITE =
  /(['"])AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)\1|\bAWS_CREDENTIAL_ENV_KEYS\b/;
const CALLER_READ_SITE = /\bcallerEnvCredentials\s*\(/;
/**
 * A `process.env` read takes only the annotation: a later restore fixes an env copy, not the value
 * already read.
 */
const CREDENTIAL_ENV_NAME = String.raw`AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)`;
const PROCESS_ENV_CREDENTIAL_READ_SOURCE =
  String.raw`\bprocess\.env\s*(?:\?\.|\.)\s*${CREDENTIAL_ENV_NAME}\b` +
  '|' +
  String.raw`\bprocess\.env\s*(?:\?\.)?\s*\[\s*(['"\x60])${CREDENTIAL_ENV_NAME}\1\s*\]`;
const PROCESS_ENV_CREDENTIAL_READ = new RegExp(PROCESS_ENV_CREDENTIAL_READ_SOURCE);
const CREDENTIAL_ENV_NAME_TOKEN = new RegExp(String.raw`\b${CREDENTIAL_ENV_NAME}\b`);
const DESTRUCTURE_FROM_PROCESS_ENV = /\}\s*(?::[^=]*)?=\s*process\.env\b(?!\s*(?:\?\.|\.|\[))/;
const PROCESS_ENV_WHOLE = new RegExp(
  [
    String.raw`\bprocess\.env\b(?!\s*(?:\?\.|\.|\[))`,
    String.raw`\bprocess\s*(?:\?\.\s*)?\[\s*['"\x60]env['"\x60]\s*\]`,
    String.raw`\brequire\s*\(\s*['"](?:node:)?process['"]\s*\)\s*(?:\?\.|\.)\s*env\b`,
    String.raw`(?:[=:(,]|\breturn)\s*(?:(?:globalThis|global)\s*\.\s*)?process\s*(?:[;,)}]|$)`,
    String.raw`=\s*require\s*\(\s*['"](?:node:)?process['"]\s*\)\s*(?:[;,)]|$)`,
  ].join('|')
);
const DESTRUCTURE_FROM_PROCESS =
  /\}\s*(?::[^=]*)?=\s*(?:process|require\s*\(\s*['"](?:node:)?process['"]\s*\))\s*(?:[;,)]|$)/;
const IMPORT_FROM_PROCESS = /\bfrom\s*['"](?:node:)?process['"]/;
const PROCESS_ENV_COPY_BINDING =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:\{\s*\.\.\.\s*process\.env\b|structuredClone\s*\(\s*process\.env\s*\))/;
/**
 * Match both halves of the key pair: an INI writer emits one line per key. `aws_session_token`
 * alone is no identity.
 */
const INI_CREDENTIAL_KEY_SITE = /\baws_(access_key_id|secret_access_key)\b/;
const INI_WRITER_CALL_SITE = /\bwriteProfileCredentialsFile\s*\(/;
const INI_WRITER_DECLARATION = /\bfunction\s+writeProfileCredentialsFile\b/;
const RESTORE_CALL = /\bapplyCallerIdentityCredentials\s*\(/;
const ANNOTATION = 'cdkd-local-env-identity:';

type Shape =
  | 'env-keys'
  | 'caller-read'
  | 'process-env-read'
  | 'process-env-whole'
  | 'ini-key'
  | 'ini-writer-call';
type Verdict = 'restores' | 'reads-caller' | 'annotated' | 'undeclared';

interface Site {
  file: string;
  line: number;
  text: string;
  /**
   * Comment-stripped line: counts must filter on this, never on `text`, or a trailing comment
   * keeps a count alive.
   */
  code: string;
  shape: Shape;
  verdict: Verdict;
}

function enclosingBlockRestores(lines: string[], index: number, target?: string): boolean {
  const restore =
    target === undefined
      ? RESTORE_CALL
      : new RegExp(String.raw`\bapplyCallerIdentityCredentials\s*\(\s*${target.replace(/\$/g, '\\$')}\s*[,)]`);
  for (let i = index; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    if (!isCommentLine(raw) && restore.test(stripComments(raw))) return true;
    if (i > index && /^\}/.test(raw)) return false;
  }
  return false;
}

function importLines(lines: string[]): Set<number> {
  const out = new Set<number>();
  let inImport = false;
  lines.forEach((line, i) => {
    // Test the terminator on stripped text; the opener must exclude `(`, or a dynamic
    // `import(...)` opens an import that never closes.
    const trimmed = stripComments(line).trim();
    if (!inImport && /^import[\s{'"]/.test(trimmed)) {
      out.add(i);
      if (!/;\s*$/.test(trimmed)) inImport = true;
      return;
    }
    if (inImport) {
      out.add(i);
      if (/;\s*$/.test(trimmed)) inImport = false;
    }
  });
  return out;
}

function destructuresCredentialFromProcessEnv(lines: string[], index: number): boolean {
  const pattern = destructuringPattern(lines, index, DESTRUCTURE_FROM_PROCESS_ENV);
  if (pattern === undefined) return false;
  return pattern === UNBALANCED || CREDENTIAL_ENV_NAME_TOKEN.test(pattern) || pattern.includes('...');
}

const UNBALANCED = '\u0000unbalanced';

/** Returns `UNBALANCED` past the cap, which callers must treat as a site (fail closed). */
function destructuringPattern(lines: string[], index: number, closingRe: RegExp): string | undefined {
  const closing = stripComments(lines[index] ?? '');
  const match = closingRe.exec(closing);
  if (match === null) return undefined;
  let pattern = closing.slice(0, match.index + 1);
  const balance = (text: string): number =>
    (text.match(/\}/g)?.length ?? 0) - (text.match(/\{/g)?.length ?? 0);
  for (let i = index - 1; balance(pattern) > 0; i--) {
    if (i < 0 || index - i > 60) return UNBALANCED;
    const raw = lines[i] ?? '';
    pattern = `${isCommentLine(raw) ? '' : stripComments(raw)}\n${pattern}`;
  }
  return pattern;
}

function processEnvBinding(lines: string[], index: number, imports: Set<number>): boolean {
  const code = stripComments(lines[index] ?? '');
  const pattern = destructuringPattern(lines, index, DESTRUCTURE_FROM_PROCESS);
  if (pattern !== undefined) {
    return pattern === UNBALANCED || /\benv\b/.test(pattern) || pattern.includes('...');
  }
  if (!imports.has(index) || !IMPORT_FROM_PROCESS.test(code)) return false;
  let statement = code;
  for (let i = index - 1; i >= 0 && imports.has(i) && !/;\s*$/.test(stripComments(lines[i] ?? '')); i--) {
    statement = `${stripComments(lines[i] ?? '')}\n${statement}`;
  }
  const head = statement.replace(IMPORT_FROM_PROCESS, '');
  const moduleName =
    /\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(head)?.[1] ??
    /\bimport\s+(?!type\b)([A-Za-z_$][\w$]*)\s*(?:[,;]|$)/.exec(head.trim())?.[1];
  return /\benv\b/.test(head) || (moduleName !== undefined && moduleName !== 'process');
}

function credentialKeysNamed(code: string): Set<string> {
  const keys = new Set<string>();
  const sources = [PROCESS_ENV_CREDENTIAL_READ_SOURCE, String.raw`(['"])${CREDENTIAL_ENV_NAME}\1`];
  for (const source of sources) {
    for (const m of code.matchAll(new RegExp(source, 'g'))) {
      const key = CREDENTIAL_ENV_NAME_TOKEN.exec(m[0])?.[0];
      if (key !== undefined) keys.add(key);
    }
  }
  return keys;
}

function annotationGovernsRead(lines: string[], index: number): boolean {
  const seen = credentialKeysNamed(stripComments(lines[index] ?? ''));
  let top = index;
  while (top > 0) {
    const above = lines[top - 1] ?? '';
    if (isCommentLine(above)) break;
    const keys = credentialKeysNamed(stripComments(above));
    if (keys.size === 0 || [...keys].some((k) => seen.has(k))) break;
    for (const k of keys) seen.add(k);
    top--;
  }
  return hasAnnotationAbove(lines, top, ANNOTATION);
}

function annotationGovernsKeyLine(lines: string[], index: number): boolean {
  let seen = credentialKeysNamed(stripComments(lines[index] ?? ''));
  if (seen.size === 0) return hasAnnotationAbove(lines, index, ANNOTATION);
  const frames: { base: Set<string>; union: Set<string> }[] = [];
  const opener = /^(?:if\s*\([^()]*\)\s*)?\{$/;
  const elseLine = /^\}\s*else\s*(?:if\s*\([^()]*\)\s*)?\{$/;
  let top = index;
  for (let i = index - 1; i >= 0 && index - i <= 15; i--) {
    const raw = lines[i] ?? '';
    if (isCommentLine(raw)) {
      if (isAnnotationCommentLine(raw, ANNOTATION)) break;
      continue;
    }
    const code = stripComments(raw).trim();
    if (code === '') continue;
    // A bare `}` closes an earlier block: climbing into it would borrow that block's reason.
    if (code === '}') break;
    if (elseLine.test(code)) {
      const frame = frames.at(-1) ?? { base: new Set<string>(), union: new Set<string>() };
      if (frames.length === 0) frames.push(frame);
      for (const k of seen) frame.union.add(k);
      seen = new Set(frame.base);
    } else if (opener.test(code)) {
      const frame = frames.pop();
      if (frame !== undefined) seen = new Set([...frame.union, ...seen]);
    } else if (CREDENTIAL_KEY_SITE.test(code) && !PROCESS_ENV_CREDENTIAL_READ.test(code)) {
      const keys = credentialKeysNamed(code);
      if (keys.size === 0 || [...keys].some((k) => seen.has(k))) break;
      for (const k of keys) seen.add(k);
    } else {
      break;
    }
    top = i;
  }
  return hasAnnotationAbove(lines, top, ANNOTATION);
}

function shapeOf(code: string): Shape | undefined {
  // `process.env` shapes must come first: `callerEnvCredentials()?.x ?? process.env.Y` can still
  // fall back to the role's value.
  if (PROCESS_ENV_CREDENTIAL_READ.test(code)) return 'process-env-read';
  if (PROCESS_ENV_WHOLE.test(code)) return 'process-env-whole';
  if (CALLER_READ_SITE.test(code)) return 'caller-read';
  if (CREDENTIAL_KEY_SITE.test(code)) return 'env-keys';
  if (INI_CREDENTIAL_KEY_SITE.test(code)) return 'ini-key';
  if (INI_WRITER_CALL_SITE.test(code) && !INI_WRITER_DECLARATION.test(code)) {
    return 'ini-writer-call';
  }
  return undefined;
}

function shapeAt(
  lines: string[],
  index: number,
  imports: Set<number> = new Set()
): Shape | undefined {
  const code = stripComments(lines[index] ?? '');
  if (processEnvBinding(lines, index, imports)) return 'process-env-whole';
  if (imports.has(index)) return undefined;
  if (DESTRUCTURE_FROM_PROCESS.test(code)) {
    return shapeOf(code.replace(DESTRUCTURE_FROM_PROCESS, '} = DESTRUCTURED;'));
  }
  if (DESTRUCTURE_FROM_PROCESS_ENV.test(code)) {
    if (destructuresCredentialFromProcessEnv(lines, index)) return 'process-env-read';
    return shapeOf(code.replace(DESTRUCTURE_FROM_PROCESS_ENV, '} = DESTRUCTURED'));
  }
  return shapeOf(code);
}

function collectSites(): Site[] {
  const sites: Site[] = [];
  for (const file of surfaceFiles()) {
    if (!isInSurface(file)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    const imports = importLines(lines);
    lines.forEach((text, i) => {
      if (isCommentLine(text)) return;
      const code = stripComments(text);
      const site = siteAt(lines, i, imports);
      if (site === undefined) return;
      sites.push({ file, line: i + 1, text: text.trim(), code, ...site });
    });
  }
  return sites;
}

function siteAt(
  lines: string[],
  index: number,
  imports: Set<number> = importLines(lines)
): { shape: Shape; verdict: Verdict } | undefined {
  if (isCommentLine(lines[index] ?? '')) return undefined;
  const shape = shapeAt(lines, index, imports);
  if (shape === undefined) return undefined;
  if (shape === 'caller-read') return { shape, verdict: 'reads-caller' };
  if (shape === 'env-keys' && enclosingBlockRestores(lines, index)) {
    return { shape, verdict: 'restores' };
  }
  const copy = PROCESS_ENV_COPY_BINDING.exec(stripComments(lines[index] ?? ''))?.[1];
  if (shape === 'process-env-whole' && copy !== undefined && enclosingBlockRestores(lines, index, copy)) {
    return { shape, verdict: 'restores' };
  }
  const annotated =
    shape === 'process-env-read'
      ? annotationGovernsRead(lines, index)
      : shape === 'env-keys'
        ? annotationGovernsKeyLine(lines, index)
      : hasAnnotationAbove(lines, index, ANNOTATION);
  return { shape, verdict: annotated ? 'annotated' : 'undeclared' };
}

function countOf(sites: Site[], verdict: Verdict): number {
  return sites.filter((s) => s.verdict === verdict).length;
}

function shapeCount(sites: Site[], shape: Shape): number {
  return sites.filter((s) => s.shape === shape).length;
}

describe('every identity reaching an emulated workload through process env or a mounted credentials file declares a verdict', () => {
  const sites = collectSites();

  it('sees the population it claims to guard, per shape', () => {
    expect(sites.length, 'total credential-channel sites').toBeGreaterThanOrEqual(32);
    expect(new Set(sites.map((s) => s.file)).size, 'files with a site').toBeGreaterThanOrEqual(5);
    expect(countOf(sites, 'restores'), '`restores` sites').toBeGreaterThanOrEqual(3);
    expect(countOf(sites, 'reads-caller'), '`reads-caller` sites').toBeGreaterThanOrEqual(1);
    expect(countOf(sites, 'annotated'), '`annotated` sites').toBeGreaterThanOrEqual(28);
    expect(shapeCount(sites, 'env-keys'), '`env-keys` shape').toBeGreaterThanOrEqual(24);
    expect(shapeCount(sites, 'caller-read'), '`caller-read` shape').toBeGreaterThanOrEqual(1);
    expect(shapeCount(sites, 'process-env-read'), '`process-env-read` shape').toBeGreaterThanOrEqual(
      3
    );
    expect(shapeCount(sites, 'ini-key'), '`ini-key` shape').toBeGreaterThanOrEqual(2);
    expect(shapeCount(sites, 'ini-writer-call'), '`ini-writer-call` shape').toBeGreaterThanOrEqual(
      4
    );
  });

  it('sees BOTH env-channel spellings, so adopting the shared constant did not empty the shape', () => {
    const envKeySites = sites.filter((s) => s.shape === 'env-keys');
    expect(
      envKeySites.filter((s) => /\bAWS_CREDENTIAL_ENV_KEYS\b/.test(s.code)).length,
      'sites naming the shared constant'
    ).toBeGreaterThanOrEqual(3);
    expect(
      envKeySites.filter((s) => /'AWS_ACCESS_KEY_ID'/.test(s.code)).length,
      'sites naming the quoted key'
    ).toBeGreaterThanOrEqual(6);
    expect(
      envKeySites.filter((s) => /(['"])AWS_(?:SECRET_ACCESS_KEY|SESSION_TOKEN)\1/.test(s.code))
        .length,
      'sites naming the quoted secret or token'
    ).toBeGreaterThanOrEqual(12);
  });

  it('has no site that leaves the question open', () => {
    const undeclared = sites
      .filter((s) => s.verdict === 'undeclared')
      .map((s) => `${s.file}:${s.line}  [${s.shape}]  ${s.text}`);

    expect(
      undeclared,
      'This writes or reads an AWS credential on the `cdkd local` surface — into the process ' +
        'environment a container inherits, or into the INI credentials file it bind-mounts — ' +
        'and the source it copies from may hold a `--role-arn` assumed role rather than the ' +
        "caller's identity. If the value comes from `process.env`, call " +
        '`applyCallerIdentityCredentials(env)` in the same function (see ' +
        '`src/utils/caller-credentials.ts`). If it comes from the caller, take it from ' +
        '`callerEnvCredentials()`. A READ of a credential variable out of `process.env` ' +
        '(`process.env.X`, `process.env[\'X\']`, or destructuring) holds the `--role-arn` ' +
        'role when one is set, and takes the comment; so does the WHOLE `process.env` taken as ' +
        'a value (a spread, an alias, an argument) unless its function restores the copy. ' +
        'If neither applies — the identity was chosen by ' +
        '`--assume-role` / `--assume-task-role` / `--profile`, or the value is a ' +
        'placeholder — write a `cdkd-local-env-identity: <reason>` comment above it.'
    ).toEqual([]);
  });

  it('keeps the two fences pointed at different channels', () => {
    const envChannelFiles = new Set(sites.map((s) => s.file));
    const clientFiles = clientChannelFiles();
    expect(clientFiles.size, 'files the sibling fence covers').toBeGreaterThanOrEqual(5);
    // `local-state-loader.ts` has only `new AwsClients(` sites, so this fails if the comparand
    // narrows to `awsClientDefaults(`.
    expect(
      clientFiles,
      'a file whose only client shape is `new AwsClients(` must still count as client-channel'
    ).toContain('src/cli/commands/local-state-loader.ts');
    const envOnly = [...envChannelFiles].filter((f) => !clientFiles.has(f));
    expect(envOnly.length, 'files this fence covers that the client fence cannot').toBeGreaterThan(
      0
    );
    const clientOnly = [...clientFiles].filter((f) => !envChannelFiles.has(f));
    expect(
      clientOnly.length,
      'files the client fence covers that this one cannot'
    ).toBeGreaterThan(0);
  });

  it('refuses a trailing comment as a restore, and an empty reason as an annotation', () => {
    const trailingCommentClaimsARestore = [
      "  env['AWS_ACCESS_KEY_ID'] = process.env['AWS_ACCESS_KEY_ID'] ?? '';",
      '  // applyCallerIdentityCredentials(env) is not needed here',
      '  const x = 1; // applyCallerIdentityCredentials(env) not needed',
      '}',
    ];
    expect(
      enclosingBlockRestores(trailingCommentClaimsARestore, 0),
      'a mention inside a comment must not count as a restore'
    ).toBe(false);
    const realRestore = [
      "  env['AWS_ACCESS_KEY_ID'] = process.env['AWS_ACCESS_KEY_ID'] ?? '';",
      '  applyCallerIdentityCredentials(env);',
      '}',
    ];
    expect(enclosingBlockRestores(realRestore, 0)).toBe(true);

    expect(isAnnotationCommentLine('  // cdkd-local-env-identity:', ANNOTATION)).toBe(false);
    expect(isAnnotationCommentLine('  // cdkd-local-env-identity:   ', ANNOTATION)).toBe(false);
    expect(
      isAnnotationCommentLine("  const tag = 'cdkd-local-env-identity: x';", ANNOTATION)
    ).toBe(false);
    expect(
      isAnnotationCommentLine('  // cdkd-local-env-identity: the caller chose this', ANNOTATION)
    ).toBe(true);
    expect(
      hasAnnotationAbove(
        ['  // cdkd-local-env-identity:', "  env['AWS_ACCESS_KEY_ID'] = x;"],
        1,
        ANNOTATION
      )
    ).toBe(false);
  });

  it('classifies the INI channel as its own shape, and ignores an import of the writer', () => {
    expect(shapeOf('    `aws_access_key_id = ${creds.accessKeyId}`,')).toBe('ini-key');
    expect(shapeOf('  profileCredsFile = await writeProfileCredentialsFile(p, creds);')).toBe(
      'ini-writer-call'
    );
    expect(shapeOf('export async function writeProfileCredentialsFile(')).toBeUndefined();
    const multiLineImport = [
      'import {',
      '  applyCallerIdentityCredentials,',
      '  AWS_CREDENTIAL_ENV_KEYS,',
      "} from '../../utils/caller-credentials.js';",
      '',
      "const x = 'AWS_ACCESS_KEY_ID';",
    ];
    const excluded = importLines(multiLineImport);
    expect([...excluded].sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    expect(excluded.has(5)).toBe(false);
  });

  it('classifies every spelling of a `process.env` credential read, and nothing else (#5866)', () => {
    const one = (line: string) => shapeAt([line], 0);
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) {
      for (const line of [
        `  const t = process.env.${key};`,
        `  const t = process.env?.${key};`,
        `  const t = process.env['${key}'];`,
        `  const t = process.env["${key}"];`,
        `  const t = process.env[\`${key}\`];`,
      ]) {
        expect(one(line), line).toBe('process-env-read');
      }
    }
    expect(one("  const r = process.env['AWS_REGION'];")).toBeUndefined();
    expect(one('  const r = process.env.AWS_SESSION_TOKEN_TTL;')).toBeUndefined();
    expect(one("  const t = env['AWS_SESSION_TOKEN'];")).toBe('env-keys');
    expect(one("  const ek = 'AWS_SESSION_TOKEN';")).toBe('env-keys');
    expect(one('  args.push(\'-e\', "AWS_SECRET_ACCESS_KEY");')).toBe('env-keys');
    expect(one('  throw new Error(`set AWS_SESSION_TOKEN first`);')).toBeUndefined();
    expect(one('  x(); // process.env.AWS_SESSION_TOKEN')).toBeUndefined();
    expect(one('  const u = `http://localhost/?t=${process.env.AWS_SESSION_TOKEN}`;')).toBe(
      'process-env-read'
    );
    expect(stripComments("  f('it\\'s // here', \"a//b\"); // note")).toBe(
      "  f('it\\'s // here', \"a//b\"); "
    );
    expect(stripComments('  x(/* c */ y); // z')).toBe('  x( y); ');
    expect(
      one('  const tk = callerEnvCredentials()?.sessionToken ?? process.env.AWS_SESSION_TOKEN;')
    ).toBe('process-env-read');
    expect(one('  const caller = callerEnvCredentials();')).toBe('caller-read');
    expect(one('  const value = process.env[key];')).toBeUndefined();

    expect(one('  const { AWS_SESSION_TOKEN } = process.env;')).toBe('process-env-read');
    expect(one('  const { AWS_SESSION_TOKEN: t }: NodeJS.ProcessEnv = process.env;')).toBe(
      'process-env-read'
    );
    expect(one('  const { AWS_REGION, ...rest } = process.env;')).toBe('process-env-read');
    const multiLine = [
      '  const {',
      '    AWS_REGION: region,',
      '    AWS_SECRET_ACCESS_KEY: secret,',
      '  } = process.env;',
    ];
    expect(shapeAt(multiLine, 3)).toBe('process-env-read');
    expect(one('  const { AWS_REGION, HOME } = process.env;')).toBeUndefined();
    expect(one('  const { AWS_SESSION_TOKEN } = creds;')).toBeUndefined();
    expect(destructuresCredentialFromProcessEnv(['  const { A } = process.env.X;'], 0)).toBe(false);
  });

  it('classifies the WHOLE environment taken as a value, and takes its restore (#5866)', () => {
    const one = (line: string) => shapeAt([line], 0);
    for (const line of [
      '  const env = { ...process.env };',
      '  const env = { ...process.env, FOO: 1 };',
      '  const pe = process.env;',
      '  for (const [k, v] of Object.entries(process.env)) {',
      '  spawn(cmd, args, { env: process.env });',
      '  const copy = structuredClone(process.env);',
      "  const t = process['env'].AWS_SESSION_TOKEN;",
    ]) {
      expect(one(line), line).toBe('process-env-whole');
    }
    const restored = [
      '  const env = { ...process.env };',
      "  const leaked = process.env['AWS_ACCESS_KEY_ID'];",
      '  applyCallerIdentityCredentials(env);',
      '}',
    ];
    expect(siteAt(restored, 0)).toEqual({ shape: 'process-env-whole', verdict: 'restores' });
    expect(siteAt(restored, 1)).toEqual({ shape: 'process-env-read', verdict: 'undeclared' });
    const unrelated = [
      '  spawn(cmd, args, { env: process.env });',
      '  const copy = { ...process.env };',
      '  applyCallerIdentityCredentials(env);',
      '}',
    ];
    expect(siteAt(unrelated, 0)?.verdict).toBe('undeclared');
    expect(siteAt(unrelated, 1)?.verdict).toBe('undeclared');
    expect(one('  const { HOME } = process.env, env2 = { ...process.env };')).toBe(
      'process-env-whole'
    );
  });

  it('classifies the `env` export of `process` bound under any name (#5866)', () => {
    const at = (lines: string[], i = 0) => siteAt(lines, i)?.shape;
    expect(at(['  const { env } = process;'])).toBe('process-env-whole');
    expect(at(['  const { env: penv } = process;'])).toBe('process-env-whole');
    expect(at(["  const { env: penv } = require('node:process');"])).toBe('process-env-whole');
    expect(at(["  const penv = require('process').env;"])).toBe('process-env-whole');
    expect(at(["import { env as penv } from 'node:process';"])).toBe('process-env-whole');
    expect(at(['import {', '  argv,', '  env as penv,', "} from 'node:process';"], 3)).toBe(
      'process-env-whole'
    );
    expect(at(["import * as proc from 'node:process';"])).toBe('process-env-whole');
    expect(at(["import proc from 'node:process';"])).toBe('process-env-whole');
    expect(at(['  const pr = process;'])).toBe('process-env-whole');
    expect(at(['  const pg = globalThis.process;'])).toBe('process-env-whole');
    expect(at(['  const pg = global.process;'])).toBe('process-env-whole');
    expect(at(["  const pr = require('node:process');"])).toBe('process-env-whole');
    expect(at(['  const { platform: pf, ...restp } = process;'])).toBe('process-env-whole');
    expect(at(["import process from 'node:process';"])).toBeUndefined();
    expect(at(["import * as process from 'node:process';"])).toBeUndefined();
    expect(at(["import type { ProcessEnv } from 'node:process';"])).toBeUndefined();
    expect(at(['  const { argv, platform } = process;'])).toBeUndefined();
    expect(at(["import { argv } from 'node:process';"])).toBeUndefined();
    expect(at(["import { env } from './config.js';"])).toBeUndefined();
    expect(at(["import { AWS_CREDENTIAL_ENV_KEYS } from '../../utils/caller-credentials.js';"])).toBeUndefined();
  });

  it('lets a contiguous run of `process.env` reads share one annotation, and no further', () => {
    const triple = [
      '  // cdkd-local-env-identity: the triple is the role, for cdkd itself',
      "  const a = process.env['AWS_ACCESS_KEY_ID'];",
      "  const s = process.env['AWS_SECRET_ACCESS_KEY'];",
      '  const t = process.env.AWS_SESSION_TOKEN;',
    ];
    expect(annotationGovernsRead(triple, 3)).toBe(true);
    const interrupted = [
      '  // cdkd-local-env-identity: the triple is the role, for cdkd itself',
      "  const a = process.env['AWS_ACCESS_KEY_ID'];",
      '  doSomething(a);',
      '  const t = process.env.AWS_SESSION_TOKEN;',
    ];
    expect(annotationGovernsRead(interrupted, 3)).toBe(false);
    const written = [
      '  // cdkd-local-env-identity: the caller named this profile',
      "  env['AWS_ACCESS_KEY_ID'] = c.accessKeyId;",
      "  env['AWS_SECRET_ACCESS_KEY'] = c.secretAccessKey;",
      '  if (c.sessionToken) {',
      "    env['AWS_SESSION_TOKEN'] = c.sessionToken;",
      '  } else {',
      '    // long-lived keys: strip any inherited token',
      "    delete env['AWS_SESSION_TOKEN'];",
      '  }',
    ];
    expect(siteAt(written, 4)?.verdict).toBe('annotated');
    expect(siteAt(written, 7)?.verdict).toBe('annotated');
    const afterCode = [...written.slice(0, 3), '  doSomething();', "  env['AWS_SESSION_TOKEN'] = t;"];
    expect(siteAt(afterCode, 4)?.verdict).toBe('undeclared');
    for (const late of [
      "  env['AWS_ACCESS_KEY_ID'] = leakedRoleKey;",
      "  args.push('-e', 'AWS_SESSION_TOKEN');",
    ]) {
      expect(siteAt([...written, late], written.length)?.verdict, late).toBe('undeclared');
    }
    const keyless = [
      '  // cdkd-local-env-identity: placeholder',
      "  e2['AWS_ACCESS_KEY_ID'] = 'x';",
      "  for (const k of AWS_CREDENTIAL_ENV_KEYS) e2[k] = process.env[k] ?? '';",
    ];
    expect(siteAt(keyless, 2)?.verdict).toBe('undeclared');
    expect(siteAt([...keyless.slice(0, 2), ...keyless.slice(2), "  e2['AWS_SESSION_TOKEN'] = 'y';"], 3)?.verdict).toBe(
      'undeclared'
    );
    const closedBlock = [
      '  if (x) {',
      '    // cdkd-local-env-identity: reason for the key id alone',
      "    env['AWS_ACCESS_KEY_ID'] = k;",
      '  }',
      "  env['AWS_SECRET_ACCESS_KEY'] = leak;",
    ];
    expect(siteAt(closedBlock, 4)?.verdict).toBe('undeclared');
    const callInCondition = [
      ...written.slice(0, 3),
      '  if (leak(env)) {',
      "    env['AWS_SESSION_TOKEN'] = t;",
      '  }',
    ];
    expect(siteAt(callInCondition, 4)?.verdict).toBe('undeclared');
    const duplicate = [...triple, '  leak = process.env.AWS_SESSION_TOKEN;'];
    expect(annotationGovernsRead(duplicate, 4)).toBe(false);
    expect(siteAt(duplicate, 4)?.verdict).toBe('undeclared');
  });

  it('keeps a nested `src/cli/commands/local/**` file and the emulator shim in scope', () => {
    expect(isInSurface('src/cli/commands/local/foo.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/local-start-api/command.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/local-start-api/nested/deep.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/local-invoke.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/local-profile-credentials-file.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/ecs-service-emulator.ts')).toBe(true);
    expect(isInSurface('src/local/nested/deep/thing.ts')).toBe(true);
    expect(isInSurface('src\\local\\nested\\thing.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/deploy.ts')).toBe(false);
    expect(isInSurface('src/cli/commands/localish.ts')).toBe(false);
    expect(isInSurface('src/local/notes.md')).toBe(false);
  });

  it('presents an EXTRA_SURFACE_FILES entry to the predicate even from outside a ROOT', () => {
    expect(surfaceFiles()).toContain('src/cli/commands/ecs-service-emulator.ts');
    for (const extra of EXTRA_SURFACE_FILES) {
      expect(isInSurface(extra), `${extra} must be in surface`).toBe(true);
    }
  });
});
