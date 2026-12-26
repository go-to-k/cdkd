/**
 * go-to-k/cdkd#7269 (a recurrence of #2566): every AWS read a guard bases a
 * verdict on goes through `withGuardReadRetry`, so a throttle is asked again
 * instead of refusing. The defect is a MISSING SITE: #2566 fixed the stateful
 * probes, #7269's first cut fixed the generated-name guard and its siblings,
 * and review still found the unsettled-update reads, the NoEcho readback and
 * `destroy`'s caller-account read unwrapped. A behavioural test per site
 * cannot see the next one, so this scans the SOURCE of `src/deployment/**` and
 * `src/cli/**` for the guard-read calls:
 *
 * - a provider read method (`import`, `resourceIdentity`, `holderCreatedAt`,
 *   `lookupNames`, `readCurrentState`, `readUnsettled`, `unsettledInTransition`,
 *   `replacedSurvivorIdentity`), called directly or through a `.bind(...)`
 *   whose every call is then checked;
 * - `new GetCallerIdentityCommand(...)`.
 *
 * Each must sit inside the function `withGuardReadRetry` is handed, or be in
 * {@link NOT_A_GUARD_READ} with the reason its failure decides no refusal.
 *
 * SCOPE: `src/deployment/**` and `src/cli/**`, the named provider methods and
 * `GetCallerIdentityCommand` only. It does not see an arbitrary
 * `client.send(new Describe...)` there, nor a provider's own pre-flight read
 * inside `src/provisioning/**` (S3's region probe and the `unsettledInTransition`
 * hooks are covered by their own tests instead).
 * The behaviour of each wrapped site is pinned in
 * `guard-read-throttle-invariant-7269.test.ts`.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
// `typescript-v6` is an npm alias of typescript@6: TS7 ships the stable
// compiler API only under `typescript/unstable/*` (as the sibling fences).
import ts from 'typescript-v6';

const REPO = new URL('../../..', import.meta.url).pathname;
const ROOTS = ['src/deployment', 'src/cli'];

const READ_METHODS = new Set([
  'import',
  'resourceIdentity',
  'holderCreatedAt',
  'lookupNames',
  'readCurrentState',
  'readUnsettled',
  'unsettledInTransition',
  'replacedSurvivorIdentity',
  'isSameResource',
]);

/**
 * Calls the scan finds whose failure decides no guard verdict, keyed
 * `<file>#<enclosing function>#<read>`. A key that stops matching fails the
 * test, so the list cannot outlive its subject.
 */
const NOT_A_GUARD_READ: Readonly<Record<string, string>> = {
  // Best-effort reads: a failure records or reports nothing, refuses nothing.
  "src/deployment/read-only-attribute-healer.ts#readRecordAttributes#import":
    "cdkd diff's read-only attribute heal; a failed read leaves the preview as it was",
  "src/deployment/read-only-attribute-healer.ts#readRecordProperties#readCurrentState":
    "a writable Fn::GetAtt's live value (go-to-k/cdkd#8722); a failed read serves nothing and the resolver refuses as before",
  "src/deployment/deploy-engine/observed-capture.ts#kickOffObservedCapture#readCurrentState":
    "drift baseline capture after a write; a failed read captures nothing",
  "src/deployment/deploy-engine/observed-capture.ts#kickOffMaskedBaselineRecapture#readCurrentState":
    "a masked baseline's re-capture; a failed read keeps the recorded baseline",
  "src/deployment/rollback-executor/replay-observed-refresh.ts#withRefreshedObservedBaseline#readCurrentState":
    "a revert's baseline refresh; a failed read keeps the recorded baseline",
  "src/cli/commands/state/refresh-observed-stack.ts#refreshObservedForStack#readCurrentState":
    "`cdkd state refresh-observed`; a failed read is reported per resource",
  "src/cli/commands/import/observed-capture.ts#captureObservedForImportedResources#readCurrentState":
    "`cdkd import`'s baseline capture; a failed read captures nothing",
  "src/deployment/deleted-outside-cdkd.ts#failedUpdateResourceIsGone#readCurrentState":
    "a failed read answers \"not gone\", which keeps the record (the safe side)",
  "src/deployment/unsettled-convergence.ts#isGone#readCurrentState":
    "a failed read answers \"not gone\": the wait goes on, and the refusal keeps its other wording",
  // Detection and the operation itself, not a guard in front of a write.
  "src/cli/commands/drift/detect.ts#runDriftForStack#readCurrentState":
    "`cdkd drift` detection: a failed read is reported for that resource and the run exits non-zero",
  "src/cli/commands/import/import-one.ts#importOne#import":
    "`cdkd import` IS the read; its failure is the command error, not a refusal",
  // Reads that already retry a throttle by other means.
  "src/deployment/deploy-engine/create.ts#refuseTakenCreateName#import":
    "inside engine.withRetry, whose default schedule retries a throttle",
  "src/deployment/deploy-engine/replacement/name-change.ts#checkReplacementNameChange#import":
    "inside engine.withRetry, whose default schedule retries a throttle",
  "src/deployment/unsettled-convergence.ts#waitForUnsettledSettled#unsettledInTransition":
    "a bounded poll: a failed read counts as moving and is polled again",
  "src/deployment/journaled-holder.ts#readHolder#replacedSurvivorIdentity":
    "S3 only, whose provider retries a throttle inside (adopt.ts), plus this module's own 3 attempts",
  "src/deployment/rollback-executor/replaced-survivor.ts#readDeferralIdentity#replacedSurvivorIdentity":
    "S3 only, whose provider retries a throttle inside (adopt.ts)",
  "src/deployment/rollback-executor/replaced-survivor.ts#liveSurvivorRead#replacedSurvivorIdentity":
    "S3 only, whose provider retries a throttle inside (adopt.ts)",
  // The caller's account, needed to run the command at all.
  "src/deployment/intrinsic-resolver/account-drain.ts#resolveAccountIdentity#GetCallerIdentity":
    "the resolver's account (AWS::AccountId, ARNs); a failure is the command's own error naming STS, not a guard verdict",
  "src/deployment/noecho-mac-key.ts#ensureNoEchoMacKeyForDeploy#GetCallerIdentity":
    "the NoEcho MAC key's account; a failure makes no key, so the write-only value is re-sent (the safe direction), not a guard verdict",
  "src/cli/commands/export/phase2-assets.ts#callerAccountId#GetCallerIdentity":
    "the asset destination account for `cdkd export`'s publish; a failure refuses the export before any change, naming STS",
  "src/cli/commands/publish-assets.ts#publishAssetsCommand#GetCallerIdentity":
    "the asset destination account; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/emulator-auto-bootstrap.ts#ensureAwsEmulatorStateBucket#GetCallerIdentity":
    "the emulator's state bucket account; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/config-loader.ts#resolveStateBucketWithDefaultAndSource#GetCallerIdentity":
    "the default state bucket name; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/bootstrap-destroy.ts#bootstrapDestroyCommand#GetCallerIdentity":
    "the account whose bootstrap is torn down; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/state-migrate.ts#stateMigrateCommand#GetCallerIdentity":
    "the migration target bucket's account; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/bootstrap.ts#bootstrapCommand#GetCallerIdentity":
    "the account the bucket is named after; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/local-run-task/stack-account.ts#resolvePlaceholderAccount#GetCallerIdentity":
    "a local run's account; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/local-run-task/stack-account.ts#resolveStackAccountId#GetCallerIdentity":
    "a local run's stack account; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/local-invoke-agentcore/env.ts#resolveStackAccountId#GetCallerIdentity":
    "a local invoke's account; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/deploy/prep.ts#fetchCallerIdentity#GetCallerIdentity":
    "the deploy's account, read before anything is written; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/local-start-api/state.ts#resolvePseudoParametersForStartApi#GetCallerIdentity":
    "a local server's account; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/gc/command.ts#gcCommand#GetCallerIdentity":
    "the account of the asset storage gc sweeps; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/import/command.ts#importCommand#GetCallerIdentity":
    "the import's account; a failure is the command's own error naming STS, not a guard verdict",
  "src/cli/commands/local-invoke/template-env.ts#resolvePseudoParametersForInvoke#GetCallerIdentity":
    "a local invoke's account; a failure is the command's own error naming STS, not a guard verdict",
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

/** The nearest named function, method or variable-held function around `node`. */
function enclosingName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n !== undefined; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name !== undefined) {
      return n.name.getText();
    }
    if (
      (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
      ts.isVariableDeclaration(n.parent) &&
      ts.isIdentifier(n.parent.name)
    ) {
      return n.parent.name.text;
    }
  }
  return '<module>';
}

/** Is `node` inside the function handed to `withGuardReadRetry`? */
function guarded(node: ts.Node): boolean {
  for (let n: ts.Node | undefined = node; n !== undefined; n = n.parent) {
    if (
      (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
      ts.isCallExpression(n.parent) &&
      n.parent.arguments[0] === n &&
      ts.isIdentifier(n.parent.expression) &&
      n.parent.expression.text === 'withGuardReadRetry'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the method reference `node` is handed on as a value (an argument, a
 * property value, a variable initializer, a return, a ternary branch) rather
 * than called, `typeof`-tested or compared.
 */
function passesOn(node: ts.Node): boolean {
  const parent = node.parent;
  return (
    (ts.isCallExpression(parent) && parent.arguments.includes(node as ts.Expression)) ||
    (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
    (ts.isVariableDeclaration(parent) && parent.initializer === node) ||
    ts.isReturnStatement(parent) ||
    (ts.isConditionalExpression(parent) && parent.condition !== node)
  );
}

/** A reference that only tests the name: `typeof`, a comparison, `!x`, or a type query. */
function inspectedOnly(node: ts.Node): boolean {
  const p = node.parent;
  if (ts.isTypeOfExpression(p) || ts.isTypeQueryNode(p)) return true;
  if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return true;
  return (
    ts.isBinaryExpression(p) &&
    [
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsToken,
    ].includes(p.operatorToken.kind)
  );
}

function nearestFunction(node: ts.Node): ts.Node {
  for (let n: ts.Node | undefined = node.parent; n !== undefined; n = n.parent) {
    if (ts.isFunctionLike(n)) return n;
  }
  return node.getSourceFile();
}

interface Site {
  key: string;
  guarded: boolean;
  line: number;
}

function scan(file: string): Site[] {
  const text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const rel = relative(REPO, file);
  const sites: Site[] = [];
  const add = (node: ts.Node, read: string, isGuarded: boolean): void => {
    sites.push({
      key: `${rel}#${enclosingName(node)}#${read}`,
      guarded: isGuarded,
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
    });
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'GetCallerIdentityCommand'
    ) {
      add(node, 'GetCallerIdentity', guarded(node));
    }
    if (ts.isPropertyAccessExpression(node) && READ_METHODS.has(node.name.text)) {
      const read = node.name.text;
      let callee: ts.Node = node;
      while (ts.isNonNullExpression(callee.parent)) callee = callee.parent;
      const parent = callee.parent;
      const holder = ts.isCallExpression(parent?.parent) ? parent.parent.parent : undefined;
      const boundName =
        holder !== undefined && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)
          ? holder.name.text
          : holder !== undefined &&
              ts.isBinaryExpression(holder) &&
              holder.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isIdentifier(holder.left)
            ? holder.left.text
            : undefined;
      if (ts.isCallExpression(parent) && parent.expression === callee) {
        add(node, read, guarded(node));
      } else if (
        ts.isPropertyAccessExpression(parent) &&
        (parent.name.text === 'call' || parent.name.text === 'apply') &&
        ts.isCallExpression(parent.parent)
      ) {
        add(node, read, guarded(node));
      } else if (
        ts.isPropertyAccessExpression(parent) &&
        parent.name.text === 'bind' &&
        holder !== undefined &&
        boundName !== undefined
      ) {
        // `const read = provider.x.bind(provider)` (or `read = ...`): every
        // call of `read` in the same function must be guarded, and there
        // must be one.
        const bound = boundName;
        // A reference that is not the callee of a call (`helper(read)`,
        // `const r2 = read`) hands the method on out of sight: fail closed.
        const calls: ts.CallExpression[] = [];
        let handedOn = false;
        const find = (n: ts.Node): void => {
          // `x.read` / `{ read: ... }` spell a property, not the variable.
          const member =
            (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) ||
            ((ts.isPropertyAssignment(n.parent) || ts.isMethodDeclaration(n.parent)) &&
              n.parent.name === n);
          if (ts.isIdentifier(n) && n.text === bound && !member) {
            const p = n.parent;
            const declared =
              (ts.isVariableDeclaration(p) && p.name === n) ||
              (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken);
            if (ts.isCallExpression(p) && p.expression === n) calls.push(p);
            else if (!declared && !inspectedOnly(n)) handedOn = true;
          }
          ts.forEachChild(n, find);
        };
        find(nearestFunction(holder));
        add(node, read, !handedOn && calls.length > 0 && calls.every((c) => guarded(c)));
      } else if (
        ts.isPropertyAccessExpression(parent) &&
        parent.name.text === 'bind'
      ) {
        // Bound into anything but a named variable (a ternary, an object
        // property, a return, an argument): the scan cannot follow the
        // calls, so it FAILS CLOSED.
        add(node, read, false);
      } else if (passesOn(callee)) {
        // The unbound method handed on as a value: its calls are out of sight.
        add(node, read, false);
      }
    }
    // `provider['import'](...)` and `const { readCurrentState } = provider`:
    // shapes the property-access arm above cannot see, so they fail closed.
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      READ_METHODS.has(node.argumentExpression.text) &&
      !ts.isTypeOfExpression(node.parent)
    ) {
      add(node, node.argumentExpression.text, false);
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key) && READ_METHODS.has(key.text)) add(node, key.text, false);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

const SITES = ROOTS.flatMap((root) => sourceFiles(join(REPO, root))).flatMap(scan);

/**
 * Files under `src/provisioning/providers/**` that implement `name`: a
 * method, or a function the provider binds under it.
 */
function implementers(name: string): string[] {
  const out = new Set<string>();
  for (const file of sourceFiles(join(REPO, 'src/provisioning/providers'))) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isMethodDeclaration(node) && node.name.getText() === name) out.add(relative(REPO, file));
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...out].sort();
}

describe('every guard read goes through withGuardReadRetry (#7269)', () => {
  it('replacedSurvivorIdentity is S3 only, the premise of its NOT_A_GUARD_READ reasons', () => {
    // A second implementer would need its own throttle retry (S3's sits in
    // `s3-bucket/adopt.ts`) or the callers wrapped: revisit those entries.
    expect(implementers('replacedSurvivorIdentity')).toEqual([
      'src/provisioning/providers/s3-bucket-provider.ts',
    ]);
  });

  it('sees the guarded sites (the scan reads its input)', () => {
    // A literal floor, not derived from the scan: the wrapped sites this PR
    // lists (direct calls and bound reads alike).
    expect(SITES.filter((s) => s.guarded).length).toBeGreaterThanOrEqual(18);
    expect(SITES.some((s) => s.guarded && s.key.endsWith('#GetCallerIdentity'))).toBe(true);
    expect(SITES.some((s) => s.guarded && s.key.includes('#lookupNames'))).toBe(true);
  });

  it('every other guard-read call is a listed non-guard read', () => {
    const unlisted = SITES.filter((s) => !s.guarded && NOT_A_GUARD_READ[s.key] === undefined).map(
      (s) => `${s.key} (line ${s.line})`
    );
    expect(unlisted).toEqual([]);
  });

  it('every listed non-guard read still exists, unwrapped', () => {
    const unwrapped = new Set(SITES.filter((s) => !s.guarded).map((s) => s.key));
    expect(Object.keys(NOT_A_GUARD_READ).filter((key) => !unwrapped.has(key))).toEqual([]);
  });
});
