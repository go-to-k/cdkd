/**
 * Stateful L2s default to RETAIN and leak on destroy; L1 (`Cfn*`) defaults to Delete, so it is out
 * of scope.
 */

// `typescript-v6` aliases typescript@6: TS7 no longer exports the stable compiler API from its
// root.
import ts from 'typescript-v6';

export const STATEFUL_CONSTRUCTS: Record<string, readonly string[]> = {
  'aws-kinesis': ['Stream'],
  'aws-dynamodb': ['Table', 'TableV2'],
  'aws-s3': ['Bucket'],
  'aws-logs': ['LogGroup'],
  'aws-kms': ['Key'],
  'aws-rds': ['DatabaseInstance', 'DatabaseCluster'],
  'aws-efs': ['FileSystem'],
  'aws-opensearchservice': ['Domain'],
  'aws-ecr': ['Repository'],
  'aws-cognito': ['UserPool'],
  'aws-backup': ['BackupVault'],
};

export const ALLOW_COMMENT = 'allow-default-removal-policy:';
const ALLOW_COMMENT_RE = /allow-default-removal-policy:\s*\S/;

export interface ConstructHit {
  construct: string;
  line: number;
  compliant: boolean;
  via: 'removalPolicy-prop' | 'applyRemovalPolicy' | 'allow-comment' | null;
}

export interface ScanStats {
  hits: ConstructHit[];
  viaNamespace: number;
  viaNamed: number;
  viaBarrel: number;
  propsViaVariable: number;
}

const CDK_LIB = 'aws-cdk-lib';

export function scanFixtureSource(fileName: string, source: string): ScanStats {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);

  const nsAliases = new Map<string, string>();
  const namedCtors = new Map<string, { module: string; name: string }>();
  const barrelNs = new Set<string>();
  const barrelNamed = new Map<string, string>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause?.namedBindings) continue;

    if (spec === CDK_LIB) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        barrelNs.add(clause.namedBindings.name.text);
      } else {
        for (const el of clause.namedBindings.elements) {
          const exported = (el.propertyName ?? el.name).text;
          if (exported.startsWith('aws_')) {
            barrelNamed.set(el.name.text, exported.replace(/^aws_/, 'aws-'));
          }
        }
      }
      continue;
    }

    if (!spec.startsWith(`${CDK_LIB}/`)) continue;
    const module = spec.slice(CDK_LIB.length + 1);
    if (!(module in STATEFUL_CONSTRUCTS)) continue;

    if (ts.isNamespaceImport(clause.namedBindings)) {
      nsAliases.set(clause.namedBindings.name.text, module);
    } else {
      for (const el of clause.namedBindings.elements) {
        const exported = (el.propertyName ?? el.name).text;
        if (STATEFUL_CONSTRUCTS[module].includes(exported)) {
          namedCtors.set(el.name.text, { module, name: exported });
        }
      }
    }
  }

  type Resolved = { construct: string; shape: 'namespace' | 'named' | 'barrel' };
  const resolveCtor = (expr: ts.Expression): Resolved | null => {
    if (ts.isIdentifier(expr)) {
      const named = namedCtors.get(expr.text);
      return named ? { construct: `${named.module}.${named.name}`, shape: 'named' } : null;
    }
    if (!ts.isPropertyAccessExpression(expr)) return null;
    const ctor = expr.name.text;
    const qualifier = expr.expression;
    if (ts.isIdentifier(qualifier)) {
      const module = nsAliases.get(qualifier.text) ?? barrelNamed.get(qualifier.text);
      if (module && STATEFUL_CONSTRUCTS[module]?.includes(ctor)) {
        const shape = nsAliases.has(qualifier.text) ? 'namespace' : 'barrel';
        return { construct: `${module}.${ctor}`, shape };
      }
      return null;
    }
    if (
      ts.isPropertyAccessExpression(qualifier) &&
      ts.isIdentifier(qualifier.expression) &&
      barrelNs.has(qualifier.expression.text) &&
      qualifier.name.text.startsWith('aws_')
    ) {
      const module = qualifier.name.text.replace(/^aws_/, 'aws-');
      if (STATEFUL_CONSTRUCTS[module]?.includes(ctor)) {
        return { construct: `${module}.${ctor}`, shape: 'barrel' };
      }
    }
    return null;
  };

  const objectHasRemovalPolicy = (obj: ts.ObjectLiteralExpression): boolean =>
    obj.properties.some(
      (p) =>
        (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
        ts.isIdentifier(p.name) &&
        p.name.text === 'removalPolicy',
    );

  const resolvePropsVariable = (name: string): ts.ObjectLiteralExpression | null => {
    let found: ts.ObjectLiteralExpression | null = null;
    const walk = (node: ts.Node): void => {
      if (found) return;
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === name &&
        node.initializer &&
        ts.isObjectLiteralExpression(node.initializer)
      ) {
        found = node.initializer;
        return;
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
    return found;
  };

  const hasRemovalPolicyProp = (node: ts.NewExpression): { ok: boolean; viaVariable: boolean } => {
    const props = node.arguments?.[2];
    if (!props) return { ok: false, viaVariable: false };
    if (ts.isObjectLiteralExpression(props)) {
      return { ok: objectHasRemovalPolicy(props), viaVariable: false };
    }
    if (ts.isIdentifier(props)) {
      const obj = resolvePropsVariable(props.text);
      if (obj) return { ok: objectHasRemovalPolicy(obj), viaVariable: true };
    }
    return { ok: false, viaVariable: false };
  };

  const assignmentTarget = (node: ts.NewExpression): string | null => {
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      return parent.name.text;
    }
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      parent.right === node
    ) {
      return parent.left.getText(sf);
    }
    return null;
  };

  // Collected from the AST, not by regex, so a commented-out or string-embedded call never counts.
  const applyTargets = new Set<string>();
  const collectApplyCalls = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'applyRemovalPolicy'
    ) {
      applyTargets.add(node.expression.expression.getText(sf));
    }
    ts.forEachChild(node, collectApplyCalls);
  };
  collectApplyCalls(sf);

  const callsApplyRemovalPolicy = (target: string): boolean => applyTargets.has(target);

  const hasAllowComment = (node: ts.NewExpression): boolean => {
    // Comments attach to the enclosing statement; stop at a class body so a class-level comment
    // never credits its initializers.
    let stmt: ts.Node = node;
    while (
      stmt.parent &&
      !ts.isSourceFile(stmt.parent) &&
      !ts.isBlock(stmt.parent) &&
      !ts.isClassLike(stmt.parent)
    ) {
      stmt = stmt.parent;
    }
    const ranges = ts.getLeadingCommentRanges(source, stmt.getFullStart()) ?? [];
    if (ranges.some((r) => ALLOW_COMMENT_RE.test(source.slice(r.pos, r.end)))) return true;
    for (const pos of [node.getStart(sf), node.getEnd()]) {
      const lineStart = source.lastIndexOf('\n', pos) + 1;
      const lineEnd = source.indexOf('\n', pos);
      const lineText = source.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
      if (ALLOW_COMMENT_RE.test(lineText)) return true;
    }
    return false;
  };

  const stats: ScanStats = {
    hits: [],
    viaNamespace: 0,
    viaNamed: 0,
    viaBarrel: 0,
    propsViaVariable: 0,
  };
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node)) {
      const resolved = resolveCtor(node.expression);
      if (resolved) {
        if (resolved.shape === 'namespace') stats.viaNamespace++;
        else if (resolved.shape === 'named') stats.viaNamed++;
        else stats.viaBarrel++;

        const propCheck = hasRemovalPolicyProp(node);
        if (propCheck.viaVariable) stats.propsViaVariable++;
        let via: ConstructHit['via'] = null;
        if (propCheck.ok) {
          via = 'removalPolicy-prop';
        } else {
          const target = assignmentTarget(node);
          if (target && callsApplyRemovalPolicy(target)) via = 'applyRemovalPolicy';
          else if (hasAllowComment(node)) via = 'allow-comment';
        }
        stats.hits.push({
          construct: resolved.construct,
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          compliant: via !== null,
          via,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return stats;
}
