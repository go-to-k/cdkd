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
 *   resource never sent: each function that calls one (resolved by SYMBOL, so
 *   an aliased or namespaced call counts) must also call
 *   `captureObservedForImportedResources`, whose required mode decides which
 *   records it reconciles with AWS (`src/cli/commands/import/pending-changes.ts`).
 *   This fences the ROUTE; what the mode does to a persisted record is
 *   `tests/unit/cli/import.test.ts`'s #8212 block. Each such function also
 *   calls `recordImportedOutputs`, so no imported record skips the outputs
 *   pass (#9198: a migrated nested stack's record had none).
 *
 * WHAT IS A WRITE, read type-aware through the compiler, not by spelling: an
 * assignment to a `properties` member that IS `ResourceState.properties` (the
 * checker's symbol, so a `Pick` / alias / subtype counts and an unrelated
 * `properties` field does not), an object-literal `properties` member whose
 * contextual type's member is that one, and a `properties` member of a literal
 * spreading a value whose `properties` is that one (`{ ...record, properties }`).
 * A cast around the record (`(r as { properties: X }).properties = ...`) and a
 * possibly-`undefined` record are read through to the record.
 *
 * NOT CAUGHT: a generic helper whose parameter is a structural
 * `{ properties: ... }` rather than `ResourceState` (the redaction walks'
 * `scrubResourceRecord`, `stored-record-finish.ts`): its member is a different
 * symbol, and its result can be persisted by a caller this file does not
 * list. Accepted because those helpers only mask or reposition the bag they
 * are handed. Nor a literal with no contextual type and no record spread, or
 * `Object.assign`.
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
  'src/analyzer/moved-grants.ts#settleWithin': {
    sites: 2,
    kind: 'transient',
    why: 'A copy that answers a moved attribute for the permission check, never saved.',
  },
  'src/analyzer/orphan-rewriter/rewrite.ts#rewriteResourceReferences': {
    sites: 1,
    kind: 'rename',
    why: '`cdkd orphan` rewrites references to the orphaned resource in existing values.',
  },
  'src/cli/commands/drift/revert-deploy-sent.ts#deploySentKeys': {
    sites: 1,
    kind: 'transient',
    why: "A comparison record under the read's map keys, never saved.",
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
    why: "THE reconcile: AWS's redacted value at a differing key it may record (#8212).",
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
  'src/cli/commands/rollback/preview-link-stops.ts#addReaderStops': {
    sites: 1,
    kind: 'transient',
    why: "The plan's copy of the run's reader re-point record, only classified, never saved.",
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
  'src/deployment/earlier-comparison.ts#settle': {
    sites: 1,
    kind: 'rename',
    why: 'A create-only property an earlier cdkd found unchanged takes what a save of it writes today, with no send. `observedProperties` moves with it where AWS holds the text of a reference, so that drift reports it.',
  },
  'src/deployment/inline-policy-claims/other-stacks.ts#writtenRecord': {
    sites: 1,
    kind: 'transient',
    why: 'The record another stack is about to have, for one ownership question, never saved.',
  },
  'src/deployment/nested-outside-reads.ts#ownReadsVerdict': {
    sites: 1,
    kind: 'transient',
    why: "A nested stack's recorded properties that read an outside value, for a comparison, never saved.",
  },
  'src/deployment/pending-key-holds.ts#lostRotationRows': {
    sites: 1,
    kind: 'copy',
    why: "The journaled rotation's recorded properties, on the kept row of a key no state save recorded.",
  },
  'src/deployment/rollback-executor/reverts-ahead.ts#takesFrom': {
    sites: 1,
    kind: 'transient',
    why: "A failed op's attempted bag read as a record only to compare the names and amounts it holds, never saved.",
  },
  'src/deployment/rollback-executor/shared-name-neighbours.ts#opKeys': {
    sites: 1,
    kind: 'transient',
    why: "A failed op's attempted bag read as a record only to key the names it writes, never saved.",
  },
  'src/deployment/rollback-executor/listed-copy-readers.ts#stampedDeletedNewCopy': {
    sites: 1,
    kind: 'transient',
    why: "A journaled op's new copy, compared against the listed copies' records for a warning, never saved.",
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
  'src/deployment/rollback-executor/replay-earlier-values.ts#withValues': {
    sites: 1,
    kind: 'transient',
    why: 'The bag to send, never saved: withoutValues drops the snapshot values again.',
  },
  'src/deployment/rollback-executor/replay-earlier-values.ts#withoutValues': {
    sites: 1,
    kind: 'readback',
    why: 'The restored record without the values sent beside its template.',
  },
  'src/deployment/rollback-executor/failed-create-noecho.ts#failedCreateNoEchoValues': {
    sites: 1,
    kind: 'copy',
    why: 'The journaled properties, read once to find the NoEcho values; never saved.',
  },
  'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts#recreateFailedReplacedDeleted': {
    sites: 1,
    kind: 'sent',
    why: 'The re-create sent the previous record; it records what that create sent.',
  },
  'src/deployment/rollback-executor/moved-id-readers.ts#attemptReader': {
    sites: 1,
    kind: 'transient',
    why: "A failed op's attempt as a reader the moved-id cleanup asks, never saved.",
  },
  'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts#withMovedDependencies': {
    sites: 1,
    kind: 'rename',
    why: 'Repoints moved dependency values of the existing bag.',
  },
  'src/deployment/rollback-executor/plan/failed-ops.ts#keptAccessKeyRecord': {
    sites: 1,
    kind: 'mask',
    why: 'The orphan row of a kept key no state held: an empty bag claims no value.',
  },
  'src/deployment/rollback-executor/replay-noecho.ts#maskRestoredNoEchoRecord': {
    sites: 1,
    kind: 'mask',
    why: 'Re-masks the restored record at its NoEcho positions.',
  },
  'src/deployment/rollback-executor/replay-observed-refresh.ts#withRefreshedObservedBaseline': {
    sites: 1,
    kind: 'transient',
    why: 'A view with the resolved values the revert sent, to look up a readback member; never saved.',
  },
  'src/deployment/rollback-executor/replay-retry.ts#recordAfterRollbackUpdateUnsettled': {
    sites: 1,
    kind: 'sent',
    why: 'The values the rollback update just sent.',
  },
  'src/deployment/rollback-executor/left-live-new-copies.ts#copyOf': {
    sites: 1,
    kind: 'transient',
    why: "A deferred new copy's fallback record as a reader the left-live registry holds, never saved.",
  },
  'src/deployment/rollback-executor/left-live-seed.ts#madeCopyOf': {
    sites: 1,
    kind: 'transient',
    why: "A completed op's copy as the left-live registry seeds it, never saved.",
  },
  'src/deployment/rollback-executor/left-live-seed.ts#failedCopyOf': {
    sites: 1,
    kind: 'transient',
    why: "A failed op's copy as the left-live registry seeds it, never saved.",
  },
  'src/deployment/rollback-executor/attempt-reads.ts#attemptReadsReader': {
    sites: 1,
    kind: 'transient',
    why: "A failed update's sent leaves as the registry entry its reads hold by, never saved.",
  },
  'src/deployment/rollback-executor/attempt-reads.ts#attemptCopy': {
    sites: 1,
    kind: 'transient',
    why: "A failed update's attempt as the copy whose reads the journal saves; only the reads are saved.",
  },
  'src/deployment/rollback-executor/delete-gate.ts#copyOf': {
    sites: 1,
    kind: 'transient',
    why: "A gated delete's target as the registry compares it, never saved.",
  },
  'src/deployment/rollback-executor/replay-moved-id-cleanup.ts#noteRetainedCreate': {
    sites: 1,
    kind: 'transient',
    why: 'A Retain-kept failed CREATE with no record, as a policy copy of the registry, never saved.',
  },
  'src/deployment/rollback-executor/delete-gate.ts#registryHolders': {
    sites: 1,
    kind: 'transient',
    why: 'The restored attributes a moved-off verdict compares against, never saved.',
  },
  'src/deployment/rollback-executor/replay-reverse-replacement/failures.ts#deleteMarkedRecreate': {
    sites: 1,
    kind: 'transient',
    why: "A failed re-create's leftover as a reader the left-live registry holds, never saved.",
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
  'src/deployment/unsent-reference-heal.ts#healProperty': {
    sites: 1,
    kind: 'rename',
    why: 'The text of a plain ssm reference becomes its public value where AWS already holds that value.',
  },
  'src/deployment/zoneless-db-instance-heal.ts#healZonelessDbInstanceRecords': {
    sites: 1,
    kind: 'readback',
    why: 'Records the live zone only where it equals the declared one.',
  },
  'src/state/malformed-resources-bag/properties.ts#repairMalformedResourcePropertiesForReadOnly': {
    sites: 1,
    kind: 'transient',
    why: 'A read-only repair of an unreadable bag to `{}` for one diff; never saved.',
  },
  'src/state/logical-id-rename.ts#rewriteRecordReferences': {
    sites: 1,
    kind: 'rename',
    why: '`cdkd refactor` / `state orphan` rename references in existing values.',
  },
  'src/state/nested-child-record.ts#unfinishedCreateRow': {
    sites: 1,
    kind: 'copy',
    why: 'Only the record-only `creating` mark: no property is recorded until the create finishes.',
  },
  'src/state/nested-child-record.ts#withChildRecordChanged': {
    sites: 1,
    kind: 'copy',
    why: "The row's own bag with a record-only mark added; no value is read or sent.",
  },
};

/** The calls an import writer's caller must also make. */
const RECONCILE = 'captureObservedForImportedResources';
const RECORD_OUTPUTS = 'recordImportedOutputs';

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
  /** The same functions -> whether each also calls {@link RECORD_OUTPUTS}. */
  outputsCallers: Map<string, boolean>;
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

/** Whether `node` sits in a type (`typeof f`, `Parameters<typeof f>`): no call or value there. */
function inTypePosition(node: ts.Node): boolean {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isTypeNode(n)) return true;
    if (ts.isStatement(n) || ts.isExpression(n)) return false;
  }
  return false;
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

/**
 * `onlyRoots`: scan just these files (and what they import), not every src
 * file. A probe needs only its substituted files, and a second full program in
 * one worker runs out of heap.
 */
function scan(sources: ReadonlyMap<string, string> = new Map(), onlyRoots?: readonly string[]): Scan {
  const roots = onlyRoots
    ? onlyRoots.map((file) => join(REPO_ROOT, file))
    : walk(join(REPO_ROOT, 'src'));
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
  // The import writers' and the reconcile's DECLARATIONS, so a call is matched
  // by the symbol it resolves to, never by the name it is spelled with.
  const declaredFunction = (file: string, name: string): ts.Declaration => {
    const sf = program.getSourceFile(join(REPO_ROOT, file));
    let found: ts.Declaration | undefined;
    sf?.forEachChild((n) => {
      if (ts.isFunctionDeclaration(n) && n.name?.text === name) found = n;
    });
    if (found === undefined) throw new Error(`${file}#${name} not found: the fence reads nothing`);
    return found;
  };
  const importWriters = new Set(
    Object.entries(WRITERS)
      .filter(([, w]) => w.kind === 'import')
      .map(([key]) => declaredFunction(key.split('#')[0]!, key.split('#')[1]!))
  );
  const reconcilers = new Set([
    declaredFunction('src/cli/commands/import/observed-capture.ts', RECONCILE),
  ]);
  const outputsRecorders = new Set([
    declaredFunction('src/cli/commands/import/outputs.ts', RECORD_OUTPUTS),
  ]);
  const refersTo = (name: ts.Node, declarations: ReadonlySet<ts.Declaration>): boolean => {
    // `{ buildStackState }` names the object member; its VALUE is the function.
    let symbol =
      ts.isShorthandPropertyAssignment(name.parent) && name.parent.name === name
        ? checker.getShorthandAssignmentValueSymbol(name.parent)
        : checker.getSymbolAtLocation(name);
    if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    return (symbol?.declarations ?? []).some((d) => declarations.has(d));
  };
  const isCallTo = (call: ts.CallExpression, declarations: ReadonlySet<ts.Declaration>): boolean =>
    refersTo(
      ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression,
      declarations
    );
  /**
   * Whether `expr` holds a record: its own type, or that of what any parens /
   * `as` / `!` / `satisfies` / type assertion around it wraps, has the
   * ResourceState member (`undefined` removed). Every level is asked, so a cast
   * TO the record (`raw as ResourceState`) and one AWAY from it both count.
   */
  const holdsRecord = (expr: ts.Expression): boolean => {
    for (let inner: ts.Expression | undefined = expr; inner !== undefined; ) {
      const type = checker.getNonNullableType(checker.getTypeAtLocation(inner));
      if (isTarget(type.getProperty('properties'))) return true;
      inner =
        ts.isParenthesizedExpression(inner) ||
        ts.isAsExpression(inner) ||
        ts.isNonNullExpression(inner) ||
        ts.isSatisfiesExpression(inner) ||
        ts.isTypeAssertionExpression(inner)
          ? inner.expression
          : undefined;
    }
    return false;
  };
  const importCallers = new Map<string, boolean>();
  const outputsCallers = new Map<string, boolean>();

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
          (ts.isPropertyAccessExpression(left) &&
            (isTarget(checker.getSymbolAtLocation(left.name)) ||
              // Through a cast (`(r as { properties: X }).properties = ...`):
              // the record the cast wraps.
              (left.name.text === 'properties' && holdsRecord(left.expression)))) ||
          (ts.isElementAccessExpression(left) &&
            ts.isStringLiteralLike(left.argumentExpression) &&
            left.argumentExpression.text === 'properties' &&
            holdsRecord(left.expression))
        ) {
          record(node);
        }
      }
      if (
        (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        ts.isObjectLiteralExpression(node.parent) &&
        memberName(node.name) === 'properties'
      ) {
        const literal = node.parent;
        const contextual = checker.getContextualType(literal);
        const candidates = contextual?.isUnion() ? contextual.types : contextual ? [contextual] : [];
        const typed = candidates.some((t) => isTarget(t.getProperty('properties')));
        const spread = literal.properties.some(
          (p) =>
            ts.isSpreadAssignment(p) &&
            holdsRecord(p.expression)
        );
        if (typed || spread) record(node);
      }
      // Any reference to an import writer outside an import or export clause: a
      // call, or the function handed on as a value (`.map(buildStackState)`).
      if (
        (ts.isIdentifier(node) ||
          (ts.isStringLiteralLike(node) &&
            ts.isElementAccessExpression(node.parent) &&
            node.parent.argumentExpression === node)) &&
        !ts.isImportSpecifier(node.parent) &&
        !ts.isExportSpecifier(node.parent) &&
        !ts.isImportClause(node.parent) &&
        !ts.isFunctionDeclaration(node.parent) &&
        !inTypePosition(node) &&
        refersTo(node, importWriters)
      ) {
        const fn = outermost(node);
        const key = `${rel}#${fn ? nameOf(fn) : '<module>'}`;
        const calls = (declarations: ReadonlySet<ts.Declaration>): boolean =>
          fn !== undefined &&
          (function walk(n: ts.Node): boolean {
            if (ts.isCallExpression(n) && isCallTo(n, declarations)) return true;
            return ts.forEachChild(n, walk) ?? false;
          })(fn);
        importCallers.set(key, (importCallers.get(key) ?? true) && calls(reconcilers));
        outputsCallers.set(key, (outputsCallers.get(key) ?? true) && calls(outputsRecorders));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { writers, providerPathSites, importCallers, outputsCallers };
}

/** A member name however it is spelled: `properties`, `'properties'`, `['properties']`. */
function memberName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return undefined;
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
      const { writers, providerPathSites, importCallers, outputsCallers } = scan();
      // Literal floors, so a scan that reads nothing cannot pass.
      expect(providerPathSites).toBeGreaterThanOrEqual(10);
      expect(writers.size).toBeGreaterThanOrEqual(20);
      expect(sorted(writers), 'a new writer of ResourceState.properties needs a WRITERS row').toEqual(
        expected()
      );
      // Every function that calls an import writer reconciles the record with AWS.
      expect([...importCallers.keys()].sort()).toEqual([
        'src/cli/commands/import/locked-import.ts#runLockedImport',
        'src/cli/commands/import/nested.ts#importNestedStackChildrenRecursive',
      ]);
      expect(
        [...importCallers].filter(([, reconciles]) => !reconciles).map(([key]) => key),
        `a caller of an import writer must call ${RECONCILE}`
      ).toEqual([]);
      expect([...outputsCallers.keys()].sort()).toEqual([...importCallers.keys()].sort());
      expect(
        [...outputsCallers].filter(([, records]) => !records).map(([key]) => key),
        `a caller of an import writer must call ${RECORD_OUTPUTS}`
      ).toEqual([]);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it(
    'probe: new writers in every spelling, and import callers that skip the reconcile, all fail',
    () => {
      const read = (file: string): string => ts.sys.readFile(join(REPO_ROOT, file))!;
      const writerFile = 'src/cli/commands/import/noecho-position.ts';
      const stateType = "import('../../../types/state.js').ResourceState";
      const writersAdded =
        `${read(writerFile)}\n` +
        `export function probeAssign(r: ${stateType}): void {\n  r.properties = { A: 1 };\n}\n` +
        `export function probeElement(r: ${stateType}): void {\n  r['properties'] = { A: 1 };\n}\n` +
        `export function probeQuoted(): ${stateType} {\n  return { physicalId: 'p', resourceType: 't', 'properties': {} };\n}\n` +
        `export function probeComputed(): ${stateType} {\n  return { physicalId: 'p', resourceType: 't', ['properties']: {} };\n}\n` +
        `export function probeSpread(r: ${stateType} | undefined) {\n  const out = { ...r, properties: {} };\n  return out;\n}\n` +
        `export function probeCast(r: ${stateType}): void {\n  (r as { properties: unknown }).properties = {};\n}\n` +
        `export function probeCastTo(raw: unknown) {\n  const out = { ...(raw as ${stateType}), properties: {} };\n  return out;\n}\n`;
      // An aliased and a namespaced import-writer call, neither reconciling.
      const callerFile = 'src/cli/commands/import/import-one.ts';
      const callersAdded =
        `import { buildStackState as probeAssemble } from './stack-state.js';\n` +
        `import * as probeStackState from './stack-state.js';\n` +
        `${read(callerFile)}\n` +
        `export function probeAliased(...a: Parameters<typeof probeAssemble>) {\n  return probeAssemble(...a);\n}\n` +
        `export function probeNamespaced(...a: Parameters<typeof probeStackState.buildStackState>) {\n  return probeStackState.buildStackState(...a);\n}\n` +
        `export function probeHandedOn() {\n  return [probeAssemble];\n}\n` +
        `export function probeElementCall(...a: Parameters<typeof probeAssemble>) {\n  return probeStackState['buildStackState'](...a);\n}\n` +
        `export function probeShorthand() {\n  return { probeAssemble };\n}\n` +
        `export function probeDefault(obj: { other?: unknown }) {\n  let other: unknown;\n  ({ other = probeAssemble } = obj);\n  return other;\n}\n` +
        `export type ProbeTypeOnly = ReturnType<typeof probeAssemble>;\n`;
      // The real caller with its reconcile call removed.
      const lockedFile = 'src/cli/commands/import/locked-import.ts';
      const locked = read(lockedFile);
      const withoutReconcile = locked.replace(
        /await captureObservedForImportedResources\(/,
        'await Promise.resolve('
      );
      expect(withoutReconcile).not.toBe(locked);
      // The nested caller with its outputs pass removed (#9198).
      const nestedFile = 'src/cli/commands/import/nested.ts';
      const nested = read(nestedFile);
      const withoutOutputs = nested.replace(/\brecordImportedOutputs\(/, 'Promise.resolve(');
      expect(withoutOutputs).not.toBe(nested);
      const probed = scan(
        new Map([
          [writerFile, writersAdded],
          [callerFile, callersAdded],
          [lockedFile, withoutReconcile],
          [nestedFile, withoutOutputs],
        ]),
        [writerFile, callerFile, lockedFile, nestedFile]
      );
      for (const fn of [
        'probeAssign',
        'probeElement',
        'probeQuoted',
        'probeComputed',
        'probeSpread',
        'probeCast',
        'probeCastTo',
      ]) {
        expect(probed.writers.get(`${writerFile}#${fn}`), fn).toBe(1);
      }
      expect(
        [...probed.importCallers]
          .filter(([, ok]) => !ok)
          .map(([k]) => k)
          .sort()
      ).toEqual([
        `${callerFile}#probeAliased`,
        `${callerFile}#probeDefault`,
        `${callerFile}#probeElementCall`,
        `${callerFile}#probeHandedOn`,
        `${callerFile}#probeNamespaced`,
        `${callerFile}#probeShorthand`,
        `${lockedFile}#runLockedImport`,
      ]);
      expect(
        [...probed.outputsCallers]
          .filter(([, ok]) => !ok)
          .map(([k]) => k)
          .filter((k) => !k.startsWith(`${callerFile}#`))
      ).toEqual([`${nestedFile}#importNestedStackChildrenRecursive`]);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );
});
