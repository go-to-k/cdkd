import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript-v6';
import { describe, expect, it } from 'vite-plus/test';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';

/**
 * Every site in `src/` that WRITES a state record's `properties` (go-to-k/cdkd#8212).
 *
 * A record's `properties` claim what AWS holds: the next diff reads them as the
 * previous side, so a value written there that no provider SENT reads as
 * already applied, and neither `cdkd diff`, `cdkd deploy` nor `cdkd drift` ever
 * shows it. `cdkd import` did that twice (#6840 for a migration, #8212 for a
 * plain import). This fence lists every writer, so the next one is a decision,
 * not an accident:
 *
 * - a writer under {@link PROVIDER_WRITE_PATH} records what a provider just sent
 *   (create, update, replacement, their failure saves and masks): allowed by
 *   directory;
 * - every other writer is in {@link WRITERS}, keyed `file#function` with its site
 *   count, and says why it introduces no value AWS does not hold: a copy, a
 *   reference rename, a mask, a readback, or a transient record never saved;
 * - an `import` writer records the TEMPLATE's properties, which adopting a
 *   resource never sent: each function that calls one must also call
 *   `captureObservedForImportedResources`, whose required mode reconciles the
 *   record with AWS (`src/cli/commands/import/pending-changes.ts`).
 *
 * WHAT IS A WRITE, read type-aware through the compiler, not by spelling: an
 * assignment to a `properties` member that IS `ResourceState.properties` (the
 * checker's symbol, so a `Pick` / alias / subtype counts and an unrelated
 * `properties` field does not), an object-literal `properties` member whose
 * contextual type's member is that one, and a `properties` member of a literal
 * spreading a value whose `properties` is that one (`{ ...record, properties }`).
 *
 * NOT CAUGHT: a generic helper whose parameter is a structural
 * `{ properties: ... }` rather than `ResourceState` (the redaction walks'
 * `scrubResourceRecord`, `stored-record-finish.ts`): its member is a different
 * symbol. Those helpers rewrite a bag they are handed (mask, reposition), and
 * their callers are the writers this file sees. Nor a literal with no
 * contextual type and no record spread, or `Object.assign`.
 */

const REPO_ROOT = join(import.meta.dirname, '../../..');

/** Directories whose writers record what a provider just sent. */
const PROVIDER_WRITE_PATH = ['src/deployment/deploy-engine/', 'src/provisioning/'] as const;

type Kind = 'copy' | 'rename' | 'mask' | 'readback' | 'sent' | 'transient' | 'import';

const WRITERS: Readonly<Record<string, { sites: number; kind: Kind; why: string }>> = {
  'src/analyzer/diff-calculator/calculate-diff.ts#calculateDiff': {
    sites: 1,
    kind: 'transient',
    why: 'A comparison record for the diff, never saved.',
  },
  'src/analyzer/orphan-rewriter/rewrite.ts#rewriteResourceReferences': {
    sites: 1,
    kind: 'rename',
    why: '`cdkd orphan` rewrites references to the orphaned resource in existing values.',
  },
  'src/cli/commands/drift/revert.ts#runRevert': {
    sites: 1,
    kind: 'sent',
    why: 'The baseline the revert just sent through the provider update.',
  },
  'src/cli/commands/import/import-one.ts#printingBagWith': {
    sites: 1,
    kind: 'transient',
    why: 'An in-memory record for the secret-name printing bag, never saved.',
  },
  'src/cli/commands/import/noecho-position.ts#positionImportedNoEcho': {
    sites: 1,
    kind: 'mask',
    why: 'Masks the NoEcho positions of the bag the import already holds.',
  },
  'src/cli/commands/import/observed-capture.ts#captureObservedForImportedResources': {
    sites: 1,
    kind: 'readback',
    why: "THE reconcile: AWS's redacted value at each key that differs (#8212).",
  },
  'src/cli/commands/import/resolve-properties.ts#resolveImportedProperties': {
    sites: 1,
    kind: 'import',
    why: 'Resolves the template properties an import records.',
  },
  'src/cli/commands/import/stack-state.ts#buildStackState': {
    sites: 1,
    kind: 'import',
    why: "Builds each imported record from the template's properties.",
  },
  'src/cli/commands/scrub/noecho.ts#applyScrubNoEcho': {
    sites: 1,
    kind: 'mask',
    why: '`cdkd scrub` masks NoEcho positions of the recorded bag.',
  },
  'src/cli/commands/scrub/stack-rewrite.ts#scrubStackRewritePass': {
    sites: 1,
    kind: 'mask',
    why: '`cdkd scrub` repositions the recorded bag onto reference spellings.',
  },
  'src/cli/commands/scrub/unpositioned.ts#maskUnpositionedRecord': {
    sites: 1,
    kind: 'mask',
    why: '`cdkd scrub` masks leaves it cannot position.',
  },
  'src/deployment/rollback-executor/plan/classify.ts#recreatedNewCopy': {
    sites: 1,
    kind: 'transient',
    why: 'A comparison record for the rollback plan, never saved.',
  },
  'src/deployment/rollback-executor/replay-cc-removal-keep.ts#withProperties': {
    sites: 1,
    kind: 'readback',
    why: 'A kept Cloud Control key takes the live value or the bag AWS already holds.',
  },
  'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts#recreateFailedReplacedDeleted': {
    sites: 1,
    kind: 'sent',
    why: 'The re-create sent the previous record; it records what that create sent.',
  },
  'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts#withMovedDependencies': {
    sites: 1,
    kind: 'rename',
    why: 'Repoints moved dependency values of the existing bag.',
  },
  'src/deployment/rollback-executor/replay-noecho.ts#maskRestoredNoEchoRecord': {
    sites: 1,
    kind: 'mask',
    why: 'Re-masks the restored record at its NoEcho positions.',
  },
  'src/deployment/rollback-executor/replay-retry.ts#recordAfterRollbackUpdateUnsettled': {
    sites: 1,
    kind: 'sent',
    why: 'The values the rollback update just sent.',
  },
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts#finishReverseReplacement': {
    sites: 1,
    kind: 'sent',
    why: 'The re-create sent the previous record; it records what that create sent.',
  },
  'src/deployment/rollback-executor/replay-secrets.ts#keepPersistedPlainRecordLeaves': {
    sites: 1,
    kind: 'mask',
    why: 'Puts back plain leaves the record already persisted after redaction.',
  },
  'src/deployment/rollback-executor/replay-secrets.ts#redactRollbackRecord': {
    sites: 1,
    kind: 'mask',
    why: 'Redacts the rollback record it is handed.',
  },
  'src/deployment/rollback-executor/revision-readers.ts#readersToRepoint': {
    sites: 1,
    kind: 'transient',
    why: 'A candidate record for the repoint plan, never saved as is.',
  },
  'src/deployment/rollback-executor/revision-readers.ts#withRevisionReaderProperties': {
    sites: 1,
    kind: 'rename',
    why: 'Substitutes the revision a reader points at in its existing bag.',
  },
  'src/deployment/zoneless-db-instance-heal.ts#healZonelessDbInstanceRecords': {
    sites: 1,
    kind: 'readback',
    why: 'Records the live zone only where it equals the declared one.',
  },
  'src/state/logical-id-rename.ts#rewriteRecordReferences': {
    sites: 1,
    kind: 'rename',
    why: '`cdkd refactor` / `state orphan` rename references in existing values.',
  },
};

/** The call an import writer's caller must also make. */
const RECONCILE = 'captureObservedForImportedResources';

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });

interface Scan {
  /** `file#function` -> site count, every writer outside {@link PROVIDER_WRITE_PATH}. */
  writers: Map<string, number>;
  /** Writers under {@link PROVIDER_WRITE_PATH}. */
  providerPathSites: number;
  /** `file#function` of each OUTERMOST function calling an import writer -> whether it also calls {@link RECONCILE}. */
  importCallers: Map<string, boolean>;
}

function nameOf(node: ts.Node): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
    return node.name.getText();
  }
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent)) {
    return node.parent.name.getText();
  }
  return undefined;
}

/** The innermost named function around `node`. */
function enclosingName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    const name = nameOf(n);
    if (name !== undefined) return name;
  }
  return '<module>';
}

/** The outermost named function around `node`. */
function outermost(node: ts.Node): ts.Node | undefined {
  let found: ts.Node | undefined;
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (nameOf(n) !== undefined) found = n;
  }
  return found;
}

function scan(sources: ReadonlyMap<string, string> = new Map()): Scan {
  const roots = walk(join(REPO_ROOT, 'src'));
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(join(REPO_ROOT, 'tsconfig.json'), (p) => ts.sys.readFile(p)).config,
    ts.sys,
    REPO_ROOT
  );
  const options = { ...config.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  // A probe substitutes a file's text without touching the tree.
  const readFile = host.readFile.bind(host);
  host.readFile = (file) => sources.get(relative(REPO_ROOT, file).split('\\').join('/')) ?? readFile(file);
  const program = ts.createProgram(roots, options, host);
  const checker = program.getTypeChecker();

  const stateFile = program.getSourceFile(join(REPO_ROOT, 'src/types/state/resource-state.ts'));
  let target: ts.Declaration | undefined;
  stateFile?.forEachChild((n) => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === 'ResourceState') {
      for (const m of n.members) {
        if (m.name && ts.isIdentifier(m.name) && m.name.text === 'properties') target = m;
      }
    }
  });
  if (target === undefined) throw new Error('ResourceState.properties not found: the fence reads nothing');
  const isTarget = (symbol: ts.Symbol | undefined): boolean =>
    symbol !== undefined &&
    [symbol, ...checker.getRootSymbols(symbol)].some((s) => (s.declarations ?? []).includes(target!));

  const writers = new Map<string, number>();
  let providerPathSites = 0;
  const importWriterNames = new Set(
    Object.entries(WRITERS)
      .filter(([, w]) => w.kind === 'import')
      .map(([key]) => key.split('#')[1]!)
  );
  const importCallers = new Map<string, boolean>();

  for (const abs of roots) {
    const sf = program.getSourceFile(abs)!;
    const rel = relative(REPO_ROOT, abs).split('\\').join('/');
    const record = (node: ts.Node): void => {
      if (PROVIDER_WRITE_PATH.some((dir) => rel.startsWith(dir))) {
        providerPathSites += 1;
        return;
      }
      const key = `${rel}#${enclosingName(node)}`;
      writers.set(key, (writers.get(key) ?? 0) + 1);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = node.left;
        if (
          (ts.isPropertyAccessExpression(left) && isTarget(checker.getSymbolAtLocation(left.name))) ||
          (ts.isElementAccessExpression(left) &&
            isTarget(checker.getSymbolAtLocation(left.argumentExpression)))
        ) {
          record(node);
        }
      }
      if (
        (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        ts.isObjectLiteralExpression(node.parent) &&
        node.name.getText() === 'properties'
      ) {
        const literal = node.parent;
        const contextual = checker.getContextualType(literal);
        const candidates = contextual?.isUnion() ? contextual.types : contextual ? [contextual] : [];
        const typed = candidates.some((t) => isTarget(t.getProperty('properties')));
        const spread = literal.properties.some(
          (p) =>
            ts.isSpreadAssignment(p) &&
            isTarget(checker.getTypeAtLocation(p.expression).getProperty('properties'))
        );
        if (typed || spread) record(node);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const called = node.expression.text;
        if (importWriterNames.has(called)) {
          const fn = outermost(node);
          const key = `${rel}#${fn ? nameOf(fn) : '<module>'}`;
          const reconciles =
            fn !== undefined &&
            (function calls(n: ts.Node): boolean {
              if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === RECONCILE) {
                return true;
              }
              return ts.forEachChild(n, calls) ?? false;
            })(fn);
          importCallers.set(key, (importCallers.get(key) ?? true) && reconciles);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { writers, providerPathSites, importCallers };
}

const sorted = (m: ReadonlyMap<string, number>): Record<string, number> =>
  Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const expected = (): Record<string, number> =>
  Object.fromEntries(
    Object.entries(WRITERS)
      .map(([key, w]) => [key, w.sites] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );

describe('ResourceState.properties writer population (go-to-k/cdkd#8212)', () => {
  it(
    'lists every writer outside the provider write path, and every import writer reconciles',
    () => {
      const { writers, providerPathSites, importCallers } = scan();
      // Literal floors, so a scan that reads nothing cannot pass.
      expect(providerPathSites).toBeGreaterThanOrEqual(10);
      expect(writers.size).toBeGreaterThanOrEqual(20);
      expect(sorted(writers), 'a new writer of ResourceState.properties needs a WRITERS row').toEqual(
        expected()
      );
      // Every function that calls an import writer reconciles the record with AWS.
      expect(importCallers.size).toBeGreaterThanOrEqual(2);
      expect(
        [...importCallers].filter(([, reconciles]) => !reconciles).map(([key]) => key),
        `a caller of an import writer must call ${RECONCILE}`
      ).toEqual([]);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it(
    'probe: a new writer in a listed file, and an import caller without the reconcile, both fail',
    () => {
      const file = 'src/cli/commands/import/noecho-position.ts';
      const original = ts.sys.readFile(join(REPO_ROOT, file))!;
      const added = `${original}\nexport function probeWriter(r: import('../../../types/state.js').ResourceState): void {\n  r.properties = { Injected: true };\n}\n`;
      const probed = scan(new Map([[file, added]]));
      expect(sorted(probed.writers)).not.toEqual(expected());
      expect(probed.writers.get(`${file}#probeWriter`)).toBe(1);

      const caller = 'src/cli/commands/import/locked-import.ts';
      const text = ts.sys.readFile(join(REPO_ROOT, caller))!;
      const withoutReconcile = text.replace(/await captureObservedForImportedResources\(/, 'await Promise.resolve(');
      expect(withoutReconcile).not.toBe(text);
      const unreconciled = scan(new Map([[caller, withoutReconcile]]));
      expect([...unreconciled.importCallers].filter(([, ok]) => !ok).map(([k]) => k)).toEqual([
        `${caller}#runLockedImport`,
      ]);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );
});
