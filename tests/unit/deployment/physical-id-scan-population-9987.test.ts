/**
 * go-to-k/cdkd#9987: a search of other records for a physical id must use `samePhysicalId`, or an
 * older record's spelling of a database name reads as another resource and the live one is deleted.
 * Each exact comparison left in such a search is listed with why two spellings cannot matter.
 * Providers are left out: each compares ids of its own types.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript-v6';
import { describe, expect, it } from 'vite-plus/test';

const SRC = join(__dirname, '../../../src');
const DIRS = ['deployment', 'provisioning', 'cli', 'state', 'analyzer'];
const SCANS = new Set(['some', 'find', 'filter', 'every', 'findIndex', 'findLast']);

const bare = (node: ts.Node): ts.Node =>
  ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)
    ? bare(node.expression)
    : node;

function rootName(node: ts.Node): string | undefined {
  const at = bare(node);
  if (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at)) {
    return rootName(at.expression);
  }
  return ts.isIdentifier(at) ? at.text : undefined;
}

const isPhysicalId = (node: ts.Node): boolean =>
  ts.isPropertyAccessExpression(node)
    ? node.name.text === 'physicalId'
    : ts.isIdentifier(node) && node.text === 'physicalId';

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

/** `===` / `!==` on the physical id of the element a loop or an array search is looking at. */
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
    } else if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      boundNames(node.initializer.declarations[0]!.name, scope);
    } else if (isEquality(node)) {
      const sides = [bare(node.left), bare(node.right)];
      if (
        !sides.some(isConstant) &&
        sides.some((side) => isPhysicalId(side) && elements.has(rootName(side) ?? ''))
      ) {
        out.push(node.getText());
      }
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  };
  visit(ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true), new Set());
  return out;
}

const EXACT: Record<string, Record<string, number>> = {
  'only types whose ids AWS keeps as written, or custom resources': {
    'analyzer/implicit-delete-deps.ts': 1,
    'cli/commands/import/held-key-elsewhere.ts': 1,
    'cli/commands/rollback/preview-holds.ts': 1,
    'deployment/deploy-engine/deploy-flow/journal-at-start.ts': 1,
    'deployment/deploy-engine/replacement/cleanup-old-id.ts': 1,
    'deployment/deploy-engine/update-in-place/removed-referents.ts': 1,
    'deployment/held-current-keys.ts': 1,
    'deployment/pending-key-holds.ts': 4,
    'deployment/rollback-executor/replay-lost-resolvers.ts': 2,
    'deployment/rollback-executor/replay-moved-id-cleanup.ts': 1,
    'provisioning/cloud-control/inline-parent-hold.ts': 1,
    'provisioning/cloud-control/sg-default-egress.ts': 3,
    'provisioning/create-token-holders.ts': 1,
    'provisioning/s3-bucket-policy-helpers.ts': 1,
    'provisioning/sg-egress-holders.ts': 1,
    'state/s3-state-backend/kept-keys.ts': 1,
    'state/s3-state-backend/markers.ts': 1,
  },
  'one logical id, whose record moved or not: a new spelling is a re-created copy': {
    'cli/commands/deploy/recreate-plan.ts': 1,
    'cli/commands/rollback/preview-apply.ts': 1,
    'cli/commands/rollback/preview-repoints.ts': 1,
    'cli/commands/scrub/noecho.ts': 1,
    'deployment/deploy-engine/execute.ts': 1,
    'deployment/rollback-executor/journaled-orphans.ts': 1,
    'deployment/rollback-executor/kept-until-cleanup.ts': 1,
    'deployment/rollback-executor/listed-copy-readers.ts': 1,
    'deployment/rollback-executor/plan.ts': 1,
    'deployment/rollback-executor/plan/delete-first.ts': 1,
    'deployment/rollback-executor/plan/failed-ops.ts': 1,
    'deployment/rollback-executor/plan/replay-order.ts': 1,
    'deployment/rollback-executor/replay-completed-settle.ts': 1,
    'deployment/rollback-executor/replay-completed.ts': 1,
    'deployment/rollback-executor/revision-readers.ts': 1,
    'deployment/stack-records-scope.ts': 1,
  },
  'a miss only drops a cached value or baseline of the record': {
    'deployment/journaled-baseline-scope.ts': 2,
    'deployment/sibling-redacted-baselines.ts': 1,
  },
  'import already gives a row the spelling its stack records': {
    'cli/commands/import/stack-state.ts': 6,
  },
  'AWS refuses a create whose name another record holds in any case': {
    'deployment/rollback-executor/revision-readers.ts': 1,
  },
  'the record is looked up by the id it holds itself': {
    'deployment/same-id-holder.ts': 2,
  },
  'an equal id under any type holds; the same type is folded beside it': {
    'deployment/rollback-executor/plan.ts': 1,
    'deployment/superseded-resources.ts': 1,
  },
};

describe('a search of records for a physical id', () => {
  it('finds each shape of an exact comparison, and no folded one', () => {
    expect(
      exactScans(`
        rows.some((r) => r.physicalId === id);
        Object.entries(rows).filter(([, r]) => r?.physicalId !== old.physicalId);
        Object.values(rows).find(({ physicalId }) => physicalId === id);
        for (const [, other] of Object.entries(rows)) if (other.state!.physicalId === id) hit();
        rows.some((r) => samePhysicalId(r.resourceType, r.physicalId, id));
        rows.some((r) => r.physicalId !== undefined && typeof r.physicalId === 'string');
        if (current.physicalId === op.physicalId) done();
      `)
    ).toHaveLength(4);
  });

  it('compares it with samePhysicalId, or is listed here with its reason', () => {
    const found: Record<string, number> = {};
    for (const dir of DIRS) {
      for (const name of readdirSync(join(SRC, dir), { recursive: true, encoding: 'utf8' })) {
        const shown = relative(SRC, join(SRC, dir, name)).split('\\').join('/');
        if (!name.endsWith('.ts') || shown.startsWith('provisioning/providers/')) continue;
        const source = readFileSync(join(SRC, shown), 'utf8');
        const count = source.includes('physicalId') ? exactScans(source).length : 0;
        if (count > 0) found[shown] = count;
      }
    }
    const listed: Record<string, number> = {};
    for (const files of Object.values(EXACT)) {
      for (const [file, count] of Object.entries(files)) listed[file] = (listed[file] ?? 0) + count;
    }
    expect(found).toEqual(listed);
  });
});
