import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

const IDENT_TOKEN = /[A-Za-z_$][\w$]*/g;

function valueTokens(expression: string): string[] {
  const out: string[] = [];
  for (const m of expression.matchAll(IDENT_TOKEN)) {
    const after = expression.slice(m.index + m[0].length);
    // Drop callees that take arguments (the arguments are walked); keep zero-arg calls, whose
    // return is the value.
    if (/^\s*\(\s*[^)\s]/.test(after)) continue;
    out.push(m[0]);
  }
  return out;
}

// Matches by shape, not a name list; already-sanitized names like `safeProfile` must remain sites
// so they get a verdict.
function namesAProfileValue(expression: string): boolean {
  return valueTokens(expression).some((t) => /profile/i.test(t));
}

/** Not a substring test for `arn`: that would match `warn` and `warning`. */
function namesARoleArn(expression: string): boolean {
  return valueTokens(expression).some(
    (t) => t === 'arn' || /[Rr]oleArn|ROLE_ARN/.test(t) || /(?:^|[a-z0-9_$])Arn(?:[A-Z0-9_]|$)/.test(t)
  );
}

const NOT_A_PROFILE_NAME = /\b(profileCredsFile|profileCredentialsFile)\s*\.\s*(?!profileName)/;
const INSTANCE_PROFILE = /[Ii]nstanceProfile|\bprofiles\b/;

function isProfileSite(expression: string): boolean {
  if (!namesAProfileValue(expression)) return false;
  if (NOT_A_PROFILE_NAME.test(expression)) return false;
  if (INSTANCE_PROFILE.test(expression)) return false;
  return true;
}

/**
 * ARN arm covers only surfaces where ARNs are user-supplied (argv or template literal); elsewhere
 * most are AWS-returned.
 */
function inArnScope(file: string): boolean {
  const posix = file.replace(/\\/g, '/');
  return (
    posix.startsWith('src/cli/') ||
    posix.startsWith('src/local/') ||
    posix === 'src/utils/role-arn.ts' ||
    posix === 'src/deployment/intrinsic-function-resolver.ts' ||
    posix.startsWith('src/deployment/intrinsic-resolver/')
  );
}

/**
 * Narrower than inArnScope on purpose: this arm ignores value class, so wider scope flags many
 * unrelated statements.
 */
function inMixedScope(file: string): boolean {
  const posix = file.replace(/\\/g, '/');
  return (
    /^src\/cli\/commands\/local-[^/]*(\/.+)?\.ts$/.test(posix) ||
    posix.startsWith('src/local/') ||
    posix === 'src/utils/role-arn.ts'
  );
}

function isRoleArnSite(expression: string): boolean {
  return namesARoleArn(expression);
}

/**
 * Every name here is trusted as render-safe: add only helpers that cannot be weaker than
 * displaySafe or displayIdent.
 */
const SANITIZER_CALL =
  /\b(displayIdent|displaySafe|displayAwsMessage|displayAssemblyPath|plainOrDescribed|quotedOrDescribed|describeLocalAwsFailureForWarn|describeStateBucketAccessFailure)\s*\(/;

const SANITIZED_LOCAL_DECL = /\bconst\s+([A-Za-z_$][\w$]*)\s*=/;

/** `function` only: proving a method name would also clear an unrelated `x.safe(v)`. */
const SANITIZED_FUNCTION_DECL = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/;

function declarationsOn(head: string): { name: string; at: number }[] {
  const found: { name: string; at: number }[] = [];
  for (const source of [SANITIZED_LOCAL_DECL, SANITIZED_FUNCTION_DECL]) {
    const all = new RegExp(source.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = all.exec(head)) !== null) {
      if (m[1]) found.push({ name: m[1], at: m.index });
    }
  }
  return found;
}

/**
 * Cut at the declaration's own `;`, so an inner declaration cannot inherit an outer statement's
 * sanitizer.
 */
function initializerTextFor(full: string, at: number): string {
  const tail = full.slice(at);
  const end = tail.indexOf(';');
  return end === -1 ? tail : tail.slice(0, end);
}

// No scope analysis, so a name counts as proven only if EVERY declaration of it in the file calls
// a sanitizer.
function sanitizedLocals(lines: string[]): Set<string> {
  const declared = new Map<string, { total: number; proven: number }>();
  lines.forEach((line, i) => {
    if (isCommentLine(line)) return;
    const head = stripLineComment(line);
    const names = declarationsOn(head);
    if (names.length === 0) return;
    const parts: string[] = [];
    for (let j = i; j < Math.min(lines.length, i + 20); j++) {
      const raw = lines[j] ?? '';
      const code = isCommentLine(raw) ? '' : stripLineComment(raw);
      parts.push(code);
      if (CLOSES_A_STATEMENT.test(code)) break;
    }
    // `parts[0]` is `head`, so an index into `head` is also an index into the join.
    const full = parts.join(' ');
    for (const { name, at } of names) {
      const seen = declared.get(name) ?? { total: 0, proven: 0 };
      seen.total += 1;
      if (SANITIZER_CALL.test(initializerTextFor(full, at))) seen.proven += 1;
      declared.set(name, seen);
    }
  });
  const proven = new Set<string>();
  for (const [name, seen] of declared) {
    if (seen.proven > 0 && seen.proven === seen.total) proven.add(name);
  }
  return proven;
}

/**
 * Proven locals match only as standalone identifiers: a local `profile` must not clear
 * `options.profile`.
 */
function isDeclared(expression: string, proven: Set<string>): boolean {
  if (SANITIZER_CALL.test(expression)) return true;
  return [...proven].some((name) =>
    new RegExp(`(?<![.?\\w$])${name}(?![\\w$])`).test(expression)
  );
}

/** One marker per value class, so one annotation cannot answer for another value on the same line. */
const PROFILE_ANNOTATION = 'cdkd-profile-display:';
const ARN_ANNOTATION = 'cdkd-arn-display:';
const MIXED_ANNOTATION = 'cdkd-raw-beside-safe:';

interface Site {
  file: string;
  line: number;
  text: string;
  valueClass: 'profile' | 'role-arn';
  shape: 'template' | 'concat';
  verdict: 'sanitized' | 'annotated' | 'undeclared';
}

function stripLineComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '/' && line[i + 1] === '/') return line.slice(0, i);
  }
  return line;
}

function isCommentLine(line: string): boolean {
  const t = line.trim();
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*');
}

const CLOSES_A_STATEMENT = /[;}]\s*$/;

function annotationAbove(lines: string[], index: number, marker: string): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const raw = lines[i] ?? '';
    if (raw.trim() === '') continue;
    if (!isCommentLine(raw)) {
      if (!CLOSES_A_STATEMENT.test(stripLineComment(raw))) continue;
      return false;
    }
    const at = raw.indexOf(marker);
    if (at !== -1 && raw.slice(at + marker.length).trim() !== '') return true;
  }
  return false;
}

function sourceFilesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

function concatOperands(code: string): string[] {
  const isWrappedChainOperand = /^\s*[A-Za-z_$][\w$.]*\s*\+\s*$/.test(code);
  if (!/['"`]/.test(code) && !isWrappedChainOperand) return [];
  const withoutLiterals = code.replace(/`[^`]*`|'[^']*'|"[^"]*"/g, ' ');
  if (!withoutLiterals.includes('+')) return [];
  return withoutLiterals
    .split('+')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/**
 * A substitution with a nested `${` yields only its children, so a ternary's condition is not read
 * as a render.
 */
function templateSubstitutions(code: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < code.length - 1; i++) {
    if (code[i] !== '$' || code[i + 1] !== '{') continue;
    let backslashes = 0;
    while (code[i - 1 - backslashes] === '\\') backslashes++;
    if (backslashes % 2 === 1) continue;
    let depth = 0;
    let end = -1;
    for (let j = i + 1; j < code.length; j++) {
      if (code[j] === '{') depth++;
      else if (code[j] === '}') {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) break;
    const expression = code.slice(i + 2, end);
    const nested = templateSubstitutions(expression);
    out.push(...(nested.length > 0 ? nested : [expression]));
    i = end;
  }
  return out;
}

/** Callers must skip to `end`, or a multi-line statement is reported once per line. */
function joinStatement(lines: string[], i: number): { text: string; end: number } {
  let text = stripLineComment(lines[i] ?? '');
  let end = i;
  for (let j = i + 1; j < Math.min(lines.length, i + 20); j++) {
    if (unclosedSubstitutions(text) === 0 && !/\+\s*$/.test(text)) break;
    const next = isCommentLine(lines[j] ?? '') ? '' : stripLineComment(lines[j] ?? '');
    text += ' ' + next;
    end = j;
  }
  return { text, end };
}

function mixedRenderLines(
  lines: string[],
  proven: Set<string> = new Set()
): { line: number; raw: string[]; exempt: boolean }[] {
  const out: { line: number; raw: string[]; exempt: boolean }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] ?? '';
    if (isCommentLine(text)) continue;
    const code = stripLineComment(text);
    if (/^\s*import\b/.test(code)) continue;
    const statement = joinStatement(lines, i);
    const exprsFromTemplate = templateSubstitutions(statement.text);
    const operands = concatOperands(statement.text);
    const exprs = [...exprsFromTemplate, ...operands];
    const safe = (e: string) => SANITIZER_CALL.test(e) || isDeclared(e, proven);
    const sanitized = exprs.filter(safe);
    // Concat operands only: the `+` split leaves punctuation artifacts; a punctuation-only `${}`
    // must still be reported.
    const dropsAsArtifact = (e: string): boolean =>
      operands.includes(e) && !/[A-Za-z0-9_$]/.test(e);
    // `safeMsg` is a template tag left behind when the concat split strips its literal.
    const isSafeMsgTag = (e: string): boolean => operands.includes(e) && e.trim() === 'safeMsg';
    const raw = exprs.filter(
      (e) =>
        !safe(e) &&
        e.trim() !== '' &&
        !/^\d+$/.test(e.trim()) &&
        !dropsAsArtifact(e) &&
        !isSafeMsgTag(e)
    );
    if (sanitized.length > 0 && raw.length > 0) {
      out.push({ line: i + 1, raw, exempt: annotationAbove(lines, i, MIXED_ANNOTATION) });
    }
    i = statement.end;
  }
  return out;
}

/** Count only braces reached from `${`; counting all braces absorbs unrelated statements. */
function unclosedSubstitutions(text: string): number {
  let open = 0;
  // Track backticks without skipping them, or an apostrophe inside a template opens a false quote
  // span.
  let tick = false;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (open === 0) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === '`') {
        tick = !tick;
        continue;
      }
      if (!tick && (ch === "'" || ch === '"')) {
        quote = ch;
        continue;
      }
      if (ch === '$' && text[i + 1] === '{') {
        open = 1;
        i++;
      }
      continue;
    }
    if (ch === '{') open++;
    else if (ch === '}') open--;
  }
  return open;
}

/** Only unaliased named imports, each proven in its declaring file rather than trusted by name. */
function importedSanitizers(file: string, lines: string[]): Set<string> {
  const proven = new Set<string>();
  const source = lines.join('\n');
  for (const m of source.matchAll(/^import\s+\{([^}]*)\}\s+from\s+'(\.[^']*)\.js';/gm)) {
    const target = path.posix.join(path.posix.dirname(file), `${m[2]}.ts`);
    let targetLines: string[];
    try {
      targetLines = readFileSync(target, 'utf8').split('\n');
    } catch {
      continue;
    }
    const there = sanitizedLocals(targetLines);
    for (const spec of m[1]!.split(',')) {
      const name = spec.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name) && there.has(name)) proven.add(name);
    }
  }
  return proven;
}

function collectSites(): Site[] {
  const sites: Site[] = [];
  for (const file of sourceFilesUnder('src')) {
    const lines = readFileSync(file, 'utf8').split('\n');
    const proven = new Set([...sanitizedLocals(lines), ...importedSanitizers(file, lines)]);
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i] ?? '';
      if (isCommentLine(text)) continue;
      const code = stripLineComment(text);
      if (/^\s*import\b/.test(code)) continue;

      const statement = joinStatement(lines, i);
      const exprs = templateSubstitutions(statement.text);
      const operands = concatOperands(statement.text);

      for (const [valueClass, belongs, marker] of [
        ['profile', isProfileSite, PROFILE_ANNOTATION],
        ['role-arn', isRoleArnSite, ARN_ANNOTATION],
      ] as const) {
        if (valueClass === 'role-arn' && !inArnScope(file)) continue;
        const matched = exprs.filter(belongs);
        let shape: Site['shape'] | undefined;
        if (matched.length > 0) shape = 'template';
        else if (operands.some(belongs)) shape = 'concat';
        if (shape === undefined) continue;

        const declared =
          shape === 'concat'
            ? operands.filter(belongs).every((e) => isDeclared(e, proven))
            : matched.every((e) => isDeclared(e, proven));
        const verdict = declared
          ? 'sanitized'
          : annotationAbove(lines, i, marker)
            ? 'annotated'
            : 'undeclared';
        sites.push({ file, line: i + 1, text: text.trim(), valueClass, shape, verdict });
      }
      i = statement.end;
    }
  }
  return sites;
}

describe('every rendering of a user-supplied --profile name declares a verdict (issue #3377)', () => {
  const sites = collectSites();

  it('sees the population it claims to guard, per shape and per verdict', () => {
    // Floors are hand-typed, per value class, so one arm emptying cannot hide behind the other.
    const profile = sites.filter((s) => s.valueClass === 'profile');
    const roleArn = sites.filter((s) => s.valueClass === 'role-arn');

    expect(profile.length, 'profile-rendering sites').toBeGreaterThanOrEqual(11);
    expect(
      new Set(profile.map((s) => s.file)).size,
      'files with a profile site'
    ).toBeGreaterThanOrEqual(6);
    expect(
      profile.filter((s) => s.shape === 'template').length,
      'profile `template` shape'
    ).toBeGreaterThanOrEqual(10);
    expect(
      profile.filter((s) => s.shape === 'concat').length,
      'profile `concat` shape -- the wrapped chain the template scan cannot see'
    ).toBeGreaterThanOrEqual(1);
    expect(
      profile.filter((s) => s.verdict === 'sanitized').length,
      'profile `sanitized` verdict'
    ).toBeGreaterThanOrEqual(3);
    expect(
      profile.filter((s) => s.verdict === 'annotated').length,
      'profile `annotated` verdict'
    ).toBeGreaterThanOrEqual(8);

    expect(roleArn.length, 'role-ARN rendering sites').toBeGreaterThanOrEqual(39);
    expect(
      new Set(roleArn.map((s) => s.file)).size,
      'files with a role-ARN site'
    ).toBeGreaterThanOrEqual(12);
    expect(
      roleArn.filter((s) => s.shape === 'template').length,
      'role-ARN `template` shape'
    ).toBeGreaterThanOrEqual(39);
    expect(
      roleArn.filter((s) => s.verdict === 'sanitized').length,
      'role-ARN `sanitized` verdict'
    ).toBeGreaterThanOrEqual(36);
    expect(
      roleArn.filter((s) => s.verdict === 'annotated').length,
      'role-ARN `annotated` verdict -- the deliberately non-display ones'
    ).toBeGreaterThanOrEqual(3);

    // Named per file: the totals stay green if a whole surface drops out of inArnScope.
    const arnFiles = new Set(roleArn.map((s) => s.file.replace(/\\/g, '/')));
    for (const file of [
      'src/cli/options/assume-role.ts',
      'src/cli/commands/drift/command.ts',
      'src/cli/commands/rollback/replay.ts',
      'src/utils/role-arn.ts',
      'src/deployment/intrinsic-resolver/stack-output.ts',
      'src/deployment/intrinsic-resolver/stack-state.ts',
    ]) {
      expect(arnFiles.has(file), `no role-ARN site in ${file}`).toBe(true);
    }
  });

  it('reaches every DIRECTORY the class spans, not just the reported one', () => {
    const files = new Set(sites.map((s) => s.file.replace(/\\/g, '/')));
    for (const dir of ['src/cli/commands/', 'src/state/', 'src/provisioning/']) {
      expect([...files].some((f) => f.startsWith(dir)), `no site under ${dir}`).toBe(true);
    }
  });

  it('has no site that leaves the question open', () => {
    const undeclared = sites
      .filter((s) => s.verdict === 'undeclared')
      .map((s) => `${s.file}:${s.line}  [${s.shape}]  ${s.text}`);

    expect(
      undeclared,
      'This interpolates a user-supplied `--profile <name>` -- argv, so untrusted text. ' +
        'If it is terminal-bound, render it through `displayIdent` (an untrusted IDENTIFIER: ' +
        'ASCII allowlist, length cap, visible boundary) -- NOT `displaySafe`, which is for ' +
        'free-form text. If it goes into a command cdkd tells an operator to RUN, gate it on ' +
        '`isPasteableIdent` as well and print no command when that fails: `displayIdent` ' +
        'renders `~evil` and `-rf` bare and the shell reads them as a home directory and a ' +
        'flag. If it is neither -- INI file bytes, a docker `-e` argument -- write a ' +
        '`cdkd-profile-display: <reason>` comment above it saying so.'
    ).toEqual([]);
  });

  it('refuses a bare marker and a mention inside code as an annotation', () => {
    expect(annotationAbove(['  // cdkd-profile-display:', '  const x = 1;'], 1, PROFILE_ANNOTATION)).toBe(false);
    expect(annotationAbove(['  // cdkd-profile-display:   ', '  const x = 1;'], 1, PROFILE_ANNOTATION)).toBe(false);
    expect(
      annotationAbove(["  const tag = 'cdkd-profile-display: x';", '  const x = 1;'], 1, PROFILE_ANNOTATION)
    ).toBe(false);
    expect(
      annotationAbove(['  // cdkd-profile-display: INI bytes, not terminal', '  const x = 1;'], 1, PROFILE_ANNOTATION)
    ).toBe(true);
    expect(
      annotationAbove(
        ['  // cdkd-profile-display: a reason', '  // more prose', '', '  const x = 1;'],
        3, PROFILE_ANNOTATION
      )
    ).toBe(true);
    expect(
      annotationAbove(
        ['  // cdkd-profile-display: a reason', '  const other = 1;', '  const x = 1;'],
        2, PROFILE_ANNOTATION
      )
    ).toBe(false);
    expect(
      annotationAbove(
        ['  // cdkd-profile-display: a reason', '  const lines: string[] = [', '    `[${p}]`,'],
        2, PROFILE_ANNOTATION
      )
    ).toBe(true);
    expect(
      annotationAbove(
        [
          '  // cdkd-profile-display: a reason',
          '  const hint = isPasteableIdent(profile)',
          "    ? 'x ' + profile",
        ],
        2, PROFILE_ANNOTATION
      )
    ).toBe(true);
    expect(
      annotationAbove(
        ['  // cdkd-profile-display: a reason', '  const other = compute();', '    `[${p}]`,'],
        2, PROFILE_ANNOTATION
      )
    ).toBe(false);
    expect(
      annotationAbove(
        ['  // cdkd-profile-display: a reason', '  }', '    `[${p}]`,'],
        2, PROFILE_ANNOTATION
      )
    ).toBe(false);
  });

  it('classifies the shapes and the exclusions it claims to', () => {
    expect(INSTANCE_PROFILE.test('`Created IAM instance profile: ${instanceProfileName}`')).toBe(
      true
    );
    expect(NOT_A_PROFILE_NAME.test('profileCredsFile.hostPath')).toBe(true);
    expect(NOT_A_PROFILE_NAME.test('file.profileName')).toBe(false);
    expect(NOT_A_PROFILE_NAME.test('profileCredsFile.profileName')).toBe(false);
    expect(isProfileSite('instanceProfileName')).toBe(false);
    expect(isProfileSite('options.profile')).toBe(true);
    expect(isProfileSite('recovery.profile')).toBe(true);
    expect(isProfileSite('profileCredsFile.hostPath')).toBe(false);
    expect(isProfileSite('file.profileName')).toBe(true);
    expect(isProfileSite('shownProfileName')).toBe(true);
    expect(isProfileSite('myProfile')).toBe(true);
    expect(isProfileSite('AWS_PROFILE_NAME')).toBe(true);
    expect(isProfileSite('stackName')).toBe(false);
    expect(isProfileSite('err.message')).toBe(false);

    expect(isDeclared('displayIdent(options.profile)', new Set())).toBe(true);
    expect(isDeclared('options.profile', new Set())).toBe(false);
  });

  it('matches a proven local as a standalone identifier, never as a property name', () => {
    const proven = new Set(['profile']);
    expect(isDeclared('profile', proven)).toBe(true);
    expect(isDeclared('options.profile', proven), 'a property access is NOT the local').toBe(
      false
    );
    expect(isDeclared('recovery?.profile', proven)).toBe(false);
    expect(isDeclared('shownProfile', proven), 'a longer name is not the local').toBe(false);
    expect(isDeclared('profileName', proven)).toBe(false);
    expect(isDeclared('`--profile ${profile}`', proven)).toBe(true);
  });

  it('refuses a name one of whose TWO declarations is unproven (go-to-k/cdkd#3397 P2)', () => {
    const bothProven = [
      '  const displayRoleArn = displayIdent(roleArn);',
      '  logger.debug(`a ${displayRoleArn}`);',
      '  const displayRoleArn = displayIdent(roleArn, { maxCodePoints: 612 });',
      '  logger.debug(`b ${displayRoleArn}`);',
    ];
    expect(sanitizedLocals(bothProven).has('displayRoleArn')).toBe(true);

    const oneReverted = [
      '  const displayRoleArn = roleArn;',
      '  logger.debug(`a ${displayRoleArn}`);',
      '  const displayRoleArn = displayIdent(roleArn, { maxCodePoints: 612 });',
      '  logger.debug(`b ${displayRoleArn}`);',
    ];
    expect(
      sanitizedLocals(oneReverted).has('displayRoleArn'),
      'a sibling declaration must not vouch for an unproven one'
    ).toBe(false);

    const otherOrder = [
      '  const displayRoleArn = displayIdent(roleArn, { maxCodePoints: 612 });',
      '  logger.debug(`a ${displayRoleArn}`);',
      '  const displayRoleArn = roleArn;',
      '  logger.debug(`b ${displayRoleArn}`);',
    ];
    expect(sanitizedLocals(otherOrder).has('displayRoleArn')).toBe(false);

    expect(sanitizedLocals(['  const shown = raw;']).has('shown')).toBe(false);
    const mixed = [...oneReverted, '  const safeThing = displaySafe(x);'];
    expect(sanitizedLocals(mixed).has('safeThing')).toBe(true);
  });

  it('counts EVERY declaration on a line, not just the leftmost (go-to-k/cdkd#3408)', () => {
    const twoOnOneLine = [
      '  const ids = xs.map((x) => { const shown = x.rawArn; return shown; });',
      '  const shown = displayIdent(other);',
      '  logger.info(`${shown}`);',
    ];
    expect(
      sanitizedLocals(twoOnOneLine).has('shown'),
      'the inner `const shown = x.rawArn` must count toward `shown`, so one proven ' +
        'declaration elsewhere cannot vouch for it'
    ).toBe(false);
    expect(sanitizedLocals(twoOnOneLine).has('ids')).toBe(false);

    const bothOnOneLine = ['  const a = displayIdent(x); const b = displaySafe(y);'];
    expect(sanitizedLocals(bothOnOneLine).has('a')).toBe(true);
    expect(sanitizedLocals(bothOnOneLine).has('b')).toBe(true);

    const inner = [
      '  const ids = xs.map((x) => { const shown = x.roleArn; return displayIdent(x.roleArn); });',
      '  logger.info(`${shown}`);',
    ];
    expect(
      sanitizedLocals(inner).has('shown'),
      'an inner `const shown = x.roleArn` must not be proven by a sanitizer later in the ' +
        'enclosing statement -- it would then vouch for every `${shown}` in the file'
    ).toBe(false);

    expect(sanitizedLocals(['  const a = raw; const b = displayIdent(y);']).has('a')).toBe(false);
    expect(sanitizedLocals(['  const a = raw; const b = displayIdent(y);']).has('b')).toBe(true);
  });

  it('proves a FUNCTION declaration wrapper, and does not prove a METHOD', () => {
    expect(
      sanitizedLocals(['function safe(value: unknown): string {', '  return displayIdent(value);', '}']).has('safe')
    ).toBe(true);
    expect(
      sanitizedLocals(['  safe(value: unknown): string {', '    return displayIdent(value);', '  }']).has('safe')
    ).toBe(false);
    expect(
      sanitizedLocals(['function safe(value: unknown): string {', '  return String(value);', '}']).has('safe')
    ).toBe(false);
  });

  it('classifies the ROLE-ARN class by shape, and does not match mere lookalikes', () => {
    expect(isRoleArnSite('arn')).toBe(true);
    expect(isRoleArnSite('roleArn')).toBe(true);
    expect(isRoleArnSite('args.assumeRoleArn')).toBe(true);
    expect(isRoleArnSite('options.ecrRoleArn')).toBe(true);
    expect(isRoleArnSite('shape.baseArn')).toBe(true);
    expect(isRoleArnSite('displayIdent(arn)')).toBe(true);

    expect(isRoleArnSite('warn')).toBe(false);
    expect(isRoleArnSite('logger.warn')).toBe(false);
    expect(isRoleArnSite('warning')).toBe(false);
    expect(isRoleArnSite('learned')).toBe(false);
    expect(isRoleArnSite('stackName')).toBe(false);
  });

  it('scopes the ROLE-ARN arm to the USER-SUPPLIED-ARN surfaces, and the MIXED arm separately', () => {
    expect(inMixedScope('src/cli/commands/local-run-task.ts')).toBe(true);
    expect(inMixedScope('src/local/ecr-puller.ts')).toBe(true);
    expect(inMixedScope('src/cli/options.ts')).toBe(false);
    expect(inMixedScope('src/cli/commands/drift/command.ts')).toBe(false);
    expect(inMixedScope('src/deployment/intrinsic-function-resolver.ts')).toBe(false);
    expect(inMixedScope('src/utils/role-arn.ts')).toBe(true);

    expect(inArnScope('src/cli/options.ts')).toBe(true);
    expect(inArnScope('src/cli/commands/rollback.ts')).toBe(true);
    expect(inArnScope('src/utils/role-arn.ts')).toBe(true);
    expect(inArnScope('src/deployment/intrinsic-function-resolver.ts')).toBe(true);
    expect(inArnScope('src/deployment/intrinsic-resolver/support.ts')).toBe(true);

    expect(inArnScope('src/provisioning/providers/acm-certificate-provider.ts')).toBe(false);
    expect(inArnScope('src/provisioning/providers/dynamodb-table-provider.ts')).toBe(false);
    expect(inArnScope('src/provisioning/cloud-control-provider.ts')).toBe(false);
    expect(inArnScope('src/state/lock-manager.ts')).toBe(false);
    expect(inArnScope('src/deployment/deploy-engine.ts')).toBe(false);
    expect(inArnScope('src/utils/role-arn-helpers.ts')).toBe(false);
  });

  it('keeps the cdkd local surface inside BOTH arms, prefix-shaped not name-shaped', () => {
    for (const predicate of [inArnScope, inMixedScope]) {
      expect(predicate('src/cli/commands/local-invoke.ts')).toBe(true);
      expect(predicate('src/cli/commands/local-run-task.ts')).toBe(true);
      expect(predicate('src/cli/commands/local-run-task/stack-account.ts')).toBe(true);
      expect(predicate('src/local/ecr-puller.ts')).toBe(true);
      expect(predicate('src/local/nested/deep.ts')).toBe(true);
    }
    expect(inMixedScope('src/cli/commands/localish.ts')).toBe(false);
    expect(inMixedScope('src/cli/commands/deploy.ts')).toBe(false);
    expect(inArnScope('src/cli/commands/localish.ts')).toBe(true);
    expect(inArnScope('src\\cli\\options.ts')).toBe(true);
    expect(inMixedScope('src\\local\\ecr-puller.ts')).toBe(true);
  });

  it('keeps the two value classes separate, so one verdict cannot answer for the other', () => {
    const both = '`AssumeRole(${displayIdent(args.assumeRoleArn)}) for ${options.profile}`';
    const exprs = [...both.matchAll(/\$\{([^{}]*)\}/g)].map((m) => m[1] ?? '');
    expect(exprs.filter(isRoleArnSite)).toEqual(['displayIdent(args.assumeRoleArn)']);
    expect(exprs.filter(isProfileSite)).toEqual(['options.profile']);
    expect(PROFILE_ANNOTATION).not.toBe(ARN_ANNOTATION);
    expect(
      annotationAbove(['  // cdkd-profile-display: a reason', '  const x = 1;'], 1, ARN_ANNOTATION)
    ).toBe(false);
    expect(
      annotationAbove(['  // cdkd-arn-display: a reason', '  const x = 1;'], 1, ARN_ANNOTATION)
    ).toBe(true);
  });

  it('has no STATEMENT that sanitizes one value and renders its NEIGHBOUR raw', () => {
    const offenders: string[] = [];
    const exempted: string[] = [];
    const scanned: string[] = [];
    for (const file of sourceFilesUnder('src')) {
      if (!inMixedScope(file)) continue;
      scanned.push(file);
      const lines = readFileSync(file, 'utf8').split('\n');
      for (const hit of mixedRenderLines(lines, sanitizedLocals(lines))) {
        const row = `${file}:${hit.line}  raw: ${hit.raw.join(' | ')}`;
        (hit.exempt ? exempted : offenders).push(row);
      }
    }

    // Floors catch a broken walk, which looks like a clean tree; the file floor sits below the
    // real count on purpose.
    expect(scanned.length, 'files the mixed-render walk read').toBeGreaterThanOrEqual(60);
    expect(
      exempted.length,
      'statements that WOULD offend but carry a `cdkd-raw-beside-safe:` reason -- ' +
        'zero here means the walk found nothing at all, not that the tree is clean'
    ).toBeGreaterThanOrEqual(5);

    expect(
      offenders,
      'This statement renders one value through `displayIdent` / `displaySafe` and another ' +
        'RAW beside it, so the guard is defeated by its own neighbour -- an SDK error message ' +
        'is the usual culprit, and STS and SSM both echo a submitted value verbatim in a ' +
        'validation error, so it comes back in past the guard. Sanitize the neighbour too (an ' +
        'error message is free-form text: `displaySafe`), or write a ' +
        '`cdkd-raw-beside-safe: <reason>` comment above it saying why that operand cannot ' +
        'carry anything.'
    ).toEqual([]);
  });

  it('sees the mixed-render shape it claims to, in every direction', () => {
    const offending = ['  `AssumeRole(${displayIdent(arn)}) failed: ${err.message}`'];
    expect(mixedRenderLines(offending)).toHaveLength(1);
    expect(mixedRenderLines(offending)[0]?.raw).toEqual(['err.message']);
    expect(mixedRenderLines(offending)[0]?.exempt).toBe(false);

    expect(
      mixedRenderLines([
        '      `failed for ${displayIdent(shape.name)}: ${',
        '        err instanceof Error ? err.message : String(err)',
        '      }`',
      ]),
      'the multi-line shape must be seen'
    ).toHaveLength(1);
    expect(
      mixedRenderLines([
        '      `failed for ${displayIdent(shape.name)}: ${displaySafe(',
        '        err instanceof Error ? err.message : String(err)',
        '      )}`',
      ])
    ).toEqual([]);

    expect(
      mixedRenderLines(['  `${displayIdent(arn)} ${displaySafe(err.message)}`'])
    ).toEqual([]);
    expect(mixedRenderLines(['  `${arn} failed: ${err.message}`'])).toEqual([]);
    expect(
      mixedRenderLines(['  `needs \\${AWS::AccountId}: ${displaySafe(err.message)}`'])
    ).toEqual([]);
    expect(
      mixedRenderLines(['  `C:\\\\${raw}: ${displaySafe(err.message)}`'])[0]?.raw
    ).toEqual(['raw']);
    expect(
      mixedRenderLines(["  `${raw} failed: ${describeLocalAwsFailureForWarn(err, 'X')}`"])[0]?.raw
    ).toEqual(['raw']);
    const annotated = mixedRenderLines([
      '  // cdkd-raw-beside-safe: the other operand is a caller literal',
      '  `${displayIdent(arn)} ${purpose}`',
    ]);
    expect(annotated).toHaveLength(1);
    expect(annotated[0]?.exempt).toBe(true);
    const bare = mixedRenderLines([
      '  // cdkd-raw-beside-safe:',
      '  `${displayIdent(arn)} ${purpose}`',
    ]);
    expect(bare[0]?.exempt).toBe(false);
  });

  it('strips a // comment but not a // INSIDE a string literal', () => {
    expect(stripLineComment('  const x = 1; // note')).toBe('  const x = 1; ');
    expect(stripLineComment('  // whole line')).toBe('  ');
    expect(stripLineComment('  const u = `see https://x`;')).toBe('  const u = `see https://x`;');
    expect(stripLineComment("  const u = 'a//b';")).toBe("  const u = 'a//b';");
    expect(stripLineComment('  const u = "a//b"; // tail')).toBe('  const u = "a//b"; ');
    expect(stripLineComment("  const u = 'a\\'//b'; // tail")).toBe("  const u = 'a\\'//b'; ");
    expect(unclosedSubstitutions(stripLineComment("  const s = '\\${';"))).toBe(0);
  });

  it('is not fooled by an APOSTROPHE inside a template literal (round 6)', () => {
    const withApostrophe = [
      "      `cdkd can't resolve ${displayIdent(shape.name)}: ${",
      '        err instanceof Error ? err.message : String(err)',
      '      }`',
    ];
    expect(mixedRenderLines(withApostrophe), 'an apostrophe hid the shape').toHaveLength(1);
    const without = [
      '      `cdkd cannot resolve ${displayIdent(shape.name)}: ${',
      '        err instanceof Error ? err.message : String(err)',
      '      }`',
    ];
    expect(mixedRenderLines(without)).toHaveLength(1);
    expect(unclosedSubstitutions(String.raw`  const s = '\${';`)).toBe(0);
    expect(unclosedSubstitutions('  `a ${')).toBe(1);
  });

  it('keeps a ZERO-ARG call as a value, and still drops a callee with arguments', () => {
    expect(isProfileSite('cfg.getProfile()')).toBe(true);
    expect(isRoleArnSite('resolveArn()')).toBe(true);
    expect(isRoleArnSite('describeLayerArnRejection(parsed.rejection)')).toBe(false);
    expect(isProfileSite('resolveProfileCredentials(x)')).toBe(false);
    expect(isProfileSite('resolveProfileCredentials(options.profile)')).toBe(true);
    expect(isProfileSite('displayIdent(options.profile)')).toBe(true);
  });

  it('sees a raw CONCAT operand beside a sanitized substitution (round 6)', () => {
    expect(
      mixedRenderLines(['  `x ${displayIdent(arn)} ` + err.message + \' y\''])
    ).toHaveLength(1);
    expect(
      mixedRenderLines(['  `x ${displayIdent(arn)} ` + displaySafe(err.message)'])
    ).toEqual([]);
  });

  it('extracts a substitution whose expression CONTAINS braces', () => {
    expect(
      templateSubstitutions('`x ${displayIdent(arn, { maxCodePoints: CAP })} y`')
    ).toEqual(['displayIdent(arn, { maxCodePoints: CAP })']);
    expect(
      templateSubstitutions("`${o.profile ? `--profile ${displayIdent(o.profile)}` : 'x'}`")
    ).toEqual(['displayIdent(o.profile)']);
    expect(templateSubstitutions('`${a} and ${f(b, { k: 1 })} and ${c}`')).toEqual([
      'a',
      'f(b, { k: 1 })',
      'c',
    ]);
    expect(templateSubstitutions('`${broken')).toEqual([]);
  });

  it('splits a concatenation into OPERANDS, and judges each on its own', () => {
    const mixed = "'a ' + displayIdent(x) + ' b ' + options.profile";
    expect(concatOperands(mixed).filter(isProfileSite)).toEqual(['options.profile']);
    expect(concatOperands("prefix + profile + suffix + 'x'").filter(isProfileSite)).toEqual([
      'profile',
    ]);
    expect(concatOperands('          profile +').filter(isProfileSite)).toEqual(['profile']);
    expect(concatOperands('const n = a + b;')).toEqual([]);
    expect(concatOperands("const s = 'a + b';").filter(isProfileSite)).toEqual([]);
  });

  it('accepts a sanitized LOCAL only when its declaration proves it', () => {
    const real = ['  const shownProfile = displayIdent(profile);'];
    expect(sanitizedLocals(real).has('shownProfile')).toBe(true);
    expect(isDeclared('shownProfile', sanitizedLocals(real))).toBe(true);

    const mutated = ['  const shownProfile = profile;'];
    expect(sanitizedLocals(mutated).has('shownProfile')).toBe(false);
    expect(isDeclared('shownProfile', sanitizedLocals(mutated))).toBe(false);

    const wrapped = [
      '  const safeProfile =',
      '    recovery?.profile === undefined',
      '      ? undefined',
      '      : displaySafe(recovery.profile, { asciiOnly: true });',
    ];
    expect(sanitizedLocals(wrapped).has('safeProfile')).toBe(true);
    const nextStatement = [
      '  const safeProfile = recovery.profile;',
      '  const other = displaySafe(x);',
    ];
    expect(sanitizedLocals(nextStatement).has('safeProfile')).toBe(false);
    const commented = [
      '  // displaySafe is not needed here',
      '  const safeProfile = recovery.profile;',
    ];
    expect(sanitizedLocals(commented).has('safeProfile')).toBe(false);
  });
});
