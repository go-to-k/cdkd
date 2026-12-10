import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript-v6';

/**
 * go-to-k/cdkd#8001 — every provider `update()` that REPLACES the resource
 * (sets `wasReplaced` to anything but the literal `false`) declares which
 * order it replaced in. The rollback reverses a replacement create-first
 * unless the journal says the old resource was deleted first
 * (`oldDeletedBeforeCreate`, go-to-k/cdkd#4690), and only the provider
 * knows: an SNS subscription replaced delete-first and reversed create-first
 * collides on its topic + protocol + endpoint, and the rollback fails.
 *
 * Sites are found in the TypeScript AST (a property assignment, a shorthand
 * property, or an assignment to `.wasReplaced`), so a comment can neither
 * hide nor fake one. A file that starts replacing fails here until it is
 * classified; an object literal reporting a replacement carries
 * `oldDeletedBeforeCreate` exactly when its file is `delete-first-shared-key`.
 */
type Order =
  /**
   * Deletes the old resource, then creates a new one AWS identifies the same
   * way: must report `oldDeletedBeforeCreate`, or the reversal collides.
   */
  | 'delete-first-shared-key'
  /**
   * Deletes the old resource, then creates a DIFFERENT one (another route,
   * another rule): the create-first reversal cannot collide and never leaves
   * the old one missing, so it must NOT report it.
   */
  | 'delete-first-distinct'
  /** Creates the new resource, then deletes the old one: the default reversal fits. */
  | 'create-first'
  /** One atomic call swaps them (a Route 53 change batch): no window between. */
  | 'atomic'
  /** Creates a new resource and deletes nothing (a legacy placeholder id, a replay re-authorize). */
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
  /** The object literal reporting the replacement, when it is one. */
  reportsDeleteFirst: boolean | undefined;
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
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && nameOf(node.name) === 'wasReplaced' && !isFalse(node.initializer)) {
      sites.push({ file: rel, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, reportsDeleteFirst: literalReports(node.parent) });
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'wasReplaced') {
      sites.push({ file: rel, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, reportsDeleteFirst: literalReports(node.parent) });
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.name.text === 'wasReplaced' &&
      !isFalse(node.right)
    ) {
      sites.push({ file: rel, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, reportsDeleteFirst: undefined });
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
    // Literal floors: a walker that silently matches nothing must fail.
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
          ? s.reportsDeleteFirst !== true
          : s.reportsDeleteFirst === true
      )
      .map((s) => `${s.file}:${s.line}`);
    expect(wrong).toEqual([]);
  });

  it('every delete-first-shared-key site is an object literal the engine reads', () => {
    expect(
      sites
        .filter((s) => ORDER[s.file] === 'delete-first-shared-key' && s.reportsDeleteFirst === undefined)
        .map((s) => `${s.file}:${s.line}`)
    ).toEqual([]);
  });
});
