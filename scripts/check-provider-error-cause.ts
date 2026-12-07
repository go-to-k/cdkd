/**
 * Error-cause threading critic (issue #2040; all of `src/` since #2075).
 *
 * WHAT THIS CHECKS
 * ----------------
 * cdkd's transient-error classifiers all read the AWS error through the
 * `.cause` chain:
 *
 *   - `isTransientServerError`  (`$metadata.httpStatusCode` in 500/502/503/504)
 *   - `isThrottlingError`       (throttle error NAMES + retryable statuses)
 *   - `isMarkedNonRetryable`    (the `Symbol.for('cdkd.nonRetryable')` marker)
 *
 * Each walks `error.cause` up to a bounded depth. A `catch` site that
 * builds a `ProvisioningError` (or any other `CdkdError` subclass) WITHOUT
 * threading the caught value as `cause` makes all three INERT for that call:
 * the classifiers see a cdkd-authored wrapper with no `$metadata` and no
 * marker, so the same AWS failure is retryable in one provider and terminal in
 * another, for no reason a user could predict.
 *
 * The reference shape is `sqs-queue-policy-provider.ts`:
 *
 *   } catch (error) {
 *     const cause = error instanceof Error ? error : undefined;
 *     throw new ProvisioningError(
 *       `Failed to ...: ${error instanceof Error ? error.message : String(error)}`,
 *       resourceType,
 *       logicalId,
 *       physicalId,
 *       cause
 *     );
 *   }
 *
 * WHAT COUNTS AS A DEFECT
 * -----------------------
 * A construction is CHECKED when a caught value is in scope for it, which
 * happens two ways:
 *
 *  - LEXICALLY — it sits inside a `catch (error)` block. A bare `catch {` binds
 *    nothing, so there is no cause to thread.
 *
 *  - THROUGH A HELPER — it sits inside a function that a `catch` block hands
 *    its binding to (`throw this.wrapError(error, op, ...)`). Five such helpers
 *    exist under `providers/` and they account for 33 throw sites; every one of
 *    them builds its `ProvisioningError` OUTSIDE any lexical catch. A purely
 *    lexical rule reports all 33 as "no cause in scope" and a regression in any
 *    of them is invisible — deleting the `cause` argument from
 *    `rds-dbproxy-provider.ts`'s `wrapError` silently un-threads 7 sites at
 *    once. Call sites are resolved to a FIXPOINT, so a helper calling a helper
 *    is covered too.
 *
 * Anything outside both is a validation / precondition throw with no cause in
 * scope — bucket (c), and the largest bucket by far (543 of 996 over `src/`,
 * measured 2026-10-02).
 *
 * WHAT COUNTS AS THREADED (structural, not "mentions the binding")
 * ---------------------------------------------------------------
 * The cause argument must BE the caught value, not merely be computed from it.
 * `const cause = new Error(error.message)` mentions the binding, and is exactly
 * as inert as dropping it: the new `Error` carries no `$metadata` and no
 * marker, so every classifier still returns false. So the check is structural —
 * a bare identifier resolving to the caught binding, optionally through
 * parentheses, an `as` cast, a `!`, an `undefined`-guarded conditional, or
 * `??` / `||`, and optionally through local `const` / `let` bindings resolved
 * to the declaration NEAREST the use. A property access (`result.error`), a
 * `new`, an object literal or a string is REFUSED, and so is a call — with ONE
 * named exception, below.
 *
 * CAUSE COMPOSERS (issue #2075)
 * -----------------------------
 * Some causes are DERIVED on purpose and still classify. `redactedDockerCause`
 * builds a new `Error` because the raw `execFile` error carries the docker
 * command line (go-to-k/cdkd#2440), and copies the classification fields and
 * the non-retryable marker across. `normalizeAwsError` rewrites an SDK
 * `Unknown` message and chains the original underneath. `maskSecretsInError`
 * clones every link with all its own property descriptors. A textual rule
 * cannot tell those from the inert `new Error(err.message)`, so they are
 * REGISTERED by name in {@link CAUSE_COMPOSERS}, and a call is accepted only
 * when
 *
 *   - its callee is a bare identifier bound by a NAMED IMPORT of that name
 *     whose specifier RESOLVES to the registered module (a same-named local
 *     function, or the name imported from elsewhere, is refused), and
 *   - the argument in the registered position is itself threaded.
 *
 * THE BOUND: this checker believes the registration — it does not read the
 * composer's body. What proves each composer preserves the classifier verdict
 * is the RUNTIME twin `tests/unit/scripts/cause-composers-classify.test.ts`,
 * which walks this same map and fails on a composer it has no case for.
 *
 * EXEMPTIONS
 * ----------
 * A site that deliberately omits its cause is listed in {@link EXEMPTIONS} by
 * file, error class and enclosing function, with the EXACT number of sites it
 * covers and the reason. A count that no longer matches fails, in both
 * directions: a new dropped site in an exempted function is not absorbed, and
 * an exemption the code no longer needs is not left behind.
 *
 * THE BOUND: the key is the enclosing function, not the line, so a SWAP inside
 * one exempted function — the exempted site threaded AND a new same-class drop
 * added in the same edit — keeps the count and stays green. Lines drift with
 * every unrelated edit, which is why they are not the key; review of an edit
 * to an exempted function is what covers the swap.
 *
 * HOW THE RULE WAS CALIBRATED
 * ---------------------------
 * Against the pre-fix tree, not against the issue's prose — the issue records
 * two reviewers reaching 6-of-363 and ~325-of-719 from two different matchings,
 * which is what an uncalibrated rule produces.
 *
 * WHAT DEFENDS THIS CHECKER FROM ITSELF
 * -------------------------------------
 * Two failure modes, and they need different defenses. Stating this precisely
 * matters: an earlier revision of this comment credited the FLOORS with both,
 * and they only provide the first.
 *
 *  1. COLLAPSE TOWARD ZERO — the parse silently yields nothing (a renamed
 *     directory, a compiler-API change, a file that stops parsing). The FLOORS
 *     below catch this: minimum files (overall and under the providers
 *     subtree), constructions, catch-sited, helper-sited, already-threaded and
 *     composer-threaded counts, plus a hard failure on any file with parse
 *     diagnostics. A file that fails to parse contributes zero sites, and over
 *     `src/` the floors leave 82 files and 196 constructions of slack
 *     (measured 2026-10-02) — so the diagnostics check, not the numbers, is
 *     what actually closes it.
 *
 *  2. COLLAPSE TOWARD GREEN — the classifier itself degrades so that everything
 *     reads as threaded. No floor can see this: the counts are unchanged and
 *     the output is byte-identical. The SELF-PROBE below is what catches it —
 *     a fixed set of sources with known verdicts, including known-DROPPED ones,
 *     analyzed on every run before the real tree is touched. Making
 *     `isThreaded` return true unconditionally fails the self-probe.
 *
 * SCOPE
 * -----
 * The default root is all of `src/` (issue #2075). It started as
 * `src/provisioning/providers`, #2040's subject; widened over `src/` on
 * 2026-10-02 the run flagged 17 sites in 10 files: 10 sat behind a composer
 * the rule could not see yet, 4 were genuine drops under `src/local/`
 * (threaded since), and 3 were deliberate omissions, now among {@link EXEMPTIONS}. The providers subtree
 * keeps its own file floor so the original subject cannot drop out of a scan
 * that is otherwise large enough.
 *
 * USAGE
 *   node --experimental-strip-types scripts/check-provider-error-cause.ts
 *   node --experimental-strip-types scripts/check-provider-error-cause.ts --json
 *   node --experimental-strip-types scripts/check-provider-error-cause.ts \
 *     --root=/tmp/scratch-copy/src      (test seam; probes never touch src/)
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript-v6';
import { companionFiles } from './provider-companion-files.ts';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const DEFAULT_ROOT = join(REPO_ROOT, 'src');
/** The providers subtree, ROOT-relative: #2040's subject keeps its own floor. */
const PROVIDERS_SUBTREE = 'provisioning/providers/';
const ERROR_HANDLER_PATH = join(REPO_ROOT, 'src', 'utils', 'error-handler.ts');

/** The root of cdkd's error hierarchy; every checked class descends from it. */
const ERROR_ROOT = 'CdkdError';

// ---------------------------------------------------------------------------
// FLOORS
// ---------------------------------------------------------------------------
// Measured over `src/` on 2026-10-02: 432 files (87 under the providers
// subtree), 996 constructions, 438 catch-sited, 15 helper-sited, 450 threaded,
// 13 of them through a composer, 3 exempt. Each floor sits below its measurement with
// slack for ordinary churn, not at it.

/** Minimum files a healthy scan of `src/` sees. */
const MIN_FILES = 350;
/** Minimum files under the providers subtree, #2040's original subject. */
const MIN_PROVIDER_FILES = 60;
/** Minimum error constructions a healthy scan sees across those files. */
const MIN_ERROR_CONSTRUCTIONS = 800;
/** Minimum catch-sited constructions a healthy scan sees. */
const MIN_CATCH_SITED_CONSTRUCTIONS = 350;
/**
 * Minimum HELPER-sited constructions a healthy scan sees.
 *
 * Measured at 15 over `src/` (5 under the providers subtree — the
 * `wrapError` / `wrapUpdateError` helpers, each ONE construction serving MANY
 * throw sites). The floor counts constructions because that is what this
 * critic classifies, but the blast radius of one regression here is the
 * throw-site count, not 1.
 *
 * The floor is what stops the helper analysis from silently regressing back to
 * the purely-lexical rule: that regression moves every helper site into
 * `no-cause-in-scope` and leaves every other count identical, so nothing else
 * would notice.
 */
const MIN_HELPER_SITED_CONSTRUCTIONS = 12;
/** Minimum ALREADY-THREADED constructions a healthy scan sees. */
const MIN_THREADED_CONSTRUCTIONS = 350;
/**
 * Minimum constructions threaded THROUGH a registered composer — a floor per
 * input SHAPE the critic claims to handle. The arm failing to resolve is
 * already loud (its sites turn `dropped`); this guards the quiet direction,
 * the population drifting off composers until only the self-probe exercises
 * the arm.
 */
const MIN_COMPOSER_THREADED_CONSTRUCTIONS = 18;
/** Minimum size of the DERIVED error-class table. */
const MIN_ERROR_CLASSES = 20;

export type SiteContext = 'catch' | 'catch-no-binding' | 'helper' | 'no-catch';
export type SiteVerdict = 'threaded' | 'dropped' | 'exempt' | 'no-cause-in-scope';

export interface CauseSite {
  readonly file: string;
  readonly line: number;
  readonly errorClass: string;
  readonly context: SiteContext;
  /** Name(s) of the caught value in scope, when there is one. */
  readonly caughtBinding?: string;
  /** The nearest NAMED enclosing function, which an exemption is keyed on. */
  readonly within?: string;
  /** Threaded only by way of a registered {@link CAUSE_COMPOSERS} entry. */
  readonly viaComposer?: boolean;
  readonly verdict: SiteVerdict;
}

export interface CauseReport {
  readonly filesScanned: number;
  readonly constructions: number;
  readonly catchSited: number;
  readonly helperSited: number;
  readonly threaded: number;
  readonly composerThreaded: number;
  readonly dropped: number;
  readonly exempt: number;
  readonly validation: number;
  readonly providerFiles: number;
  readonly errorClasses: number;
  readonly sites: readonly CauseSite[];
}

/** Error class name -> zero-based index of its `cause` constructor parameter. */
export type ErrorClassTable = ReadonlyMap<string, number>;

// ---------------------------------------------------------------------------
// Cause composers + exemptions — both REGISTERED, both reviewed in this file
// ---------------------------------------------------------------------------

export interface CauseComposer {
  /** ROOT-relative module the name must be imported from. */
  readonly module: string;
  /** Zero-based position of the argument that must be the caught value. */
  readonly argument: number;
}

/**
 * Functions that DERIVE a cause while keeping what the classifiers read. A
 * new entry needs a case in `tests/unit/scripts/cause-composers-classify.test.ts`,
 * which fails on any composer here it has no case for.
 */
export const CAUSE_COMPOSERS: ReadonlyMap<string, CauseComposer> = new Map([
  // Redacts the docker argv out of the message (go-to-k/cdkd#2440); copies the
  // classification fields and the non-retryable marker across.
  ['redactedDockerCause', { module: 'utils/docker-cmd.ts', argument: 0 }],
  // Rewrites an SDK `Unknown` message; chains the original as its `cause`.
  ['normalizeAwsError', { module: 'utils/error-handler.ts', argument: 0 }],
  // Clones every link of the chain with all own property descriptors.
  ['maskSecretsInError', { module: 'deployment/secret-redaction.ts', argument: 0 }],
  // Replaces the message with the `cdkd local` AWS-failure rendering
  // (go-to-k/cdkd#4857); carries the fields through `redactedCause`.
  ['redactedAwsCause', { module: 'utils/local-aws-failure.ts', argument: 0 }],
]);

export interface CauseExemption {
  /** ROOT-relative file. */
  readonly file: string;
  readonly errorClass: string;
  /** Nearest NAMED enclosing function of the construction. */
  readonly within: string;
  /** EXACTLY how many dropped sites this covers; any other count fails. */
  readonly count: number;
  readonly reason: string;
}

export const EXEMPTIONS: readonly CauseExemption[] = [
  {
    file: 'synthesis/assembly-reader.ts',
    errorClass: 'SynthesisError',
    within: 'extractStackInfo',
    count: 1,
    reason:
      'a local template-file read failure, not an AWS error: no classifier reads it, and a ' +
      '`Caused by:` line would print the path echo `describeFileReadFailure` removed (go-to-k/cdkd#3617)',
  },
  {
    file: 'synthesis/stack-messages.ts',
    errorClass: 'SynthesisError',
    within: 'readMergedStackMetadata',
    count: 1,
    reason:
      'a local metadata-file read failure, not an AWS error: same path-echo reason as ' +
      'assembly-reader.ts (go-to-k/cdkd#3617)',
  },
  {
    file: 'state/s3-state-backend/legacy.ts',
    errorClass: 'StateError',
    within: 'parseStateBody',
    count: 1,
    reason:
      "a `JSON.parse` failure of the state body, not an AWS error: no classifier reads it, and V8's " +
      '`SyntaxError` quotes a window of that body, which a `Caused by:` line would print (go-to-k/cdkd#5247)',
  },
  {
    file: 'state/lock-manager/read.ts',
    errorClass: 'LockError',
    within: 'getLockRecord',
    count: 1,
    reason:
      "a `JSON.parse` failure of `lock.json`, not an AWS error: no classifier reads it, and V8's " +
      '`SyntaxError` quotes a window of that body, which a `Caused by:` line would print (go-to-k/cdkd#5254)',
  },
  {
    file: 'synthesis/assembly-reader.ts',
    errorClass: 'SynthesisError',
    within: 'readManifest',
    count: 1,
    reason:
      "a `JSON.parse` failure of `manifest.json`, not an AWS error: its cause is a snippet-free " +
      "`SyntaxError` stand-in, because V8's own quotes a window of the file (go-to-k/cdkd#5254)",
  },
  {
    file: 'synthesis/macro-expander.ts',
    errorClass: 'MacroExpansionError',
    within: 'parseTemplateBody',
    count: 1,
    reason:
      "a `JSON.parse` failure of the Processed-stage template, not an AWS error: no classifier reads " +
      "it, and V8's `SyntaxError` quotes a window of the template (go-to-k/cdkd#5254)",
  },
  {
    file: 'local/docker-image-builder.ts',
    errorClass: 'LocalInvokeBuildError',
    within: 'buildContainerImage',
    count: 1,
    reason:
      "re-brands cdk-local's own build error into cdkd's class with the SAME message; it is " +
      'not an AWS error, and a cause would print that message twice',
  },
  {
    file: 'deployment/intrinsic-resolver/getatt-heal.ts',
    errorClass: 'IntrinsicResolutionRefusalError',
    within: 'constructGuardedAttribute',
    count: 1,
    reason:
      "wraps cdkd's own AccountIdUnavailableError, whose whole message it embeds; that error " +
      'carries no AWS error or classifier field, and a cause would print the message twice ' +
      '(go-to-k/cdkd#1730)',
  },
];

// ---------------------------------------------------------------------------
// Error-class table — DERIVED, never hardcoded
// ---------------------------------------------------------------------------

interface ClassDeclarationInfo {
  readonly name: string;
  readonly base: string;
  readonly causeIndex?: number;
}

/**
 * One file's class declarations, memoised per parsed `SourceFile` (which is
 * itself shared by text, see {@link parseSource}): every member of a split
 * provider's family re-reads the others, so the walk is otherwise k² per family.
 */
const classDeclarationsMemo = new WeakMap<ts.SourceFile, readonly ClassDeclarationInfo[]>();

function classDeclarationsOf(source: ts.SourceFile): readonly ClassDeclarationInfo[] {
  const memo = classDeclarationsMemo.get(source);
  if (memo) return memo;
  const declarations: ClassDeclarationInfo[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name) {
      const base = node.heritageClauses
        ?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
        ?.types[0]?.expression;
      if (base && ts.isIdentifier(base)) {
        const constructor = node.members.find(ts.isConstructorDeclaration);
        const index = constructor?.parameters.findIndex(
          (parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === 'cause'
        );
        declarations.push({
          name: node.name.text,
          base: base.text,
          ...(index !== undefined && index >= 0 ? { causeIndex: index } : {}),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  classDeclarationsMemo.set(source, declarations);
  return declarations;
}

/**
 * An allowlist of error classes is the one thing in a checker like this that
 * fails SILENTLY: a class missing from it is not reported as unknown, it is
 * simply never analyzed. That is not hypothetical — `HostedZoneNameNotFoundError`
 * (declared inside `route53/shared.ts`, extending `ProvisioningError` with the
 * same cause index) was invisible to the hardcoded table, and a catch-sited
 * construction of it that dropped its cause passed with counts unchanged.
 *
 * So the table is derived from the source of truth: every class that
 * transitively extends {@link ERROR_ROOT}, with its `cause` parameter position
 * read off its own constructor (or inherited from its base when it declares
 * none). Provider-LOCAL classes are added per-file by {@link analyzeFile}, which
 * is what covers the route53 case; for a split provider, per FAMILY, since the
 * class may be declared in one file of it and constructed in another.
 *
 * Note the positional index itself does not need fencing: adding a parameter
 * before `cause` makes every site of that class read `dropped`, which is loud.
 * It is the class SET that fails quietly, and that is what this derives.
 */
function collectErrorClasses(
  sources: readonly ts.SourceFile[],
  known: Map<string, number>
): Map<string, number> {
  const declarations = sources.flatMap(classDeclarationsOf);

  // Resolve to a fixpoint: a subclass may be declared before its base, or in
  // another file of the family.
  const table = new Map(known);
  const rooted = new Set<string>([ERROR_ROOT, ...known.keys()]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of declarations) {
      if (rooted.has(declaration.name)) continue;
      if (!rooted.has(declaration.base)) continue;
      rooted.add(declaration.name);
      const inherited = table.get(declaration.base);
      const index = declaration.causeIndex ?? inherited;
      if (index !== undefined) table.set(declaration.name, index);
      changed = true;
    }
  }
  return table;
}

/**
 * The base table, derived from `src/utils/error-handler.ts` AND every `.ts`
 * file under its sibling `error-handler/` directory, recursively. The entry
 * module only re-exports since go-to-k/cdkd#5835 split it; the classes live in
 * the directory, so reading the entry alone derives an empty table. Each class
 * file there contributes at least four classes, so dropping any one of them out
 * of view falls below {@link MIN_ERROR_CLASSES}.
 */
export function buildErrorClassTable(errorHandlerPath = ERROR_HANDLER_PATH): ErrorClassTable {
  const paths = [errorHandlerPath];
  const companionDir = errorHandlerPath.replace(/\.ts$/, '');
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        paths.push(path);
      }
    }
  };
  if (existsSync(companionDir) && statSync(companionDir).isDirectory()) walk(companionDir);
  const sources = paths.map((path) => parseSource(path, readFileSync(path, 'utf8')));
  return collectErrorClasses(sources, new Map());
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

class ParseFailure extends Error {}

/**
 * Parsed sources, keyed by their TEXT. A split provider's family is analysed
 * once per member, and each analysis re-reads every other member, so without
 * this a family of k files is parsed k² times (measured: ~9,900 parses for
 * ~2,000 files, half the critic's wall time). An AST is a pure function of its
 * text here: every file is parsed as TypeScript (`ScriptKind.TS`, which is
 * what a `.ts` name and the `#familyN` names both resolved to anyway), and the
 * analysis reads nothing else off the `SourceFile` — the reported file name is
 * the caller's `fileName`, never `source.fileName`. Only successful parses are
 * cached, so a file that fails to parse fails, under its own name, every time.
 * Two family members with byte-identical text now share ONE AST, so the
 * node-keyed maps below see one copy of them; identical bodies judge
 * identically, so no verdict depends on there being two.
 */
const parsedByText = new Map<string, ts.SourceFile>();

function parseSource(fileName: string, text: string): ts.SourceFile {
  const cached = parsedByText.get(text);
  if (cached) return cached;
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  // A file that does not parse contributes ZERO sites, which reads exactly like
  // a clean file. The floors have enough slack to hide several such files, so
  // the diagnostics are checked rather than the counts.
  const diagnostics =
    (source as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    const detail = first ? ts.flattenDiagnosticMessageText(first.messageText, ' ') : 'unknown';
    throw new ParseFailure(`${fileName} failed to parse (${diagnostics.length} errors): ${detail}`);
  }
  parsedByText.set(text, source);
  return source;
}

// ---------------------------------------------------------------------------
// Scope + threading analysis
// ---------------------------------------------------------------------------

function unwrap(node: ts.Node): ts.Node {
  let current = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else if (ts.isNonNullExpression(current)) current = current.expression;
    else if (ts.isTypeAssertionExpression(current)) current = current.expression;
    else if (ts.isSatisfiesExpression(current)) current = current.expression;
    else return current;
  }
}

function isUndefinedLiteral(node: ts.Node): boolean {
  const inner = unwrap(node);
  return (
    (ts.isIdentifier(inner) && inner.text === 'undefined') ||
    inner.kind === ts.SyntaxKind.NullKeyword
  );
}

/**
 * The declaration of `name` NEAREST the use, walking outward through enclosing
 * scopes only. A scope-blind search would credit a `const cause = error` in a
 * SIBLING block or a nested arrow to an unrelated site.
 */
function nearestDeclaration(use: ts.Node, name: string): ts.Node | undefined {
  let current: ts.Node | undefined = use;
  while (current) {
    const statements = (current as unknown as { statements?: ts.NodeArray<ts.Statement> })
      .statements;
    if (statements) {
      for (const statement of statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.name.text === name &&
            declaration.initializer
          ) {
            return declaration.initializer;
          }
        }
      }
    }
    current = current.parent;
  }
  return undefined;
}

/**
 * Is `expression` THE caught value bound to one of `targets`?
 *
 * Structural on purpose. "Does this expression mention the binding?" answers
 * yes for `new Error(error.message)` and for `result.error`, and the first of
 * those is the realistic regression: it looks like threading, reads like
 * threading, and is exactly as inert as passing nothing.
 */
interface ThreadingContext {
  /** Local identifier -> the registered composer it is an import of. */
  readonly composers: ReadonlyMap<string, CauseComposer>;
}

const NO_COMPOSERS: ThreadingContext = { composers: new Map() };

function isThreaded(
  expression: ts.Node,
  targets: ReadonlySet<string>,
  context: ThreadingContext,
  depth = 0
): boolean {
  if (depth > 8) return false;
  const node = unwrap(expression);

  if (ts.isIdentifier(node)) {
    if (targets.has(node.text)) return true;
    const declaration = nearestDeclaration(node, node.text);
    // A local alias (`const cause = error instanceof Error ? error : undefined`)
    // is the reference shape, so it must resolve — but only through its OWN
    // nearest declaration, and only to something itself accepted.
    return declaration ? isThreaded(declaration, targets, context, depth + 1) : false;
  }

  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const composer = context.composers.get(node.expression.text);
    // ANY enclosing declaration of the same name shadows the import.
    if (!composer || isShadowed(node, node.expression.text)) return false;
    const argument = node.arguments[composer.argument];
    return argument !== undefined && isThreaded(argument, targets, context, depth + 1);
  }

  if (ts.isConditionalExpression(node)) {
    const branches = [node.whenTrue, node.whenFalse];
    const accepted = branches.filter((branch) => isThreaded(branch, targets, context, depth + 1));
    const inert = branches.filter((branch) => isUndefinedLiteral(branch));
    return accepted.length > 0 && accepted.length + inert.length === branches.length;
  }

  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (
      operator === ts.SyntaxKind.QuestionQuestionToken ||
      operator === ts.SyntaxKind.BarBarToken ||
      operator === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return (
        isThreaded(node.left, targets, context, depth + 1) ||
        isThreaded(node.right, targets, context, depth + 1)
      );
    }
    return false;
  }

  // Everything else — a property access, an unregistered call, a `new`, a
  // literal, an object or template expression — is a DERIVED value, not the
  // caught one.
  return false;
}

/** Every identifier a binding name (a plain name or a destructuring pattern) binds. */
function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const out: string[] = [];
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) out.push(...bindingNames(element.name));
  }
  return out;
}

/** Does a `var` anywhere in this function's body (not a nested function's) bind `name`? */
function declaresHoistedVar(fn: ts.SignatureDeclaration, name: string): boolean {
  const body = (fn as { body?: ts.Node }).body;
  if (!body) return false;
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found || (node !== body && ts.isFunctionLike(node))) return;
    if (
      ts.isVariableDeclarationList(node) &&
      (node.flags & ts.NodeFlags.BlockScoped) === 0 &&
      node.declarations.some((d) => bindingNames(d.name).includes(name))
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}

/**
 * Is `name` declared in a scope enclosing `use` by anything OTHER than an
 * import — a `const` / `let` / `var` (destructured included), a function or
 * class declaration, a parameter, or a `catch` binding? Any of them shadows
 * the registered import, so the call is not the composer.
 */
function isShadowed(use: ts.Node, name: string): boolean {
  let current: ts.Node | undefined = use.parent;
  while (current) {
    if (ts.isCatchClause(current) && current.variableDeclaration) {
      if (bindingNames(current.variableDeclaration.name).includes(name)) return true;
    }
    // A `for` / `for-of` / `for-in` initializer binds in the loop's own scope,
    // which holds no `.statements` for the walk below to read.
    if (
      (ts.isForStatement(current) || ts.isForOfStatement(current) || ts.isForInStatement(current)) &&
      current.initializer &&
      ts.isVariableDeclarationList(current.initializer) &&
      current.initializer.declarations.some((d) => bindingNames(d.name).includes(name))
    ) {
      return true;
    }
    if (ts.isFunctionLike(current)) {
      for (const parameter of current.parameters) {
        if (bindingNames(parameter.name).includes(name)) return true;
      }
      // A `var` HOISTS to the function scope from any nested block, so it
      // shadows even when the block holding it does not enclose the use.
      if (declaresHoistedVar(current, name)) return true;
    }
    const statements = (current as unknown as { statements?: ts.NodeArray<ts.Statement> })
      .statements;
    if (statements) {
      for (const statement of statements) {
        if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            if (bindingNames(declaration.name).includes(name)) return true;
          }
        } else if (
          (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
          statement.name?.text === name
        ) {
          return true;
        }
      }
    }
    current = current.parent;
  }
  return false;
}

/**
 * The registered composers this file IMPORTS, keyed by their LOCAL name, and
 * only when the import specifier resolves to the registered module. Resolution
 * is ROOT-relative (`moduleId` is the file's path under the scanned root), so a
 * scratch copy of `src/` resolves exactly as the real tree does.
 */
function importedComposers(source: ts.SourceFile, moduleId: string): Map<string, CauseComposer> {
  const found = new Map<string, CauseComposer>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith('.')) continue;
    const resolved = posix
      .normalize(posix.join(posix.dirname(moduleId), specifier))
      .replace(/\.js$/, '.ts');
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || statement.importClause?.isTypeOnly) continue;
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const imported = (element.propertyName ?? element.name).text;
      const composer = CAUSE_COMPOSERS.get(imported);
      if (composer && composer.module === resolved) found.set(element.name.text, composer);
    }
  }
  return found;
}

/** The nearest NAMED enclosing function-like, for exemption keys. */
function enclosingName(node: ts.Node): string | undefined {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (
      (ts.isMethodDeclaration(current) ||
        ts.isFunctionDeclaration(current) ||
        ts.isGetAccessorDeclaration(current) ||
        ts.isSetAccessorDeclaration(current)) &&
      current.name &&
      ts.isIdentifier(current.name)
    ) {
      return current.name.text;
    }
    if (ts.isConstructorDeclaration(current)) return 'constructor';
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
      ts.isVariableDeclaration(current.parent) &&
      ts.isIdentifier(current.parent.name)
    ) {
      return current.parent.name.text;
    }
    current = current.parent;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Helper (non-lexical) caught-value propagation
// ---------------------------------------------------------------------------

interface FunctionLike {
  readonly node: ts.Node;
  readonly parameters: readonly string[];
}

/**
 * Every named function-like in the files, keyed by the name a caller would use.
 * Merged from per-file tables in `sources` order, so each name's list is in the
 * same order a single walk over `sources` would build.
 */
function collectFunctions(sources: readonly ts.SourceFile[]): Map<string, FunctionLike[]> {
  const functions = new Map<string, FunctionLike[]>();
  for (const source of sources) {
    for (const [name, found] of functionsOf(source)) {
      functions.set(name, [...(functions.get(name) ?? []), ...found]);
    }
  }
  return functions;
}

/** One file's function table, memoised per parsed `SourceFile` (see {@link classDeclarationsOf}). */
const functionsMemo = new WeakMap<ts.SourceFile, ReadonlyMap<string, readonly FunctionLike[]>>();

function functionsOf(source: ts.SourceFile): ReadonlyMap<string, readonly FunctionLike[]> {
  const memo = functionsMemo.get(source);
  if (memo) return memo;
  const functions = new Map<string, FunctionLike[]>();

  const record = (name: string, node: ts.Node, parameters: ts.NodeArray<ts.ParameterDeclaration>) => {
    const names = parameters.map((parameter) =>
      ts.isIdentifier(parameter.name) ? parameter.name.text : ''
    );
    // A leading `this:` parameter takes no argument (a split provider's method
    // body; `provider-companion-files.ts`), so argument N is parameter N + 1.
    if (names[0] === 'this') names.shift();
    const existing = functions.get(name) ?? [];
    existing.push({ node, parameters: names });
    functions.set(name, existing);
  };

  const visit = (node: ts.Node): void => {
    if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name) {
      if (ts.isIdentifier(node.name)) record(node.name.text, node, node.parameters);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const initializer = unwrap(node.initializer);
      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
        record(node.name.text, initializer, initializer.parameters);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  functionsMemo.set(source, functions);
  return functions;
}

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = unwrap(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  // `this.wrapError(...)` / `self.wrapError(...)`
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) return callee.name.text;
  return undefined;
}

/**
 * The function a call reaches and the arguments its parameters receive. A
 * `fn.call(thisArg, a, b)` / `fn.apply(thisArg, [a, b])` reaches `fn` with
 * `[a, b]`: a split provider's delegator (`provider-companion-files.ts`) hands
 * its arguments on that way, often to a function of ANOTHER name
 * (`delete` -> `deleteImpl`), which a bare callee name would read as `call`.
 */
function resolvedCall(
  call: ts.CallExpression
): { readonly name: string | undefined; readonly args: readonly ts.Expression[] } {
  const callee = unwrap(call.expression);
  if (
    ts.isPropertyAccessExpression(callee) &&
    (callee.name.text === 'call' || callee.name.text === 'apply')
  ) {
    const target = unwrap(callee.expression);
    const name = ts.isIdentifier(target)
      ? target.text
      : ts.isPropertyAccessExpression(target)
        ? target.name.text
        : undefined;
    if (name !== undefined) {
      if (callee.name.text === 'call') return { name, args: call.arguments.slice(1) };
      const list = call.arguments[1];
      return { name, args: list && ts.isArrayLiteralExpression(list) ? list.elements : [] };
    }
  }
  return { name: calleeName(call), args: call.arguments };
}

/**
 * Which parameters of which functions receive a caught value, to a FIXPOINT.
 *
 * Seeded from every call inside a lexical `catch` that passes the binding, then
 * grown: a helper that forwards its caught-value parameter to another helper
 * makes that one a caught-value parameter too.
 */
function resolveHelperBindings(
  sources: readonly ts.SourceFile[],
  functions: ReadonlyMap<string, FunctionLike[]>,
  context: ThreadingContext
): Map<ts.Node, Set<string>> {
  const helperTargets = new Map<ts.Node, Set<string>>();

  const targetsAt = (node: ts.Node): Set<string> => {
    const targets = new Set<string>();
    let current: ts.Node | undefined = node;
    while (current) {
      if (ts.isCatchClause(current)) {
        const declaration = current.variableDeclaration;
        if (declaration && ts.isIdentifier(declaration.name)) targets.add(declaration.name.text);
      }
      const inherited = helperTargets.get(current);
      if (inherited) for (const name of inherited) targets.add(name);
      current = current.parent;
    }
    return targets;
  };

  let changed = true;
  let rounds = 0;
  while (changed && rounds < 10) {
    changed = false;
    rounds += 1;

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const targets = targetsAt(node);
        if (targets.size > 0) {
          const { name, args } = resolvedCall(node);
          const candidates = name ? (functions.get(name) ?? []) : [];
          for (const candidate of candidates) {
            args.forEach((argument, index) => {
              if (!isThreaded(argument, targets, context)) return;
              const parameter = candidate.parameters[index];
              if (!parameter) return;
              const existing = helperTargets.get(candidate.node) ?? new Set<string>();
              if (existing.has(parameter)) return;
              existing.add(parameter);
              helperTargets.set(candidate.node, existing);
              changed = true;
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    for (const source of sources) visit(source);
  }
  return helperTargets;
}

// ---------------------------------------------------------------------------
// Per-file analysis
// ---------------------------------------------------------------------------

let baseTableCache: ErrorClassTable | undefined;
function baseTable(): ErrorClassTable {
  baseTableCache ??= buildErrorClassTable();
  return baseTableCache;
}

const textHash = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * A file's sites are a pure function of its text, its ROOT-relative
 * `moduleId`, its family's texts and the error-class table; `fileName` only
 * labels them (`CauseSite.file`, and a parse failure's message, which is never
 * cached). So a re-scan of a tree in which only a few files changed — the unit
 * suite's mutation probes, each over a fresh copy of `src/` — re-analyses only
 * the files whose key moved: a mutated file, and every member of a family one
 * of whose texts was mutated. The table is part of the key by CONTENT, so a
 * synthetic table never shares an entry with the derived one, while each run's
 * freshly derived (identical) table does.
 */
const analysisMemo = new Map<string, readonly CauseSite[]>();
const tableKeys = new WeakMap<ErrorClassTable, string>();

function tableKey(table: ErrorClassTable): string {
  let key = tableKeys.get(table);
  if (key === undefined) {
    key = textHash(JSON.stringify([...table]));
    tableKeys.set(table, key);
  }
  return key;
}

/**
 * `moduleId` is the file's path under the scanned ROOT, which is what a
 * composer's import is resolved against; it defaults to `fileName` for a
 * synthetic source.
 */
export function analyzeFile(
  fileName: string,
  sourceText: string,
  table: ErrorClassTable = baseTable(),
  moduleId: string = fileName,
  familyTexts: readonly string[] = []
): CauseSite[] {
  const key = JSON.stringify([
    tableKey(table),
    moduleId,
    textHash(sourceText),
    familyTexts.map(textHash),
  ]);
  let sites = analysisMemo.get(key);
  if (!sites) {
    sites = analyzeFileUncached(fileName, sourceText, table, moduleId, familyTexts);
    analysisMemo.set(key, sites);
  }
  return sites.map((site) => ({ ...site, file: fileName }));
}

function analyzeFileUncached(
  fileName: string,
  sourceText: string,
  table: ErrorClassTable,
  moduleId: string,
  familyTexts: readonly string[]
): CauseSite[] {
  const source = parseSource(fileName, sourceText);
  // A split provider's files (`provider-companion-files.ts`) are ONE family: a
  // catch in one file can hand its caught value to a helper in another.
  const family = [
    source,
    ...familyTexts.map((text, index) => parseSource(`${fileName}#family${index}`, text)),
  ];
  // Provider-LOCAL error classes (route53's HostedZoneNameNotFoundError) are
  // declared in the same file they are constructed in, or, in a split provider,
  // in another file of its family (`CloudControlOperationFailedError`, declared
  // in `cloud-control/shared.ts` and constructed in `cloud-control/wait.ts`).
  const classes = collectErrorClasses(family, new Map(table));
  const functions = collectFunctions(family);
  const context: ThreadingContext = { composers: importedComposers(source, moduleId) };
  const helperTargets = resolveHelperBindings(family, functions, context);
  const sites: CauseSite[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      const errorClass = node.expression.text;
      const causeIndex = classes.get(errorClass);
      if (causeIndex !== undefined) {
        sites.push(
          classify(node, errorClass, causeIndex, fileName, source, helperTargets, context)
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return sites;
}

function classify(
  node: ts.NewExpression,
  errorClass: string,
  causeIndex: number,
  fileName: string,
  source: ts.SourceFile,
  helperTargets: ReadonlyMap<ts.Node, ReadonlySet<string>>,
  threading: ThreadingContext
): CauseSite {
  const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const within = enclosingName(node);
  const base = { file: fileName, line, errorClass, ...(within ? { within } : {}) } as const;

  const targets = new Set<string>();
  let context: SiteContext = 'no-catch';
  let sawBindinglessCatch = false;

  let current: ts.Node | undefined = node;
  while (current) {
    if (ts.isCatchClause(current)) {
      const declaration = current.variableDeclaration;
      if (declaration && ts.isIdentifier(declaration.name)) {
        targets.add(declaration.name.text);
        context = 'catch';
      } else {
        sawBindinglessCatch = true;
      }
    }
    const helper = helperTargets.get(current);
    if (helper) {
      for (const name of helper) targets.add(name);
      if (context !== 'catch') context = 'helper';
    }
    current = current.parent;
  }

  if (targets.size === 0) {
    return {
      ...base,
      context: sawBindinglessCatch ? 'catch-no-binding' : 'no-catch',
      verdict: 'no-cause-in-scope',
    };
  }

  const argument = (node.arguments ?? [])[causeIndex];
  const threaded = argument !== undefined && isThreaded(argument, targets, threading);
  const viaComposer = threaded && !isThreaded(argument, targets, NO_COMPOSERS);

  return {
    ...base,
    context,
    caughtBinding: [...targets].join('/'),
    ...(viaComposer ? { viaComposer } : {}),
    verdict: threaded ? 'threaded' : 'dropped',
  };
}

// ---------------------------------------------------------------------------
// Self-probe — the defense against COLLAPSE TOWARD GREEN
// ---------------------------------------------------------------------------

interface SelfProbe {
  readonly name: string;
  readonly source: string;
  readonly expected: readonly SiteVerdict[];
}

/**
 * Floors cannot see a classifier that degrades to "everything is threaded":
 * the counts are unchanged and the printed line is byte-identical. These fixed
 * sources have known verdicts INCLUDING dropped ones, and are analyzed on every
 * run before the real tree is read, so such a degradation fails loudly.
 */
const SELF_PROBES: readonly SelfProbe[] = [
  {
    name: 'reference shape (const alias) threads',
    source: `try { go(); } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw new ProvisioningError('m', 't', 'l', 'p', cause);
    }`,
    expected: ['threaded'],
  },
  {
    name: 'omitted cause argument is dropped',
    source: `try { go(); } catch (error) {
      throw new ProvisioningError(String(error), 't', 'l', 'p');
    }`,
    expected: ['dropped'],
  },
  {
    name: 'explicit undefined in the cause position is dropped',
    source: `try { go(); } catch (error) {
      throw new ProvisioningError(String(error), 't', 'l', 'p', undefined);
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a cause DERIVED from the binding is dropped',
    source: `try { go(); } catch (error) {
      const cause = new Error(error instanceof Error ? error.message : String(error));
      throw new ProvisioningError('m', 't', 'l', 'p', cause);
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a property access that merely mentions the binding is dropped',
    source: `try { go(); } catch (error) {
      throw new ProvisioningError('m', 't', 'l', 'p', error.message);
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a helper handed the caught value is checked, and can be dropped',
    source: `class P {
      run() { try { go(); } catch (error) { throw this.wrapError(error, 'op'); } }
      wrapError(err: unknown, op: string): ProvisioningError {
        return new ProvisioningError(op, 't', 'l', 'p');
      }
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a helper that threads the caught value passes',
    source: `class P {
      run() { try { go(); } catch (error) { throw this.wrapError(error, 'op'); } }
      wrapError(err: unknown, op: string): ProvisioningError {
        const cause = err instanceof Error ? err : undefined;
        return new ProvisioningError(op, 't', 'l', 'p', cause);
      }
    }`,
    expected: ['threaded'],
  },
  {
    name: 'a validation throw outside any catch is not checked',
    source: `if (!x) { throw new ProvisioningError('required', 't', 'l'); }`,
    expected: ['no-cause-in-scope'],
  },
  {
    name: 'a bare `catch {` binds nothing, so there is no cause to thread',
    source: `try { go(); } catch {
      throw new ProvisioningError('gone', 't', 'l');
    }`,
    expected: ['no-cause-in-scope'],
  },
  {
    name: 'a sibling block’s `const cause = error` does not credit an unrelated site',
    source: `function f() {
      { const cause = new Error('x'); use(cause); }
      try { go(); } catch (error) {
        throw new ProvisioningError('m', 't', 'l', 'p', cause);
      }
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a locally-declared subclass of ProvisioningError is checked',
    source: `class LocalNotFoundError extends ProvisioningError {
      constructor(message: string, resourceType: string, logicalId: string, physicalId?: string, cause?: Error) {
        super(message, resourceType, logicalId, physicalId, cause);
      }
    }
    function f() { try { go(); } catch (error) { throw new LocalNotFoundError('m', 't', 'l', 'p'); } }`,
    expected: ['dropped'],
  },
  {
    name: 'a registered composer IMPORTED from its module, handed the caught value, threads',
    source: `import { redactedDockerCause } from '../utils/docker-cmd.js';
    try { go(); } catch (err) {
      throw new AssetError('m', redactedDockerCause(err, ['tag']));
    }`,
    expected: ['threaded'],
  },
  {
    name: 'a same-named composer imported from ANOTHER module is dropped',
    source: `import { redactedDockerCause } from '../utils/elsewhere.js';
    try { go(); } catch (err) {
      throw new AssetError('m', redactedDockerCause(err, ['tag']));
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a same-named LOCAL function is not the composer and is dropped',
    source: `function redactedDockerCause(e: unknown, a: string[]) { return new Error(String(e)); }
    try { go(); } catch (err) {
      throw new AssetError('m', redactedDockerCause(err, ['tag']));
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a same-named function SHADOWING the composer import is dropped',
    source: `import { redactedDockerCause } from '../utils/docker-cmd.js';
    function f() {
      function redactedDockerCause(e: unknown, a: string[]) { return new Error(String(e)); }
      try { go(); } catch (err) {
        throw new AssetError('m', redactedDockerCause(err, ['tag']));
      }
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a for-of loop variable SHADOWING the composer import is dropped',
    source: `import { redactedDockerCause } from '../utils/docker-cmd.js';
    function f(fns: any[]) {
      for (const redactedDockerCause of fns) {
        try { go(); } catch (err) { throw new AssetError('m', redactedDockerCause(err, ['t'])); }
      }
    }`,
    expected: ['dropped'],
  },
  {
    name: 'a registered composer handed something OTHER than the caught value is dropped',
    source: `import { redactedDockerCause } from '../utils/docker-cmd.js';
    try { go(); } catch (err) {
      throw new AssetError('m', redactedDockerCause(new Error('x'), ['tag']));
    }`,
    expected: ['dropped'],
  },
  {
    name: 'ResourceUpdateNotSupportedError uses its own cause position',
    source: `try { go(); } catch (error) {
      throw new ResourceUpdateNotSupportedError('t', 'l', String(error));
    }`,
    expected: ['dropped'],
  },
];

export function runSelfProbes(table: ErrorClassTable = baseTable()): string[] {
  const failures: string[] = [];
  for (const probe of SELF_PROBES) {
    let actual: SiteVerdict[];
    try {
      actual = analyzeFile(
        `self-probe/${probe.name}.ts`,
        probe.source,
        table,
        'self-probe/probe.ts'
      ).map((s) => s.verdict);
    } catch (error) {
      failures.push(
        `self-probe "${probe.name}" threw: ${error instanceof Error ? error.message : String(error)}`
      );
      continue;
    }
    if (actual.length !== probe.expected.length || actual.some((v, i) => v !== probe.expected[i])) {
      failures.push(
        `self-probe "${probe.name}": expected [${probe.expected.join(', ')}], got [${actual.join(', ')}]`
      );
    }
  }
  return failures;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function listProviderFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current).sort();
    } catch (error) {
      throw new ParseFailure(
        `cannot read directory ${current}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    for (const entry of entries) {
      const full = join(current, entry);
      let isDirectory: boolean;
      try {
        isDirectory = statSync(full).isDirectory();
      } catch (error) {
        // A dangling symlink is a broken tree, not something to skip quietly.
        throw new ParseFailure(
          `cannot stat ${full}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (isDirectory) walk(full);
      else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** A ROOT-relative path, with `/` separators on every platform. */
function rootRelative(root: string, file: string): string {
  return relative(root, file).split(sep).join('/');
}

export interface ExemptionMismatch {
  readonly exemption: CauseExemption;
  readonly matched: number;
}

export function buildReport(
  root: string,
  table: ErrorClassTable = baseTable(),
  exemptions: readonly CauseExemption[] = EXEMPTIONS
): CauseReport & { readonly exemptionMismatches: readonly ExemptionMismatch[] } {
  const files = listProviderFiles(root);
  const sites: CauseSite[] = [];
  const moduleIds = new Map<string, string>();

  // A split provider's family: the provider file plus its companion files.
  const familyOf = new Map<string, readonly string[]>();
  for (const file of files) {
    const companions = companionFiles(file);
    if (companions.length === 0) continue;
    const family = [file, ...companions];
    for (const member of family) familyOf.set(member, family);
  }
  for (const file of files) {
    const rel = relative(REPO_ROOT, file);
    const moduleId = rootRelative(root, file);
    moduleIds.set(rel, moduleId);
    const familyTexts = (familyOf.get(file) ?? [])
      .filter((member) => member !== file)
      .map((member) => readFileSync(member, 'utf8'));
    sites.push(...analyzeFile(rel, readFileSync(file, 'utf8'), table, moduleId, familyTexts));
  }

  // Exemptions apply to `dropped` sites only, and must match EXACTLY.
  const matches = (site: CauseSite, exemption: CauseExemption): boolean =>
    site.verdict === 'dropped' &&
    moduleIds.get(site.file) === exemption.file &&
    site.errorClass === exemption.errorClass &&
    site.within === exemption.within;
  const exemptionMismatches: ExemptionMismatch[] = [];
  const exemptSites = new Set<CauseSite>();
  for (const exemption of exemptions) {
    const matched = sites.filter((site) => matches(site, exemption));
    if (matched.length === exemption.count) {
      for (const site of matched) exemptSites.add(site);
    } else {
      exemptionMismatches.push({ exemption, matched: matched.length });
    }
  }
  const finalSites = sites.map((site) =>
    exemptSites.has(site) ? { ...site, verdict: 'exempt' as const } : site
  );

  return {
    filesScanned: files.length,
    providerFiles: [...moduleIds.values()].filter((id) => id.startsWith(PROVIDERS_SUBTREE))
      .length,
    constructions: finalSites.length,
    catchSited: finalSites.filter((s) => s.context === 'catch').length,
    helperSited: finalSites.filter((s) => s.context === 'helper').length,
    threaded: finalSites.filter((s) => s.verdict === 'threaded').length,
    composerThreaded: finalSites.filter((s) => s.verdict === 'threaded' && s.viaComposer).length,
    dropped: finalSites.filter((s) => s.verdict === 'dropped').length,
    exempt: finalSites.filter((s) => s.verdict === 'exempt').length,
    validation: finalSites.filter((s) => s.verdict === 'no-cause-in-scope').length,
    errorClasses: table.size,
    exemptionMismatches,
    sites: finalSites,
  };
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export interface CriticRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The whole CLI, in-process: what `main` would print and the exit code it would
 * set. The unit suite's mutation probes call this instead of spawning a fresh
 * `node` per probe, so the parse and analysis memos above carry across probes;
 * the entrypoint itself (symlinked invocation, a full `--json` drain on a pipe)
 * stays pinned by spawning the real script.
 */
export function runCritic(argv: readonly string[]): CriticRun {
  let stdout = '';
  let stderr = '';
  const status = main(
    argv,
    (text) => {
      stdout += text;
    },
    (text) => {
      stderr += text;
    }
  );
  return { status, stdout, stderr };
}

function main(
  argv: readonly string[],
  out: (text: string) => void,
  err: (text: string) => void
): number {
  let root = DEFAULT_ROOT;
  let json = false;

  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      // An empty value would resolve to the cwd and walk the whole repo,
      // node_modules included, before failing on a floor for an unclear reason.
      if (value === '') {
        err('--root= requires a value\n');
        return 2;
      }
      root = resolve(value);
    } else {
      err(`Unrecognized argument: ${arg}\n`);
      return 2;
    }
  }

  const failures: string[] = [];

  let table: ErrorClassTable;
  try {
    table = buildErrorClassTable();
  } catch (error) {
    err(
      `error-cause check FAILED: could not derive the error-class table: ` +
        `${error instanceof Error ? error.message : String(error)}\n`
    );
    return 1;
  }

  // COLLAPSE TOWARD GREEN — checked FIRST, before any real file is read.
  failures.push(...runSelfProbes(table));

  if (table.size < MIN_ERROR_CLASSES) {
    failures.push(
      `derived ${table.size} error classes from src/utils/error-handler{.ts,/}, expected at least ` +
        `${MIN_ERROR_CLASSES} (class-hierarchy walk regression?)`
    );
  }
  for (const [name, index] of [
    ['ProvisioningError', 4],
    ['ResourceUpdateNotSupportedError', 3],
  ] as const) {
    if (table.get(name) !== index) {
      failures.push(
        `expected ${name} to carry its cause at argument index ${index}, derived ` +
          `${table.get(name) ?? 'nothing'} (error-handler.ts signature changed?)`
      );
    }
  }

  let report: ReturnType<typeof buildReport> | undefined;
  try {
    report = buildReport(root, table);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  if (report) {
    if (json) out(`${JSON.stringify(report, null, 2)}\n`);

    // COLLAPSE TOWARD ZERO.
    const floors: [number, number, string][] = [
      [report.filesScanned, MIN_FILES, 'files scanned'],
      [report.providerFiles, MIN_PROVIDER_FILES, `files under ${PROVIDERS_SUBTREE}`],
      [report.constructions, MIN_ERROR_CONSTRUCTIONS, 'error constructions'],
      [report.catchSited, MIN_CATCH_SITED_CONSTRUCTIONS, 'catch-sited constructions'],
      [report.helperSited, MIN_HELPER_SITED_CONSTRUCTIONS, 'helper-sited constructions'],
      [report.threaded, MIN_THREADED_CONSTRUCTIONS, 'cause-threaded constructions'],
      [
        report.composerThreaded,
        MIN_COMPOSER_THREADED_CONSTRUCTIONS,
        'constructions threaded through a registered composer',
      ],
    ];
    for (const [actual, minimum, label] of floors) {
      if (actual < minimum) {
        failures.push(`found ${actual} ${label}, expected at least ${minimum} (parser regression?)`);
      }
    }

    for (const site of report.sites) {
      if (site.verdict !== 'dropped') continue;
      const binding = site.caughtBinding ?? 'error';
      failures.push(
        `${site.file}:${site.line}: ${site.errorClass} built with the caught value ` +
          `\`${binding}\` in scope (${site.context}) but NOT threaded as \`cause\`. ` +
          `The transient-error classifiers walk \`.cause\`, so this AWS failure is ` +
          `classified on its interpolated message alone. Thread the caught value itself: ` +
          `\`const cause = ${binding} instanceof Error ? ${binding} : undefined;\` — note a ` +
          `DERIVED value (\`new Error(${binding}.message)\`) is just as inert, unless it comes ` +
          `from a registered composer (${[...CAUSE_COMPOSERS.keys()].join(', ')}) imported ` +
          `from its own module.`
      );
    }

    for (const { exemption, matched } of report.exemptionMismatches) {
      failures.push(
        `exemption ${exemption.file} ${exemption.errorClass} in ${exemption.within}() covers ` +
          `exactly ${exemption.count} dropped site(s), but the scan found ${matched}. ` +
          (matched > exemption.count
            ? 'A NEW site dropped its cause in an exempted function: thread it, do not raise the count.'
            : 'The exemption no longer matches: delete it (or correct its key).')
      );
    }
  }

  if (failures.length > 0) {
    err(`error-cause check FAILED (${failures.length} problems)\n\n`);
    for (const failure of failures) err(`  - ${failure}\n`);
    err('\n');
    return 1;
  }

  out(
    `error-cause check OK — ${report?.filesScanned} files, ` +
      `${report?.constructions} error constructions across ${report?.errorClasses} error classes ` +
      `(${report?.threaded} cause-threaded, ${report?.composerThreaded} of them through a ` +
      `registered composer; ${report?.catchSited} in a catch + ${report?.helperSited} via a ` +
      `helper; ${report?.exempt} exempt; ${report?.validation} validation / no cause in scope; ` +
      `${report?.dropped} dropped)\n`
  );
  return 0;
}

/**
 * `import.meta.url === \`file://${process.argv[1]}\`` is WRONG in two ways that
 * both end in the script exiting 0 having done nothing — the precise vacuous
 * green the FLOORS exist to forbid. Node resolves the main module to its
 * REALPATH while `argv[1]` keeps the symlink, and a path needing
 * percent-encoding (a space, a `#`) never string-matches its file URL.
 */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // `process.exit()` truncates a large `--json` payload on a pipe (measured:
  // 131072 of 167186 bytes, i.e. invalid JSON for any consumer). Setting the
  // code lets stdout drain and the process end on its own.
  process.exitCode = main(
    process.argv.slice(2),
    (text) => process.stdout.write(text),
    (text) => process.stderr.write(text)
  );
}
