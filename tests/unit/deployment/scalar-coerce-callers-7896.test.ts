/**
 * go-to-k/cdkd#7896: every bag cdkd SENDS to a provider goes out in its
 * schema's scalar types, through ONE helper (`src/deployment/scalar-coerce.ts`)
 * that also carries the secret skip. Two structural fences:
 *
 * 1. `coerceSchemaScalars` has no caller but the helper (and the pre-flight
 *    over template literals, which holds no resolved secret): a direct caller
 *    would skip the secret skip.
 * 2. Every site handing a property bag to a provider's `create` / `update`
 *    outside the providers is classified below. A new site fails here until
 *    someone decides how its bag is converted; a site whose bag the helper
 *    converts must call it in the named file.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript-v6';

const ROOT = join(process.cwd(), 'src');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (name.endsWith('.ts') && !name.endsWith('.generated.ts')) out.push(path);
  }
  return out;
}

/** Code lines only: a comment line naming a call is not a call. */
function codeLines(text: string): string[] {
  return text.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));
}

const files = sourceFiles(ROOT).map((path) => ({
  file: relative(ROOT, path),
  text: readFileSync(path, 'utf8'),
}));

/**
 * Where each provider-call site's bag is converted.
 * - `resolved`: the deploy's resolved bag, converted once by
 *   `deploy-engine/coerce-resolved.ts` (the resolve fence in
 *   `deploy-engine-scalar-coerce-7896.test.ts` pins that every resolution feeds it).
 * - `{ converts: <file> }`: the named file calls the helper on the bag.
 * - `{ exempt: <reason> }`: no scalar the schema types can differ.
 */
type Route = 'resolved' | { converts: string } | { exempt: string };
/** Per file: how its calls' bags are converted, and how many calls it holds. */
const PROVIDER_CALL_SITES: Readonly<Record<string, { route: Route; calls: number }>> = {
  'deployment/deploy-engine/create.ts': { route: 'resolved', calls: 1 },
  'deployment/deploy-engine/update-in-place.ts': { route: 'resolved', calls: 1 },
  'deployment/deploy-engine/update-in-place/replace-fallback.ts': { route: 'resolved', calls: 1 },
  'deployment/deploy-engine/update-replace/recreate.ts': { route: 'resolved', calls: 1 },
  'deployment/deploy-engine/update-replace/create-first.ts': { route: 'resolved', calls: 1 },
  'deployment/deploy-engine/replacement/create-first.ts': { route: 'resolved', calls: 1 },
  'deployment/deploy-engine/replacement/delete-first.ts': { route: 'resolved', calls: 1 },
  // One `attempt` sends the single-shot and the retried update, one `revertArgs` bag.
  'deployment/rollback-executor/replay-retry.ts': {
    route: { converts: 'deployment/rollback-executor/replay-retry.ts' },
    calls: 1,
  },
  'deployment/rollback-executor/replay-failed-replaced-deleted.ts': {
    route: { converts: 'deployment/rollback-executor/replay-failed-replaced-deleted.ts' },
    calls: 1,
  },
  // The create-first and the delete-new-first re-create, one `replayCreateProps`.
  'deployment/rollback-executor/replay-reverse-replacement/recreate.ts': {
    route: { converts: 'deployment/rollback-executor/replay-reverse-replacement.ts' },
    calls: 2,
  },
  'cli/commands/drift/revert-apply.ts': {
    route: { converts: 'cli/commands/drift/revert-apply.ts' },
    calls: 1,
  },
  'deployment/rollback-executor/replay-inline-policy-restore.ts': {
    route: {
      exempt: 'an AWS::IAM::Policy bag of a name, a document and a principal list: strings only',
    },
    calls: 1,
  },
};

/**
 * Every call shaped like a provider's `create(logicalId, type, props, ...)` or
 * `update(logicalId, physicalId, type, props, previous, ...)` (or a spread of
 * its arguments), whatever its receiver is named: read off the TS AST, so a
 * call split over lines, aliased, or a second one in a classified file counts.
 */
function providerCallsIn(file: string, text: string): number {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  let calls = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      const spread = node.arguments.some((arg) => ts.isSpreadElement(arg));
      if (
        (name === 'create' && (node.arguments.length >= 3 || spread)) ||
        (name === 'update' && (node.arguments.length >= 5 || spread))
      ) {
        calls++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

const GATE_FILE = 'deployment/rollback-executor/delete-gate.ts';

describe('every bag sent to a provider is converted through the one helper (go-to-k/cdkd#7896)', () => {
  it('coerceSchemaScalars has no caller but the helper and the template pre-flight', () => {
    const callers = files
      .filter(({ text }) => codeLines(text).some((line) => /\bcoerceSchemaScalars\(/.test(line)))
      .map(({ file }) => file)
      .sort();
    expect(callers).toEqual(['deployment/scalar-coerce.ts', 'provisioning/schema-scalar-coerce.ts']);
    // ...and inside its own module, only the pre-flight over template literals.
    const own = files.find(({ file }) => file === 'provisioning/schema-scalar-coerce.ts')!.text;
    expect(own.match(/await coerceSchemaScalars\(/g)).toHaveLength(1);
    expect(own).toMatch(/export async function validateScalarTypes[\s\S]*await coerceSchemaScalars\(/);
  });

  it('every provider create/update call site outside the providers is classified, counted', () => {
    const sites = Object.fromEntries(
      files
        .filter(
          ({ file }) =>
            !file.startsWith('provisioning/providers/') &&
            !file.startsWith('provisioning/cloud-control/')
        )
        .map(({ file, text }) => [file, providerCallsIn(file, text)] as const)
        .filter(([, calls]) => calls > 0)
    );
    // Floor: the walk must still find the engine's own create.
    expect(sites['deployment/deploy-engine/create.ts']).toBe(1);
    expect(sites).toEqual(
      Object.fromEntries(Object.entries(PROVIDER_CALL_SITES).map(([file, site]) => [file, site.calls]))
    );
  });

  // go-to-k/cdkd#8016: the PREVIOUS bag too. A record an older cdkd wrote as
  // the template spelled it (`'True'`) reached providers reading only `true`.
  // Every `update(...)` call's fifth argument is, or is declared from, an
  // awaited conversion; a spread is followed to its array literal.
  it('every provider update call hands it a converted previous bag (go-to-k/cdkd#8016)', () => {
    const CONVERTERS = new Set(['convertReplayedScalars']);
    // The deploy's in-place update receives a previous bag the update path
    // converted upstream: `compare-record.ts` converts the record
    // (`currentPropsConverted`), the source of `currentPropsAsWritten`.
    const UPSTREAM: Readonly<Record<string, string>> = {
      'deployment/deploy-engine/update-in-place.ts': 'deployment/deploy-engine/update/compare-record.ts',
    };
    for (const [site, converter] of Object.entries(UPSTREAM)) {
      const text = files.find(({ file }) => file === converter)?.text ?? '';
      expect(text, `${site}: ${converter} no longer converts the record`).toMatch(
        /const currentPropsConverted = \(\s*await convertScalars\(resourceType, currentProps,/
      );
      expect(text).toMatch(/const currentPropsAsWritten =\s*witness === undefined \? recordedConverted/);
    }
    const unconverted: string[] = [];
    let seen = 0;
    for (const { file, text } of files) {
      if (file.startsWith('provisioning/providers/') || file.startsWith('provisioning/cloud-control/')) {
        continue;
      }
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const declared = new Map<string, ts.Expression>();
      const collect = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          declared.set(node.name.text, node.initializer);
        }
        ts.forEachChild(node, collect);
      };
      collect(source);
      const unwrap = (e: ts.Expression): ts.Expression => {
        let x = e;
        while (ts.isAwaitExpression(x) || ts.isParenthesizedExpression(x)) x = x.expression;
        return x;
      };
      const converted = (e: ts.Expression | undefined, depth = 0): boolean => {
        if (e === undefined || depth > 3) return false;
        const x = unwrap(e);
        if (ts.isIdentifier(x)) return converted(declared.get(x.text), depth + 1);
        return (
          ts.isCallExpression(x) && ts.isIdentifier(x.expression) && CONVERTERS.has(x.expression.text)
        );
      };
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'update'
        ) {
          let previous: ts.Expression | undefined;
          const [first] = node.arguments;
          if (node.arguments.length >= 5) previous = node.arguments[4];
          else if (first !== undefined && ts.isSpreadElement(first) && ts.isIdentifier(first.expression)) {
            const array = declared.get(first.expression.text);
            if (array !== undefined && ts.isArrayLiteralExpression(array)) previous = array.elements[4];
          } else {
            ts.forEachChild(node, visit);
            return;
          }
          seen++;
          if (!Object.hasOwn(UPSTREAM, file) && !converted(previous)) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart());
            unconverted.push(`${file}:${line + 1}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    // Floor: the deploy's update, the rollback retry's one, drift --revert's.
    expect(seen).toBe(3);
    expect(unconverted).toEqual([]);
  });

  // go-to-k/cdkd#8038: the DELETE bag too. A delete reads the record as an
  // older cdkd wrote it (`'False'`), so every `delete(logicalId, physicalId,
  // type, properties, ...)` call outside the providers hands it the record
  // converted by the ONE helper: its fourth argument is, or is declared from,
  // an awaited `convertDeleteBag(...)` declared in the call's own or an
  // enclosing function, or is a literal `undefined` (no bag). The helper's
  // corpora are a non-empty list with no `undefined` element (or the
  // superseded sweep's `input.secretCorpora`): an empty one would retype text
  // a masker finds a secret by. The population is every such call on the
  // AST, whatever its receiver; any other `.delete` the walk cannot follow
  // (`['delete']`, an alias, a callback argument, `.delete.call`, a
  // destructured `delete`) is refused, a `typeof x.delete` type aside.
  it('every provider delete call hands it a converted bag (go-to-k/cdkd#8038)', () => {
    // Receivers whose `.delete` is a COUNT or a timeout, not a provider method
    // (a plan summary's delete count, the slow-type delete timeout).
    const COUNT_FIELDS = new Set([
      'analyzer/destructive-changes.ts:counts',
      'analyzer/diff-calculator/calculate-diff.ts:summary',
      'analyzer/diff-calculator.ts:summary',
      'deployment/deploy-engine/deploy-flow/change-summary.ts:counts',
      'deployment/deploy-engine/deploy-flow.ts:planned',
      'provisioning/slow-cc-operation-timeouts.ts:entry',
    ]);
    const unconverted: string[] = [];
    let seen = 0;
    // `const` / `let` are block-scoped: the nearest block, function or file.
    const scopeOf = (node: ts.Node): ts.Node => {
      let x = node.parent;
      while (x !== undefined && !ts.isBlock(x) && !ts.isFunctionLike(x) && !ts.isSourceFile(x)) {
        x = x.parent;
      }
      return x ?? node.getSourceFile();
    };
    for (const { file, text } of files) {
      if (file.startsWith('provisioning/providers/') || file.startsWith('provisioning/cloud-control/')) {
        continue;
      }
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const declarations: ts.VariableDeclaration[] = [];
      const collect = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) declarations.push(node);
        ts.forEachChild(node, collect);
      };
      collect(source);
      // The declaration an identifier at `at` names: the nearest scope out.
      const resolve = (name: string, at: ts.Node): ts.Expression | undefined => {
        for (let scope: ts.Node | undefined = scopeOf(at); scope !== undefined; ) {
          const own = declarations.find(
            (d) => (d.name as ts.Identifier).text === name && scopeOf(d) === scope
          );
          if (own !== undefined) return own.initializer;
          scope = ts.isSourceFile(scope) ? undefined : scopeOf(scope);
        }
        return undefined;
      };
      const corporaNamed = (e: ts.Expression | undefined): boolean =>
        e !== undefined &&
        ((ts.isArrayLiteralExpression(e) &&
          e.elements.length > 0 &&
          e.elements.every((el) => !(ts.isIdentifier(el) && el.text === 'undefined'))) ||
          (file === 'deployment/superseded-resources.ts' &&
            ts.isPropertyAccessExpression(e) &&
            ts.isIdentifier(e.expression) &&
            e.expression.text === 'input' &&
            e.name.text === 'secretCorpora'));
      const converted = (e: ts.Expression | undefined, depth = 0): boolean => {
        if (e === undefined || depth > 3) return false;
        let x = e;
        while (ts.isParenthesizedExpression(x)) x = x.expression;
        if (ts.isIdentifier(x) && x.text === 'undefined') return true;
        if (ts.isIdentifier(x)) return converted(resolve(x.text, x), depth + 1);
        return (
          ts.isAwaitExpression(x) &&
          ts.isCallExpression(x.expression) &&
          ts.isIdentifier(x.expression.expression) &&
          x.expression.expression.text === 'convertDeleteBag' &&
          corporaNamed(x.expression.arguments[2])
        );
      };
      const isDeleteAccess = (e: ts.Node): boolean =>
        (ts.isPropertyAccessExpression(e) && e.name.text === 'delete') ||
        (ts.isElementAccessExpression(e) &&
          ts.isStringLiteralLike(e.argumentExpression) &&
          e.argumentExpression.text === 'delete');
      const insideTypeQuery = (node: ts.Node): boolean => {
        for (let x: ts.Node | undefined = node.parent; x !== undefined; x = x.parent) {
          if (ts.isTypeQueryNode(x)) return true;
        }
        return false;
      };
      const refuse = (node: ts.Node): void => {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart());
        unconverted.push(`${file}:${line + 1}`);
      };
      const visit = (node: ts.Node): void => {
        const gatedArg =
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          (node.expression.text === 'sendGatedDelete' || node.expression.text === 'gatedDeleteSend') &&
          file !== GATE_FILE
            ? node.arguments[0]
            : undefined;
        if (gatedArg !== undefined) {
          // The gate sends the bag its caller hands it as `properties`.
          seen++;
          const bag =
            ts.isObjectLiteralExpression(gatedArg) &&
            gatedArg.properties.find((p) => p.name?.getText() === 'properties');
          if (!(bag && ts.isPropertyAssignment(bag) && converted(bag.initializer))) refuse(node);
        } else if (
          ts.isCallExpression(node) &&
          isDeleteAccess(node.expression) &&
          (file === GATE_FILE || file === 'deployment/same-id-holder.ts')
        ) {
          // Forwards its caller's bag: counted at each send that goes through it.
        } else if (
          ts.isCallExpression(node) &&
          isDeleteAccess(node.expression) &&
          (node.arguments.length >= 3 || node.arguments.some((arg) => ts.isSpreadElement(arg)))
        ) {
          seen++;
          const spread = node.arguments.some((arg) => ts.isSpreadElement(arg));
          // A three-argument call sends no bag; a spread or an element access
          // is never accepted.
          const ok =
            !spread &&
            ts.isPropertyAccessExpression(node.expression) &&
            (node.arguments.length === 3 || converted(node.arguments[3]));
          if (!ok) refuse(node);
        } else if (
          isDeleteAccess(node) &&
          !(ts.isCallExpression(node.parent) && node.parent.expression === node) &&
          !insideTypeQuery(node) &&
          !COUNT_FIELDS.has(`${file}:${(node as ts.PropertyAccessExpression).expression.getText()}`)
        ) {
          // Not called here: an alias, a callback argument, `.delete.call`.
          seen++;
          refuse(node);
        } else if (
          ts.isBindingElement(node) &&
          ((node.propertyName !== undefined &&
            ts.isIdentifier(node.propertyName) &&
            node.propertyName.text === 'delete') ||
            (node.propertyName === undefined &&
              ts.isIdentifier(node.name) &&
              node.name.text === 'delete'))
        ) {
          seen++;
          refuse(node);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    // Floor: the deploy's removal, replacement and fallback deletes, the
    // destroy's two, every rollback replay's, and the superseded sweep's.
    expect(seen).toBe(17);
    expect(unconverted).toEqual([]);
  });

  it('each site classified as converting calls the helper in the file it names', () => {
    for (const [site, { route }] of Object.entries(PROVIDER_CALL_SITES)) {
      if (typeof route !== 'object' || !('converts' in route)) continue;
      const text = files.find(({ file }) => file === route.converts)?.text ?? '';
      expect(
        codeLines(text).some((line) => /\bconvert(Replayed)?Scalars\(/.test(line)),
        `${site}: ${route.converts} does not call the conversion helper`
      ).toBe(true);
    }
  });

  // The 1.4 MB table is its own chunk, imported only on first use: a STATIC
  // import anywhere would put it on every CLI start (the bundler keeps a
  // module behind a dynamic import() in a chunk of its own).
  it('the generated table is reached only through a dynamic import()', () => {
    const refs = files
      .filter(({ file }) => file !== 'provisioning/property-scalar-types.generated.ts')
      .flatMap(({ file, text }) =>
        codeLines(text)
          .filter((line) => line.includes('property-scalar-types.generated'))
          .map((line) => `${file}: ${line.trim()}`)
      );
    expect(refs).toEqual([
      "provisioning/schema-scalar-coerce.ts: tableLoad ??= import('./property-scalar-types.generated.js').then((m) => m.PROPERTY_SCALAR_TYPES);",
    ]);
  });

  // Both diff entry points convert with the deploy's scope, or a diff of a
  // secret-served or Number-parameter value plans a change the deploy never makes.
  it('both calculateDiff callers pass the scalar-conversion scope', () => {
    const text = (file: string) => files.find((f) => f.file === file)!.text;
    const deploy = text('deployment/deploy-engine/deploy-flow/diff.ts');
    expect(deploy).toMatch(/secretCorpora: deploySecretCorpora\(engine, diffResolverContext\.recordedSecretValues\)/);
    expect(deploy).toMatch(/parameterText: numberParameterText\(\s*effectiveTemplate,\s*engine\.options\.parameters[,)]/);
    const diff = text('cli/commands/diff-recursive/compute-stack-diff.ts');
    // ...with every bag its printing masker reads (go-to-k/cdkd#7896 review):
    // a key one of them served is compared as resolved.
    expect(diff).toMatch(
      /diffScalarConversion\(\s*\[diffSecrets, inheritedSecrets, splitPieces, derivedNames\],\s*template,/
    );
    expect(diff).toMatch(/createDiffPrintingMasker\([\s\S]{0,400}splitPieces/);
    expect(diff).toMatch(/prefixRenameIdsForPlan\(stackName, stateForDiff\),[\s\S]{0,120}scalarConversion,\s*inheritedNoEchoParameters\s*\)/);
  });

  // A replay converts with every bag the op's masker reads (`createOpMasker`
  // over `secrets` and the failed deploy's `logOnlyNeedlesFor`), or a value the
  // masker knows by its stored text goes out in another spelling.
  it('every replay conversion reads the failed deploy log-only needles too', () => {
    const text = (file: string) => files.find((f) => f.file === file)!.text;
    for (const file of [
      'deployment/rollback-executor/replay-failed-replaced-deleted.ts',
      'deployment/rollback-executor/replay-reverse-replacement.ts',
    ]) {
      expect(text(file), file).toMatch(
        /convertReplayedScalars\(\w+, resolvedPrevProps, \[\s*secrets,\s*ctx\.logOnlyNeedlesFor\?\.\(op\.logicalId\),?\s*\]\)/
      );
    }
    expect(text('deployment/rollback-executor/replay-retry.ts')).toMatch(
      /convertReplayedScalars\(resourceType, recordedDesired, \[\s*secrets,\s*logOnlyNeedles,?\s*\]\)/
    );
    for (const file of [
      'deployment/rollback-executor/replay-revert.ts',
      'deployment/rollback-executor/replay-failed.ts',
    ]) {
      expect(text(file), file).toMatch(
        /updateWithRollbackRetry\([\s\S]*?mask,\s*ctx\.logOnlyNeedlesFor\?\.\(op\.logicalId\)\s*[,)]/
      );
    }
  });
});

