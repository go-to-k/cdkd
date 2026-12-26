import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript-v6';

type Order =
  /**
   * Deletes, then creates under the same AWS identity: must report oldDeletedBeforeCreate, or
   * rollback collides. An arm reporting `oldRetained` instead created first under Retain and kept
   * the old resource (go-to-k/cdkd#9407).
   */
  | 'delete-first-shared-key'
  /** Deletes, then creates a different identity: must NOT report oldDeletedBeforeCreate. */
  | 'delete-first-distinct'
  | 'create-first'
  | 'atomic'
  | 'no-delete'
  /** Leaves the old id for the engine's post-success cleanup (`oldPhysicalIdLeftForCleanup`). */
  | 'engine-cleanup';

const ORDER: Record<string, Order> = {
  'src/provisioning/providers/sns-subscription-provider.ts': 'delete-first-shared-key',
  'src/provisioning/providers/ec2/route.ts': 'delete-first-distinct',
  'src/provisioning/providers/ec2/sg-ingress-update.ts': 'delete-first-distinct',
  'src/provisioning/providers/acm-certificate/update.ts': 'create-first',
  'src/provisioning/providers/iam-role/update.ts': 'create-first',
  'src/provisioning/providers/iam-managed-policy/update.ts': 'create-first',
  'src/provisioning/providers/apigateway/resource-deployment.ts': 'create-first',
  'src/provisioning/providers/route53/record-set.ts': 'atomic',
  'src/provisioning/providers/wait-condition-handle-provider.ts': 'no-delete',
  'src/provisioning/providers/custom-resource/create-update.ts': 'engine-cleanup',
};

const ROOT = join(import.meta.dirname, '..', '..', '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith('.ts')) out.push(p);
  }
  return out;
}

interface Site {
  file: string;
  line: number;
  reportsDeleteFirst: boolean | undefined;
  /** Only some arms report it: a conditional spread names it, and another arm `oldRetained`. */
  retainArm: boolean;
}

const isFalse = (e: ts.Expression): boolean => e.kind === ts.SyntaxKind.FalseKeyword;
const nameOf = (n: ts.PropertyName | ts.Expression): string | undefined =>
  ts.isIdentifier(n) || ts.isStringLiteral(n) ? n.text : undefined;

function sitesIn(file: string): Site[] {
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const rel = relative(ROOT, file);
  const sites: Site[] = [];
  const literalReports = (lit: ts.Node): boolean | undefined =>
    ts.isObjectLiteralExpression(lit)
      ? lit.properties.some(
          (p) =>
            (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
            nameOf(p.name) === 'oldDeletedBeforeCreate'
        )
      : undefined;
  /** `...(c ? { oldRetained: true } : { oldDeletedBeforeCreate: true })`: the Retain keep arm. */
  const retainArmOf = (lit: ts.Node): boolean => {
    if (!ts.isObjectLiteralExpression(lit)) return false;
    return lit.properties.some((p) => {
      if (!ts.isSpreadAssignment(p)) return false;
      let e: ts.Expression = p.expression;
      while (ts.isParenthesizedExpression(e)) e = e.expression;
      if (!ts.isConditionalExpression(e)) return false;
      const names = (x: ts.Expression): string[] =>
        ts.isObjectLiteralExpression(x)
          ? x.properties.flatMap((q) => (ts.isPropertyAssignment(q) ? [nameOf(q.name) ?? ''] : []))
          : [];
      const [a, b] = [names(e.whenTrue), names(e.whenFalse)];
      return (
        (a.includes('oldRetained') && b.includes('oldDeletedBeforeCreate')) ||
        (b.includes('oldRetained') && a.includes('oldDeletedBeforeCreate'))
      );
    });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && nameOf(node.name) === 'wasReplaced' && !isFalse(node.initializer)) {
      sites.push({ file: rel, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, reportsDeleteFirst: literalReports(node.parent), retainArm: retainArmOf(node.parent) });
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'wasReplaced') {
      sites.push({ file: rel, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, reportsDeleteFirst: literalReports(node.parent), retainArm: retainArmOf(node.parent) });
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.name.text === 'wasReplaced' &&
      !isFalse(node.right)
    ) {
      sites.push({ file: rel, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, reportsDeleteFirst: undefined, retainArm: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return sites;
}

const sites = sourceFiles(join(ROOT, 'src', 'provisioning')).flatMap(sitesIn);
const population = [...new Set(sites.map((s) => s.file))];

describe('provider update() replacements declare their order (go-to-k/cdkd#8001)', () => {
  it('finds the population it claims to cover', () => {
    expect(population.length).toBeGreaterThanOrEqual(10);
    expect(sites.length).toBeGreaterThanOrEqual(11);
  });

  it('every replacing provider is classified', () => {
    const unclassified = population.filter((f) => !(f in ORDER));
    expect(
      unclassified,
      'classify each in ORDER (and report oldDeletedBeforeCreate when delete-first with a shared key)'
    ).toEqual([]);
  });

  it('no classified file is stale', () => {
    expect(Object.keys(ORDER).filter((f) => !population.includes(f))).toEqual([]);
  });

  it('a replacing object literal reports oldDeletedBeforeCreate exactly in a delete-first-shared-key file', () => {
    const wrong = sites
      .filter((s) => s.file in ORDER)
      .filter((s) =>
        ORDER[s.file] === 'delete-first-shared-key'
          ? s.reportsDeleteFirst !== true && !s.retainArm
          : s.reportsDeleteFirst === true || s.retainArm
      )
      .map((s) => `${s.file}:${s.line}`);
    expect(wrong).toEqual([]);
  });

  it('sees the Retain keep arm it exempts (go-to-k/cdkd#9407)', () => {
    expect(
      sites.filter((s) => s.retainArm).map((s) => s.file)
    ).toEqual(['src/provisioning/providers/sns-subscription-provider.ts']);
  });

  it('every delete-first-shared-key site is an object literal the engine reads', () => {
    expect(
      sites
        .filter((s) => ORDER[s.file] === 'delete-first-shared-key' && s.reportsDeleteFirst === undefined)
        .map((s) => `${s.file}:${s.line}`)
    ).toEqual([]);
  });
});
