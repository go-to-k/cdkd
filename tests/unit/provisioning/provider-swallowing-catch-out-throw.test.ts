import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript-v6';

const ROOT = join(process.cwd(), 'src/provisioning');

interface Site {
  readonly file: string;
  readonly line: number;
  readonly binding: string;
  readonly scope: string;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith('.ts')) out.push(p);
  }
  return out;
}

function isRejectingReturn(stmt: ts.Statement): boolean {
  return (
    ts.isReturnStatement(stmt) &&
    stmt.expression !== undefined &&
    ts.isCallExpression(stmt.expression) &&
    stmt.expression.expression.getText().endsWith('Promise.reject')
  );
}

/**
 * Unlisted statement kinds count as passable: the safe default, as the site lands in the enforced
 * bucket.
 */
function alwaysThrows(stmt: ts.Statement): boolean {
  if (ts.isThrowStatement(stmt) || isRejectingReturn(stmt)) return true;
  if (ts.isBlock(stmt)) return stmt.statements.some(alwaysThrows);
  if (ts.isIfStatement(stmt)) {
    return (
      stmt.elseStatement !== undefined &&
      alwaysThrows(stmt.thenStatement) &&
      alwaysThrows(stmt.elseStatement)
    );
  }
  if (ts.isTryStatement(stmt)) {
    if (stmt.finallyBlock !== undefined && stmt.finallyBlock.statements.some(alwaysThrows)) {
      return true;
    }
    return (
      stmt.catchClause !== undefined &&
      stmt.tryBlock.statements.some(alwaysThrows) &&
      stmt.catchClause.block.statements.some(alwaysThrows)
    );
  }
  if (ts.isSwitchStatement(stmt)) {
    const clauses = stmt.caseBlock.clauses;
    // An empty clause falls through, so it is not vacuously throwing; an empty last one exits the
    // switch.
    const last = clauses[clauses.length - 1];
    return (
      clauses.some((c) => ts.isDefaultClause(c)) &&
      last !== undefined &&
      last.statements.some(alwaysThrows) &&
      clauses.every((c) => c.statements.length === 0 || c.statements.some(alwaysThrows))
    );
  }
  if (ts.isLabeledStatement(stmt)) return alwaysThrows(stmt.statement);
  return false;
}

function containsNonThrowingExit(stmt: ts.Statement): boolean {
  let found = false;
  const walk = (node: ts.Node, inNestedLoop: boolean, inNestedSwitch: boolean): void => {
    if (found) return;
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isClassExpression(node)
    ) {
      return;
    }
    const nestedLoop =
      inNestedLoop ||
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node);
    // A `switch` catches `break` but not `continue`, so loops and switches are tracked separately.
    const nestedSwitch = inNestedSwitch || ts.isSwitchStatement(node);
    const caught = ts.isBreakStatement(node) ? nestedLoop || nestedSwitch : nestedLoop;
    const jumpsOut =
      (ts.isBreakStatement(node) || ts.isContinueStatement(node)) &&
      (!caught || node.label !== undefined);
    if (jumpsOut || (ts.isReturnStatement(node) && !isRejectingReturn(node))) {
      found = true;
      return;
    }
    ts.forEachChild(node, (child) => walk(child, nestedLoop, nestedSwitch));
  };
  walk(stmt, false, false);
  return found;
}

/**
 * Judges the occurrence, not the handler: a String() reached only on a throwing path cannot
 * degrade.
 */
function occurrenceCanDegrade(block: ts.Block, occurrence: ts.Node): boolean {
  const index = block.statements.findIndex(
    (s) => occurrence.getStart() >= s.getStart() && occurrence.getEnd() <= s.getEnd()
  );
  if (index === -1) return true;
  const host = block.statements[index]!;
  if (containsNonThrowingExit(host)) return true;
  if (alwaysThrows(host)) return false;
  // Walk the suffix in order: a trailing `throw` can follow the `continue` that degrades.
  for (const stmt of block.statements.slice(index + 1)) {
    if (containsNonThrowingExit(stmt)) return true;
    if (alwaysThrows(stmt)) return false;
  }
  return true;
}

function enclosingScope(node: ts.Node): string {
  for (let n: ts.Node | undefined = node; n !== undefined; n = n.parent) {
    if ((ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) && n.name !== undefined) {
      return n.name.getText();
    }
    if (ts.isPropertyDeclaration(n) && n.name !== undefined) return n.name.getText();
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) return n.name.text;
  }
  return '<module>';
}

function collectFrom(
  sf: ts.SourceFile,
  fileLabel: string,
  population: 'swallowing' | 'rethrowing' = 'swallowing'
): Site[] {
  const sites: Site[] = [];

  const record = (param: string, body: ts.Block, anchor: ts.Node): void => {
    const walk = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === 'String' &&
        n.arguments.length === 1 &&
        ts.isIdentifier(n.arguments[0]!) &&
        n.arguments[0]!.text === param &&
        occurrenceCanDegrade(body, n) === (population === 'swallowing')
      ) {
        sites.push({
          file: fileLabel,
          line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
          binding: param,
          scope: enclosingScope(anchor),
        });
      }
      ts.forEachChild(n, walk);
    };
    walk(body);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
      const d = node.variableDeclaration.name;
      if (ts.isIdentifier(d)) record(d.text, node.block, node);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'catch' &&
      node.arguments.length === 1
    ) {
      const cb = node.arguments[0]!;
      if (
        (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
        cb.parameters.length === 1 &&
        ts.isIdentifier(cb.parameters[0]!.name) &&
        ts.isBlock(cb.body)
      ) {
        record(cb.parameters[0]!.name.getText(), cb.body, node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return sites;
}

function collect(file: string, population: 'swallowing' | 'rethrowing' = 'swallowing'): Site[] {
  const text = readFileSync(file, 'utf-8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const diagnostics = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics;
  if (diagnostics !== undefined && diagnostics.length > 0) {
    throw new Error(`${file}: ${diagnostics.length} parse diagnostic(s) — scan REFUSED`);
  }
  return collectFrom(sf, file.slice(ROOT.length + 1), population);
}

const EXEMPT: readonly {
  readonly file: string;
  readonly scope: string;
  readonly binding: string;
}[] = [];

const files = sourceFiles(ROOT);
const all = files.flatMap((f) => collect(f));
const swallowing = all.filter(
  (s) => !EXEMPT.some((e) => e.file === s.file && e.scope === s.scope && e.binding === s.binding)
);

/**
 * Keep empty: convert a new rethrowing site instead of adding an entry. Bare String(err) becomes
 * safeStringify(err); `.detail` drops the `Name: ` prefix.
 */
const RETHROWING_CEILING: Readonly<Record<string, number>> = {};

describe('provisioning swallowing-handler out-throw (#3309 follow-up)', () => {
  it('leaves NO swallowing handler reading its caught value with a bare String()', () => {
    expect(
      swallowing.map((s) => `${s.file}:${s.line} (${s.scope})`),
      'a swallowing handler turns a graceful degradation into a hard failure; use `describeAwsFailure(err).detail`'
    ).toEqual([]);
  });

  // Persisted reasons must keep String(x) text; `.detail` is x.message and drops x.name.
  const PERSISTED_REASON_PATTERN =
    /(?:could not be|was not) deleted: \$\{(?:safeStringify|describeAwsFailure)\(/;

  const PERSISTED_REASON_SITES: readonly string[] = [
    'providers/acm-certificate/update.ts',
    'providers/apigateway/resource-deployment.ts',
    'providers/iam-managed-policy/update.ts',
    'providers/iam-role/update.ts',
  ];

  it('lists every persisted orphanReason site, so a fifth cannot appear unwatched', () => {
    const found = sourceFiles(ROOT)
      .filter((f) => PERSISTED_REASON_PATTERN.test(readFileSync(f, 'utf-8')))
      .map((f) => f.slice(ROOT.length + 1))
      .sort();
    expect(found, 'a persisted orphanReason site is missing from PERSISTED_REASON_SITES').toEqual(
      [...PERSISTED_REASON_SITES].sort()
    );
  });

  it('keeps every persisted orphanReason on safeStringify, not on .detail', () => {
    for (const rel of PERSISTED_REASON_SITES) {
      const text = readFileSync(join(ROOT, rel), 'utf-8');
      const reasonLines = text.split('\n').filter((l) => PERSISTED_REASON_PATTERN.test(l));
      expect(reasonLines.length, `${rel}: no persisted orphanReason found`).toBeGreaterThan(0);
      for (const line of reasonLines) {
        expect(
          line,
          `${rel}: a persisted orphanReason must read safeStringify(err) -- ` +
            `describeAwsFailure(err).detail drops the error's name and SHORTENS a durable record`
        ).toContain('safeStringify(');
      }
    }
  });

  it('refuses a STALE or AMBIGUOUS exemption', () => {
    expect(EXEMPT).toHaveLength(0);
    for (const entry of EXEMPT) {
      const matched = all.filter(
        (s) => s.file === entry.file && s.scope === entry.scope && s.binding === entry.binding
      );
      expect(
        matched.length,
        `EXEMPT ${entry.file}#${entry.scope}(${entry.binding}) matched ${matched.length} sites; it must match exactly one`
      ).toBe(1);
    }
  });

  it('classifies every shape the two previous classifiers missed', () => {
    const probe = (source: string): number =>
      collectFrom(
        ts.createSourceFile('probe.ts', source, ts.ScriptTarget.Latest, true),
        'probe.ts'
      ).length;

    const DETECTED: Record<string, string> = {
      backwardShape:
        'try { a(); } catch (e) {\n  log(\n    `x: ${e instanceof Error ? e.message : String(e)}`\n  );\n}',
      aliasLogger: 'try { a(); } catch (e) { warn(`x: ${String(e)}`); }',
      commentedThrow: 'try { a(); } catch (e) {\n  // does not throw here\n  log(String(e));\n}',
      bareForm: 'try { a(); } catch (e) { log(`x: ${String(e)}`); }',
      arrowCatch: 'p.catch((e) => {\n  log(String(e));\n  return [];\n});',
      silentReturn: 'try { a(); } catch (e) {\n  last = String(e);\n  return undefined;\n}',
      conditionalRethrow: 'try { a(); } catch (e) {\n  if (x) { throw e; }\n  log(String(e));\n}',
      nestedContinue:
        'for (;;) {\n  try { a(); } catch (e) {\n    if (String(e).includes("x")) { continue; }\n    throw e;\n  }\n}',
      nestedBreak:
        'for (;;) {\n  try { a(); } catch (e) {\n    if (String(e).includes("x")) { break; }\n    throw e;\n  }\n}',
      nestedReturn:
        'try { a(); } catch (e) {\n  if (String(e).includes("x")) { return undefined; }\n  throw e;\n}',
      ifOnlyThenThrows: 'try { a(); } catch (e) {\n  if (x) { throw e; }\n  else { log(String(e)); }\n}',
      suffixExitBeforeThrow:
        'for (;;) {\n  try { a(); } catch (e) {\n    const m = String(e);\n    if (m.includes("x")) { continue; }\n    throw e;\n  }\n}',
      suffixReturnBeforeThrow:
        'try { a(); } catch (e) {\n  const m = String(e);\n  if (m.includes("x")) { return undefined; }\n  throw e;\n}',
      labelledBreakOutOfNestedLoop:
        'outer: for (;;) {\n  try { a(); } catch (e) {\n    const m = String(e);\n    for (;;) { if (m) { break outer; } }\n    throw e;\n  }\n}',
      switchEmptyLastClause:
        'try { a(); } catch (e) {\n  log(String(e));\n  switch (k) {\n    default: throw e;\n    case 1:\n  }\n}',
      tryFinallyOnly:
        'try { a(); } catch (e) {\n  log(String(e));\n  try { b(); } finally { c(); }\n}',
      ifThenThrowsNoElse:
        'try { a(); } catch (e) {\n  const m = String(e);\n  if (m.includes("x")) { throw e; }\n  log(m);\n}',
      ifOnlyElseThrows:
        'try { a(); } catch (e) {\n  if (x) { log(String(e)); } else { throw e; }\n}',
      innerTryCatchThrowsOnly:
        'try { a(); } catch (e) {\n  log(String(e));\n  try { b(); } catch (f) { throw f; }\n}',
      innerTryBlockThrowsOnly:
        'try { a(); } catch (e) {\n  log(String(e));\n  try { throw new Error("y"); } catch (f) { g(); }\n}',
      switchOnlyDefaultThrows:
        'try { a(); } catch (e) {\n  log(String(e));\n  switch (k) {\n    case 1: b(); break;\n    default: throw e;\n  }\n}',
      continueInsideNestedSwitch:
        'for (;;) {\n  try { a(); } catch (e) {\n    const m = String(e);\n    switch (k) {\n      case 1: if (m) { continue; }\n    }\n    throw e;\n  }\n}',
      floatingPromiseReject:
        'try { a(); } catch (e) {\n  log(String(e));\n  Promise.reject(e);\n}',
      switchNoDefault:
        'try { a(); } catch (e) {\n  switch (k) {\n    case 1: log(String(e)); throw e;\n  }\n}',
    };
    for (const [label, src] of Object.entries(DETECTED)) {
      expect(probe(src), `${label} must be classified swallowing`).toBeGreaterThan(0);
    }

    const REFUSED: Record<string, string> = {
      rethrows: 'try { a(); } catch (e) {\n  log(String(e));\n  throw e;\n}',
      otherIdentifier: 'try { a(); } catch (e) { log(String(count)); }',
      rejects: 'try { a(); } catch (e) {\n  log(String(e));\n  return Promise.reject(e);\n}',
      nestedThrowBothArms:
        'try { a(); } catch (e) {\n  log(String(e));\n  if (x) { throw e; } else { throw new Error("y"); }\n}',
      throwInsideBlock: 'try { a(); } catch (e) {\n  log(String(e));\n  {\n    throw e;\n  }\n}',
      returnInCallback:
        'try { a(); } catch (e) {\n  log(String(e));\n  items.forEach((i) => {\n    return i;\n  });\n  throw e;\n}',
      switchAllClausesThrow:
        'try { a(); } catch (e) {\n  log(String(e));\n  switch (k) {\n    case 1: throw e;\n    default: throw new Error("y");\n  }\n}',
      hostIsTheThrow:
        'try { a(); } catch (e) {\n  throw new Error(`wrapped: ${String(e)}`);\n}',
      breakBelongsToNestedLoop:
        'try { a(); } catch (e) {\n  const m = String(e);\n  for (;;) { if (m) { break; } }\n  throw e;\n}',
      continueBelongsToNestedLoop:
        'try { a(); } catch (e) {\n  const m = String(e);\n  for (;;) { if (m) { continue; } }\n  throw e;\n}',
      breakBelongsToNestedSwitch:
        'try { a(); } catch (e) {\n  const m = String(e);\n  switch (k) {\n    case 1: if (m) { break; }\n  }\n  throw e;\n}',
      returnInNestedFunctionDeclaration:
        'try { a(); } catch (e) {\n  log(String(e));\n  function h() { return 1; }\n  throw e;\n}',
      returnInFunctionExpression:
        'try { a(); } catch (e) {\n  log(String(e));\n  const h = function () { return 1; };\n  throw e;\n}',
      labelledThrow: 'try { a(); } catch (e) {\n  log(String(e));\n  lbl: { throw e; }\n}',
    };
    for (const [label, src] of Object.entries(REFUSED)) {
      expect(probe(src), `${label} must NOT be classified swallowing`).toBe(0);
    }
  });

  it('holds the rethrowing population at EXACTLY its ratchet (#3341)', () => {
    const rethrowing = files.flatMap((f) => collect(f, 'rethrowing'));
    const perFile = new Map<string, number>();
    for (const s of rethrowing) perFile.set(s.file, (perFile.get(s.file) ?? 0) + 1);
    const over = [...perFile]
      .filter(([file, n]) => n > (RETHROWING_CEILING[file] ?? 0))
      .map(([file, n]) => `${file}: ${n} > ${RETHROWING_CEILING[file] ?? 0} (over ceiling)`);
    expect(
      over,
      'a rethrowing handler must read its caught value through `describeAwsFailure(err).detail` ' +
        '(ternary spelling) or `safeStringify(err)` (bare spelling), not `String(err)`'
    ).toEqual([]);
    const loose = Object.entries(RETHROWING_CEILING)
      .filter(([file, ceiling]) => (perFile.get(file) ?? 0) < ceiling)
      .map(([file, ceiling]) => `${file}: ${perFile.get(file) ?? 0} < ${ceiling} (LOOSE)`);
    expect(
      loose,
      'the ratchet entry is above the file\'s real count: lower it to that count, or delete the entry when the file holds none'
    ).toEqual([]);
  });

  it('classifies the rethrowing population as the exact complement of the swallowing one', () => {
    const probe = (source: string, population: 'swallowing' | 'rethrowing'): number =>
      collectFrom(
        ts.createSourceFile('probe.ts', source, ts.ScriptTarget.Latest, true),
        'probe.ts',
        population
      ).length;
    const rethrows = 'try { a(); } catch (e) {\n  log(String(e));\n  throw e;\n}';
    const hostIsThrow = 'try { a(); } catch (e) {\n  throw new Error(`w: ${String(e)}`);\n}';
    const swallows = 'try { a(); } catch (e) { log(String(e)); }';
    expect(probe(rethrows, 'rethrowing')).toBe(1);
    expect(probe(hostIsThrow, 'rethrowing')).toBe(1);
    expect(probe(swallows, 'rethrowing')).toBe(0);
    expect(probe(rethrows, 'swallowing')).toBe(0);
    expect(probe(swallows, 'swallowing')).toBe(1);
    const ternaryThrow =
      'try { a(); } catch (e) {\n  throw new Error(`w: ${e instanceof Error ? e.message : String(e)}`);\n}';
    const catchThrow = 'p.catch((e) => {\n  throw new Error(String(e));\n});';
    expect(probe(ternaryThrow, 'rethrowing')).toBe(1);
    expect(probe(ternaryThrow, 'swallowing')).toBe(0);
    expect(probe(catchThrow, 'rethrowing')).toBe(1);
    expect(probe(catchThrow, 'swallowing')).toBe(0);
  });

  it('refuses a STALE ratchet entry', () => {
    const present = new Set(files.map((f) => f.slice(ROOT.length + 1)));
    const stale = Object.keys(RETHROWING_CEILING).filter((f) => !present.has(f));
    expect(stale, 'a ratchet entry names a file that no longer exists').toEqual([]);
  });

  it('reads the whole subtree, so a walk that stopped early cannot pass', () => {
    expect(files.length).toBeGreaterThan(90);
    expect(files.filter((f) => f.includes('/providers/')).length).toBeGreaterThan(70);
    expect(files.filter((f) => !f.includes('/providers/')).length).toBeGreaterThan(20);
  });
});
