import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript-v6';
import {
  joinContinuedLines,
  splitShellCommands,
  stripTrailingComment,
  findCliVariables,
} from './check-integ-cli-flags.js';

export const MODE_ENV = 'CDKD_TEST_UPDATE';

/** The reason group may match empty, so a bare marker is rejected rather than read as no marker. */
const ALLOW_MARKER = /^\s*(?:\/\/|\/\*|\*)?\s*allow-mode-gated-drop\s*:(.*?)(?:\*\/)?\s*$/m;

export interface DeployStep {
  line: number;
  modes: string[] | null;
  raw: string;
}

function stripHeredocBodies(script: string): string {
  const out: string[] = [];
  const lines = script.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    out.push(lines[i]!);
    const m = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(lines[i]!);
    if (!m) continue;
    const endRe = new RegExp(`^\\s*${m[1]!}\\s*$`);
    i += 1;
    while (i < lines.length && !endRe.test(lines[i]!)) i += 1;
    if (i < lines.length) out.push(lines[i]!);
  }
  return out.join('\n');
}

function unquote(rhs: string): string {
  const m = /^(["'])([\s\S]*)\1$/.exec(rhs);
  return m ? m[2]! : rhs;
}

function expandVars(value: string, vars: Map<string, string>): string | null {
  if (/`|\$\(/.test(value)) return null;

  let unresolved = false;
  const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, a, b) => {
    const name = (a ?? b) as string;
    const known = vars.get(name);
    if (known === undefined) {
      unresolved = true;
      return '';
    }
    return known;
  });

  // A leftover `$` (e.g. `${VAR:-}`) would glue to a token and cause a false drop, so give up
  // instead.
  if (unresolved || expanded.includes('$')) return null;
  return expanded;
}

function parseModeValue(rhs: string, vars: Map<string, string>): string[] | null {
  const expanded = expandVars(unquote(rhs), vars);
  if (expanded === null) return null;
  return expanded
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function parseDeploySteps(content: string): DeployStep[] {
  const cliVars = findCliVariables(content);
  const cliRef = [...cliVars]
    .map((v) => `\\$\\{${v}\\}|\\$${v}\\b`)
    .concat(['cli\\.js'])
    .join('|');
  const steps: DeployStep[] = [];
  let ambient: string[] | null = [];
  const vars = new Map<string, string>();

  const assignment = new RegExp(
    String.raw`^\s*(?:export\s+)?${MODE_ENV}=(".*?"|'.*?'|\S*)\s*(?:#.*)?$`,
  );
  // RHS must match `$(...)` with spaces (to invalidate the name); the end anchor excludes inline
  // env prefixes.
  const otherAssignment =
    /^\s*(?:export\s+|readonly\s+|local\s+)?([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\$\([^)]*\)|`[^`]*`|\S*)\s*(?:#.*)?$/;
  // Not anchored to segment start: other assignments or `env -u` may precede it, and deploys may
  // be indented.
  const inlinePrefix = new RegExp(String.raw`(?:^|[\s;&|(])${MODE_ENV}=(".*?"|'.*?'|\S*)`, 'g');
  const deployCall = new RegExp(String.raw`(?:${cliRef})[^;&|]*?\bdeploy\b`);

  for (const { text, line } of joinContinuedLines(stripHeredocBodies(content))) {
    const stripped = stripTrailingComment(text);

    if (new RegExp(String.raw`^\s*unset\s+${MODE_ENV}\b`).test(stripped)) {
      ambient = [];
      continue;
    }
    const bare = assignment.exec(stripped);
    if (bare) {
      ambient = parseModeValue(bare[1]!, vars);
      continue;
    }
    const other = otherAssignment.exec(stripped);
    if (other) {
      const expanded = expandVars(unquote(other[2]!), vars);
      if (expanded === null) vars.delete(other[1]!);
      else vars.set(other[1]!, expanded);
      continue;
    }

    for (const segment of splitShellCommands(stripped)) {
      if (!deployCall.test(segment)) continue;
      inlinePrefix.lastIndex = 0;
      let inline: RegExpExecArray | null = null;
      for (let m = inlinePrefix.exec(segment); m !== null; m = inlinePrefix.exec(segment)) {
        inline = m;
      }
      steps.push({
        line,
        modes: inline ? parseModeValue(inline[1]!, vars) : ambient,
        raw: segment.trim(),
      });
    }
  }

  return steps;
}

export type Cond =
  | { t: 'token'; token: string }
  | { t: 'and'; l: Cond; r: Cond }
  | { t: 'or'; l: Cond; r: Cond }
  | { t: 'not'; e: Cond }
  /**
   * An unresolved mode-list token; unlike `unknown`, it keeps the gate mode-derived so it is not
   * dropped.
   */
  | { t: 'unknown-token' }
  | { t: 'unknown' };

export type GateKind = 'construct' | 'resource-list' | 'property';

export interface ModeGate {
  line: number;
  cond: Cond;
  kind: GateKind;
  text: string;
  allowReason: string | null;
}

export function evaluateCond(cond: Cond, modes: string[]): boolean | null {
  switch (cond.t) {
    case 'token':
      return modes.includes(cond.token);
    case 'not': {
      const e = evaluateCond(cond.e, modes);
      return e === null ? null : !e;
    }
    case 'and': {
      const l = evaluateCond(cond.l, modes);
      const r = evaluateCond(cond.r, modes);
      if (l === false || r === false) return false;
      return l === null || r === null ? null : l && r;
    }
    case 'or': {
      const l = evaluateCond(cond.l, modes);
      const r = evaluateCond(cond.r, modes);
      if (l === true || r === true) return true;
      return l === null || r === null ? null : l || r;
    }
    case 'unknown-token':
    case 'unknown':
      return null;
  }
}

export function tokensOf(cond: Cond): string[] {
  switch (cond.t) {
    case 'token':
      return [cond.token];
    case 'not':
      return tokensOf(cond.e);
    case 'and':
    case 'or':
      return [...new Set([...tokensOf(cond.l), ...tokensOf(cond.r)])];
    case 'unknown-token':
    case 'unknown':
      return [];
  }
}

function isModeDerived(cond: Cond): boolean {
  switch (cond.t) {
    case 'token':
    case 'unknown-token':
      return true;
    case 'not':
      return isModeDerived(cond.e);
    case 'and':
    case 'or':
      return isModeDerived(cond.l) || isModeDerived(cond.r);
    case 'unknown':
      return false;
  }
}

export function collectModeGates(sourceText: string, fileName = 'stack.ts'): ModeGate[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const gates: ModeGate[] = [];

  const listBindings = new Set<string>();
  const condBindings = new Map<string, Cond>();
  const modeDerivedNames = new Set<string>();

  const isModeEnvRead = (node: ts.Node): boolean =>
    /process\s*\.\s*env\s*(\.|\[['"])/.test(node.getText()) && node.getText().includes(MODE_ENV);

  const collectBindings = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const name = node.name.text;
      const init = node.initializer;
      if (isModeEnvRead(init)) {
        if (/\.split\s*\(/.test(init.getText())) listBindings.add(name);
      } else {
        const cond = toCond(init);
        if (cond && isModeDerived(cond)) condBindings.set(name, cond);
        else if (readsModeList(init)) modeDerivedNames.add(name);
      }
    }
    ts.forEachChild(node, collectBindings);
  };

  const readsModeList = (node: ts.Node): boolean => {
    let found = false;
    const walk = (n: ts.Node): void => {
      if (found) return;
      if (ts.isIdentifier(n) && (listBindings.has(n.text) || modeDerivedNames.has(n.text) || condBindings.has(n.text))) {
        found = true;
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(node);
    return found;
  };

  const asIncludes = (node: ts.Node): Cond | null => {
    if (!ts.isCallExpression(node)) return null;
    const callee = node.expression;
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'includes') return null;
    if (!ts.isIdentifier(callee.expression) || !listBindings.has(callee.expression.text)) return null;
    const arg = node.arguments[0];
    if (!arg || !ts.isStringLiteralLike(arg)) return { t: 'unknown-token' };
    return { t: 'token', token: arg.text };
  };

  function toCond(node: ts.Node): Cond | null {
    if (ts.isParenthesizedExpression(node)) return toCond(node.expression);
    const inc = asIncludes(node);
    if (inc) return inc;
    if (ts.isIdentifier(node)) return condBindings.get(node.text) ?? null;
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const e = toCond(node.operand);
      return e ? { t: 'not', e } : null;
    }
    if (ts.isIdentifier(node) && modeDerivedNames.has(node.text)) {
      return { t: 'unknown-token' };
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
        const l = toCond(node.left);
        const r = toCond(node.right);
        if (!l && !r) return null;
        return {
          t: op === ts.SyntaxKind.AmpersandAmpersandToken ? 'and' : 'or',
          l: l ?? { t: 'unknown' },
          r: r ?? { t: 'unknown' },
        };
      }
      if (readsModeList(node)) return { t: 'unknown-token' };
    }
    if (readsModeList(node)) return { t: 'unknown-token' };
    return null;
  }

  collectBindings(sf);

  const lineOf = (node: ts.Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const snippet = (node: ts.Node): string => {
    const text = node.getText(sf).replace(/\s+/g, ' ').trim();
    return text.length > 90 ? `${text.slice(0, 87)}...` : text;
  };

  const allowReasonFor = (node: ts.Node): string | null => {
    const ranges: ts.CommentRange[] = [];
    let cursor: ts.Node | undefined = node;
    while (cursor) {
      ranges.push(...(ts.getLeadingCommentRanges(sourceText, cursor.getFullStart()) ?? []));
      if (ts.isStatement(cursor)) break;
      cursor = cursor.parent;
    }
    ranges.push(...(ts.getTrailingCommentRanges(sourceText, node.getEnd()) ?? []));

    for (const range of ranges) {
      const m = ALLOW_MARKER.exec(sourceText.slice(range.pos, range.end));
      if (m) return m[1]!.replace(/\*\/\s*$/, '').trim();
    }
    return null;
  };

  const isNonDeclarationValue = (node: ts.Node): boolean => {
    if (ts.isObjectLiteralExpression(node)) return node.properties.length === 0;
    if (ts.isArrayLiteralExpression(node)) return node.elements.length === 0;
    if (ts.isBlock(node)) return node.statements.length === 0;
    return (
      ts.isStringLiteralLike(node) ||
      ts.isNumericLiteral(node) ||
      node.kind === ts.SyntaxKind.TrueKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword ||
      node.kind === ts.SyntaxKind.NullKeyword ||
      ts.isIdentifier(node)
    );
  };

  const kindOf = (node: ts.Node): GateKind => {
    let hasNew = false;
    let hasResourceList = false;
    const walk = (n: ts.Node): void => {
      if (ts.isNewExpression(n)) hasNew = true;
      if (ts.isArrayLiteralExpression(n) && n.elements.some(ts.isObjectLiteralExpression)) {
        hasResourceList = true;
      }
      ts.forEachChild(n, walk);
    };
    walk(node);
    if (hasNew) return 'construct';
    if (hasResourceList) return 'resource-list';
    return 'property';
  };

  const record = (condNode: ts.Node, gated: ts.Node, anchor: ts.Node): void => {
    const cond = toCond(condNode);
    if (!cond || !isModeDerived(cond)) return;
    if (isNonDeclarationValue(gated)) return;
    gates.push({
      line: lineOf(anchor),
      cond,
      kind: kindOf(gated),
      text: snippet(gated),
      allowReason: allowReasonFor(anchor),
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isIfStatement(node)) {
      record(node.expression, node.thenStatement, node);
    } else if (ts.isConditionalExpression(node)) {
      // Record only the truthy arm: the false arm is an add-on-absence, and recording both doubles
      // findings.
      record(node.condition, node.whenTrue, node);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      (ts.isObjectLiteralExpression(node.right) || ts.isArrayLiteralExpression(node.right))
    ) {
      record(node.left, node.right, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return gates;
}

export type ViolationKind =
  | 'dropped-mid-run'
  | 'unresolvable-mode-list'
  | 'inconclusive-gate'
  | 'unreasoned-allow';

export interface Violation {
  fixture: string;
  file: string;
  line: number;
  kind: ViolationKind;
  gateKind: GateKind;
  blocking: boolean;
  message: string;
}

const STATEFUL_HINT =
  /\b(Tables?|Replicas?|Buckets?|Clusters?|Instances?|Databases?|Dbs?|Volumes?|FileSystems?|Domains?|Secrets?|Repositor(?:y|ies))\b/i;

function severityHint(gate: ModeGate): string {
  if (gate.kind === 'property') {
    return 'a property, so the later step merely flips it back — visibility only';
  }
  return STATEFUL_HINT.test(gate.text)
    ? 'this looks STATEFUL — a mid-run removal can destroy data or arm a long ' +
        'AWS-side lock (a DynamoDB replica removal arms a 24h source-region delete lock)'
    : 'the resource is deleted and (if the token returns) re-created mid-run';
}

export function lintFixture(
  fixture: string,
  file: string,
  stackSource: string,
  verifySource: string,
  reportUnresolvable = true,
): Violation[] {
  const gates = collectModeGates(stackSource, file);
  if (gates.length === 0) return [];

  const steps = parseDeploySteps(verifySource);
  const violations: Violation[] = [];

  for (const gate of gates) {
    if (gate.allowReason === '') {
      violations.push({
        fixture,
        file,
        line: gate.line,
        kind: 'unreasoned-allow',
        gateKind: gate.kind,
        blocking: true,
        message: `allow-mode-gated-drop needs a reason after the colon (${gate.text})`,
      });
    }
  }

  const unresolvable = reportUnresolvable ? steps.filter((s) => s.modes === null) : [];
  for (const step of unresolvable) {
    violations.push({
      fixture,
      file: 'verify.sh',
      line: step.line,
      kind: 'unresolvable-mode-list',
      gateKind: 'property',
      blocking: true,
      message:
        `${MODE_ENV} is set from a shell variable or command substitution, so the ` +
        `mode timeline cannot be checked: ${step.raw.slice(0, 80)}`,
    });
  }
  if (unresolvable.length > 0) return violations;

  for (const gate of gates) {
    if (gate.allowReason) continue;

    let seenPresent = false;
    for (const step of steps) {
      const present = evaluateCond(gate.cond, step.modes!);
      if (present === null) {
        violations.push({
          fixture,
          file,
          line: gate.line,
          kind: 'inconclusive-gate',
          gateKind: gate.kind,
          blocking: false,
          message:
            `condition carries a leaf this classifier cannot evaluate, so the mode ` +
            `timeline was not checked for it. Gate: ${gate.text}`,
        });
        break;
      }
      if (present) {
        seenPresent = true;
        continue;
      }
      if (!seenPresent) continue;

      const tokens = tokensOf(gate.cond).join(', ');
      violations.push({
        fixture,
        file,
        line: gate.line,
        kind: 'dropped-mid-run',
        gateKind: gate.kind,
        blocking: gate.kind !== 'property',
        message:
          `gated on [${tokens}] and DROPPED by the deploy at verify.sh:${step.line} ` +
          `(modes: ${step.modes!.length > 0 ? step.modes!.join(',') : '<empty>'}) — ` +
          `${severityHint(gate)}. If the removal is deliberate, mark the declaration ` +
          `with \`// allow-mode-gated-drop: <reason>\`. Gate: ${gate.text}`,
      });
      break;
    }
  }

  return violations;
}

export function fixtureStackFiles(fixtureDir: string): string[] {
  const out: string[] = [];
  for (const sub of ['lib', 'bin']) {
    const dir = join(fixtureDir, sub);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(join(sub, entry));
    }
  }
  return out;
}

export function lintFixtureTree(integRoot: string): Violation[] {
  const violations: Violation[] = [];

  for (const entry of readdirSync(integRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(integRoot, entry.name);
    const verify = join(dir, 'verify.sh');
    if (!existsSync(verify)) continue;
    const verifySource = readFileSync(verify, 'utf8');

    for (const rel of fixtureStackFiles(dir)) {
      violations.push(
        ...lintFixture(
          entry.name,
          rel,
          readFileSync(join(dir, rel), 'utf8'),
          verifySource,
          rel === fixtureStackFiles(dir)[0],
        ),
      );
    }
  }

  return violations;
}

export function formatViolation(v: Violation): string {
  const tag = v.blocking ? 'ERROR' : 'note';
  return `[${tag}] ${v.fixture}/${v.file}:${v.line} [${v.kind}/${v.gateKind}] ${v.message}`;
}
