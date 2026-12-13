/**
 * Every provider `update()` that re-derives a resource's name must let
 * `recordedGeneratedNameKept` decide whether the recorded name stays
 * (go-to-k/cdkd#5064, #8263).
 *
 * An `update()` that derives a name and acts on a mismatch with the recorded
 * one replaces or renames the resource. For a resource no template names, that
 * mismatch is never a rename anyone asked for: a CloudFormation-migrated or
 * imported name differs from cdkd's derivation by construction. The defect
 * this fences is a MISSING site, so the subject is the population: every
 * update-path function under `src/provisioning/providers/` whose body
 * calls a name deriver (an `update`-named function, method or function-valued
 * property). Each one consults the guard, or is listed below with
 * the reason a derived name cannot rename the resource there.
 *
 * SHAPE, not behaviour: `generated-name-kept-population-8263.test.ts` drives
 * the guarded providers over every name source.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
// `typescript-v6` is an npm alias of typescript@6 (see the sibling AST fences).
import ts from 'typescript-v6';

const SRC_ROOT = new URL('../../../src', import.meta.url).pathname;
const PROVIDERS = join(SRC_ROOT, 'provisioning', 'providers');

/** The functions that derive a generated physical name. */
const DERIVERS = new Set([
  'generateResourceName',
  'generateResourceNameWithFallback',
  'generatedNameFor',
  'deriveResourceName',
]);
const GUARD = 'recordedGeneratedNameKept';

/** The sites that must consult the guard, as a literal the fence does not read. */
const GUARDED = [
  'provisioning/providers/iam-managed-policy/update.ts',
  'provisioning/providers/iam-policy/update.ts',
  'provisioning/providers/iam-role/update.ts',
];

/** Sites whose derived name never renames the resource, each with the reason. */
const EXEMPT: Record<string, string> = {
  'provisioning/providers/eventbridge-rule/update.ts':
    'the declared name, then the name the recorded ARN carries, win over the derivation, ' +
    'which only names a rule with no recorded ARN; nothing is compared or replaced',
  'provisioning/providers/sqs-queue-provider.ts':
    'the declared name, then the name the queue URL carries, win over the derivation, which ' +
    'only fills the QueueName attribute; nothing is compared or replaced',
};

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return tsFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

function calls(body: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      // A bare `f()` and a namespaced `rn.f()` alike.
      const callee = node.expression;
      if (ts.isIdentifier(callee)) names.add(callee.text);
      else if (ts.isPropertyAccessExpression(callee)) names.add(callee.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return names;
}

/**
 * The body of an update-path function: a function, method, or function-valued
 * property or variable whose name contains `update` (`update`, `updateStage`,
 * `update = async () => ...`).
 */
function updateBody(node: ts.Node): ts.Node | undefined {
  const named = (name: ts.Node | undefined): boolean =>
    name !== undefined && ts.isIdentifier(name) && /update/i.test(name.text);
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && named(node.name)) {
    return node.body;
  }
  if ((ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && named(node.name)) {
    const init = node.initializer;
    if (init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return init.body;
  }
  return undefined;
}

/** Per file: does an `update` body derive a name, and does that body consult the guard? */
function updateSites(): Map<string, { guarded: boolean }> {
  const sites = new Map<string, { guarded: boolean }>();
  for (const path of tsFiles(PROVIDERS)) {
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      const body = updateBody(node);
      if (body !== undefined) {
        const called = calls(body);
        if ([...called].some((name) => DERIVERS.has(name))) {
          const file = relative(SRC_ROOT, path);
          const previous = sites.get(file);
          sites.set(file, { guarded: (previous?.guarded ?? true) && called.has(GUARD) });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

describe('every update() that re-derives a name consults recordedGeneratedNameKept (#8263)', () => {
  const sites = updateSites();

  it('finds exactly the guarded and exempt sites', () => {
    expect([...sites.keys()].sort()).toEqual([...GUARDED, ...Object.keys(EXEMPT)].sort());
  });

  it.each(GUARDED)('%s consults the guard', (file) => {
    expect(sites.get(file)?.guarded).toBe(true);
  });

  it.each(Object.keys(EXEMPT))('%s is exempt and still derives without the guard', (file) => {
    // An exemption that gained the guard moves to GUARDED.
    expect(sites.get(file)?.guarded).toBe(false);
  });
});
