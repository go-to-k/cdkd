/**
 * go-to-k/cdkd#9651: every rollback-replay site that leaves a copy live in AWS while state and
 * `supersededResources` drop it writes the run's left-live registry, which the moved-id cleanup and
 * the new-copy checks read. A leave-live site is found by what it cannot omit: the user-facing
 * line saying the copy is untracked (or a helper building it), or the Retain bookkeeping that
 * keeps it. Each must reach a registry write on its own path: a write in the marker's block or an
 * enclosing block of the same function, or a call there to a local function that writes.
 */

import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';
import ts from 'typescript-v6';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const roots = ['src/deployment/rollback-executor', 'src/deployment/rollback-executor.ts'];

const TEXT_MARKERS = [/no longer tracked/, /no record holds it/];
const CALL_MARKERS = new Set([
  'retainedSurvivorMessages',
  'unrecordedOldCopyRemedy',
  'keepRemedy',
]);
const IDENT_MARKERS = new Set(['UNVERIFIED_COPY_REMEDY']);
const WRITES = new Set(['noteLeftLiveCopy', 'noteRetainedCreate', 'noteLeftLive']);

/**
 * Reviewed markers with no write on their path, by `file#function`, with the count expected there.
 * Each says why no untracked copy is left, or where it is noted.
 */
const EXEMPT: Record<string, { count: number; why: string }> = {
  'src/deployment/rollback-executor/messages.ts#retainedSurvivorMessages': {
    count: 2,
    why: 'the message builder itself; its callers are emit sites',
  },
  'src/deployment/rollback-executor/readopt-keep.ts#keepRemedy': {
    count: 1,
    why: 'the message builder itself; its callers are emit sites',
  },
  'src/deployment/rollback-executor/replaced-survivor.ts#<module>': {
    count: 1,
    why: 'the declaration of UNVERIFIED_COPY_REMEDY',
  },
  'src/deployment/rollback-executor/replay-revert.ts#replayReadopt': {
    count: 1,
    why: 'the event reason for a Retain-kept copy, after ccCreateKeys.retain beside its write',
  },
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts#finish': {
    count: 5,
    why:
      'retainedSurvivorMessages for the copy noted where `retained` is decided; the failed delete ' +
      'writes under the `!recordSuperseded` its remedies branch on (route test: bucket delete fails)',
  },
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts#keep': {
    count: 1,
    why: 'writes under the `!entryRecorded` its remedy branches on (route test: kept for --orphan)',
  },
  'src/deployment/rollback-executor/replay-moved-id-cleanup.ts#runMovedIdCleanups': {
    count: 4,
    why: 'untracked() runs under the `superseded === undefined` each remedy branches on (route tests)',
  },
  'src/deployment/rollback-executor/replay-orphan-delete.ts#replayOrphanFlag': {
    count: 2,
    why: 'writes under the `record` its event reason and the key-ledger retain are guarded by',
  },
  'src/deployment/rollback-executor/readopt-keep.ts#holdRetainedNewKey': {
    count: 1,
    why: 'the line for a Retain-kept key, whose callers note the copy beside ccCreateKeys.retain',
  },
  'src/deployment/rollback-executor/replay-orphan-delete.ts#replayOrphanRetain': {
    count: 1,
    why: 'the event reason after the write in the same `if (record)` path',
  },
};

function files(): string[] {
  const out: string[] = [];
  const walk = (path: string): void => {
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path)) walk(join(path, name));
    } else if (path.endsWith('.ts') && !path.endsWith('.d.ts')) out.push(path);
  };
  for (const root of roots) walk(join(repoRoot, root));
  return out.sort();
}

const rel = (path: string): string => relative(repoRoot, path).split(sep).join('/');

function calleeName(node: ts.CallExpression): string | undefined {
  const e = node.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return undefined;
}

function functionName(fn: ts.Node | undefined): string {
  if (fn === undefined) return '<module>';
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name !== undefined) {
    return fn.name.getText();
  }
  const parent = fn.parent;
  if (parent !== undefined && ts.isVariableDeclaration(parent)) return parent.name.getText();
  if (parent !== undefined && ts.isPropertyAssignment(parent)) return parent.name.getText();
  return '<anonymous>';
}

const isFunction = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n);

function enclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  for (let n = node.parent; n !== undefined; n = n.parent) if (isFunction(n)) return n;
  return undefined;
}

/** The marker's own path: each enclosing node up to its function. */
function pathTo(node: ts.Node): Set<ts.Node> {
  const out = new Set<ts.Node>();
  for (let n: ts.Node | undefined = node.parent; n !== undefined; n = n.parent) {
    out.add(n);
    if (isFunction(n)) break;
  }
  return out;
}

interface Scan {
  markers: Array<{ node: ts.Node; site: string; line: number }>;
  writes: ts.CallExpression[];
  calls: ts.CallExpression[];
  localWriters: Set<string>;
}

function scan(source: ts.SourceFile): Scan {
  const out: Scan = { markers: [], writes: [], calls: [], localWriters: new Set() };
  const mark = (node: ts.Node): void => {
    out.markers.push({
      node,
      site: functionName(enclosingFunction(node)),
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
    });
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      if (TEXT_MARKERS.some((re) => re.test(node.text))) mark(node);
    }
    if (ts.isIdentifier(node) && IDENT_MARKERS.has(node.text) && !ts.isImportSpecifier(node.parent)) {
      mark(node);
    }
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      if (name !== undefined && CALL_MARKERS.has(name)) mark(node);
      if (
        name === 'retain' &&
        ts.isPropertyAccessExpression(node.expression) &&
        /ccCreateKeys/.test(node.expression.expression.getText())
      ) {
        mark(node);
      }
      if (name !== undefined && WRITES.has(name)) out.writes.push(node);
      else out.calls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  // A local function whose own body writes: calling it is a write.
  for (const write of out.writes) {
    const fn = enclosingFunction(write);
    if (fn !== undefined && !ts.isFunctionDeclaration(fn)) {
      const name = functionName(fn);
      if (name !== '<anonymous>') out.localWriters.add(name);
    }
  }
  return out;
}

/**
 * The call runs on the marker's path: its innermost block encloses the marker, and it is in the
 * marker's own block or comes before the marker (a write after an early-returning branch is not).
 */
function onPath(marker: ts.Node, call: ts.Node): boolean {
  const path = pathTo(marker);
  if (enclosingFunction(call) !== enclosingFunction(marker)) return false;
  for (let n: ts.Node | undefined = call.parent; n !== undefined; n = n.parent) {
    // A condition guarding the write but not the marker may skip it.
    if (isConditional(n) && !path.has(n)) return false;
    if (ts.isBlock(n) || ts.isSourceFile(n) || isFunction(n) || ts.isCaseClause(n)) {
      if (!path.has(n)) return false;
      return innermostBlock(marker) === n || call.getStart() < marker.getStart();
    }
  }
  return false;
}

function isConditional(n: ts.Node): boolean {
  return (
    ts.isIfStatement(n) ||
    ts.isConditionalExpression(n) ||
    (ts.isBinaryExpression(n) &&
      [
        ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.QuestionQuestionToken,
      ].includes(n.operatorToken.kind))
  );
}

function innermostBlock(node: ts.Node): ts.Node | undefined {
  for (let n: ts.Node | undefined = node.parent; n !== undefined; n = n.parent) {
    if (ts.isBlock(n) || ts.isSourceFile(n) || isFunction(n) || ts.isCaseClause(n)) return n;
  }
  return undefined;
}

interface Finding {
  key: string;
  line: number;
}

function findings(): { unwritten: Finding[]; markers: number; byShape: Map<string, number> } {
  const unwritten: Finding[] = [];
  let markers = 0;
  const byShape = new Map<string, number>();
  for (const file of files()) {
    const text = readFileSync(file, 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const s = scan(source);
    for (const m of s.markers) {
      markers++;
      const shape = ts.isCallExpression(m.node)
        ? (calleeName(m.node) ?? 'call')
        : ts.isIdentifier(m.node)
          ? m.node.text
          : 'text';
      byShape.set(shape, (byShape.get(shape) ?? 0) + 1);
      const written =
        s.writes.some((w) => onPath(m.node, w)) ||
        s.calls.some((c) => {
          const name = calleeName(c);
          return name !== undefined && s.localWriters.has(name) && onPath(m.node, c);
        });
      if (!written) unwritten.push({ key: `${rel(file)}#${m.site}`, line: m.line });
    }
  }
  return { unwritten, markers, byShape };
}

describe('every leave-live site writes the left-live registry (#9651)', () => {
  const { unwritten, markers, byShape } = findings();

  it('sees its population: a floor per marker shape', () => {
    expect(markers).toBeGreaterThanOrEqual(20);
    expect(byShape.get('text') ?? 0).toBeGreaterThanOrEqual(8);
    expect(byShape.get('retainedSurvivorMessages') ?? 0).toBeGreaterThanOrEqual(2);
    expect(byShape.get('unrecordedOldCopyRemedy') ?? 0).toBeGreaterThanOrEqual(3);
    expect(byShape.get('UNVERIFIED_COPY_REMEDY') ?? 0).toBeGreaterThanOrEqual(3);
    expect(byShape.get('retain') ?? 0).toBeGreaterThanOrEqual(5);
    expect(byShape.get('keepRemedy') ?? 0).toBeGreaterThanOrEqual(1);
  });

  it('no leave-live marker lacks a registry write on its path', () => {
    const counts = new Map<string, Finding[]>();
    for (const f of unwritten) counts.set(f.key, [...(counts.get(f.key) ?? []), f]);
    const unreviewed = [...counts]
      .filter(([key, found]) => EXEMPT[key]?.count !== found.length)
      .map(([key, found]) => `${key} (lines ${found.map((f) => f.line).join(', ')})`);
    expect(unreviewed).toEqual([]);
  });

  it('every exemption still matches a site', () => {
    const keys = new Set(unwritten.map((f) => f.key));
    expect(Object.keys(EXEMPT).filter((key) => !keys.has(key))).toEqual([]);
  });
});
