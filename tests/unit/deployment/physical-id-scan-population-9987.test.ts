/**
 * go-to-k/cdkd#9987: a search of other records for a physical id must use `samePhysicalId` or a
 * helper built on it, or an older record's spelling of a database name reads as another resource
 * and the live one is deleted. Each function that still compares exactly is listed with why two
 * spellings cannot matter there.
 *
 * It cannot see: an id copied to another name first (`const id = r.physicalId`) or wrapped
 * (`String(r.physicalId)`, a template string), `==`, `Object.is`, an exact comparison inside a helper the callback calls, an id used as an object key, two records compared
 * outside a loop, a second comparison added to a function already listed, or providers, each of
 * which compares ids of its own types.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript-v6';
import { describe, expect, it } from 'vite-plus/test';

const SRC = join(__dirname, '../../../src');
const DIRS = ['deployment', 'provisioning', 'cli', 'state', 'analyzer'];
const SCANS = new Set([
  ...['some', 'find', 'filter', 'every', 'findIndex', 'findLast', 'findLastIndex'],
  ...['flatMap', 'map', 'forEach', 'reduce'],
]);
const LOOKUPS = new Set(['has', 'get', 'includes', 'indexOf']);

const bare = (node: ts.Node): ts.Node =>
  ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)
    ? bare(node.expression)
    : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      ? bare(node.left)
      : node;

/** `r.a[i].b` -> r, i: the names an access path is read through. */
function pathNames(node: ts.Node): string[] {
  const at = bare(node);
  if (ts.isPropertyAccessExpression(at)) return pathNames(at.expression);
  if (ts.isElementAccessExpression(at)) {
    return [...pathNames(at.expression), ...pathNames(at.argumentExpression)];
  }
  return ts.isIdentifier(at) ? [at.text] : [];
}

const isPhysicalId = (node: ts.Node): boolean => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'physicalId';
  if (ts.isElementAccessExpression(node)) {
    const key = node.argumentExpression;
    return ts.isStringLiteralLike(key) && key.text === 'physicalId';
  }
  return ts.isIdentifier(node) && node.text === 'physicalId';
};

const isConstant = (node: ts.Node): boolean =>
  node.kind === ts.SyntaxKind.NullKeyword ||
  ts.isStringLiteralLike(node) ||
  ts.isTypeOfExpression(node) ||
  (ts.isIdentifier(node) && node.text === 'undefined');

function boundNames(name: ts.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(name)) into.add(name.text);
  else
    for (const part of name.elements)
      if (!ts.isOmittedExpression(part)) boundNames(part.name, into);
}

const isEquality = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) &&
  (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken);

/** The nearest function with a name, which an edit elsewhere in the file leaves as it is. */
function enclosingFunction(node: ts.Node): string {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) return at.name.getText();
    if (
      (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) &&
      (ts.isVariableDeclaration(at.parent) || ts.isPropertyAssignment(at.parent))
    ) {
      return at.parent.name.getText();
    }
  }
  return '(module)';
}

/**
 * The functions that compare the physical id of the element a loop or an array method is looking at
 * with `===` / `!==`, or look any physical id up in a set, a map or a list.
 */
function exactScans(source: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node, elements: ReadonlySet<string>): void => {
    const scope = new Set(elements);
    const call = node.parent;
    if (
      (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
      ts.isCallExpression(call) &&
      ts.isPropertyAccessExpression(call.expression) &&
      SCANS.has(call.expression.name.text)
    ) {
      for (const parameter of node.parameters) boundNames(parameter.name, scope);
    } else if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isForStatement(node)) &&
      node.initializer !== undefined &&
      ts.isVariableDeclarationList(node.initializer)
    ) {
      for (const { name } of node.initializer.declarations) boundNames(name, scope);
    } else if (isEquality(node)) {
      const sides = [bare(node.left), bare(node.right)];
      if (
        !sides.some(isConstant) &&
        sides.some((side) => isPhysicalId(side) && pathNames(side).some((n) => elements.has(n)))
      ) {
        out.push(enclosingFunction(node));
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      LOOKUPS.has(node.expression.name.text) &&
      node.arguments[0] !== undefined &&
      isPhysicalId(bare(node.arguments[0]))
    ) {
      out.push(enclosingFunction(node));
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  };
  visit(ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true), new Set());
  return out;
}

const EXACT: Record<string, string[]> = {
  'only types whose ids AWS keeps as written, or custom resources': [
    'analyzer/implicit-delete-deps.ts#computeContactListEdges',
    'analyzer/lambda-vpc-deps.ts#namesVpcTarget',
    'cli/commands/destroy-runner/ledger-only-creates.ts#settle',
    'cli/commands/import/held-key-elsewhere.ts#refusal',
    'cli/commands/rollback/preview-holds.ts#readersOf',
    'deployment/deploy-engine/credential-held-superseded.ts#settleHeldCredentialCopies',
    'deployment/deploy-engine/deploy-flow/journal-at-start.ts#resume',
    'deployment/deploy-engine/replacement/cleanup-old-id.ts#send',
    'deployment/deploy-engine/update-in-place/removed-referents.ts#removedInThisDeploy',
    'deployment/held-current-keys.ts#heldAndCurrentKeyIds',
    'deployment/held-current-keys.ts#unsavedHoldKeyIds',
    'deployment/pending-key-holds.ts#inUse',
    'deployment/pending-key-holds.ts#lostRotationKeys',
    'deployment/pending-key-holds.ts#pending',
    'deployment/pending-key-holds.ts#takeInherited',
    'deployment/pending-key-holds.ts#withPendingHolds',
    'deployment/rollback-executor/replay-lost-resolvers.ts#inPlaceResolverRecords',
    'deployment/rollback-executor/replay-lost-resolvers.ts#recreateLostIn',
    'deployment/rollback-executor/replay-moved-id-cleanup.ts#runCleanupEntries',
    'deployment/rollback-executor/replay-moved-id-cleanup.ts#savedReaders',
    'provisioning/cloud-control-provider.ts#unsettledValueSettled',
    'provisioning/cloud-control/codedeploy-alias-update.ts#shiftAliasThroughCodeDeploy',
    'provisioning/cloud-control/datasync-secret-move.ts#withDataSyncSecretMove',
    'provisioning/cloud-control/fraud-detector-event-type-delete.ts#run',
    'provisioning/cloud-control/inline-parent-hold.ts#withHeldSubscriptions',
    'provisioning/cloud-control/sg-default-egress.ts#createSeparateEgressRule',
    'provisioning/cloud-control/sg-default-egress.ts#survivingEgressRuleHolder',
    'provisioning/create-token-holders.ts#noteRecordedCreates',
    'provisioning/foreign-create-holder.ts#ownAttemptLeft',
    'provisioning/s3-bucket-policy-helpers.ts#ownPolicyHolder',
    'provisioning/sg-egress-holders.ts#stackEgressRuleHolder',
    'provisioning/sg-sibling-rules.ts#sgRulesSiblingsStoppedWriting',
    'state/s3-state-backend/kept-keys.ts#keptKeysOfFiles',
    'state/s3-state-backend/markers.ts#withKeptKeyEntries',
    'state/s3-state-backend/rollback-journal.ts#keepLeavingKeys',
    'state/s3-state-backend/state-record.ts#deleteState',
  ],
  'one logical id, whose record moved or not: a new spelling is a re-created copy': [
    'cli/commands/deploy/recreate-plan.ts#refuseUnconfirmed',
    'cli/commands/rollback/preview-apply.ts#proofsInDoubt',
    'cli/commands/rollback/preview-repoints.ts#keptOps',
    'cli/commands/scrub/noecho.ts#positionFrom',
    'deployment/deploy-engine/execute.ts#executeDeploymentBody',
    'deployment/deploy-engine/execute/expired-credentials-report.ts#unrecordedCreates',
    'deployment/rollback-executor/journaled-orphans.ts#isHandledOrphan',
    'deployment/rollback-executor/kept-until-cleanup.ts#keptUntilCleanup',
    'deployment/rollback-executor/listed-copy-readers.ts#position',
    'deployment/rollback-executor/plan.ts#replaySteps',
    'deployment/rollback-executor/plan/delete-first.ts#deleteFirstBlockers',
    'deployment/rollback-executor/plan/failed-ops.ts#heldFromSweep',
    'deployment/rollback-executor/plan/new-copy-readers.ts#restoredRecordsOf',
    'deployment/rollback-executor/plan/replay-order.ts#orderReplaySteps',
    'deployment/rollback-executor/replay-completed-settle.ts#restoredHere',
    'deployment/rollback-executor/replay-completed.ts#replayRollbackUnbound',
    'deployment/rollback-executor/revision-readers.ts#leftNewCopies',
    'deployment/stack-records-scope.ts#replayStackRecordsView',
  ],
  'copies kept by the id one run itself recorded for them': [
    'deployment/rollback-executor/revision-readers.ts#isHeldCopy',
    'deployment/rollback-executor/revision-readers.ts#recreatedVerdict',
    'provisioning/created-resource-sink.ts#retract',
  ],
  'a miss only drops a cached value or baseline of the record': [
    'deployment/journaled-baseline-scope.ts#recordOf',
    'deployment/journaled-baseline-scope.ts#withReplayedBaselines',
    'deployment/sibling-redacted-baselines.ts#goneRecords',
  ],
  'import already gives a row the spelling its stack records': [
    'cli/commands/import/stack-state.ts#buildStackState',
    'cli/commands/import/stack-state.ts#refuseImportOfHeldKeys',
    'cli/commands/import/stack-state.ts#refuseKeyRecordedTwice',
    'cli/commands/import/stack-state.ts#taken',
  ],
  'AWS refuses a create whose name another record holds in any case': [
    'deployment/rollback-executor/revision-readers.ts#noteRecreatedCopy',
  ],
  'the record is looked up by the id it holds itself': [
    'deployment/deferred-readiness-run.ts#logicalIdOf',
    'deployment/same-id-holder.ts#otherStacksGate',
    'deployment/same-id-holder.ts#recordedDependencies',
  ],
  'text that may spell an id: a property or a masked value, not a record': [
    'deployment/deploy-engine/execute/expired-credentials-report.ts#reportExpiredCredentials',
    'deployment/intrinsic-resolver/getatt-heal.ts#isMaskedOwnIdCopy',
    'deployment/rollback-executor/attempt-reads.ts#attemptReadsReader',
    'deployment/rollback-executor/attempt-reads.ts#attemptSpells',
    'deployment/rollback-executor/failed-after-completed.ts#mayReadReplaced',
    'deployment/rollback-executor/plan.ts#namesResource',
    'deployment/rollback-executor/plan/delete-first.ts#identityAttributeValues',
    'deployment/rollback-executor/regenerated-secrets.ts#attemptUsesCompletedCreate',
    'provisioning/cc-import-identifier.ts#toCloudControlIdentifier',
  ],
  'an equal id under any type holds; the same type is folded beside it': [
    'deployment/orphan-adoption.ts#planOrphanAdoption',
    'deployment/rollback-executor/plan.ts#renamedReverseReplacement',
    'deployment/superseded-resources.ts#holderEntriesOf',
  ],
};

describe('a search of records for a physical id', () => {
  it('finds each shape of an exact comparison, and no folded one', () => {
    expect(
      exactScans(`
        const a1 = () => rows.some((r) => r.physicalId === id);
        const a2 = () => Object.entries(rows).filter(([, r]) => r?.physicalId !== old.physicalId);
        const a3 = () => Object.values(rows).find(({ physicalId }) => physicalId === id);
        function a4() { for (const [, other] of Object.entries(rows)) if (other.state!.physicalId === id) hit(); }
        function a5() { for (const key in rows) if (rows[key].physicalId === id) hit(); }
        class C { a6() { return rows.flatMap((r) => (r['physicalId'] === id ? [r] : [])); } }
        const a7 = () => held.has(entry.state.physicalId);
        const a8 = () => byId.get(physicalId!);
        const a9 = () => ids.includes(r['physicalId'] as string);
        function aa() { for (let i = 0; i < rows.length; i++) if (rows[i].physicalId === id) hit(); }
        const ab = () => rows.some((r) => (r.physicalId ?? '') === id);
        const b1 = () => rows.some((r) => samePhysicalId(r.resourceType, r.physicalId, id));
        const b2 = () => rows.some((r) => r.physicalId !== undefined && typeof r.physicalId === typeof id);
        const b3 = () => current.physicalId === op.physicalId;
        const b4 = () => held.has(physicalIdKey(type, r.physicalId));
      `)
    ).toEqual(['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'aa', 'ab']);
  });

  it.each([...SCANS])('looks into %s', (method) => {
    const callback = method === 'reduce' ? '(n, r)' : '(r)';
    expect(exactScans(`const f = () => rows.${method}(${callback} => r.physicalId === id);`)).toEqual(['f']);
  });

  it.each([...LOOKUPS])('looks at the argument of %s', (method) => {
    expect(exactScans(`const f = () => held.${method}(r.physicalId);`)).toEqual(['f']);
  });

  it('compares it with samePhysicalId, or is listed here with its reason', () => {
    const found = new Set<string>();
    for (const dir of DIRS) {
      for (const name of readdirSync(join(SRC, dir), { recursive: true, encoding: 'utf8' })) {
        const shown = relative(SRC, join(SRC, dir, name)).split('\\').join('/');
        if (!name.endsWith('.ts') || shown.startsWith('provisioning/providers/')) continue;
        const source = readFileSync(join(SRC, shown), 'utf8');
        if (!source.includes('physicalId')) continue;
        for (const fn of exactScans(source)) found.add(`${shown}#${fn}`);
      }
    }
    expect([...found].sort()).toEqual(Object.values(EXACT).flat().sort());
  });
});
