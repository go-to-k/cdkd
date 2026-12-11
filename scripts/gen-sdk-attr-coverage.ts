/**
 * Codegen + CI critic: SDK-provider ARN/URL attribute-coverage matrix.
 *
 * THE GAP THIS CLOSES
 * -------------------
 * Output / cross-resource `Fn::GetAtt` resolution reads the cached
 * `resource.attributes[<CFnAttrName>]` in
 * the resolver's `constructAttribute` (`intrinsic-resolver/getatt.ts`) — and `constructAttribute`
 * NEVER calls a provider's `getAttribute()`. So an SDK provider whose
 * `create()` / `update()` records a read-only value under a convenient alias
 * instead of its exact CFn `readOnlyProperties` name produces a silent wrong
 * value at deploy time. For a read-only attribute ending in `Arn` / `Url` the
 * resolver's shape guard (`guardedPhysicalIdFallback`) HARD-FAILS the deploy
 * (the physical id is not ARN/URL-shaped) — this is exactly the #1179 incident
 * (`AWS::BedrockAgentCore::Runtime` stored the ARN as `Arn`, not
 * `AgentRuntimeArn`, so a `CfnOutput` on the runtime ARN broke every deploy).
 *
 * The CC-API enrichment-coverage matrix (`gen-enrichment-coverage.ts`) does NOT
 * catch this: it only audits the Cloud Control provider's
 * `enrichResourceAttributes` switch, and classifies SDK-backed types as
 * `sdk-fallback-gap` (informational), giving false comfort that "the SDK
 * provider handles it" without verifying the SDK provider's create/update
 * attribute-key names.
 *
 * WHY ONLY `Arn` / `Url` SUFFIXES (AND `ARN` / `URL`)
 * ---------------------------------------------------
 * The resolver resolves a `Fn::GetAtt` through three layers, in order:
 *   1. cached `resource.attributes[<name>]` (written by the SDK provider's
 *      create/update),
 *   2. `constructAttribute`'s per-type handlers (build the value from the
 *      physical id + account + region, etc.),
 *   3. `guardedPhysicalIdFallback` — returns the physical id, EXCEPT it
 *      HARD-THROWS for a `*Arn` / `*ARN` name whose fallback is not
 *      `arn:`-shaped or a `*Url` / `*URL` name whose fallback is not
 *      `http(s)://`-shaped.
 * So a read-only `*Arn` / `*ARN` / `*Url` / `*URL` attribute that is NEITHER cached by the
 * provider NOR handled by `constructAttribute` is a guaranteed deploy break the
 * moment it is `Fn::GetAtt`'d. Non-ARN/URL read-only attributes degrade to a
 * warn-and-return of the physical id (a silent wrong value, not a crash) and,
 * critically, are legitimately left uncached by many providers (resolved live
 * via `getAttribute` for `cdkd orphan`, or never referenced) — flagging every
 * one would be almost all false positives. So this critic scopes to the
 * deploy-BREAKING `Arn` / `Url` class in both spellings (`ARN` / `URL`:
 * #6238 counted them here, #6268 made the guard test them too). Broader
 * wrong-key detection stays a manual-review concern.
 *
 * RESOLVABLE = CACHED-BY-PROVIDER **OR** COVERED-BY-constructAttribute
 * -------------------------------------------------------------------
 * A type is only a gap when BOTH miss. `constructAttribute` coverage is
 * detected leniently at the TYPE level: if the `constructAttribute` method body
 * mentions the type's `AWS::X::Y` literal at all, we assume it may build the
 * ARN there (a per-type handler). This is the false-positive-safe direction: a
 * type with a `constructAttribute` branch is never flagged even if the branch
 * happens not to cover that exact ARN (a residual false NEGATIVE we accept),
 * while a type COMPLETELY ABSENT from both the provider's cached keys and
 * `constructAttribute` — the #1179 shape — is flagged.
 *
 * WHY `primaryIdentifier` IS NOT CONSULTED HERE
 * ---------------------------------------------
 * From the #1694 capture until issue [#3324](https://github.com/go-to-k/cdkd/issues/3324)
 * this critic FILTERED OUT any read-only attribute named by the schema's
 * `primaryIdentifier`, on the reasoning that the physical id IS that value, so
 * `guardedPhysicalIdFallback` resolves it with nothing cached. That reasoning
 * holds for a CLOUD-CONTROL-routed resource, where the physical id is the CC
 * identifier by construction — which is why `gen-enrichment-coverage.ts`, whose
 * subject IS the CC path, still auto-classifies on it. It does NOT hold here:
 * every type this critic classifies has an SDK PROVIDER that mints its own
 * physical id, and that id is frequently something else — a bare `apiId` where
 * the schema names `Arn`, or a `|`-joined composite where the schema names one
 * property (`AWS::AppSync::DataSource`, `AWS::EC2::Route`,
 * `AWS::EC2::SecurityGroupIngress`, whose provider comment says outright that
 * the composite "is NOT the CFn identifier"). The proxy therefore excused
 * attributes the fallback cannot produce, and — the way it actually surfaced —
 * a schema refresh flipping `AWS::AppSync::GraphQLApi`'s `primaryIdentifier`
 * from `ApiId` to `Arn` silently DROPPED `Arn` from this audit, retiring a live
 * guard with no diff anyone would read as a decision.
 *
 * So the question asked per attribute is now only the decidable one: is it
 * cached by the provider, built by `constructAttribute`, or explicitly
 * allow-listed. A type whose physical id genuinely IS the ARN gets an
 * `SDK_ATTR_ALLOW_LIST` entry naming the `create()` line that mints it, which
 * is a claim about CDKD's code that goes stale loudly, rather than about AWS's
 * schema, which can change under the repo overnight.
 *
 * OFFLINE-ONLY (NO AWS)
 * ---------------------
 * Reads:
 *   - tests/fixtures/cfn-schemas/*.json — per-type `readOnlyProperties`
 *     (refreshed by `node scripts/refresh-cfn-schemas.mjs`).
 *   - src/provisioning/providers/*.ts — each SDK provider's `handledProperties`
 *     (which types it serves) + the attribute-object keys its create/update
 *     records, parsed via the TypeScript Compiler API.
 *   - src/deployment/intrinsic-resolver/getatt.ts and getatt-construct-*.ts — the
 *     set of types `constructAttribute` and its `constructAttributeFor*` helpers
 *     reference.
 *
 * Writes: docs/_generated/sdk-attr-coverage.{json,md}.
 *
 * CLASSIFICATION (per SDK-backed type with a cached schema)
 * ---------------------------------------------------------
 *   - no-arn-attr    — the type has no `Arn`/`ARN`/`Url`/`URL` read-only attribute to worry
 *                      about.
 *   - covered        — every `Arn`/`ARN`/`Url`/`URL` read-only attribute is cached by the
 *                      provider OR the type is handled by `constructAttribute`
 *                      OR allow-listed.
 *   - gap            — an `Arn`/`ARN`/`Url`/`URL` read-only attribute that is neither cached
 *                      nor constructAttribute-covered nor allow-listed. The
 *                      `--check` critic hard-fails on any of these.
 *
 * Usage:
 *   node --experimental-strip-types scripts/gen-sdk-attr-coverage.ts          # write the matrix
 *   node --experimental-strip-types scripts/gen-sdk-attr-coverage.ts --check  # fail on a latent gap
 *
 * CI runs the writer then `git diff --quiet` on the output AND the `--check`
 * critic, mirroring the gen-enrichment-coverage / gen-property-coverage guards.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// `typescript-v6` is an npm alias of typescript@6 — see the note in
// gen-property-coverage.ts (TS7 no longer ships the stable JS compiler API).
import ts from 'typescript-v6';
// Same-directory `.ts` import: Node 24 native type-stripping resolves imports
// literally when run via `node scripts/gen-sdk-attr-coverage.ts`.
import { parseProviderSource } from './gen-property-coverage.ts';
import { companionFiles } from './provider-companion-files.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');
// `constructAttribute` lives in the resolver's GetAtt module (#4337).
const RESOLVER_DIR = resolve(repoRoot, 'src/deployment/intrinsic-resolver');
/**
 * `getatt.ts` plus the `getatt-construct-*.ts` modules `constructAttribute`'s
 * per-type handlers were split into (#4337).
 */
export function constructAttributeFiles(dir = RESOLVER_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f === 'getatt.ts' || /^getatt-construct-[a-z-]+\.ts$/.test(f))
    .sort()
    .map((f) => resolve(dir, f));
}
const OUT_JSON = resolve(repoRoot, 'docs/_generated/sdk-attr-coverage.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/sdk-attr-coverage.md');

/**
 * Allow-list of (type -> read-only `Arn`/`ARN`/`Url`/`URL` attributes) that are NOT a gap
 * even though they are neither cached by the provider nor referenced in
 * `constructAttribute`. Each entry carries a one-line rationale.
 */
export interface AllowListEntry {
  readonly attributes: readonly string[];
  readonly rationale: string;
  /**
   * `true` when the entry silences a REAL, tracked gap rather than a
   * not-a-bug. Both kinds have to live in one list (the classifier needs the
   * same "do not count this as a gap" answer for both), but they mean opposite
   * things, and folding them together made the summary claim `gap: 0` for two
   * types whose `Fn::GetAtt` hard-fails at deploy. The count is surfaced
   * separately so the headline stays honest; the bucket is deliberately still
   * `covered`, so CI passes while the debt is visible.
   */
  readonly knownGap?: boolean;
}

export const SDK_ATTR_ALLOW_LIST: ReadonlyMap<string, AllowListEntry> = new Map<
  string,
  AllowListEntry
>([
  // `AWS::SNS::Subscription` (`Arn`) was the list's ONE entry between issues
  // 3324 and 3329, and its retirement is the mechanism working rather than a
  // regression: `SNSSubscriptionProvider.create` now records the `Subscribe`
  // response's `SubscriptionArn` under its CFn name, so `classifyType` reaches
  // `cachedKeys` first and an entry left behind would sit INERT while the
  // matrix still reported the type as a carve-out. Deleting it is what VERIFIES
  // the fix — the same step #1190 and #1824 took. The provider caches ONLY the
  // ARN AWS returned, never its constructed `<topicArn>:<logicalId>` fallback
  // and never an imported id, so the two shapes that could have put a
  // fabricated or non-ARN value in state still resolve the old way.
  //
  // `AWS::RDS::DBSubnetGroup` (`DBSubnetGroupArn`) and `AWS::SSM::Parameter`
  // (`Arn`) were the two KNOWN GAP entries the issue-1800 re-capture added, and
  // both were RETIRED by their fix in issue 1824: `RDSProvider` now records the
  // ARN straight off the `CreateDBSubnetGroup` response (and re-reports it from
  // `update`, whose attributes REPLACE rather than merge), and
  // `SSMParameterProvider` records a CONSTRUCTED ARN — `PutParameter` reports
  // none — guarded by the `fabricated`-account refusal and with the partition
  // DERIVED rather than hardcoded. Deleting the entries is what VERIFIES those
  // fixes: `classifyType` tests `cachedKeys` BEFORE this list, so an entry left
  // behind would have gone silently inert while the critic still reported the
  // types as debt. `gen-sdk-attr-coverage.test.ts` pins both attributes as
  // `cached` against the real report, so neither type can be silently re-listed
  // here as a carve-out.
  //
  // What that fence does NOT bind is WHICH code path caches the ARN, and the
  // distinction is worth stating where the fence is, because the obvious reading
  // is wrong. `collectStoredAttributeKeys` pools object-literal keys per FILE
  // (its own KNOWN false-negative note explains why), so ANY ONE of the create /
  // update / import literals in each provider is enough to keep its type
  // classified `cached`. Measured on the real tree: neutralizing BOTH the create
  // and update spreads leaves the critic green — the `import()` occurrences alone
  // (`rds/` / `ssm-parameter/`) carry the classification —
  // and it flips to `gap` only when all three literals go. So PER-PATH binding
  // comes from the provider suite
  // (`tests/unit/provisioning/uncached-arn-attributes-issue-1824.test.ts`, which
  // drives each path's real create / update / import result into the resolver),
  // never from this list or its fence.
  //
  // `AWS::ApiGatewayV2::Api` (`ExecuteApiArn`) was very nearly the third KNOWN
  // GAP entry: the issue-2821 schema refresh published the attribute, the
  // provider recorded only `ApiId` / `ApiEndpoint`, and an entry here would
  // have turned the critic green in one line. It was FIXED instead
  // (`ApiGatewayV2Provider.buildExecuteApiArn`, the constructed-ARN shape from
  // issue 1824), because the fence in `gen-sdk-attr-coverage.test.ts` asserts
  // this list carries no known gap at all — a ratchet that only holds while
  // nobody weakens it to admit their own case.
  //
  // The list carries exactly ONE entry, and it is a NOT-A-BUG rather than a
  // known gap — measured, not asserted: with the `primaryIdentifier` filter
  // removed (issue #3324), the critic over the real tree reports that
  // single finding and nothing else, every other previously-filtered attribute
  // being already `cached` or `construct-attribute`. Adding a second entry is a
  // decision that needs a rationale and, for a real gap, a tracking issue.
]);

interface SchemaFixture {
  resourceType: string;
  readOnlyProperties: string[];
  primaryIdentifier?: string[];
}

const sanitizeFixtureName = (type: string): string => type.replace(/::/g, '-');

/** Load every cached CFn schema fixture. Skips `_`-prefixed placeholders. */
export function loadAllFixtures(fixtureDir: string = FIXTURE_DIR): SchemaFixture[] {
  if (!existsSync(fixtureDir)) return [];
  const out: SchemaFixture[] = [];
  for (const file of readdirSync(fixtureDir)) {
    if (!file.endsWith('.json') || file.startsWith('_')) continue;
    const parsed = JSON.parse(readFileSync(join(fixtureDir, file), 'utf8')) as Partial<SchemaFixture>;
    if (typeof parsed.resourceType !== 'string') continue;
    out.push({
      resourceType: parsed.resourceType,
      readOnlyProperties: Array.isArray(parsed.readOnlyProperties) ? parsed.readOnlyProperties : [],
      primaryIdentifier: Array.isArray(parsed.primaryIdentifier) ? parsed.primaryIdentifier : [],
    });
  }
  return out.sort((a, b) => a.resourceType.localeCompare(b.resourceType));
}

/**
 * Collect the set of string keys an SDK provider records into a resource's
 * `attributes` map: every object-literal property name (incl. shorthand
 * `{ Arn }`) plus every element-access assignment key (`obj['Key'] = ...`) in
 * the file. Scoped to the whole file rather than just create/update because a
 * provider may build attributes via a `buildAttributes()` helper (issue #1179).
 * Over-collection is harmless in the usual case: the classifier only intersects
 * this set with a type's `Arn`/`ARN`/`Url`/`URL` read-only names, and a camelCase SDK-input
 * key cannot collide with a PascalCase CFn `*Arn` name.
 *
 * What that does NOT say — and an earlier revision did, wrongly — is that an
 * SDK-input key is always camelCase. Some are PascalCase
 * (`sns-subscription-provider.ts` writes `SubscriptionRoleArn` into a `Subscribe`
 * ATTRIBUTES bag), so a PascalCase name can be collected off an input rather
 * than off a recorded attribute, and it would vouch for a same-spelled CFn
 * read-only name. Inert today — no such collision exists in the tree — and it
 * biases toward `covered`, i.e. a false NEGATIVE, so it is a bound to state
 * rather than a hazard to the critic's blocking verdicts. Issue
 * [#3324](https://github.com/go-to-k/cdkd/issues/3324) widened the population
 * this rides on by 20 types, which is why it is written down here.
 *
 * A `case 'AgentRuntimeArn':` label in `getAttribute` is NOT collected (it is a
 * comparison expression, not an object key or an assignment LHS) — which is
 * exactly why a provider that handles the ARN in `getAttribute` but forgets it
 * in create/update is still flagged.
 *
 * KNOWN false-negative (accepted): a provider FILE that serves two types
 * sharing the SAME PascalCase ARN attribute name (e.g. `appsync-provider.ts`
 * serves both `AWS::AppSync::ApiKey.Arn` and `AWS::AppSync::GraphQLApi.Arn`)
 * pools keys at the file level, so caching the ARN for ONE type marks BOTH
 * `cached`. Dropping the ARN caching for one but not the other would stay green.
 * The #1179 deploy-BREAKING shape — a type totally absent from both the file's
 * cached keys AND `constructAttribute` — is still caught, which is the point;
 * per-type key scoping (parsing create/update's `switch (resourceType)` arms)
 * is a future tightening if the same-name-across-types case ever regresses.
 */
export function collectStoredAttributeKeys(source: string, fileName = 'provider.ts'): Set<string> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const keys = new Set<string>();

  const stringKey = (node: ts.Node | undefined): string | null => {
    if (!node) return null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    return null;
  };

  const visit = (node: ts.Node): void => {
    // Object-literal keys: `{ AgentRuntimeArn: x }`, `{ 'Arn': x }`, `{ Arn }`.
    if (ts.isPropertyAssignment(node)) {
      if (ts.isIdentifier(node.name)) keys.add(node.name.text);
      else {
        const s = stringKey(node.name);
        if (s !== null) keys.add(s);
      }
    } else if (ts.isShorthandPropertyAssignment(node)) {
      keys.add(node.name.text);
    } else if (
      // Element-access assignment LHS: `attributes['AgentRuntimeVersion'] = x`.
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isElementAccessExpression(node.left)
    ) {
      const s = stringKey(node.left.argumentExpression);
      if (s !== null) keys.add(s);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return keys;
}

/** The `constructAttribute` handler bodies (`constructAttribute` / `constructAttributeFor*`). */
function constructAttributeBodies(sf: ts.SourceFile): ts.Node[] {
  const bodies: ts.Node[] = [];
  const findMethod = (node: ts.Node): void => {
    if (
      (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      (node.name.text === 'constructAttribute' || /^constructAttributeFor[A-Z]\w*$/.test(node.name.text)) &&
      node.body !== undefined
    ) {
      bodies.push(node.body);
      return;
    }
    ts.forEachChild(node, findMethod);
  };
  findMethod(sf);
  return bodies;
}

const RESOURCE_TYPE_LITERAL = /^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/;

const literalText = (node: ts.Node): string | null =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null;

/**
 * The string literals `expr` compares against the identifier `name` with the
 * given operator, at any depth of its `&&` / `||` / parenthesised structure.
 */
function comparedLiterals(
  expr: ts.Node,
  name: string,
  operator: ts.SyntaxKind.EqualsEqualsEqualsToken | ts.SyntaxKind.ExclamationEqualsEqualsToken
): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === operator) {
      const [id, lit] = ts.isIdentifier(node.left)
        ? [node.left, node.right]
        : ts.isIdentifier(node.right)
          ? [node.right, node.left]
          : [undefined, undefined];
      const text = lit === undefined ? null : literalText(lit);
      if (id !== undefined && id.text === name && text !== null) out.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return out;
}

/**
 * Calls that answer no value for the attribute: the shared physical-id fallback
 * (which hard-fails an ARN-shaped name on a name physical id), every
 * `refuse*` helper, and the heal (which serves only what a provider records,
 * and a recorded attribute already classifies `cached`).
 */
const isNonProducingCall = (e: ts.Expression): boolean =>
  ts.isCallExpression(e) &&
  ts.isIdentifier(e.expression) &&
  (e.expression.text === 'guardedPhysicalIdFallback' ||
    e.expression.text === 'healBeforeConstructing' ||
    /^refuse[A-Z]\w*$/.test(e.expression.text));

const unwrapAwait = (e: ts.Expression): ts.Expression =>
  ts.isAwaitExpression(e) ? unwrapAwait(e.expression) : ts.isParenthesizedExpression(e) ? unwrapAwait(e.expression) : e;

/**
 * Whether `stmt` can answer a value for the attribute: some `return` in it
 * returns something other than a non-producing call. `break`, `throw`, a bare
 * `return;`, refusal / fallback / heal calls, declarations and other
 * expression statements answer nothing. A statement this does not model
 * (a loop, a nested switch) counts as producing, so the rule errs toward the
 * old credit rather than toward a false gap.
 */
function isProducing(stmt: ts.Statement): boolean {
  if (ts.isBlock(stmt)) return stmt.statements.some(isProducing);
  if (ts.isBreakStatement(stmt) || ts.isThrowStatement(stmt) || ts.isEmptyStatement(stmt)) return false;
  if (ts.isReturnStatement(stmt)) {
    return stmt.expression !== undefined && !isNonProducingCall(unwrapAwait(stmt.expression));
  }
  if (ts.isExpressionStatement(stmt) || ts.isVariableStatement(stmt)) return false;
  if (ts.isIfStatement(stmt)) {
    return isProducing(stmt.thenStatement) || (stmt.elseStatement !== undefined && isProducing(stmt.elseStatement));
  }
  if (ts.isTryStatement(stmt)) {
    return (
      isProducing(stmt.tryBlock) ||
      (stmt.catchClause !== undefined && isProducing(stmt.catchClause.block)) ||
      (stmt.finallyBlock !== undefined && isProducing(stmt.finallyBlock))
    );
  }
  return true;
}

/**
 * Per resource type, the attribute names `constructAttribute` (and its
 * `constructAttributeFor*` helpers) has an EXPLICIT arm for: a `case '<Attr>':`
 * of a `switch (attributeName)` inside the type's `if (resourceType === ...)`
 * block, or an `attributeName === '<Attr>'` comparison there (or in the same
 * condition as the type). A `default:` that falls to `guardedPhysicalIdFallback`
 * is not an arm: that path HARD-FAILS an ARN-shaped attribute on a type whose
 * physical id is a name. Neither is a `case` label grouped with `default:`,
 * nor a `case` (or `if` arm) whose body answers no value: one that only
 * returns that fallback, refuses (`refuse*`), heals, throws or breaks, block
 * wrapped or not ({@link isProducing}).
 *
 * Why per attribute (go-to-k/cdkd#8013's `LogGroupArn`): the type-level
 * collector this replaced credited EVERY Arn/Url attribute of a
 * type with any handler, so an attribute AWS added later to a handled type
 * classified `construct-attribute` while no arm resolved it.
 *
 * Inside a block shared by several types, a `case` body narrows the types it
 * credits ({@link creditedTypes}): `if (resourceType !== 'X') break;` keeps
 * only `X`, `if (resourceType === 'X') return <value>;` credits `X` alone for
 * that arm, and `if (resourceType === 'X') refuse...(...)` drops `X`.
 */
export function collectConstructAttributes(
  source: string,
  fileName = 'resolver.ts'
): Map<string, Set<string>> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const out = new Map<string, Set<string>>();
  const record = (types: readonly string[], attrs: readonly string[]): void => {
    if (attrs.length === 0) return;
    for (const t of types) {
      const set = out.get(t) ?? new Set<string>();
      for (const a of attrs) set.add(a);
      out.set(t, set);
    }
  };
  const typesIn = (expr: ts.Node, op: Parameters<typeof comparedLiterals>[2]): string[] =>
    comparedLiterals(expr, 'resourceType', op).filter((t) => RESOURCE_TYPE_LITERAL.test(t));

  const EQ = ts.SyntaxKind.EqualsEqualsEqualsToken;
  const NE = ts.SyntaxKind.ExclamationEqualsEqualsToken;

  /**
   * The types a `case` body answers a value for, starting from the enclosing
   * block's types and walking the body's statements in order.
   */
  const creditedTypes = (statements: readonly ts.Statement[], ctx: readonly string[]): Set<string> => {
    let live = [...ctx];
    const credited = new Set<string>();
    const walk = (stmts: readonly ts.Statement[]): void => {
      for (const stmt of stmts) {
        if (ts.isBlock(stmt)) {
          walk(stmt.statements);
          continue;
        }
        if (ts.isIfStatement(stmt)) {
          const neg = typesIn(stmt.expression, NE);
          const pos = typesIn(stmt.expression, EQ);
          const thenProduces = isProducing(stmt.thenStatement);
          const elseProduces = stmt.elseStatement !== undefined && isProducing(stmt.elseStatement);
          const credit = (types: readonly string[]): void => {
            for (const t of types) credited.add(t);
          };
          if (neg.length > 0) {
            // `if (resourceType !== 'X') <exit>`: only X continues.
            if (thenProduces) {
              credit(live);
            } else {
              live = live.filter((t) => neg.includes(t));
            }
            if (elseProduces) credit(live);
          } else if (pos.length > 0) {
            // `if (resourceType === 'X') <then>`: the arm answers for X, or
            // (a refusal / exit) X goes no further.
            if (thenProduces) {
              credit(live.filter((t) => pos.includes(t)));
            } else {
              live = live.filter((t) => !pos.includes(t));
            }
            if (elseProduces) credit(live.filter((t) => !pos.includes(t)));
          } else if (thenProduces || elseProduces) {
            credit(live);
          }
          continue;
        }
        if (isProducing(stmt)) for (const t of live) credited.add(t);
      }
    };
    walk(statements);
    return credited;
  };

  const visit = (node: ts.Node, ctx: readonly string[]): void => {
    if (ts.isIfStatement(node)) {
      const condTypes = typesIn(node.expression, EQ);
      const inner = condTypes.length > 0 ? condTypes : ctx;
      if (isProducing(node.thenStatement)) record(inner, comparedLiterals(node.expression, 'attributeName', EQ));
      visit(node.thenStatement, inner);
      if (node.elseStatement !== undefined) visit(node.elseStatement, ctx);
      return;
    }
    if (
      ts.isSwitchStatement(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'attributeName'
    ) {
      let labels: string[] = [];
      let hasDefault = false;
      for (const clause of node.caseBlock.clauses) {
        if (ts.isDefaultClause(clause)) hasDefault = true;
        else {
          const text = literalText(clause.expression);
          if (text !== null) labels.push(text);
        }
        if (clause.statements.length === 0) continue; // falls through to the next clause
        if (!hasDefault) record([...creditedTypes(clause.statements, ctx)], labels);
        for (const s of clause.statements) visit(s, ctx);
        labels = [];
        hasDefault = false;
      }
      return;
    }
    if (ctx.length > 0 && ts.isBinaryExpression(node)) {
      record(ctx, comparedLiterals(node, 'attributeName', EQ));
    }
    ts.forEachChild(node, (child) => visit(child, ctx));
  };
  for (const body of constructAttributeBodies(sf)) visit(body, []);
  return out;
}

/**
 * The remedy every gap-reporting surface states, defined ONCE.
 *
 * There are three surfaces — the matrix's own "Latent gaps" section, the
 * `--check` failure on stderr, and `diagnose-schema-refresh.mjs`'s
 * `CHECK_GUIDANCE` entry rendered into the schema-refresh PR body — and issue
 * [#3324](https://github.com/go-to-k/cdkd/issues/3324) review round 3 found
 * that correcting the wording had reached ONE of them. The two here now share
 * a constant so they cannot drift apart; the third lives in another script
 * (a `.mjs`, no import path), and
 * `tests/unit/scripts/diagnose-schema-refresh.test.ts` fences it against this
 * one by the phrase that discriminates the correction.
 *
 * The allow-list is stated LAST and as the conditional answer on purpose: it
 * is the only one of the three that silences the check rather than fixing what
 * the check found.
 */
export const GAP_REMEDY =
  'Cache the attribute under its exact CFn name in the provider create/update\n' +
  '(via the returned `attributes` map), or add a `constructAttribute` arm (a `case`) for it.\n' +
  'An `SDK_ATTR_ALLOW_LIST` entry (in scripts/gen-sdk-attr-coverage.ts) is the\n' +
  'third option and deliberately the least cheap: it needs a rationale naming\n' +
  'the `create()` line that already mints the value and, for a REAL gap, a\n' +
  'tracking issue.';

/**
 * A read-only attribute whose absence would HARD-FAIL the resolver's guard,
 * in either spelling (#6268: the ASG's `AutoScalingGroupARN`).
 */
const isArnOrUrlAttr = (name: string): boolean => /(?:Arn|ARN|Url|URL)$/.test(name);

export type Bucket = 'no-arn-attr' | 'covered' | 'gap';

export interface AttributeClassification {
  readonly name: string;
  readonly status: 'cached' | 'construct-attribute' | 'allow-listed' | 'gap';
  readonly rationale?: string;
}

export interface TypeClassification {
  readonly resourceType: string;
  readonly bucket: Bucket;
  readonly arnAttributes: readonly AttributeClassification[];
  readonly gaps: readonly string[];
}

/**
 * Classify one SDK-backed type's `Arn`/`ARN`/`Url`/`URL` read-only attributes. Pure +
 * exported so unit tests can drive it with synthetic inputs.
 *
 * Takes NO `primaryIdentifier`: that field describes the Cloud Control
 * identifier, and every type reaching this classifier has an SDK provider that
 * mints its own physical id, often a different value or a `|`-joined composite.
 * See the header section "WHY `primaryIdentifier` IS NOT CONSULTED HERE".
 */
export function classifyType(
  resourceType: string,
  readOnlyProperties: readonly string[],
  cachedKeys: ReadonlySet<string>,
  constructAttributes: ReadonlyMap<string, ReadonlySet<string>>,
  allowList: ReadonlyMap<string, AllowListEntry> = SDK_ATTR_ALLOW_LIST
): TypeClassification {
  const allow = allowList.get(resourceType);
  const allowedAttrs = new Set(allow?.attributes ?? []);
  // Per ATTRIBUTE, not per type: a handler for the type that has no arm for
  // this attribute sends it to `guardedPhysicalIdFallback`, which hard-fails
  // an ARN-shaped name (see `collectConstructAttributes`).
  const constructed = constructAttributes.get(resourceType) ?? new Set<string>();

  const arnProps = [...readOnlyProperties]
    .filter(isArnOrUrlAttr)
    .sort((a, b) => a.localeCompare(b));

  const arnAttributes: AttributeClassification[] = [];
  const gaps: string[] = [];
  for (const prop of arnProps) {
    if (cachedKeys.has(prop)) {
      arnAttributes.push({ name: prop, status: 'cached' });
    } else if (constructed.has(prop)) {
      arnAttributes.push({ name: prop, status: 'construct-attribute' });
    } else if (allowedAttrs.has(prop)) {
      arnAttributes.push({ name: prop, status: 'allow-listed', rationale: allow?.rationale });
    } else {
      arnAttributes.push({ name: prop, status: 'gap' });
      gaps.push(prop);
    }
  }

  const bucket: Bucket =
    arnProps.length === 0 ? 'no-arn-attr' : gaps.length > 0 ? 'gap' : 'covered';

  return { resourceType, bucket, arnAttributes, gaps };
}

/**
 * go-to-k/cdkd#6242: a read-only attribute of an SDK-backed type that no
 * provider records, no resolver arm names and `PHYSICAL_ID_ATTRIBUTES` does
 * not list: the resolver REFUSES it (`guardedPhysicalIdFallback`), where
 * CloudFormation would answer a value. A parity gap, listed so each new one
 * shows up as a diff of this generated file rather than silently.
 */
export interface RefusedAttributes {
  readonly resourceType: string;
  readonly attributes: readonly string[];
}

export interface SdkAttrCoverageReport {
  readonly schemaVersion: 1;
  readonly refusedAttributes: readonly RefusedAttributes[];
  readonly summary: {
    readonly classifiedCount: number;
    readonly covered: number;
    readonly noArnAttr: number;
    readonly gap: number;
    /** Allow-listed attributes whose entry is flagged `knownGap` (real, tracked debt). */
    readonly knownGap: number;
    /** Read-only attributes the resolver refuses (`refusedAttributes`), summed. */
    readonly refused: number;
  };
  readonly types: readonly TypeClassification[];
}

/**
 * Build the report. `sdkBackedTypes` are the types that have an SDK provider
 * (parsed from `handledProperties`); a type with a fixture but no SDK provider
 * is a pure-CC type and is out of scope here (the enrichment-coverage matrix
 * owns it). Pure (no fs writes) for unit testing.
 */
export function buildReport(
  fixtures: readonly SchemaFixture[],
  sdkBackedTypes: ReadonlySet<string>,
  cachedKeysByType: ReadonlyMap<string, ReadonlySet<string>>,
  constructAttributes: ReadonlyMap<string, ReadonlySet<string>>,
  allowList: ReadonlyMap<string, AllowListEntry> = SDK_ATTR_ALLOW_LIST,
  refusedAttributes: readonly RefusedAttributes[] = []
): SdkAttrCoverageReport {
  const types = fixtures
    .filter((f) => sdkBackedTypes.has(f.resourceType))
    .map((f) =>
      classifyType(
        f.resourceType,
        f.readOnlyProperties,
        cachedKeysByType.get(f.resourceType) ?? new Set<string>(),
        constructAttributes,
        allowList
      )
    );

  return {
    schemaVersion: 1,
    refusedAttributes,
    summary: {
      classifiedCount: types.length,
      covered: types.filter((t) => t.bucket === 'covered').length,
      noArnAttr: types.filter((t) => t.bucket === 'no-arn-attr').length,
      gap: types.filter((t) => t.bucket === 'gap').length,
      knownGap: types.reduce(
        (n, t) =>
          n +
          t.arnAttributes.filter(
            (a) =>
              a.status === 'allow-listed' && allowList.get(t.resourceType)?.knownGap === true
          ).length,
        0
      ),
      refused: refusedAttributes.reduce((n, r) => n + r.attributes.length, 0),
    },
    types,
  };
}

/**
 * The `'AWS::X::Y.Attr'` entries of a resolver set (`PHYSICAL_ID_ATTRIBUTES`
 * by default, or `CFN_REJECTED_GETATT_ATTRIBUTES`), read from the resolver
 * source (the script cannot import `src/`, whose `.js` specifiers Node's type
 * stripping does not map). Throws when the set is not found, so a rename fails
 * loudly instead of emptying the allow-list.
 */
export function parseResolverAttributeSet(
  source: string,
  setName = 'PHYSICAL_ID_ATTRIBUTES'
): Set<string> {
  const block = new RegExp(`\\bconst ${setName}[^=]*=\\s*new Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(source);
  if (!block) throw new Error(`${setName} not found in getatt-refusals.ts`);
  return new Set([...block[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!));
}

/**
 * go-to-k/cdkd#6242: per SDK-backed type, the top-level read-only attributes
 * the resolver refuses: not a key any provider file records, not a literal
 * any resolver construct file names (a coarse, over-crediting test: a name
 * appearing for ANOTHER type counts as handled), not allow-listed.
 */
export function collectRefusedAttributes(
  fixtures: readonly SchemaFixture[],
  sdkBackedTypes: ReadonlySet<string>,
  cachedKeysByType: ReadonlyMap<string, ReadonlySet<string>>,
  resolverText: string,
  excludedAttributes: ReadonlySet<string>
): RefusedAttributes[] {
  const out: RefusedAttributes[] = [];
  for (const f of fixtures) {
    if (!sdkBackedTypes.has(f.resourceType)) continue;
    const cached = cachedKeysByType.get(f.resourceType) ?? new Set<string>();
    const attributes = f.readOnlyProperties
      .filter((p) => !p.includes('/') && !p.includes('.'))
      .filter((p) => !cached.has(p))
      .filter((p) => !resolverText.includes(`'${p}'`))
      .filter((p) => !excludedAttributes.has(`${f.resourceType}.${p}`))
      // The runtime keeps serving a member of the type's identifier (not
      // CodeCommit's, whose physical id is the name) and its own ARN.
      .filter(
        (p) =>
          f.resourceType === 'AWS::CodeCommit::Repository' || !(f.primaryIdentifier ?? []).includes(p)
      )
      .filter((p) => {
        const typeName = (f.resourceType.split('::').pop() ?? '').toLowerCase();
        const lower = p.toLowerCase();
        return lower !== 'arn' && lower !== `${typeName}arn`;
      })
      .sort((a, b) => a.localeCompare(b));
    if (attributes.length > 0) out.push({ resourceType: f.resourceType, attributes });
  }
  return out.sort((a, b) => a.resourceType.localeCompare(b.resourceType));
}

/** The `--check` gate: the types the critic hard-fails on. */
export function findGaps(report: SdkAttrCoverageReport): readonly TypeClassification[] {
  return report.types.filter((t) => t.bucket === 'gap');
}

// Exported for its own test: the "Latent gaps" section only renders when the
// tree HAS a gap, which it does not, so nothing exercised this surface or the
// remedy it prints — one of the three remedy surfaces was under test (review
// round 5). A synthetic report drives it now.
export function renderMarkdown(report: SdkAttrCoverageReport): string {
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "SDK attribute coverage matrix"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# SDK-provider ARN/URL attribute-coverage matrix');
  lines.push('');
  lines.push('<!-- AUTO-GENERATED by scripts/gen-sdk-attr-coverage.ts — DO NOT EDIT BY HAND. -->');
  lines.push('<!-- Regenerate: `vp run gen:sdk-attr-coverage`. -->');
  lines.push('');
  lines.push(
    'For every SDK-backed resource type (whose CFn schema is cached under ' +
      '`tests/fixtures/cfn-schemas/`), classifies each `Arn` / `Url` `readOnly` ' +
      "attribute by whether `Fn::GetAtt` can resolve it: `cached` (the SDK provider's " +
      'create/update records it under the CFn name), `construct-attribute` (the ' +
      "resolver's `constructAttribute` has an arm (a `case`) for the attribute), or a `gap` (neither — the " +
      "resolver's shape guard HARD-FAILS the deploy, the #1179 class)."
  );
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- SDK-backed types classified: **${report.summary.classifiedCount}**`);
  lines.push(`- Covered (every Arn/ARN/Url/URL readOnly resolvable): **${report.summary.covered}**`);
  lines.push(`- No Arn/ARN/Url/URL readOnly attribute: **${report.summary.noArnAttr}**`);
  lines.push(`- **Latent gaps (blocks CI): ${report.summary.gap}**`);
  lines.push(
    `- Allow-listed KNOWN GAPs (real debt, tracked, does not block CI): ` +
      `**${report.summary.knownGap}**`
  );
  lines.push('');

  lines.push('## Read-only attributes cdkd refuses (CloudFormation parity gaps)');
  lines.push('');
  lines.push(
    `**${report.summary.refused}** read-only attribute(s) of SDK-backed types that no provider records ` +
      'and no resolver arm builds: `Fn::GetAtt` of one fails the deploy with a clear error, where ' +
      'CloudFormation would answer a value (go-to-k/cdkd#6242). Closing a row means recording the ' +
      'value AWS returns, or adding a resolver arm that builds or reads it. Names are top-level: a ' +
      'recorded dotted member of an object-valued one (`Endpoint.Address`) is still served. The list ' +
      'is coarse (a name a resolver arm spells for any type counts as handled), so it can omit some.'
  );
  lines.push('');
  if (report.refusedAttributes.length > 0) {
    lines.push('| Resource type | Refused attributes |');
    lines.push('| --- | --- |');
    for (const r of report.refusedAttributes) {
      lines.push(`| \`${r.resourceType}\` | ${r.attributes.map((a) => `\`${a}\``).join(', ')} |`);
    }
    lines.push('');
  }
  const gapTypes = report.types.filter((t) => t.bucket === 'gap');
  if (gapTypes.length > 0) {
    lines.push('## Latent gaps (UNRESOLVABLE Arn/ARN/Url/URL readOnly) — BLOCKS CI');
    lines.push('');
    lines.push(GAP_REMEDY.replace(/\n/g, ' '));
    lines.push('');
    lines.push('| Resource type | Unresolvable Arn/ARN/Url/URL attributes |');
    lines.push('| --- | --- |');
    for (const t of gapTypes) {
      lines.push(`| \`${t.resourceType}\` | ${t.gaps.map((g) => `\`${g}\``).join(', ')} |`);
    }
    lines.push('');
  } else {
    lines.push('## Latent gaps');
    lines.push('');
    lines.push('None. Every `Arn`/`ARN`/`Url`/`URL` read-only attribute on a cached SDK-backed type is cached or constructAttribute-resolvable.');
    lines.push('');
  }

  lines.push('## Full classification (types with an Arn/ARN/Url/URL readOnly)');
  lines.push('');
  lines.push('| Resource type | Bucket | Arn/ARN/Url/URL attributes (status) |');
  lines.push('| --- | --- | --- |');
  for (const t of report.types) {
    if (t.arnAttributes.length === 0) continue;
    const attrs = t.arnAttributes
      .map((a) => {
        const mark =
          a.status === 'cached'
            ? 'cached'
            : a.status === 'construct-attribute'
              ? 'ctor'
              : a.status === 'allow-listed'
                ? 'allow'
                : 'GAP';
        return `\`${a.name}\` (${mark})`;
      })
      .join(', ');
    lines.push(`| \`${t.resourceType}\` | ${t.bucket} | ${attrs} |`);
  }
  lines.push('');
  return lines.join('\n');
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

const isMainModule = (): boolean =>
  Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename;

function loadReport(): SdkAttrCoverageReport {
  const fixtures = loadAllFixtures();
  const sdkBackedTypes = new Set<string>();
  const cachedKeysByType = new Map<string, Set<string>>();

  for (const file of readdirSync(PROVIDERS_DIR)) {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
    const src = readFileSync(join(PROVIDERS_DIR, file), 'utf8');
    const parsed = parseProviderSource(src, file);
    if (parsed.handled.size === 0) continue;
    const keys = collectStoredAttributeKeys(src, file);
    // The provider's companion files (scripts/provider-companion-files.ts) hold
    // the bodies split out of it, so their keys are the provider's keys too.
    for (const companion of companionFiles(join(PROVIDERS_DIR, file))) {
      for (const k of collectStoredAttributeKeys(readFileSync(companion, 'utf8'), companion)) {
        keys.add(k);
      }
    }
    for (const type of parsed.handled.keys()) {
      sdkBackedTypes.add(type);
      const target = cachedKeysByType.get(type) ?? new Set<string>();
      for (const k of keys) target.add(k);
      cachedKeysByType.set(type, target);
    }
  }

  const constructAttributes = new Map<string, Set<string>>();
  let resolverText = '';
  for (const file of constructAttributeFiles()) {
    const source = readFileSync(file, 'utf8');
    resolverText += source;
    for (const [t, attrs] of collectConstructAttributes(source)) {
      const set = constructAttributes.get(t) ?? new Set<string>();
      for (const a of attrs) set.add(a);
      constructAttributes.set(t, set);
    }
  }
  // A CloudFormation-rejected attribute is excluded too: refusing it IS the
  // parity, so it is no gap to close.
  const refusalsSource = readFileSync(join(RESOLVER_DIR, 'getatt-refusals.ts'), 'utf8');
  const excludedAttributes = new Set([
    ...parseResolverAttributeSet(refusalsSource),
    ...parseResolverAttributeSet(refusalsSource, 'CFN_REJECTED_GETATT_ATTRIBUTES'),
  ]);
  const refused = collectRefusedAttributes(
    fixtures,
    sdkBackedTypes,
    cachedKeysByType,
    resolverText,
    excludedAttributes
  );
  return buildReport(
    fixtures,
    sdkBackedTypes,
    cachedKeysByType,
    constructAttributes,
    SDK_ATTR_ALLOW_LIST,
    refused
  );
}

function main(): void {
  const checkMode = process.argv.includes('--check');
  const report = loadReport();

  if (checkMode) {
    const gaps = findGaps(report);
    if (gaps.length > 0) {
      process.stderr.write(
        'sdk-attr-coverage: FAIL — SDK provider read-only Arn/ARN/Url/URL attribute gap(s) detected.\n' +
          'Each attribute below is neither cached by the provider create/update (under its\n' +
          'exact CFn readOnlyProperties name) nor handled by constructAttribute, so\n' +
          'Fn::GetAtt would HARD-FAIL at deploy (`Arn` / `Url`, the #1179 class) or fall\n' +
          `back to a wrong value with a warning (\`ARN\` / \`URL\`, #6238).\n${GAP_REMEDY}\n\n`
      );
      for (const t of gaps) process.stderr.write(`  ${t.resourceType}: ${t.gaps.join(', ')}\n`);
      process.exit(1);
    }
    process.stderr.write(
      `sdk-attr-coverage: OK — ${report.summary.classifiedCount} SDK-backed types classified, ` +
        `0 gaps (${report.summary.covered} covered, ${report.summary.noArnAttr} no-arn-attr, ` +
        `${report.summary.knownGap} allow-listed known-gap).\n`
    );
    return;
  }

  mkdirSync(dirname(OUT_JSON), { recursive: true });
  atomicWrite(OUT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWrite(OUT_MD, renderMarkdown(report) + '\n');
  process.stderr.write(
    `sdk-attr-coverage: wrote sdk-attr-coverage.{json,md} — ${report.summary.classifiedCount} ` +
      `classified, ${report.summary.covered} covered, ${report.summary.noArnAttr} no-arn-attr, ` +
      `${report.summary.gap} gap(s).\n`
  );
}

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`sdk-attr-coverage: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
