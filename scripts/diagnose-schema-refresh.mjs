#!/usr/bin/env node
// @ts-check

/**
 * Explain, in the refresh pull request itself, what a maintainer has to decide.
 *
 * `.github/workflows/cfn-schema-refresh.yml` opens a PR whose CI may be RED by
 * design: the bot runs only the mechanical regeneration, so a property AWS
 * REMOVED and a nested key AWS ADDED both land as a failing check that no
 * amount of re-running clears. Before this script the PR said only that such a
 * class exists; finding out WHICH property, on which type, declared where, meant
 * opening the CI log and reading two different checkers' output.
 *
 * That digging is entirely mechanical, so it is done here. What is NOT done
 * here is the decision — see {@link renderDiagnosis}'s note and
 * `docs/schema-refresh-runbook.md`.
 *
 * Two facts are contributed that neither checker has.
 *
 * 1. Whether a bogus declaration is bogus because **AWS removed the property in
 *    this refresh**, or was already bogus before it (an SDK-only field name,
 *    the long-standing `bogusTolerated` class). The checkers see only the
 *    current fixture; this compares the committed fixture against the refreshed
 *    one, so the answer is derived rather than guessed.
 *
 * 2. Whether the **AWS SDK still models a member of that name**. This is the
 *    evidence the decision actually turns on: a property gone from the CFn
 *    schema but still present in the SDK is one the API very likely still
 *    accepts (keep sending it), while one absent from BOTH models is one both
 *    of AWS's own descriptions have dropped. It is reported as EVIDENCE, never
 *    as a verdict — the CFn property name and the SDK member name are not
 *    always the same string, which is exactly why this repo carries
 *    hand-maintained rename maps, so a name-level miss can mean "renamed" as
 *    easily as "removed".
 *
 * Usage (from the repo root, AFTER the refresh has written the fixtures):
 *
 *   node scripts/diagnose-schema-refresh.mjs \
 *     [--nested-key-log <file>] [--nested-key-rc <status>] \
 *     [--failed-checks <a,b>] [--sdk-wire-log <file>] [--skipped-log <file>] \
 *     [--fixtures-dir <dir>] \
 *     [--decision-count-out <file>] [--auto-tolerated <file>] \
 *     [--changelog-out <file>] > body.md
 *
 * And, as separate modes taking no other flag:
 *
 *   node scripts/diagnose-schema-refresh.mjs --umbrella-checklist > checklist.md
 *
 *   node scripts/diagnose-schema-refresh.mjs --backfill-issues > plan.json
 *
 *   node scripts/diagnose-schema-refresh.mjs --write-auto-tolerated <file>
 *
 * `--nested-key-log` is the captured output of
 * `vp run audit:nested-key-coverage:check` and `--nested-key-rc` its exit
 * status. The status is what tells a checker that FAILED silently from one that
 * found nothing, so the workflow always passes it; omitted, it is assumed to be
 * 0, which is the right default for a by-hand run against a checker you just
 * watched succeed. `--failed-checks` is the comma-separated list of CI checks
 * that came back red — every one of them fixture-driven, and every one reached
 * by an ordinary schema ADDITION. `--sdk-wire-log` is the captured output of
 * the sdk-wire suites, read only for the nested paths they name (the red itself
 * arrives through `--failed-checks`). `--skipped-log` is the tail of the refresh's
 * own output, listing the types the public bundle does not carry.
 *
 * `--write-auto-tolerated` is the WRITE mode: it classifies every removed-but-
 * declared property, writes a `bogusTolerated` entry for the ones two structural
 * facts settle (the type's own SDK client declares a member of the name, and the
 * provider wires it — with no rename candidate on the type), and records what it
 * settled and what it refused into the named file. It runs as its own workflow
 * step BEFORE the checks, so the PR arrives green on properties nothing was
 * going to decide differently. `--auto-tolerated` hands that record back to the
 * report, which lists the automatic writes in their own section and leaves them
 * out of the decision count.
 *
 * `--decision-count-out` names a file to write the number of things needing a
 * decision into, as a side effect of the same run that renders the report. The
 * workflow marks the PR from it — a label, a title suffix, an assignee — and
 * clears the marking when it reaches 0. It is a side effect rather than a
 * second mode on purpose: a second invocation would re-read `--failed-checks`
 * and `--nested-key-log` from its own argv, so a workflow passing one of them
 * to the report and not to the count would mark a PR as needing nothing over a
 * report listing several.
 *
 * `--changelog-out` names a file to write this cycle's changelog fragment
 * into, on the same invocation and for the same reason: the fragment is a
 * reading of the fixture deltas THIS run computed, and a second run after the
 * publish step would compare the fixtures against their own committed copies
 * and render nothing. The file is written EMPTY when AWS added no writable
 * property, so the publishing step can tell "no behaviour delta this cycle"
 * from "the diagnosis died before writing one". The PR number is left as
 * `__PR_NUMBER__` for that step to substitute — it does not exist yet here.
 *
 * `--umbrella-checklist` and `--backfill-issues` are SEPARATE MODES, taking
 * no other flag. Both read the coverage module and nothing else, through one
 * parser (`parseSdkUnwiredByType`), and differ only in shape:
 *
 *   - `--umbrella-checklist` renders every remaining property as a flat Markdown
 *     checklist. NO workflow consumes it: go-to-k/cdkd#2949 moved the sync onto
 *     `--backfill-issues`, and go-to-k/cdkd#2998 deleted the parent index it
 *     had briefly fed. It survives as the offline, network-free answer to "what
 *     remains", which `docs/schema-refresh-runbook.md` names.
 *   - `--backfill-issues` renders the same content grouped BY TYPE, as the
 *     JSON plan that workflow reconciles the per-type sub-issues against — one
 *     open issue per type with properties left, closed when the type empties,
 *     and replaced by a new issue linking back if it regains one.
 *
 * Either way the sync runs from `main`, not from the scheduled refresh job,
 * which would be describing its own unmerged workspace. Both REGENERATE rather
 * than append: an appended list cannot express a type that was ticked off and
 * later regained a property.
 *
 * A failure in EITHER mode exits non-zero rather than printing the fallback
 * sentence, because the consumer is a workflow that cannot read one — see
 * `RENDER_ONLY_FLAGS` and the catch at the bottom of this file.
 *
 * `--fixtures-dir` is a TEST SEAM — it points the comparison at a scratch
 * directory so the empty-listing refusal is reachable from a test, the same
 * shape `gen-nested-key-coverage.ts` uses for `--providers-dir=`. Documented
 * rather than hidden because the synopsis and the accepted flag set are fenced
 * EQUAL, and an undocumented flag is exactly how that fence goes stale.
 *
 * Emits Markdown on stdout and always exits 0 — a diagnosis that fails must
 * not take down the PR it is describing.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';

import { fileURLToPath } from 'node:url';
// Dependency-free (node: built-ins only), so a static import keeps the
// token-less backfill mode loadable without `vp install` (see loadEvidenceDeps).
import { companionFiles } from './provider-companion-files.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');

/**
 * A provider file plus its companion files (`scripts/provider-companion-files.ts`):
 * a split provider's moved code, and any SDK client only that code imports,
 * lives in `<stem>/`. Reading the provider file alone drops it silently
 * (go-to-k/cdkd#5835).
 *
 * @param {string} abs
 * @returns {string[]}
 */
function providerFamily(abs) {
  return [abs, ...companionFiles(abs)];
}

/**
 * Every `@aws-sdk/client-*` a provider family imports, in file order, deduplicated.
 *
 * @param {string} abs
 * @returns {string[]}
 */
function importedSdkClients(abs) {
  return [
    ...new Set(
      providerFamily(abs).flatMap((file) =>
        [...readFileSync(file, 'utf8').matchAll(/from '(@aws-sdk\/client-[a-z0-9-]+)'/g)].map(
          (m) => m[1]
        )
      )
    ),
  ];
}

/**
 * The two evidence helpers, loaded ON DEMAND rather than imported at the top.
 *
 * `--umbrella-checklist` renders from one committed file and calls neither, but
 * ESM resolves a module's WHOLE graph before any of its code runs — so a static
 * import made the mode die at load time on `Cannot find package 'typescript-v6'`
 * (reached through `offline-property-evidence.ts`, and again through
 * `published-sdk-typings.ts` -> `gen-nested-key-coverage.ts`). That is why
 * `.github/workflows/backfill-issues-sync.yml` — which deliberately runs
 * WITHOUT `vp install`, so its token-less render step cannot fail on dependency
 * resolution — failed on both of the only two runs it has ever had, from the
 * day it landed (issue [#2858](https://github.com/go-to-k/cdkd/issues/2858)).
 * The workflow's comment asserting the mode needs no dependencies was a true
 * statement about what the mode CALLS and a false one about what it LOADS.
 *
 * Kept as an explicit loader rather than an `await import()` at each use site
 * because both consumers are synchronous exported functions with their own
 * injection seams, and making them async would ripple through `main()` and
 * every caller for no gain.
 *
 * @type {{ typedSdkMember: typeof import('./offline-property-evidence.ts').typedSdkMember,
 *          providerWiresProperty: typeof import('./offline-property-evidence.ts').providerWiresProperty,
 *          publishedSdkInterfaces: typeof import('./published-sdk-typings.ts').publishedSdkInterfaces } | undefined}
 */
let evidenceDeps;

/** Load the evidence helpers. Idempotent; call before any mode that needs them. */
export async function loadEvidenceDeps() {
  if (evidenceDeps !== undefined) return evidenceDeps;
  const [evidence, published] = await Promise.all([
    import('./offline-property-evidence.ts'),
    import('./published-sdk-typings.ts'),
  ]);
  const loaded = {
    typedSdkMember: evidence.typedSdkMember,
    providerWiresProperty: evidence.providerWiresProperty,
    publishedSdkInterfaces: published.publishedSdkInterfaces,
  };
  // VALIDATED before it is stored. The message names only EXPORT-level causes on
  // purpose: the `Promise.all` above has already resolved, so a module that
  // moved or was renamed failed there with `Cannot find module` and never
  // reaches this line — naming it here would point a maintainer at the wrong
  // file. A renamed upstream export leaves the object
  // defined but hollow, which `requireEvidenceDeps` cannot see — and the
  // failure would then surface as `undefined` callables inside the classifier,
  // whose own catch reports "the evidence could not be read" for EVERY
  // property. That is silence where this module promises a refusal, and it
  // reads as a legitimate could-not-determine verdict.
  const missing = Object.entries(loaded)
    .filter(([, fn]) => typeof fn !== 'function')
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(
      `the evidence helpers did not export ${missing.join(', ')} AS A FUNCTION — the export ` +
        'was removed, renamed, or is no longer a function, and continuing would report every ' +
        'property as unreadable rather than saying so.'
    );
  }
  evidenceDeps = loaded;
  return evidenceDeps;
}

/**
 * REFUSES rather than defaulting. A caller reaching this without having loaded
 * is running a mode whose evidence is missing, and the one outcome that must
 * not be reached on a guess is an allow-list entry — so it must not silently
 * behave as though the evidence answered nothing.
 */
function requireEvidenceDeps() {
  if (evidenceDeps === undefined) {
    throw new Error(
      'the evidence helpers are not loaded — call `await loadEvidenceDeps()` before a mode ' +
        'that reads the SDK typings or the provider sources, or pass the helpers explicitly.'
    );
  }
  return evidenceDeps;
}

/**
 * Distinguishes "this fixture is not in HEAD" (nothing to compare — a brand-new
 * capture) from "reading it FAILED". Both used to be `undefined`, and the
 * second is a fact the report must state rather than skip.
 */
export const UNREADABLE = Symbol('unreadable');

/**
 * @typedef {import('./diagnose-schema-refresh.d.mts').NestedKeyDivergence} NestedKeyDivergence
 * @typedef {import('./diagnose-schema-refresh.d.mts').SdkLagRow} SdkLagRow
 * @typedef {import('./diagnose-schema-refresh.d.mts').DiagnosisInput} DiagnosisInput
 * @typedef {import('./diagnose-schema-refresh.d.mts').SdkEvidence} SdkEvidence
 * @typedef {import('./diagnose-schema-refresh.d.mts').RemovedEntry} RemovedEntry
 * @typedef {import('./diagnose-schema-refresh.d.mts').AddedEntry} AddedEntry
 * @typedef {import('./diagnose-schema-refresh.d.mts').RemovedDropEntry} RemovedDropEntry
 */

/**
 * Every way `gen-nested-key-coverage.ts --check` announces a failure.
 *
 * Both spellings are load-bearing: `FAIL` prefixes its three blocking verdicts
 * (divergences, and the two stale-list refusals) and `failed` prefixes the
 * crash path. A run that says either of these and yields no parsed finding must
 * never render as clean. Fenced against the producer by
 * `tests/unit/scripts/diagnose-schema-refresh.test.ts`, which greps both
 * spellings out of `gen-nested-key-coverage.ts` — nothing else joins the two
 * files, and a reword there would otherwise make this pattern silently inert.
 */
export const NESTED_KEY_FAILURE_RE = /nested-key-coverage:\s*(FAIL|failed)\b/;

/**
 * How the sdk-wire suites announce a nested path the schema lists and no bag
 * carries: `tests/unit/provisioning/sdk-wire-harness.ts`'s assertion message
 * for `its bags carry every nested path the schema lists under a carried
 * top-level`, followed by the type and the dotted paths in brackets. Fenced
 * against the harness by `diagnose-schema-refresh.test.ts`, which reads the
 * harness's `WIRE_MISSING_NESTED` constant: nothing else joins the two files.
 */
export const WIRE_MISSING_NESTED = 'sdk-wire-coverage: MISSING nested paths on';

/**
 * The nested paths the sdk-wire suites named as carried by no bag, one entry
 * per type, from the suites' captured log (go-to-k/cdkd#3723).
 *
 * The same red is already counted, once, as the `sdk-wire-coverage` failed
 * check; this only lists WHAT it named, so a reader of the PR does not have to
 * open the job log for the common case. vitest prints each failure more than
 * once (the summary and the detail), so paths are de-duplicated per type.
 *
 * @param {string} log
 * @returns {Array<{resourceType: string, paths: string[]}>}
 */
export function parseWireMissingNested(log) {
  /** @type {Map<string, Set<string>>} */
  const byType = new Map();
  const needle = WIRE_MISSING_NESTED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${needle} (AWS::[A-Za-z0-9]+::[A-Za-z0-9]+) \\[([^\\]\\n]*)\\]`, 'g');
  for (const m of log.matchAll(re)) {
    const paths = byType.get(m[1]) ?? new Set();
    for (const p of m[2].split(/\s+/)) if (p !== '') paths.add(p);
    byType.set(m[1], paths);
  }
  return [...byType]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([resourceType, paths]) => ({ resourceType, paths: [...paths].sort() }));
}
const FIXTURES_DIR = join(REPO_ROOT, 'tests/fixtures/cfn-schemas');
const PROVIDERS_DIR = join(REPO_ROOT, 'src/provisioning/providers');

/**
 * Compare one type's committed fixture against its refreshed self.
 *
 * Both sides are parsed as JSON rather than read out of a `git diff`, because a
 * removed line in a diff carries no indication of WHICH array it left — and
 * `properties`, `readOnlyProperties`, `createOnlyProperties` and
 * `primaryIdentifier` all hold bare strings. Parsing makes the answer exact.
 *
 * `createOnlyAdded` is the subset of `writableAdded` the REFRESHED schema
 * marks create-only. It exists for the changelog fragment, which states
 * whether the addition changes `createOnlyDrops` — a create-only SDK-unwired property
 * is kept in the record by the narrowing, and saying so wrongly is a claim
 * about replacement behaviour. The capture is top-level-only by construction
 * (`scripts/refresh-cfn-schemas.mjs` drops every path containing a slash), so
 * an EMPTY list means "not create-only at the top level", never "not
 * create-only anywhere".
 *
 * @param {string} committedJson
 * @param {string} refreshedJson
 * @returns {{removed: string[], added: string[], writableAdded: string[], createOnlyAdded: string[]}}
 */
export function comparePropertySets(committedJson, refreshedJson) {
  const before = JSON.parse(committedJson);
  const after = JSON.parse(refreshedJson);
  const beforeProps = Array.isArray(before.properties) ? before.properties : [];
  const afterProps = Array.isArray(after.properties) ? after.properties : [];
  const afterReadOnly = new Set(
    Array.isArray(after.readOnlyProperties) ? after.readOnlyProperties : []
  );
  const afterCreateOnly = new Set(
    Array.isArray(after.createOnlyProperties) ? after.createOnlyProperties : []
  );
  // The BEFORE side's read-only list, for the removal half: a property AWS
  // computed and returned was never a value cdkd could send, so its
  // disappearance changes nothing a user can observe.
  const beforeReadOnly = new Set(
    Array.isArray(before.readOnlyProperties) ? before.readOnlyProperties : []
  );
  const removed = beforeProps.filter((/** @type {string} */ p) => !afterProps.includes(p));
  const added = afterProps.filter((/** @type {string} */ p) => !beforeProps.includes(p));
  // Read-only additions can never become SDK-unwired — the coverage
  // generator skips them — so they are separated out rather than reported as
  // work.
  const writableAdded = added.filter((/** @type {string} */ p) => !afterReadOnly.has(p));
  return {
    removed,
    added,
    writableAdded,
    createOnlyAdded: writableAdded.filter((/** @type {string} */ p) => afterCreateOnly.has(p)),
    writableRemoved: removed.filter((/** @type {string} */ p) => !beforeReadOnly.has(p)),
  };
}

/**
 * Whether the refresh CHANGED the type's `primaryIdentifier`, and to what.
 *
 * A sibling of `comparePropertySets` rather than a fourth field on it: that
 * function answers "which property NAMES came and went", and every consumer
 * reads its three arrays as sets of names. This question is about the VALUE of
 * one key, and it is neither an addition nor a removal — which is exactly why
 * it went unreported. Issue
 * [#3327](https://github.com/go-to-k/cdkd/issues/3327): the 2026-09-17 refresh
 * carried AWS flipping `AWS::AppSync::GraphQLApi` from `ApiId` to `Arn` and the
 * job rendered "additions only" over it, because `comparePropertySets` compares
 * `properties` / `readOnlyProperties` / `createOnlyProperties` and nothing else.
 *
 * Order-insensitive because the capture SORTS (`extractPrimaryIdentifier`), and
 * the honest statement of that is a BOUND rather than a reassurance: an AWS
 * REORDER is UNOBSERVABLE here, not harmless. Order can matter downstream — on
 * the Cloud Control path the `|`-joined physical id follows the declared order,
 * which is why `childFirstInCompositeId` exists in `src/cli/commands/export/composite-id-shapes.ts`
 * for `AWS::ApiGateway::Deployment`'s `[DeploymentId, RestApiId]` against
 * siblings that put the parent first. 19 of the 134 fixtures are compound. A
 * reorder cannot reach this comparison at all, so nothing here reports it;
 * comparing joined strings instead would report the capture's own sort as a
 * change every time, which is why it is not done that way.
 *
 * SOURCE-BLIND, and that bound belongs beside the others because issue
 * go-to-k/cdkd#3327 recorded the two AWS sources DISAGREEING on this exact
 * type: the public bundle said `/properties/Arn` while the per-type endpoint
 * said `/properties/ApiId`. This compares two fixture captures without knowing
 * which route produced either, so a hand-run refresh over a corpus captured the
 * other way renders a labelled decision that is a SOURCE artifact rather than
 * an AWS change. Harmless for the scheduled job, which is pinned to
 * `--from-zip`; a hand run is where to remember it.
 *
 * A missing or non-array field on either side reads as an EMPTY identifier, so
 * "gained an identifier" and "lost one" are both reported rather than thrown
 * on. That is DEFENSIVE rather than expected: `buildFixture` always emits the
 * key and `extractPrimaryIdentifier` returns `[]` for a schema declaring none,
 * so a present-but-empty array is the real shape and an absent key would mean a
 * fixture this codebase did not write.
 *
 * @param {string} committedJson
 * @param {string} refreshedJson
 * @returns {{before: string[], after: string[]} | undefined} undefined when unchanged
 */
export function comparePrimaryIdentifier(committedJson, refreshedJson) {
  const read = (/** @type {string} */ json) => {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed.primaryIdentifier)
      ? [...parsed.primaryIdentifier].map(String).sort()
      : [];
  };
  const before = read(committedJson);
  const after = read(refreshedJson);
  if (before.length === after.length && before.every((p, i) => p === after[i])) return undefined;
  return { before, after };
}

/**
 * Blocking divergences from `audit:nested-key-coverage:check`'s output.
 *
 * The checker's own lines are the source of truth and are quoted verbatim into
 * the report; only the type and the bucket are pulled out, for grouping. Lines
 * it does not recognise are ignored rather than guessed at.
 *
 * **A FAILING checker never renders as clean.** The finding-line format lives in
 * another file and nothing joins the two, so a wording change there would make
 * this parser return `[]` and the pull request would render "nothing needs a
 * decision" over a red check — the silent-empty class this whole job exists to
 * prevent, one level up. The checker also has two other FAIL modes (stale
 * allow-list / segmentRenames) plus a crash path that
 * legitimately print no finding line, and refusing on THOSE discarded the whole
 * diagnosis — losing the removal and addition sections too — while blaming a
 * format change that had not happened. So a failure with no parsed finding is
 * reported as `unparsed`: the caller renders a section naming it rather than
 * either throwing the diagnosis away or claiming the refresh is clean.
 *
 * The EXIT CODE is the other half, and text alone was not enough: an empty log,
 * a `task not found`, and an OOM kill all carry no announcement, so all three
 * rendered "Nothing in this refresh needs a decision — additions only" over a
 * checker that never ran.
 *
 * @param {string} checkOutput
 * @param {number} [exitCode] the checker's own status; non-zero with nothing
 *   parsed is a failure however it worded itself
 * @returns {{divergences: NestedKeyDivergence[], unparsedFailure: boolean}}
 */
export function parseNestedKeyDivergences(checkOutput, exitCode = 0) {
  /** @type {NestedKeyDivergence[]} */
  const divergences = [];
  for (const raw of checkOutput.split('\n')) {
    const line = raw.trim();
    // Captured field by field rather than quoted whole: `nestedKey` comes from
    // the un-checksummable bundle by way of the fixtures, so the report must
    // render it through the same guard every other bundle-derived name takes.
    const m = /^(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+):\s+(\S+)\s+\[([a-z-]+)\](?:\s+\((.*)\))?$/.exec(
      line
    );
    if (!m) continue;
    divergences.push({
      resourceType: m[1],
      nestedKey: m[2],
      bucket: m[3],
      detail: m[4] ?? '',
    });
  }
  // A SHORTFALL, not only zero — the same correction `parseDeclaredProperties`
  // needed one round earlier, in the sibling parser, for the same reason: with
  // the flag gated on `divergences.length === 0`, a producer change touching
  // SOME lines drops them silently and the report renders the survivors in a
  // confident tone. Measured on a five-finding log with three deviating rows:
  // two parsed, three dropped, no warning.
  //
  // The loose count is deliberately looser than the strict one — it asks "was
  // this line TRYING to be a finding", which is what makes a shortfall visible
  // at all. A line the loose pattern also misses is invisible to both, and that
  // residual is what `--nested-key-rc` covers from the other side.
  const looksLikeFinding = checkOutput
    .split('\n')
    .filter((raw) => /^AWS::\S+:/.test(raw.trim())).length;
  const unparsedFailure =
    divergences.length < looksLikeFinding ||
    (divergences.length === 0 && (exitCode !== 0 || NESTED_KEY_FAILURE_RE.test(checkOutput)));
  return { divergences, unparsedFailure };
}

/**
 * The source `mapTypesToProviderFiles` reads: `provider-classes.ts` holds the
 * class -> file bindings (re-exports), `register-providers.ts` the
 * type -> class registrations.
 *
 * @param {string} repoRoot
 * @returns {string}
 */
export function readProviderRegistrationSource(repoRoot) {
  return (
    readFileSync(join(repoRoot, 'src/provisioning/provider-classes.ts'), 'utf8') +
    readFileSync(join(repoRoot, 'src/provisioning/register-providers.ts'), 'utf8')
  );
}

/**
 * Map each registered resource type to the provider FILE that serves it.
 *
 * Parsed from `provider-classes.ts` + `register-providers.ts`, the only place
 * that binding exists: a type is registered either with a fresh instance
 * (`registry.register('AWS::X::Y', new FooProvider())`) or with a shared local
 * (`const p = new FooProvider(); registry.register('AWS::X::Y', p)`), and both
 * resolve back to the class, which the file's own imports resolve to a path.
 *
 * Without this the diagnosis grepped every provider for the property NAME, and
 * for a common one the result was worse than useless — measured on real drift,
 * `Id` matched 50+ lines across 20 files, and the SDK client was then read off
 * whichever file sorted first, so `AWS::CodeCommit::Repository.Id` was reported
 * against `@aws-sdk/client-cloudfront`. A confident wrong answer is the one
 * outcome this report must not produce.
 *
 * @param {string} source {@link readProviderRegistrationSource}'s output
 * @returns {Map<string, string>} resource type -> repo-relative provider path
 */
export function mapTypesToProviderFiles(source) {
  /** @type {Map<string, string>} */
  const classToPath = new Map();
  for (const m of source.matchAll(/(?:import|export)\s*\{([^}]+)\}\s*from\s*'\.\/(providers\/[a-z0-9-]+)\.js'/g)) {
    for (const name of m[1].split(',').map((n) => n.trim()).filter(Boolean)) {
      classToPath.set(name, `src/provisioning/${m[2]}.ts`);
    }
  }
  /** @type {Map<string, string>} */
  const localToClass = new Map();
  for (const m of source.matchAll(/const\s+([A-Za-z0-9_]+)\s*=\s*new\s+([A-Za-z0-9_]+)\(/g)) {
    localToClass.set(m[1], m[2]);
  }
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const m of source.matchAll(
    /registry\.register\(\s*'([A-Z][\w:]+)'\s*,\s*(?:new\s+([A-Za-z0-9_]+)\(|([A-Za-z0-9_]+))/g
  )) {
    const cls = m[2] ?? localToClass.get(m[3] ?? '');
    const path = cls ? classToPath.get(cls) : undefined;
    if (path) out.set(m[1], path);
  }
  return out;
}

/**
 * Lines in the provider file that mention a property name, scoped to the block
 * declaring THIS resource type.
 *
 * The scoping matters because a provider file routinely serves several types —
 * measured, 17 of 78 do, and `ec2-provider.ts` serves 15. Without it, asking
 * about `Tags` on `AWS::Glue::Connection` returns every `'Tags'` in
 * `glue-provider.ts`, including the declarations belonging to Glue::Job and
 * Glue::Table. Not a false claim (they are labelled candidates) but noise that
 * points the reader at the wrong lines.
 *
 * The block is delimited by the type's own literal and the next `'AWS::`
 * literal in the file, which is the shape `handledProperties` /
 * `unhandledByDesign` maps take. That is a heuristic, not a parse — so when the
 * type's literal is absent the whole file is searched rather than returning
 * nothing, and the caller says "candidates" either way.
 *
 * @param {string} property
 * @param {string | undefined} providerRelPath
 * @param {string} [resourceType]
 * @param {string} [repoRoot]
 * @returns {string[]} `file:line` strings
 */
export function findDeclarationCandidates(
  property,
  providerRelPath,
  resourceType,
  repoRoot = REPO_ROOT
) {
  if (!providerRelPath) return [];
  const abs = join(repoRoot, providerRelPath);
  if (!existsSync(abs)) return [];
  /** @type {string[]} */
  const hits = [];
  for (const file of providerFamily(abs)) {
    const rel = file === abs ? providerRelPath : relative(repoRoot, file);
    const lines = readFileSync(file, 'utf8').split('\n');
    hits.push(...declarationCandidatesIn(lines, rel, property, resourceType));
  }
  return hits;
}

/**
 * One file's `file:line` candidates, inside the type's block when one is found.
 *
 * @param {string[]} lines
 * @param {string} rel
 * @param {string} property
 * @param {string | undefined} resourceType
 * @returns {string[]}
 */
function declarationCandidatesIn(lines, rel, property, resourceType) {
  let from = 0;
  let to = lines.length;
  if (resourceType) {
    const start = lines.findIndex((l) => l.includes(`'${resourceType}'`));
    if (start !== -1) {
      from = start;
      const next = lines.findIndex(
        (l, i) => i > start && /'AWS::[A-Za-z0-9]+::[A-Za-z0-9]+'/.test(l)
      );
      to = next === -1 ? lines.length : next;
    }
  }

  /** @type {string[]} */
  const hits = [];
  for (let i = from; i < to; i++) {
    if (lines[i].includes(`'${property}'`) || lines[i].includes(`"${property}"`)) {
      hits.push(`${rel}:${i + 1}`);
    }
  }
  return hits;
}

/**
 * Whether any AWS SDK client this type's provider uses still models a member of
 * this name, case-insensitively.
 *
 * **Case-insensitive is load-bearing, not tidiness.** AWS SDK v3 wire models are
 * camelCase for several services: `@aws-sdk/client-api-gateway` spells
 * `restApiId` and carries no PascalCase spelling anywhere in `dist-types/models`,
 * so a case-sensitive scan reported `RestApiId` as "no longer modelled" — a
 * false claim whose lean is toward DELETING a live declaration, the one
 * direction this evidence must never push. CFn and SDK capitalisation
 * routinely differ (the sdk-wire suites exist partly to catch a value sent in
 * the CFn spelling the SDK does not model).
 *
 * **Every imported client is consulted, not the first.** 14 provider files
 * import two to four clients, and reading the first one is the "confident wrong
 * answer" defect this report already had once (a repo-wide name lookup
 * attributed CodeCommit evidence to `@aws-sdk/client-cloudfront`). Today each
 * file happens to list its primary client first, so a first-import rule is only
 * coincidentally right and an import reformat would flip it silently.
 * Consulting all of them biases toward "still modelled" — i.e. toward NOT
 * encouraging a deletion, which is the safe direction for this question.
 *
 * A property name carrying anything but letters and digits returns `undefined`
 * rather than a scrubbed needle: silently rewriting the thing being searched
 * for is how a lookup answers a question nobody asked.
 *
 * This is a NAME-PRESENCE scan, not the typed interface walk
 * `gen-nested-key-coverage.ts` performs — the right strength for "has AWS's
 * other description of this service dropped the name too?", and the wrong tool
 * for deciding anything, which is why the caller renders it as evidence.
 *
 * @param {string} property
 * @param {string | undefined} providerRelPath
 * @param {string} [repoRoot]
 * @returns {SdkEvidence | undefined}
 *   `undefined` when no client could be determined — the honest answer, not a guess
 */
export function sdkModelsMember(property, providerRelPath, repoRoot = REPO_ROOT) {
  if (!providerRelPath) return undefined;
  if (!/^[A-Za-z0-9]+$/.test(property)) return undefined;
  const abs = join(repoRoot, providerRelPath);
  if (!existsSync(abs)) return undefined;
  const clients = importedSdkClients(abs);
  if (clients.length === 0) return undefined;

  const needle = new RegExp(`\\b${property}\\b`, 'i');
  /** @type {Record<string, string | undefined>} */
  const versions = {};
  /** @type {string[]} */
  const consulted = [];
  for (const client of clients) {
    const modelsDir = join(repoRoot, 'node_modules', client, 'dist-types/models');
    if (!existsSync(modelsDir)) continue;
    consulted.push(client);
    let version;
    try {
      version = JSON.parse(
        readFileSync(join(repoRoot, 'node_modules', client, 'package.json'), 'utf8')
      ).version;
    } catch {
      version = undefined;
    }
    versions[client] = version;
    for (const file of readdirSync(modelsDir).filter((f) => f.endsWith('.d.ts'))) {
      if (needle.test(readFileSync(join(modelsDir, file), 'utf8'))) {
        return { client, modelled: true, version, consulted };
      }
    }
  }
  if (consulted.length === 0) return undefined;
  // The version reported belongs to the client reported. Falling back to a
  // "first version seen" would pair one client's name with another's number —
  // the same misattribution class as the cross-service lookup this function was
  // rewritten to close.
  return { client: consulted[0], modelled: false, version: versions[consulted[0]], consulted };
}

/**
 * The imported clients that plausibly serve a resource type, best-effort.
 *
 * A provider imports more than the service it provisions — `@aws-sdk/client-sts`
 * is in most of them — and reporting an unrelated client's version lag beside a
 * Glue key divergence is a confident answer to a question nobody asked. The
 * type's own service segment, case-folded and stripped of separators, is
 * matched against the client's suffix.
 *
 * Falls back to EVERY row rather than to none when nothing matches: the caller
 * renders an absent type as "UNKNOWN, not ruled out", and a silently empty
 * answer would read as ruled out. The narrowing is a noise reduction, not a
 * correctness claim — which is why `matched` is REPORTED rather than left for a
 * caller to re-derive. A caller that re-derived it read the suffix test as
 * proof and told the reader to discount a live, applicable lag on the 13
 * registered types whose client is not named after their service segment
 * (`AWS::Events::Rule` is served by `@aws-sdk/client-eventbridge`,
 * `AWS::Logs::LogGroup` by `@aws-sdk/client-cloudwatch-logs`). `false` here
 * means "this narrowing found nothing to go on", never "wrong client".
 *
 * @param {string} resourceType
 * @param {Array<{client: string, version: string}>} rows
 * @returns {Array<{client: string, version: string, matched: boolean}>}
 */
export function clientsForType(resourceType, rows) {
  const service = (resourceType.split('::')[1] ?? '').toLowerCase();
  const matched = service
    ? rows.filter((r) => r.client.replace('@aws-sdk/client-', '').replace(/-/g, '') === service)
    : [];
  if (matched.length > 0) return matched.map((r) => ({ ...r, matched: true }));
  // A provider importing exactly ONE client leaves nothing for the name test to
  // disambiguate — that client IS the type's own, whatever it is called. This
  // arm is what keeps the hedge off the services whose client is named
  // differently: of the 134 registered types, 2 reach no client at all and of
  // the remaining 132 the name test matches 119, this arm settles 10 more
  // (`AWS::Events::Rule` / `@aws-sdk/client-eventbridge` among them, all 10
  // verified to be the service's own), and 3 are genuinely ambiguous — a
  // provider importing several clients, none named for the service.
  //
  // `service` empty means the type name did not parse, and one row must NOT be
  // asserted to match it: unreachable from a divergence line today, but the
  // arm would be claiming a match it never tested.
  return rows.map((r) => ({ ...r, matched: service !== '' && rows.length === 1 }));
}

/**
 * Every AWS SDK client a provider imports, with its installed version.
 *
 * Split out of {@link sdkModelsMember} because the version-lag question has no
 * member to look up: the caller wants "which clients could this type's provider
 * be lagging on", and asking `sdkModelsMember` with a name that matches nothing
 * answered with `consulted[0]` — the FIRST import, which is right only by
 * coincidence on a provider importing several (17 of 78 serve more than one
 * type, and `ec2-provider.ts` imports several clients).
 *
 * @param {string | undefined} providerRelPath
 * @param {string} [repoRoot]
 * @returns {Array<{client: string, version: string}>}
 */
export function sdkClientVersions(providerRelPath, repoRoot = REPO_ROOT) {
  if (!providerRelPath) return [];
  const abs = join(repoRoot, providerRelPath);
  if (!existsSync(abs)) return [];
  /** @type {Array<{client: string, version: string}>} */
  const out = [];
  const clients = importedSdkClients(abs);
  for (const client of clients) {
    if (!existsSync(join(repoRoot, 'node_modules', client, 'dist-types/models'))) continue;
    try {
      const version = JSON.parse(
        readFileSync(join(repoRoot, 'node_modules', client, 'package.json'), 'utf8')
      ).version;
      if (typeof version === 'string' && version) out.push({ client, version });
    } catch {
      // An unreadable manifest is not a lag finding.
    }
  }
  return out;
}

/**
 * Whether the installed SDK client is behind what npm publishes.
 *
 * This settles ONE branch of the divergence decision outright: if the installed
 * client is already the latest, "the SDK merely lags the service" is eliminated
 * and the remaining reading is that the service genuinely lacks the member.
 * When it IS behind, the honest answer is "bump and re-check" — NOT "bumping
 * would fix it", which cannot be answered by a name lookup. Measured while
 * building this: the four live `AWS::Glue::Connection` divergences carry names
 * that ARE present in both the installed and the latest client, because the
 * checker's finding is about a specific INTERFACE's members, not about the name
 * existing somewhere. A grep-level "the newer SDK has it" would have
 * contradicted the checker and been wrong.
 *
 * Network-dependent by nature, so every failure degrades to `undefined` and the
 * caller simply says nothing — a diagnosis must never fail the job it describes.
 *
 * @param {string} client
 * @param {string | undefined} installed
 * @param {(pkg: string) => string} [viewLatest] injectable for tests
 * @returns {{installed: string, latest: string, behind: boolean} | undefined}
 */
export function sdkVersionLag(client, installed, viewLatest = defaultViewLatest) {
  if (!installed) return undefined;
  let latest;
  try {
    latest = viewLatest(client).trim();
  } catch {
    return undefined;
  }
  if (!/^\d+\.\d+\.\d+[\w.+-]*$/.test(latest)) return undefined;
  return { installed, latest, behind: latest !== installed };
}

/** @param {string} pkg @returns {string} */
function defaultViewLatest(pkg) {
  return execFileSync('npm', ['view', pkg, 'version'], {
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * Each type's DECLARED property set, read from the generated coverage module.
 *
 * `gen-property-coverage.ts` writes `handled` VERBATIM from the provider's
 * declaration and does not intersect it with the fixture, so a property AWS has
 * just removed is still listed — which is exactly the "this declaration is now
 * bogus" condition the caller filters on.
 *
 * **Returns an empty map only for empty input, and throws on a parse that finds
 * nothing in a non-empty module.** A silent empty here would filter EVERY
 * removal away and render "nothing needs a decision" over a PR that does — the
 * failure direction this whole job exists to prevent, one level up. It was live
 * for one revision: the module writes `new Set<string>([`, the pattern expected
 * `new Set([`, and the report came back clean against real drift carrying a
 * known-bogus declaration.
 *
 * @param {string} generatedSource
 * @returns {Map<string, Set<string>>}
 */
export function parseDeclaredProperties(generatedSource) {
  /** @type {Map<string, Set<string>>} */
  const declared = new Map();
  if (generatedSource.trim() === '') return declared;

  // Entries are located FIRST, then `handled:` is matched inside each one.
  // A single pattern spanning both cannot work: a type whose set is empty is
  // written `new Set<string>()` with no `[`, so a lazy `[\s\S]*?` skips past it
  // and credits the NEXT type's properties. Measured against the real module:
  // 134 entries, 131 parsed, three swallowed and two mis-credited — including
  // `AWS::CloudFormation::WaitConditionHandle` inheriting CloudFront's. The
  // consequence is the silent-empty class at PER-TYPE granularity: a removal on
  // a swallowed type renders "nothing needs a decision" over a red check, and
  // the whole-map refusal below cannot see it.
  const boundaries = [...generatedSource.matchAll(/\[\s*'([A-Z][\w:]+)'\s*,\s*\{/g)];
  let recognised = 0;
  for (let i = 0; i < boundaries.length; i++) {
    const slice = generatedSource.slice(
      boundaries[i].index,
      i + 1 < boundaries.length ? boundaries[i + 1].index : undefined
    );
    const handled = /handled:\s*new Set(?:<[^>]*>)?\(\s*\[([\s\S]*?)\]\s*\)/.exec(slice);
    const empty = /handled:\s*new Set(?:<[^>]*>)?\(\s*\)/.test(slice);
    if (handled || empty) recognised++;
    declared.set(
      boundaries[i][1],
      new Set(handled ? [...handled[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [])
    );
  }

  // Refuses on a SHORTFALL of RECOGNISED entries, which is not the same as a
  // shortfall of MAP KEYS: `declared.set` runs once per boundary, so comparing
  // `declared.size` against `boundaries.length` could only ever fire on a
  // duplicate type name. Measured — renaming the `handled` member emptied all
  // 134 sets with no refusal, filtering every removal away and rendering
  // "nothing needs a decision" over a red check. Both shapes count: a populated
  // `new Set([...])` and the empty `new Set<string>()` a type with nothing
  // declared is written as.
  if (recognised !== boundaries.length) {
    throw new Error(
      `property-coverage.generated.ts: recognised the declaration shape in ${recognised} of ` +
        `${boundaries.length} type entries — the shape changed. Refusing to report from a ` +
        'partial parse.'
    );
  }
  if (declared.size === 0) {
    throw new Error(
      'property-coverage.generated.ts parsed to zero types — the shape changed. ' +
        'Refusing to report "nothing needs a decision" from a parse that found nothing.'
    );
  }
  return declared;
}

/**
 * What to do about each CI check a schema refresh can turn red.
 *
 * Keyed by the name the workflow's `run_check` reports, so the two sides name
 * the same thing — the `vp run` task for the audits, a bare `property-coverage`
 * for the vitest filter.
 *
 * Every entry READS `tests/fixtures/cfn-schemas/` and hard-fails CI, and every
 * one of them is reddened by a pure schema ADDITION — the shape a reader is
 * most likely to wave through, which is what makes the silence expensive.
 *
 * A check absent from this table still gets a section — naming it and saying
 * there is no guidance beats the silence that shipped for six rounds.
 *
 * @type {Record<string, string[]>}
 */
export const CHECK_GUIDANCE = {
  'property-coverage': [
    'Most often AWS RE-ADDED a property a provider had written off with a',
    '`bogusTolerated` rationale in `tests/fixtures/cfn-schemas/_todo-backfill.json`.',
    'The rationale said the schema no longer lists it; it does again, so the',
    'rationale is now wrong and retiring it is a judgement.',
    '',
    '```bash',
    'vp test run property-coverage',
    '```',
    '',
    'Delete the stale entry and account for the property normally —',
    '`handledProperties` if the provider wires it, `unhandledByDesign` with a',
    'reason if it does not.',
  ],
  'audit:sdk-attr-coverage:check': [
    'A new READ-ONLY `*Arn` or `*Url` attribute that the provider does not cache',
    'and no `constructAttribute` arm builds (a handler for the type is not enough:',
    'its `default:` hard-fails an ARN-shaped name). A cross-resource `Fn::GetAtt`',
    'reads the cached attribute, so an uncached one hard-fails the resolver rather',
    'than falling back.',
    '',
    '```bash',
    'vp run audit:sdk-attr-coverage:check',
    '```',
    '',
    // VERBATIM the generator's `GAP_REMEDY`, line for line. This is the third
    // of three surfaces stating one remedy, and it is the one that cannot
    // import the constant (a `.mjs` reading a `.ts`), so the binding is a test:
    // `diagnose-schema-refresh.test.ts` asserts the rendered document CONTAINS
    // the normalised constant, which reds on drift from either side. An earlier
    // revision let this copy paraphrase and watched three phrases instead —
    // review round 5 measured that the constant could then be INVERTED with
    // every phrase intact. Edit both, or neither.
    'Cache the attribute under its exact CFn name in the provider create/update',
    '(via the returned `attributes` map), or add a `constructAttribute` arm (a `case`) for it.',
    'An `SDK_ATTR_ALLOW_LIST` entry (in scripts/gen-sdk-attr-coverage.ts) is the',
    'third option and deliberately the least cheap: it needs a rationale naming',
    'the `create()` line that already mints the value and, for a REAL gap, a',
    'tracking issue.',
    '',
    'The schema `primaryIdentifier` is NOT an answer here, and used to be',
    'offered as one: since issue',
    '[#3324](https://github.com/go-to-k/cdkd/issues/3324) that critic does not',
    'consult the field at all. It names the CLOUD CONTROL identifier, while',
    'every type the critic classifies is Tier 1 and mints its own physical id —',
    'a different value or a `|`-joined composite for many of the types it',
    'applied to — the live figures are in docs/_generated/sdk-attr-coverage.json.',
    '',
    'The same check also fails on a `primaryIdentifier` member the GetAtt',
    'physical-id fallback serves (go-to-k/cdkd#8241): one of a multi-member',
    'identifier, or a single-member one not in',
    '`scripts/getatt-served-identifier-unmeasured-baseline.txt`. Record it in the',
    'provider, add a resolver arm, or measure it against CloudFormation and list',
    'it in `src/deployment/intrinsic-resolver/getatt-refusals.ts`.',
  ],
  'fixture-consumer-tests': [
    'A unit test that reads the schema fixtures directly and asserts something',
    'about their contents. Most assert that a type has no SDK-unwired',
    'property — zero headroom, so one writable property AWS adds to that type',
    'reds CI while the coverage check absorbs the same addition. The rest assert',
    'a specific rule or subfield list still matches the capture.',
    '',
    '```bash',
    'vp test run \\',
    '  mutually-exclusive-properties \\',
    '  ecs-deployment-configuration-subfield \\',
    '  apigatewayv2-integration-props \\',
    '  apigatewayv2-stage-route-props \\',
    '  appsync-graphqlapi-config-props \\',
    '  appsync-resolver-datasource-props \\',
    '  ecs-service-config-props \\',
    '  docdb-provider-restore-5628 \\',
    '  positional-list-classification',
    '```',
    '',
    'Read what it names and decide whether the rule or the assertion is what AWS',
    'just invalidated. That command is the workflow\'s own filter list, fenced',
    'equal to it line by line — a narrower one comes back GREEN over a real red,',
    'which is how this row was wrong for a round, twice.',
  ],
  'audit:enrichment-coverage:check': [
    'A new computed attribute on a pure Cloud-Control type that',
    '`enrichResourceAttributes` does not populate — the silent-drop class on the',
    'READ side.',
    '',
    '```bash',
    'vp run audit:enrichment-coverage:check',
    '```',
    '',
    'Add the attribute to that type\'s `case` in',
    '`src/provisioning/cloud-control/enrich.ts`, or allow-list it with a',
    'rationale if AWS does not return it.',
  ],
  'sdk-wire-coverage': [
    'The differential wire suites (`tests/unit/provisioning/sdk-wire-coverage*.test.ts`)',
    'read each type\'s nested and create-only paths from the fixtures. The usual red',
    'is a NESTED key AWS added under a top-level property an SDK provider handles:',
    'every nested path the schema lists must be carried by one of the type\'s wire',
    'bags, so a new one fails until someone decides whether the provider delivers',
    'it. The paths the log named are listed under this heading. A changed',
    'create-only path is another cause: it moves which update probes run. A changed',
    '`type` or `enum` is the third: every bag value must be one the schema admits,',
    'so a value it no longer admits fails until the bag changes or a `schemaExempt`',
    'entry gives the reason a template still carries it.',
    '',
    '```bash',
    'vp test run sdk-wire-coverage',
    '```',
    '',
    'For each new path, wire it in the provider and add it to a bag of that type\'s',
    'case (`tests/unit/provisioning/sdk-wire-cases*.ts`), or add a `nestedExempt`',
    'entry there with the reason no bag can carry it. When the current AWS SDK',
    'client does not model the member, declare the path in',
    '`src/provisioning/sdk-unmodelled-nested-paths.ts` instead: a template carrying',
    'it then routes through Cloud Control, which delivers it.',
  ],
  'audit:stateful-candidates:check': [
    'A type in the refreshed create-only capture has no stateful verdict: it is',
    'new, or gained its first create-only property, or a data-bearing signal now',
    'fires on a baselined type (go-to-k/cdkd#8241). Offline, no AWS:',
    '',
    '```bash',
    'vp run audit:stateful-candidates:check',
    '```',
    '',
    'Decide each type the output names by the rule in `NOT_GUARDED`\'s header',
    '(`scripts/audit-stateful-candidates.ts`): add it to `STATEFUL_TYPES` (and',
    '`docs/cli-deploy-safety.md`) or to `NOT_GUARDED` with its reason. Never add',
    'it to `scripts/stateful-unreviewed-baseline.txt`, which only shrinks.',
  ],
  'registry-population-tests': [
    'A registry capture (`tests/fixtures/cfn-registry-*.json`) changed under a',
    'measurement or a decision taken over it. These suites hold each type of the',
    'CURRENT capture to a measured row, so a new type or a changed list fails',
    'until it is measured again (go-to-k/cdkd#8095).',
    '',
    '```bash',
    'vp test run \\',
    '  top-level-required-population \\',
    '  undeclared-and-nested-required-population \\',
    '  preflight-verdict-population-8241 \\',
    '  cc-handler-name-first-letter-8086 \\',
    '  cc-handler-un-named-create-8071 \\',
    '  registry-spec-completeness-8241',
    '```',
    '',
    'Re-run the measure script the failing suite names (AWS credentials, us-east-1;',
    'change sets only, nothing is created), then `vp run gen:all-matrices`:',
    '`scripts/measure-top-level-required.ts` for the top-level required list,',
    '`scripts/measure-undeclared-and-nested-required.ts` for top-level properties,',
    'nested required lists and closed objects, `scripts/measure-property-shape.ts`',
    'for property shapes. A new optional-name row has no script: decide it in',
    '`cc-handler-name-first-letter-8086.test.ts`, and record one live un-named',
    'create in `tests/fixtures/cc-handler-un-named-create-ledger.json`',
    '(`cc-handler-un-named-create-8071.test.ts`). Which capture each script reads:',
    '`docs/schema-refresh-runbook.md`, "A registry capture changed".',
    'A new or changed row us-east-1 does not recognise, and a new or changed',
    'combinator or orphan nested-required path, an unsent site of a `notValidated`',
    'type, or a property-shape path other than the probed one, fail',
    '`preflight-verdict-population-8241`.',
    'Measure what a change set can reach; a line goes into',
    '`scripts/preflight-unmeasured-baseline.txt` only for an entry no measurement',
    'reaches today, raising its ceiling in a reviewed PR (go-to-k/cdkd#8241).',
    '`registry-spec-completeness-8241` fails when a type, top-level property or closed',
    'nested member of `@aws-cdk/aws-service-spec` is missing from the captures. Find',
    'why: a refresh script filtering it out, or a type offered only in a region outside',
    '`FALLBACK_REGIONS` (`scripts/refresh-registry-create-only-paths.ts`), is fixed at',
    'that cause; an entry every regional bundle dropped gets a `SPEC_ONLY` reason in',
    '`scripts/registry-spec-gap.ts`. A line of `scripts/registry-spec-gap-baseline.txt`',
    'is only for an entry a later refresh clears (the us-east-1 schema behind other',
    'regions), raising its `# Ceiling:` line in a reviewed PR.',
  ],
};


/**
 * How many things in this refresh need a human decision.
 *
 * This is the SAME predicate the report's "additions only" line is written
 * from — `renderDiagnosis` calls it rather than restating the condition — so
 * the count a PR is marked with and the prose inside that PR cannot disagree.
 * The pair had to be one function rather than two agreeing ones: the condition
 * has six terms and two of them (`nestedKeyUnparsed`, `unreadable`) are the
 * ones a second copy forgets, since neither renders a `### … a decision is
 * needed` heading of its own — an unparsed checker log and an unreadable
 * fixture are decisions with no section to remind a reader they exist.
 *
 * The unit is ITEMS OF WORK, not properties: `removed` is per-TYPE, so a type
 * losing three properties counts once, because it is settled by one judgement.
 *
 * Both checker verdicts are part of the condition, not just the sections below
 * it: a checker that failed is the one state where "additions only" is a
 * confident WRONG answer rather than a gap. `propertyCoverageFailed` was the
 * sibling left out — its status was discarded by the workflow, so a red
 * `property-coverage` rendered as clean, on the ordinary refresh shape.
 *
 * @param {Pick<DiagnosisInput, 'removed' | 'divergences'> &
 *   Partial<Pick<DiagnosisInput,
 *     'nestedKeyUnparsed' | 'failedChecks' | 'unreadable' | 'pendingSdkBump' |
 *     'identifierChanges'>>} input
 * @returns {number}
 */
export function countDecisions({
  removed,
  divergences,
  nestedKeyUnparsed = false,
  failedChecks = [],
  unreadable = [],
  pendingSdkBump = [],
  identifierChanges = [],
}) {
  return (
    removed.length +
    divergences.length +
    // Per TYPE, the same unit as `removed`: one flipped `primaryIdentifier` is
    // one judgement, however many property names the array holds. Added by
    // issue [#3327](https://github.com/go-to-k/cdkd/issues/3327), and it is the
    // one term NO check can red — `schema-refresh-decision-ci-coverage.test.ts`
    // carries the entry saying so and why.
    identifierChanges.length +
    // Counted per BUMP, not per divergence: `partitionPendingSdkBump` moves a
    // finding here only once the published client is known to declare the
    // member, so what is left to do is merge one dependency bump however many
    // findings ride on it. Several findings CAN share one client — go-to-k/cdkd#2784
    // carried four on `@aws-sdk/client-glue` — and how often that happens is
    // not measured here, so do not write a frequency word into this comment.
    pendingBumpGroups(pendingSdkBump).length +
    (nestedKeyUnparsed ? 1 : 0) +
    failedChecks.length +
    unreadable.length
  );
}

/**
 * Drop from `removed` every property the tolerance file already SETTLES, so the
 * decision count describes work a reader can actually do.
 *
 * Membership is read off the `bogusTolerated` MAP — the same input
 * `classifyCoverage` decides `bogus` from — and deliberately NOT off this
 * cycle's `written` list. The two are not the same set, and taking the smaller
 * one counted a decision nothing could act on (issue
 * [#3005](https://github.com/go-to-k/cdkd/issues/3005)).
 *
 * `writeAutoTolerated` SKIPS a property whose entry is already there
 * (`already !== undefined` → `continue`), so it lands in neither `written` nor
 * `escalated` — the behaviour `diagnose-schema-refresh.test.ts` pins as
 * "Skipped outright". Subtracting `written` alone therefore left an
 * ALREADY-tolerated removal in the count while `property-coverage` stayed
 * GREEN, so the pull request was titled "1 decision needed" over a property
 * whose rationale is committed, with no check red and nothing for a reader to
 * do. A decision class that merges cleanly is the shape #3005 calls worse than
 * a red one, and this was its one live instance.
 *
 * Reachable on the standing bot pull request with nothing unusual: AWS adds a
 * name that is in `bogusTolerated` (the coverage test's staleness arm reds that
 * cycle, by design), AWS drops it again, and now HEAD carries the name while
 * the working tree does not. Measured 2026-09-12, 12 of the file's 13 entries
 * name a property the generated `handled` map declares — so 12 names are one
 * add/remove pair away from it.
 *
 * Reading the FILE also KEEPS the protection the caller's `written` cross-check
 * was added for rather than weakening it: a `written` claim the branch does not
 * carry is still excluded, because the file is what is consulted either way.
 *
 * BOTH halves are returned, and that is not a convenience. Subtracting alone
 * made the settled removal render NOWHERE: `writeAutoTolerated` skipped it, so
 * it is in no `written` list and gets no "the job settled this" section, and
 * with it gone from `removed` the report said "additions only" over a property
 * AWS had actually removed. Trading a wrong decision for an invisible removal
 * is not a fix. The caller renders `settled` in its own section.
 *
 * What that section does NOT carry is the RENAME hint: `settled` is name +
 * rationale, and the hint is rendered from the `removed` loop. That is a
 * deliberate bound rather than an oversight — a property with a standing
 * tolerance has already been judged, and re-offering a rename candidate for it
 * would re-open a settled question every cycle.
 *
 * `settledThisCycle` is what keeps the report from saying two things about one
 * property. The workflow runs `Settle the removals…` BEFORE `Diagnose`, and
 * that step WRITES into the very file read here — so by diagnosis time the map
 * already contains this cycle's own writes, and every auto-settled property
 * would otherwise appear both in the job-settled section and in the standing
 * one, whose prose says "written by an earlier cycle or by hand, not by this
 * run". That is the designed happy path rather than a corner: the rule file
 * measures 73% of declared properties as auto-settleable.
 *
 * @param {ReadonlyArray<import('./diagnose-schema-refresh.d.mts').RemovedEntry>} removed
 * @param {Record<string, Record<string, string> | undefined> | undefined} bogusTolerated the
 *   tolerance file's `bogusTolerated` map; `{}` when the file is absent, which
 *   settles nothing and so over-counts — the safe direction.
 * @param {ReadonlyArray<{resourceType: string, property: string}>} [settledThisCycle]
 *   what THIS run wrote (the `written` record). Subtracted from `settled` only,
 *   never from the count: it is settled either way, it simply belongs in the
 *   other section.
 * @returns {{remaining: import('./diagnose-schema-refresh.d.mts').RemovedEntry[],
 *   settled: Array<{resourceType: string, property: string, rationale: string}>}}
 *   `remaining` is the entries minus settled properties, emptied ones dropped —
 *   what the count is taken over. `settled` carries each property settled by a
 *   STANDING entry, with the rationale the file holds for it, so the report can
 *   show what was removed and why nobody has to look at it.
 */
export function partitionSettledRemovals(removed, bogusTolerated, settledThisCycle = []) {
  // Looked up two levels deep in the map rather than through a flattened
  // `type|property` key set: this is the same `?.[type]?.[property] !==
  // undefined` test `writeAutoTolerated` and `classifyCoverage` already use, so
  // all three agree on what SETTLED means, and there is no separator that has
  // to be chosen not to collide with a name.
  /** @type {Array<{resourceType: string, property: string, rationale: string}>} */
  const settled = [];
  const remaining = removed
    .map((e) => ({
      ...e,
      properties: e.properties.filter((p) => {
        const rationale = bogusTolerated?.[e.resourceType]?.[p];
        // A non-STRING value is not a settlement. The file is hand-edited by
        // design, `classifyCoverage` reads only `Object.keys` so a `"Prop": null`
        // typo is GREEN on CI, and the value reaches `renderDetail`, which calls
        // `.replace` on it — killing the diagnosis before the report is written,
        // the outcome the tolerance-read catch two screens up exists to prevent.
        // Treated as unsettled: the property stays COUNTED, the over-count
        // direction, and the report still renders.
        if (typeof rationale !== 'string') return true;
        // Settled either way — it leaves `remaining` and so leaves the count.
        // It only stays OUT of `settled` when this run wrote the entry, because
        // the job-settled section already renders it with its own rationale.
        const byThisRun = settledThisCycle.some(
          (w) => w.resourceType === e.resourceType && w.property === p
        );
        if (!byThisRun) settled.push({ resourceType: e.resourceType, property: p, rationale });
        return false;
      }),
    }))
    .filter((e) => e.properties.length > 0);
  return { remaining, settled };
}

/**
 * Apply {@link classifyRemovedProperty} to every removed-but-declared property,
 * writing the settled ones into `_todo-backfill.json`'s `bogusTolerated` block
 * and returning what happened for the report to render.
 *
 * The file is rewritten in place with `JSON.stringify(…, null, 2)`, which is the
 * shape the generator already writes, so a cycle that settles nothing produces a
 * byte-identical file and no commit noise.
 *
 * Existing entries are NEVER overwritten. A rationale already there was written
 * by a human about the same property, and the automatic one would replace a
 * considered sentence with a template — the fold that the umbrella campaign's
 * own history is a warning about.
 *
 * @param {import('./diagnose-schema-refresh.d.mts').RemovedEntry[]} removed
 * @param {Map<string, string>} providerFiles
 * @param {string} [repoRoot]
 * @param {import('./diagnose-schema-refresh.d.mts').EvidenceDeps} [deps] The evidence
 *   helpers. Defaults to the LOADED ones and refuses when nothing loaded them; tests
 *   inject doubles here instead. Not `unknown`: the declaration file argues at its own
 *   `EvidenceDeps` that `unknown` is too weak to be worth declaring.
 * @returns {{ written: Array<{ resourceType: string, property: string, rationale: string }>,
 *   escalated: Array<{ resourceType: string, property: string, reason: string }> }}
 */
export function writeAutoTolerated(
  removed,
  providerFiles,
  repoRoot = REPO_ROOT,
  // Resolved at CALL time, not at module load: see `loadEvidenceDeps`. Tests
  // that inject doubles never reach the loader; the CLI loads before `main()`.
  deps = requireEvidenceDeps()
) {
  const written = [];
  const escalated = [];
  /** The type's properties as the refreshed fixture now lists them. */
  const currentSchemaProperties = (resourceType) => {
    const file = join(
      repoRoot,
      'tests/fixtures/cfn-schemas',
      `${resourceType.replace(/::/g, '-')}.json`
    );
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return Array.isArray(parsed.properties) ? parsed.properties : [];
    } catch {
      return [];
    }
  };
  const path = join(repoRoot, 'tests/fixtures/cfn-schemas/_todo-backfill.json');
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  doc.bogusTolerated ??= {};

  for (const entry of removed) {
    for (const property of entry.properties) {
      const already = doc.bogusTolerated[entry.resourceType]?.[property];
      if (already !== undefined) continue;
      // A broken provider or a malformed fixture must not take down the refresh
      // it is describing — the same rule `sdkVersionLag` states for itself. An
      // unclassifiable property escalates, which is where it would have gone.
      let verdict;
      try {
        // Resolved INSIDE the try. Hoisted out of it, this `readFileSync` on the
        // provider path threw uncaught for an unreadable provider — aborting the
        // refresh AFTER the fixtures had already been rewritten, which is the
        // one outcome the catch exists to prevent.
        const client = clientsForType(
          entry.resourceType,
          sdkClientVersions(providerFiles.get(entry.resourceType), repoRoot)
        ).find((r) => r.matched)?.client;
        verdict = classifyRemovedProperty({
          property,
          client,
          providerRelPath: providerFiles.get(entry.resourceType),
          renameCandidates: entry.renameCandidates?.[property] ?? [],
          // The cross-cycle half: names the type's CURRENT schema already
          // carries that pair with this one. A rename split across two days
          // leaves no addition in this delta at all.
          schemaRenameCandidates: pairRenames(
            property,
            currentSchemaProperties(entry.resourceType)
          ),
          typedMember: deps.typedSdkMember,
          wires: deps.providerWiresProperty,
          repoRoot,
        });
      } catch (err) {
        verdict = {
          auto: false,
          reason: `the evidence could not be read (${
            err instanceof Error ? err.message : String(err)
          }), so nothing is concluded about this property`,
        };
      }
      if (!verdict.auto) {
        escalated.push({ resourceType: entry.resourceType, property, reason: verdict.reason });
        continue;
      }
      doc.bogusTolerated[entry.resourceType] ??= {};
      doc.bogusTolerated[entry.resourceType][property] = verdict.rationale;
      written.push({ resourceType: entry.resourceType, property, rationale: verdict.rationale });
    }
  }

  if (written.length > 0) writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
  return { written, escalated };
}

/**
 * Whether the refresh job may settle a removed-but-declared property itself, or
 * must hand it to a human.
 *
 * The default is the HUMAN, and every clause below only narrows what escapes
 * that. This file's own reasoning at `renderDiagnosis` is why: the silencing
 * option is always available and always turns CI green, so a rule choosing
 * automatically under uncertainty converges on it and disables the check that
 * caught the problem. What makes an automatic answer defensible here is that it
 * is not a judgement under uncertainty at all — it is two structural facts, both
 * read from the checkout:
 *
 * - the type's OWN service client declares a member of that name, so the SDK
 *   call cdkd makes still carries the field; and
 * - the provider actually reads it off the template or writes it onto a request,
 *   so deleting the declaration would make the coverage checker under-report a
 *   property cdkd genuinely sends.
 *
 * When both hold, "keep sending it" is the only answer either fact permits, and
 * the human was being asked to restate them. When either fails the remedy is a
 * behaviour change — deleting provider wiring — and that stays a human's.
 *
 * **A rename candidate escapes the rule entirely, however strong the evidence.**
 * A rename appears as a removal plus an addition on the same type, and the SDK
 * keeps the OLD name for backward compatibility — so both facts above hold for
 * a property whose correct fix is repointing the declaration at the new name.
 * Tolerating it would mark the PR "no decision needed" and bury the new name in
 * the backfill list. `AWS::AutoScaling::AutoScalingGroup.DefaultCooldown` is the
 * live example: its type's schema already carries `Cooldown`, and a hand-written
 * note on the tolerance file says CFn spells the same field that way. The
 * pairing is found against the CURRENT schema as well as this delta, because
 * that rename landed across two cycles and `pairRenames` alone sees only one.
 *
 * @param {object} input
 * @param {string} input.property
 * @param {string | undefined} input.client the type's own SDK client package
 * @param {string | undefined} input.providerRelPath
 * @param {readonly string[]} input.renameCandidates additions on the same type
 *   whose spelling extends or is extended by this name
 * @param {readonly string[]} [input.schemaRenameCandidates] names ALREADY in the
 *   type's current schema that pair with this one — the cross-cycle half, which
 *   `renameCandidates` alone cannot see
 * @param {typeof import('./offline-property-evidence.ts').typedSdkMember} input.typedMember
 * @param {typeof import('./offline-property-evidence.ts').providerWiresProperty} input.wires
 * @param {string} [input.repoRoot]
 * @returns {{ auto: false, reason: string } | { auto: true, rationale: string }}
 */
export function classifyRemovedProperty({
  property,
  client,
  providerRelPath,
  renameCandidates,
  schemaRenameCandidates = [],
  typedMember,
  wires,
  repoRoot,
}) {
  // Rename candidates from THIS delta and from the type's CURRENT schema, and
  // the second source is not belt-and-braces. `pairRenames` sees only what the
  // same refresh added, so a rename split across two cycles escapes it — and
  // the commit that first shipped this rule cited an example that is exactly
  // that shape: `AWS::AutoScaling::AutoScalingGroup` already carries `Cooldown`
  // in the committed fixture while `DefaultCooldown` is the removal, so the
  // addition landed on an earlier day. At a daily cadence a split rename is the
  // NORMAL case, not the corner one, and `property-coverage`'s staleness check
  // cannot clear it later: that fires when AWS re-adds the SAME name.
  const allCandidates = [...new Set([...renameCandidates, ...schemaRenameCandidates])];
  if (allCandidates.length > 0) {
    return {
      auto: false,
      reason:
        `${allCandidates.map(renderName).join(', ')} on the same type ${
          allCandidates.length === 1 ? 'extends or is extended by' : 'extend or are extended by'
        } this name, so this may be a RENAME — and the SDK keeps the old name either way, which ` +
        'is exactly why the evidence cannot settle it',
    };
  }
  if (client === undefined) {
    return {
      auto: false,
      reason: "could not determine this type's own SDK client, so there is nothing to ask",
    };
  }
  const typed = typedMember(property, client, repoRoot);
  if (typed === undefined) {
    return {
      auto: false,
      reason:
        `\`${client}\` declares no member of this name, so the SDK call cdkd makes no longer ` +
        'carries the field — retiring the declaration is a behaviour change and stays yours',
    };
  }
  const wired = wires(property, providerRelPath, repoRoot);
  if (wired === undefined) {
    return {
      auto: false,
      reason:
        'no `properties[...]` read of this name was found, which means the evidence COULD NOT ' +
        'DETERMINE whether the provider sends it — not that it does not. Table-driven wiring ' +
        '(a shorthand key in a lookup map, indexed by a loop variable) is invisible to this ' +
        'check, and `AWS::SQS::Queue` delivers `DelaySeconds` exactly that way. Look before ' +
        'deleting anything',
    };
  }
  const where = typed.interfaces.slice(0, 3).join(', ');
  // The EARLIEST site by line, not `sites[0]`: they are `path:line` strings, so
  // a plain sort puts `:1123` before `:987` and the rationale quotes an
  // arbitrary one.
  const site = [...wired.sites].sort(
    (a, b) => Number(a.split(':').pop()) - Number(b.split(':').pop())
  )[0];
  return {
    auto: true,
    rationale:
      `AWS removed this from the CFn schema, but \`${client}\` still declares it as a member ` +
      `of ${where}${typed.spelling === 'lowerFirst' ? ' (under its lower-initial spelling, which several services use)' : ''}, ` +
      `and the provider wires it at ${site}. cdkd calls the SDK directly, so the value still ` +
      `reaches AWS; deleting the declaration would only make the coverage checker under-report ` +
      `a property cdkd sends. Written automatically by the schema refresh job.`,
  };
}

/**
 * Render the Markdown appended to the pull-request body.
 *
 * It NAMES what fired, where, and what the SDK says about it — then stops.
 *
 * The stopping point is narrower than it first looks, and the earlier framing
 * of it here was wrong: "the tiebreaker is in neither model" ignored that AWS
 * publishes a THIRD description, the SDK, which this repo already reads. So the
 * research IS largely mechanical and is now done above; what is left to a human
 * is confirmation plus the cases the evidence cannot separate — a rename looks
 * exactly like a removal at the name level (hence this repo's hand-maintained
 * rename maps), and `definition-member-missing` cannot tell "unsupported" from
 * "the installed SDK lags the service".
 *
 * The reason to stop there is the asymmetry rather than the ambiguity: the
 * silencing option (`bogusTolerated`, `NESTED_KEY_ALLOW_LIST`) is always
 * available and always turns CI green, so anything choosing automatically under
 * UNCERTAINTY converges on it — disabling the very check that caught the
 * problem, silently.
 *
 * That argument is about uncertainty, and it is why the job now settles exactly
 * the cases that have none. {@link classifyRemovedProperty} writes a
 * `bogusTolerated` entry only when two structural facts hold together — the
 * type's own SDK client declares a member of the name, and the provider wires
 * the property rather than merely listing it — and refuses outright when the
 * same refresh added a name that could be a rename, where both facts hold and
 * still settle nothing. Where a judgement remains, the evidence shortens the
 * human's work and does not change who accepts the risk.
 *
 * The input shape lives in the sibling `.d.mts` and is named here rather than
 * restated field by field: the per-field `@param` list was a second copy, and
 * it went stale twice — silently, since nothing in CI type-checks `scripts/**`.
 *
 * @param {DiagnosisInput} input
 * @returns {string}
 */
export function renderDiagnosis(input) {
  const {
    removed,
    writableAdded,
    readOnlyAddedCount = 0,
    divergences,
    nestedKeyUnparsed = false,
    failedChecks = [],
    wireMissingNested = [],
    unreadable = [],
    autoTolerated = [],
    alreadyTolerated = [],
    autoEscalated = [],
    pendingSdkBump = [],
    unresolvedSdkLag = [],
    identifierChanges = [],
    skipped,
    sdkLag,
  } = input;
  const lines = ['## What changed, and what needs a decision', ''];

  const decisionTotal = countDecisions({
    removed,
    divergences,
    nestedKeyUnparsed,
    failedChecks,
    unreadable,
    pendingSdkBump,
    identifierChanges,
  });
  if (decisionTotal === 0) {
    // "additions only" is FALSE whenever a removal was SETTLED — AWS did remove
    // something, it just needs no judgement. BOTH no-decision sections count:
    // keying on `alreadyTolerated` alone left the sentence contradicting the
    // job-settled section, which is the one the 73% figure says is the common
    // path. The sections below list them; this sentence must not contradict
    // either.
    lines.push(
      alreadyTolerated.length > 0 || autoTolerated.length > 0
        ? 'Nothing in this refresh needs a decision. AWS did remove a property the provider ' +
            'declares, but it is already settled — see the section(s) below.'
        : 'Nothing in this refresh needs a decision — additions only.',
      ''
    );
  } else {
    lines.push(
      `**${decisionTotal} ${decisionTotal === 1 ? 'decision needs' : 'decisions need'} your ` +
        `call**, labelled **D1**\u2013**D${decisionTotal}** below. They are spread across ` +
        'sections because they arrive from different checks; the labels run straight through ' +
        'so the count in the title can be reached from the body.',
      ''
    );
  }

  // One running label per decision, ACROSS sections. Per-section numbering
  // restarts and cannot be counted up to the total in the title, which is the
  // only number a reader sees first — the PR that motivated this said
  // "5 decisions needed" over four divergences and one failed check in two
  // differently-shaped sections, and nothing in the body let a reader reach 5.
  //
  // Incremented at exactly the sites `countDecisions` counts, and the suite
  // pins the last label against that total: a section that stops labelling, or
  // one that labels something the count does not include, is a body that
  // disagrees with its own title.
  let decisionSeq = 0;
  const D = () => `**D${++decisionSeq}.** `;

  if (autoTolerated.length > 0) {
    lines.push(
      `### Properties AWS removed that the job SETTLED itself (${autoTolerated.length}) — no decision needed`,
      '',
      'Each was removed from the CFn schema while the provider still declared it, and two',
      'structural facts settled it without a judgement: the type\'s own SDK client still',
      'declares a member of that name, and the provider actually wires the property rather',
      'than only listing it. cdkd calls the SDK directly, so the value still reaches AWS.',
      '',
      'They are listed here rather than folded into the diff silently — an automatic write',
      'to a tolerance file is the thing most worth auditing, and it is reversible: delete the',
      'entry and the next cycle reports the property as needing a decision again.',
      ''
    );
    for (const w of autoTolerated) {
      lines.push(`- ${renderName(w.resourceType)}: ${renderName(w.property)}`);
      lines.push(`  - ${renderDetail(w.rationale)}`);
    }
    lines.push('');
  }

  if (alreadyTolerated.length > 0) {
    // A SEPARATE section from the one above, not an append to it. That one's
    // prose says the job settled these itself, on two structural facts, in THIS
    // cycle — none of which is true of an entry a human or an earlier cycle
    // wrote, so folding them together would make a correct paragraph describe
    // the wrong thing.
    //
    // It exists because subtracting these from the count (issue
    // go-to-k/cdkd#3005) removed them from the report entirely: the removal
    // rendered nowhere and the body said "additions only" over a property AWS
    // really had removed. No decision is needed, but a removal a reader cannot
    // see is how a wrong standing rationale survives forever.
    lines.push(
      `### Properties AWS removed that a STANDING tolerance already settles (${alreadyTolerated.length}) — no decision needed`,
      '',
      'Each was removed from the CFn schema while the provider still declares it, and',
      '`_todo-backfill.json` already carries a rationale for that declaration — written by an',
      'earlier cycle or by hand, not by this run. `property-coverage` is green for them, so',
      'nothing here is outstanding.',
      '',
      'They are listed because the removal is real and the rationale is the only thing',
      'standing in for a decision. If one no longer convinces you, delete the entry: the next',
      'cycle reports the property as needing a decision again.',
      ''
    );
    for (const t of alreadyTolerated) {
      lines.push(`- ${renderName(t.resourceType)}: ${renderName(t.property)}`);
      lines.push(`  - ${renderDetail(t.rationale)}`);
    }
    lines.push('');
  }

  if (autoEscalated.length > 0) {
    lines.push(
      `### Why the job did NOT settle these (${autoEscalated.length})`,
      '',
      'The evidence is stated so you can disagree with it. Each line says which of',
      'the three tests failed, and none of them concludes anything about the',
      'property — "no wiring found" in particular means the check could not see it,',
      'not that the provider does not send it.',
      ''
    );
    for (const e of autoEscalated) {
      lines.push(`- ${renderName(e.resourceType)}: ${renderName(e.property)}`);
      lines.push(`  - ${renderDetail(e.reason)}`);
    }
    lines.push('');
  }

  if (identifierChanges.length > 0) {
    lines.push(
      `### Types whose \`primaryIdentifier\` CHANGED (${identifierChanges.length}) — a decision is needed`,
      '',
      'AWS re-declared which property (or properties) identify the resource. This',
      'is neither an addition nor a removal, so nothing else in this report sees',
      'it, and no check reddens for the ORDINARY flip — one that moves a',
      'classification without creating a pure-CC gap. (A flip that DID create',
      'one reddens the latent-gap arm of `audit:enrichment-coverage:check`, and',
      'would be counted twice.) The 2026-09-17 refresh reported exactly this as',
      'a clean, no-decision cycle and silently dropped a coverage row',
      '(issue [#3327](https://github.com/go-to-k/cdkd/issues/3327)). The literal',
      'verdict phrase is deliberately NOT repeated here: it belongs to the',
      'summary line alone, which several suites assert the absence of.',
      '',
      'The audience is CLOUD CONTROL routing, not the SDK provider. On the CC',
      'path the physical id IS this value, so a flip changes which attribute',
      '`Fn::GetAtt` resolves through the fallback and how',
      '`gen-enrichment-coverage` classifies the type. cdkd\'s own SDK provider',
      'mints its physical id independently and is NOT governed by this field —',
      'issue [#3324](https://github.com/go-to-k/cdkd/issues/3324) removed the one',
      'critic that had assumed otherwise, so do not read a flip here as a',
      'statement about `create()`.',
      '',
      'What to decide: whether the new identifier is what cdkd should address the',
      'resource by on the CC path, and whether any enrichment classification that',
      'moved with it is still right.',
      ''
    );
    for (const change of identifierChanges) {
      const renderList = (/** @type {string[]} */ names) =>
        names.length === 0 ? '_(none)_' : names.map((n) => renderKey(n)).join(', ');
      lines.push(
        `#### ${D()}${renderName(change.resourceType)}`,
        '',
        `- was: ${renderList(change.before)}`,
        `- now: ${renderList(change.after)}`,
        ''
      );
    }
  }

  if (removed.length > 0) {
    lines.push(
      `### Properties AWS removed (${removed.length}) — a decision is needed`,
      '',
      'Each was in the previous snapshot, is not in this one, AND is declared by',
      'the provider — so the declaration is now bogus. Removals nothing declares',
      'are not listed: they change nothing.',
      ''
    );
    for (const entry of removed) {
      // One decision per TYPE, which is the unit `countDecisions` uses: a type
      // losing three properties is settled by one judgement.
      lines.push(`- ${D()}${renderName(entry.resourceType)}`);
      for (const property of entry.properties) {
        const candidates = entry.candidates[property] ?? [];
        const where =
          candidates.length > 0
            ? `declared near ${candidates.map((c) => `\`${c}\``).join(', ')}`
            : entry.providerPath
              ? `not found in \`${entry.providerPath}\` — the declaration may sit outside ` +
                'the block scanned for this type'
              : 'the provider serving this type could not be determined';
        lines.push(`  - ${renderName(property)} — ${where}`);

        // A RENAME shows up as a removal and an addition on the SAME type in
        // the SAME refresh, and both sides are in hand — so say so rather than
        // leaving the reader to spot it. This is the single most decisive
        // signal in the report when it fires.
        //
        // Re-checked against `writableAdded` HERE rather than trusted from the
        // caller: a declaration cannot be pointed at a READ-ONLY property, so a
        // rename claim naming one is advice that cannot be followed. The caller
        // already filters, and that filter had no pin — swapping its argument
        // for the unfiltered `added` list left every case green. Checking it
        // where both sides are in hand closes the class whatever the caller
        // passes.
        const settableHere = new Set(
          writableAdded.find((w) => w.resourceType === entry.resourceType)?.properties ?? []
        );
        const renames = (entry.renameCandidates?.[property] ?? []).filter((r) =>
          settableHere.has(r)
        );
        if (renames.length > 0) {
          lines.push(
            `    - **Possibly a RENAME**: this refresh also ADDED ` +
              `${renames.map(renderName).join(', ')} to the same type. That is a ` +
              'name-similarity guess, not a finding. The job refuses to settle ' +
              'anything on this type while it stands, and repointing the ' +
              'declaration is a decision only you can make.'
          );
        }

        const sdk = entry.sdk?.[property];
        if (sdk === undefined) {
          lines.push('    - SDK evidence: none — could not determine the client to consult');
        } else if (sdk.modelled) {
          lines.push(
            `    - SDK evidence: \`${sdk.client}\`${
              sdk.version ? ` (${renderKey(sdk.version)})` : ''
            } **still models this name** (case-insensitively), so the API likely ` +
              'still accepts it — leans toward keeping it (`bogusTolerated`)'
          );
        } else {
          lines.push(
            `    - SDK evidence: \`${sdk.client}\`${
              sdk.version ? ` (${renderKey(sdk.version)})` : ''
            } **no longer models this name**, searched case-insensitively across ` +
              `${(sdk.consulted ?? [sdk.client]).length} client(s) — both of AWS's ` +
              'descriptions have dropped it, which leans toward retiring the ' +
              'declaration. A rename would look identical here.'
          );
        }
      }
    }
    lines.push('', ...removedProcedure(removed), '');
  }

  if (pendingSdkBump.length > 0) {
    const groups = pendingBumpGroups(pendingSdkBump);
    lines.push(
      `### SDK bumps that resolve nested-key divergences (${groups.length}) — a decision is needed`,
      '',
      'The nested-key check asks whether a specific SDK INTERFACE declares a',
      'member. For each divergence below the answer is NO in the client installed',
      'here and YES in the one npm publishes today, so the finding is a lockfile',
      'lag rather than a field the service dropped.',
      '',
      '**An action rather than a judgement — but still counted, and still worth',
      'doing promptly.** Until the bump lands the installed client has no member',
      'to carry the value, so the template key does not reach AWS: the live',
      'silent-drop class this job watches. What the job removes is the',
      'INVESTIGATION, not the action, so each bump below is counted once however',
      'many divergences ride on it.',
      ''
    );
    for (const group of groups) {
      const rows = pendingSdkBump.filter(
        (p) => p.client === group.client && p.latest === group.latest
      );
      // Same split as `divergenceProcedure`'s lag lines, and for the same
      // reason: `client` and `latest` are shape-fenced upstream, a version read
      // out of a dependency's own `package.json` is not — `installed` is taken
      // on nothing but `typeof === 'string'` and `sdkModelsMember`'s
      // `sdk.version` on nothing at all — so every one of them goes through
      // `renderKey`. There are FIVE such emission sites, not two: this heading,
      // `divergenceProcedure`'s two lag lines, and the removed-property
      // evidence's two arms. Guarding a subset is a guard that looks present
      // and is not, which is how the first cut of this shipped.
      //
      // `renderKey` is the guard for BUNDLE-derived names and it rejects a
      // scoped package outright (`@` and `/`), which is why the client name is
      // not routed through it while the interface and member names below are.
      // It also rejects `+`, which matters only for the values it is applied to
      // — `installed` here and `sdk.version` in the removed-property evidence.
      // Those never reach `published-sdk-typings.ts`'s version guard, so a `+`
      // arrives here unfiltered and renders as rejected. `group.latest` is the
      // opposite case and is emitted bare for that reason: a group exists only
      // because `publishedModelsDir` accepted that exact string, so it has
      // already passed a shape test — including the `+` this one would refuse.
      // Inert either way today; no AWS SDK release carries build metadata.
      lines.push(
        `#### ${D()}Bump \`${group.client}\` from ${renderKey(group.installed)} to \`${group.latest}\``,
        '',
        `Resolves ${rows.length} ${rows.length === 1 ? 'divergence' : 'divergences'}:`,
        ''
      );
      for (const r of rows) {
        lines.push(
          `- ${renderName(r.resourceType)}: ${renderKey(r.nestedKey)} — ` +
            `${renderKey(r.definition)} declares ${renderKey(r.member)} at \`${group.latest}\``
        );
      }
      lines.push('');
    }
    lines.push(
      '<details><summary>How this was determined</summary>',
      '',
      "The job downloads the published tarball's `dist-types/models` and rebuilds",
      'the same `interface -> members` index the checker itself uses, then re-asks',
      "the checker's own question at the published version.",
      '',
      '**It is not a name search, and that distinction is the mechanism.** The',
      'four `AWS::Glue::Connection` names that motivated this are present in BOTH',
      'the installed and the published client — the finding is about one',
      "INTERFACE's members — so a grep-level \"the newer SDK has it\" would have",
      'contradicted the checker and been wrong.',
      '',
      'Nothing is installed, `--ignore-scripts` is passed, and no fetched file is',
      'executed or imported. A fetch that fails leaves the divergence in the',
      'section below, unsettled.',
      '',
      '</details>',
      ''
    );
  }

  if (divergences.length > 0) {
    lines.push(
      `### Nested-key divergences (${divergences.length}) — a decision is needed`,
      '',
      'Reported by the nested-key check, which reports divergences rather than',
      'staleness, so regenerating will not clear these.',
      ''
    );
    for (const d of divergences) {
      const detail = d.detail ? ` — ${renderDetail(d.detail)}` : '';
      lines.push(
        `- ${D()}${renderName(d.resourceType)}: ${renderKey(d.nestedKey)} [${d.bucket}]${detail}`
      );
    }
    lines.push('', ...divergenceProcedure(divergences, sdkLag, unresolvedSdkLag), '');
  }

  if (nestedKeyUnparsed) {
    // The checker said it failed and this report could not read a finding out
    // of it. Neither throwing the diagnosis away nor calling the refresh clean
    // is honest — both were tried, and the second is the exact silent-clean
    // verdict the whole job exists to prevent.
    lines.push(
      `### ${D()}The nested-key check reported something this report could not read`,
      '',
      'It failed, or dropped findings, without printing lines this parser could',
      'read. That is one of its non-divergence refusals (a stale',
      '`NESTED_KEY_ALLOW_LIST` or `segmentRenames` entry — each a real',
      'decision, and each exactly what a schema refresh causes), a change to',
      'its output format, or a checker that never ran at all (a missing task, a',
      'crash, an OOM kill — the case its exit code is the only evidence of).',
      '**Read that job\u2019s log before merging.** Any nested-key divergences listed',
      'above are the ones that DID parse, so treat that list as incomplete; every',
      'other section is unaffected.',
      '',
      '```bash',
      'vp run audit:nested-key-coverage:check',
      '```',
      ''
    );
  }

  if (failedChecks.length > 0) {
    // A LIST rather than a flag per check, because the flag-per-check shape
    // recurred once per review round: `property-coverage`'s red was discarded
    // for six of them, and closing that left `sdk-attr-coverage` and
    // `enrichment-coverage` — both fixture-driven, both CI-blocking, both
    // reachable by an ordinary schema ADDITION — reporting nothing. The next
    // one is a row in `CHECK_GUIDANCE` and a line in the workflow.
    lines.push(`### CI checks that FAILED (${failedChecks.length}) — a decision is needed`, '');
    for (const check of failedChecks) {
      // `Object.hasOwn`, not a bare lookup: a plain object literal answers for
      // `constructor` / `toString` / `valueOf` with a FUNCTION, which the
      // spread below cannot iterate — collapsing the whole diagnosis to the
      // generic failure line rather than rendering an unknown check.
      const guidance = Object.hasOwn(CHECK_GUIDANCE, check) ? CHECK_GUIDANCE[check] : undefined;
      // `renderKey`, not `renderName`: a task name carries hyphens and
      // `renderName`'s class excludes them, so every heading rendered as the
      // rejection placeholder — the section that exists to say WHICH check
      // failed naming none of them. Identical to the defect one section down,
      // one round earlier. `renderKey` adds its own backticks.
      lines.push(`#### ${D()}${renderKey(check)}`, '');
      lines.push(
        ...(guidance ?? [
          'This report carries no guidance for that check — read its job log.',
          'Whatever it names is NOT covered by the sections below.',
        ]),
        ''
      );
      if (check === 'sdk-wire-coverage' && wireMissingNested.length > 0) {
        // Bundle-derived names, so through the same guards as every other.
        lines.push('Nested paths no wire bag carries:', '');
        for (const { resourceType, paths } of wireMissingNested) {
          lines.push(`- ${renderName(resourceType)}: ${paths.map(renderKey).join(', ')}`);
        }
        lines.push('');
      }
    }
    lines.push(
      '**Anything those checks name is NOT covered by the sections below**,',
      'whichever section it appears in.',
      ''
    );
  }

  if (writableAdded.length > 0) {
    const count = writableAdded.reduce((n, e) => n + e.properties.length, 0);
    lines.push(
      `### Writable properties AWS added (${count}) — no decision needed`,
      '',
      'These already reach AWS: a property the committed snapshot does not know',
      'routes its resource through Cloud Control, so merging is not what delivers',
      'them. They reach the standing backfill issue WHEN THIS MERGES, not now —',
      'that list is regenerated from `main`, so closing this PR leaves it',
      'untouched. Wiring them into an SDK provider is separate work.',
      ''
    );
    for (const entry of writableAdded) {
      lines.push(
        `- ${renderName(entry.resourceType)}: ${entry.properties.map(renderName).join(', ')}`
      );
    }
    lines.push('');
  }

  if (readOnlyAddedCount > 0) {
    // Named even though there is nothing to do, because they ARE visible in the
    // fixture diff and an unexplained change invites a reader to go looking.
    lines.push(
      `### Read-only properties AWS added (${readOnlyAddedCount}) — usually nothing to do`,
      '',
      'AWS computes and returns these, so there is nothing for a provider to send',
      'and they can never be a dropped value. One case is not a no-op, and it is',
      'reachable only this way: a new read-only `*Arn` or `*Url` attribute that no',
      'provider caches and no `constructAttribute` arm builds makes',
      '`audit:sdk-attr-coverage:check` fail, because a cross-resource',
      '`Fn::GetAtt` would find no cached attribute to read. If that',
      'check is red on this PR, the cause is in this list.',
      ''
    );
  }

  if (unreadable.length > 0) {
    // Distinct from "not refreshed": the bundle DID carry these, and this
    // report could not read one side of the comparison. A type in here is
    // absent from the removal and the addition accounting alike, so the
    // sections above are silent about it rather than clean.
    lines.push(
      `### Fixtures this report could not read (${unreadable.length})`,
      '',
      'Neither their removals nor their additions are accounted for above. The',
      'refresh itself is the place to look — a fixture it half-wrote reads like',
      'this here.',
      '',
      // `refresh-cfn-schemas.mjs` writes `AWS::S3::Bucket` as `AWS-S3-Bucket.json`,
      // and `renderName`'s class excludes `-` — so rendering the raw stem put
      // all 134 possible names through the rejection placeholder and the
      // maintainer got a count with no types. Restored to the type spelling,
      // which is also what every other section renders.
      ...unreadable.map(
        (/** @type {string} */ f) =>
          `- ${D()}${renderName(f.replace(/\.json$/, '').replace(/-/g, '::'))}`
      ),
      ''
    );
  }

  if (skipped.length > 0) {
    lines.push(
      '### Not refreshed',
      '',
      'No entry in the public bundle; these keep the authenticated path as their',
      'only refresh route and were left untouched.',
      '',
      ...skipped.map((t) => `- ${renderName(t)}`),
      ''
    );
  }

  lines.push(
    '_What is left here is chosen by you on purpose. Both options in each case turn',
    'CI green and mean opposite things for a user’s template, and the silencing one',
    'always works — so a rule choosing under UNCERTAINTY converges on disabling the',
    'check that caught the problem. What the job settles, it settles on evidence that',
    'leaves one answer: the name is a member of a shape reachable from an operation',
    'INPUT in this type’s own client, the provider READS it off the template, and no',
    'name on the type pairs with it as a possible rename. Absent evidence is never',
    'read as absence — “no wiring found” escalates rather than concluding. See the_',
    '_[CFn schema refresh runbook](https://github.com/go-to-k/cdkd/blob/main/docs/schema-refresh-runbook.md)._'
  );
  return lines.join('\n');
}

/**
 * The writable additions that plausibly ARE this property under a new name.
 *
 * Extracted so the pairing is testable on its own: with it inline in `main()`
 * the only tests possible hand-fed the RESULT to the renderer, which meant
 * reverting the rule to "every addition is a rename" left the whole suite
 * green — the defect the suite claimed to close.
 *
 * Name similarity, deliberately, not equality: a rename is a guess here and the
 * report says so. Read-only additions never reach this function, because a
 * declaration cannot target one.
 *
 * @param {string} property
 * @param {readonly string[]} writableAdded
 * @returns {string[]}
 */
export function pairRenames(property, writableAdded) {
  // PREFIX or SUFFIX, case-sensitively — not substring containment. A short
  // name substring-matches almost anything: `Id` is inside
  // `CapacityProviderConfiguration` (via "Prov-id-er"), so containment told the
  // maintainer an unrelated addition was `Id` renamed. PascalCase makes the
  // ends the meaningful boundaries: `RepositoryId` ends with `Id`,
  // `GeoProximityLocationV2` starts with `GeoProximityLocation`.
  // An empty name matches every addition through `endsWith('')`. Unreachable
  // from a real fixture, and refused rather than left to the caller.
  if (!property) return [];
  return writableAdded.filter(
    (a) =>
      a !== property &&
      (a.startsWith(property) ||
        a.endsWith(property) ||
        property.startsWith(a) ||
        property.endsWith(a))
  );
}

/**
 * A property or type name rendered into Markdown, or a visible refusal.
 *
 * Property names come from the schema bundle, which this job documents as
 * un-checksummable and TLS-trusted only. Interpolated raw into backticks they
 * are Markdown: a crafted key closing the span and opening a heading can forge
 * a "Nothing in this refresh needs a decision" verdict in the PR body AND in
 * the umbrella issue comment — which attacks the human-review half of the very
 * residual the workflow header accepts. Anything outside the character class a
 * real CFn property uses is replaced by a loud marker rather than dropped
 * silently, so a poisoned name is visible instead of merely absent.
 *
 * @param {string} name
 * @returns {string}
 */
export function renderName(name) {
  // `:` is in the class because this renders resource TYPES as well as property
  // names, and `AWS::Service::Type` is the ordinary shape — omitting it
  // rejected every legitimate type in the "Not refreshed" list.
  return /^[A-Za-z0-9.:]+$/.test(name)
    ? `\`${name}\``
    : '**[name rejected: unexpected characters]**';
}


/**
 * A nested key PATH, which is dotted and may carry the `#top` sentinel.
 *
 * Wider than {@link renderName}'s class by exactly the characters a path needs,
 * and no wider: the point is refusing the ones that end a Markdown span or open
 * a link (a backtick, `[`, `]`, `<`, `>`, whitespace).
 *
 * @param {string} key
 * @returns {string}
 */
export function renderKey(key) {
  return /^[A-Za-z0-9._:#-]+$/.test(key)
    ? `\`${key}\``
    : '**[key rejected: unexpected characters]**';
}

/**
 * Free-form checker prose, stripped rather than rejected.
 *
 * Unlike a name this has no shape to validate against, and it is repo-derived
 * (SDK model member names) rather than bundle-derived — so the treatment is to
 * remove the characters that could break out of the line, not to refuse the
 * whole string. It already arrives carrying backticks the checker wrote.
 *
 * @param {string} text
 * @returns {string}
 */
export function renderDetail(text) {
  return text.replace(/[`<>[\]()|\\\r\n]/g, '').trim();
}

/**
 * The steps that actually settle a removed-property case.
 *
 * Written as commands rather than as advice: a report that classifies without
 * saying what to run has not handed the work over, it has handed over a
 * question. Each line is something the reader can paste.
 *
 * @param {RemovedEntry[]} removed
 * @returns {string[]}
 */
function removedProcedure(removed) {
  const first = removed[0];
  const type = first?.resourceType ?? 'AWS::Service::Type';
  const property = first?.properties[0] ?? 'PropertyName';
  return [
    '<details><summary>How to settle these</summary>',
    '',
    '1. If a **RENAME** is flagged above it is a NAME-SIMILARITY guess, not a',
    '   finding — confirm with step 2 before repointing the declaration.',
    '2. The question is whether the SDK CALL still carries the field, because',
    '   that is what cdkd makes — a removal reaching this section is about an SDK',
    "   Provider's declaration, not about Cloud Control. The evidence above",
    '   already answers it: this job reads the SDK typings and the provider',
    '   source, which is why it settles the clear cases itself and only the',
    '   unclear ones reach you.',
    '3. If the SDK no longer declares the name, the property is genuinely',
    '   retired — delete the declaration AND its wiring from the provider. That',
    '   is a behaviour change, which is why it is yours.',
    '4. If the SDK still declares it and the provider still wires it, keep',
    '   sending it: add the property to `bogusTolerated` in',
    '   `tests/fixtures/cfn-schemas/_todo-backfill.json` with a one-line reason.',
    '   (Reaching this step means something blocked the automatic write — a',
    '   possible rename is the usual one, and it is named above.)',
    '5. Re-run `vp test run property-coverage` — it names any entry still bogus,',
    '   and any tolerance AWS has since made stale.',
    '',
    '   `aws cloudformation describe-type` is available if you want corroboration,',
    '   but it is not the authority here and it adds no independent information:',
    "   this workflow's header records the measurement that the public bundle it",
    '   already read was byte-identical to the authenticated capture on every',
    '   type probed. It is also unavailable to the job itself, which holds no AWS',
    '   credentials by design.',
    '',
    '</details>',
  ];
}

/**
 * The steps that settle a nested-key divergence, including the one question the
 * evidence cannot answer on its own: whether the installed SDK simply lags.
 *
 * @param {NestedKeyDivergence[]} divergences
 * @param {SdkLagRow[]} [sdkLag]
 * @param {NestedKeyDivergence[]} [unresolved] the ones whose SDK-lag reading the
 *   published client did not settle, named so the step does not claim a check
 *   it did not make
 * @returns {string[]}
 */
function divergenceProcedure(divergences, sdkLag, unresolved = []) {
  /** @type {string[]} */
  const lagLines = [];
  const lags = sdkLag ?? [];
  // Per BUCKET, not per divergence count: only a `definition-member-missing`
  // can be an SDK lag (a newer client may model the member), while an
  // `array-vs-wrapper` is the SDK modelling a wrapper the provider must build,
  // which no bump changes.
  const missing = divergences.some((d) => d.bucket === 'definition-member-missing');
  const wrappers = divergences.some((d) => d.bucket === 'array-vs-wrapper');
  if (missing) {
    // One line per (type, client) rather than one line for the whole section.
    // A single line covering "the first divergent type" left every other
    // divergence's SDK-lag reading unstated while reading like a verdict, and
    // the client it named came from the provider's FIRST import.
    // Emitted even when EVERY lookup failed (npm unreachable from CI is the
    // ordinary way that happens). Gating the whole block on having rows meant
    // the report went silent about SDK lag exactly when it knew least, and a
    // report that says nothing reads as ruled out.
    // "for the divergent types" rather than "the types above": `sdkLag` is built
    // from every divergence the checker reported, and a type whose findings all
    // moved to the pending-bump section is no longer listed above this block.
    lagLines.push('', '**Installed vs published, for the divergent types:**', '');
    for (const l of lags) {
      // Read, never re-derived. `clientsForType` falls back to every imported
      // client when none matches the type's service, so a row CAN name a client
      // that does not serve the type — but re-computing that test here turned a
      // noise-reduction heuristic into a correctness claim and told the reader
      // to discount a live lag on the 13 types whose client is not named after
      // their service (`AWS::Events::Rule` / `@aws-sdk/client-eventbridge`).
      // A false flag means the narrowing found nothing to go on, so the
      // qualifier hedges rather than denies.
      const scope = l.matched === false ? 'for that client, which may not be the type’s own' : 'here';
      // `installed` through `renderKey`, `client` and `latest` interpolated.
      // The first is whatever a dependency's own `package.json` `version` says,
      // taken on nothing but `typeof === 'string'`, and it lands here as BARE
      // markdown rather than inside a code span — so a crafted value could
      // render a fabricated section into the bot's PR body. The other two are
      // shape-fenced upstream (`sdkClientVersions`' capture and
      // `sdkVersionLag`'s version test), and `renderKey` would reject the
      // scoped package name outright.
      lagLines.push(
        l.behind
          ? `- ${renderName(l.resourceType)} — \`${l.client}\` is ${renderKey(l.installed)}, npm ` +
            `publishes ${l.latest}. The SDK-lag reading is LIVE ${scope}: bump and re-check ` +
            'before allow-listing anything.'
          : `- ${renderName(l.resourceType)} — \`${l.client}\` is ${renderKey(l.installed)}, which is ` +
            `current, so the SDK-lag reading is ruled out ${scope}.`
      );
    }
    if (lags.length === 0) lagLines.push('- Nothing could be read.');
    lagLines.push(
      '',
      'A type absent from that list is one whose client could not be read — its',
      'SDK-lag reading is UNKNOWN, not ruled out.',
      ''
    );
  }
  return [
    '<details><summary>How to settle these</summary>',
    '',
    ...lagLines,
    ...(missing
      ? [
          '1. For a `definition-member-missing`, rule out the installed SDK',
          '   simply lagging the service.',
          '',
          '   For a `definition-member-missing` the job re-asks that finding’s own',
          '   interface-scoped question in the PUBLISHED client, so one reaching',
          '   this section is one the published client does not resolve either —',
          '   EXCEPT where the published client did not settle it, which is named',
          '   below whenever it happens. A finding the bump DOES resolve is listed',
          '   in its own section above instead.',
          ...(unresolved.length > 0
            ? [
                '',
                '   **The published client could not settle these, so their SDK-lag',
                '   reading is UNKNOWN, not ruled out.** The version list above splits',
                '   them two ways and no further:',
                '',
                '   - The type is ABSENT from it. The PUBLISHED version could not be',
                '     established — npm was unreachable, npm answered with something',
                '     that is not a version, the type resolved to no client, or the',
                '     client’s own manifest could not be read — and this report cannot',
                '     tell which. Do NOT read that as “there is nothing to bump”: under',
                '     an unreachable npm the bump is precisely what went unchecked.',
                '   - The type IS in it, marked LIVE. A lagging client was named, and',
                '     either its published tarball could not be downloaded or read, or',
                '     it was read and declared no such interface. Those two are also',
                '     indistinguishable from here.',
                '',
                '   **No rendering of this report is ever rewritten in place.** The',
                '   reading is recomputed every cycle, but the day-one one sits in the',
                '   pull-request body and each later publishing cycle posts its own as',
                '   a new comment. So the newest comment holds the newest reading POSTED',
                '   — not necessarily the newest one taken, since a cycle that publishes',
                '   nothing still recomputes and discards it. If there is no comment, the',
                '   body is all there is. Either way, settle it where you are rather than',
                '   waiting, before allow-listing anything:',
                '',
                '   ```bash',
                '   node -p "require(\'@aws-sdk/client-<service>/package.json\').version"',
                '   npm view @aws-sdk/client-<service> version',
                '   # then, if it is behind, bump and re-run:',
                '   vp run audit:nested-key-coverage:check',
                '   ```',
                '',
                '   The findings:',
                '',
                ...unresolved.map(
                  (d) => `   - ${renderName(d.resourceType)}: ${renderKey(d.nestedKey)}`
                ),
              ]
            : []),
          '2. If the SDK is current and still lacks the member, confirm the service',
          '   API genuinely has no such field (its API reference), then add a',
          '   `NESTED_KEY_ALLOW_LIST` entry in',
          '   `scripts/gen-nested-key-coverage.ts` with a one-line reason — an',
          '   allow-list entry added over an SDK lag hides a real dropped value.',
        ]
      : []),
    ...(wrappers
      ? [
          ...(missing ? [''] : []),
          'For an `array-vs-wrapper`, the SDK models the member as a `{ Quantity, Items }`',
          'wrapper, and no SDK bump changes that: wrap the bare CFn array in the',
          'provider. Allow-list it only for a member the provider never sends, with a',
          'one-line reason.',
        ]
      : []),
    '',
    'A nested member this refresh ADDS that the provider does not forward is not',
    'reported here: the differential wire suites catch it, and their',
    '`sdk-wire-coverage` section lists the paths (`vp test run sdk-wire-coverage`).',
    '',
    '</details>',
  ];
}

/**
 * Read every fixture's committed version from git in ONE `git cat-file --batch`
 * (a process per fixture costs seconds per run). `undefined` = brand-new
 * fixture (path not in HEAD).
 *
 * Only a path missing from a READABLE HEAD means "brand-new". Any other failure
 * — git absent, not a repository, an unborn HEAD — is this report failing to
 * read and must stay UNREADABLE, or every fixture looks new and the refresh
 * looks clean. That is why `HEAD` itself is the first request: an unborn HEAD
 * answers `HEAD:<path> missing` for every path, exactly like a brand-new
 * fixture.
 *
 * @param {string[]} relPaths
 * @param {string} [cwd]
 * @returns {Map<string, string | undefined | typeof UNREADABLE>}
 */
export function committedVersions(relPaths, cwd = REPO_ROOT) {
  /** @type {Map<string, string | undefined | typeof UNREADABLE>} */
  const result = new Map(relPaths.map((p) => [p, UNREADABLE]));
  let out;
  try {
    out = execFileSync('git', ['cat-file', '--batch'], {
      cwd,
      input: ['HEAD', ...relPaths.map((p) => `HEAD:${p}`)].map((l) => `${l}\n`).join(''),
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    return result;
  }
  let pos = 0;
  /** @returns {{type: string, body?: Buffer} | undefined} */
  const next = () => {
    const eol = out.indexOf(0x0a, pos);
    if (eol === -1) return undefined;
    const header = out.subarray(pos, eol).toString('utf8');
    pos = eol + 1;
    if (header.endsWith(' missing')) return { type: 'missing' };
    const [, type, size] = header.split(' ');
    if (!/^\d+$/.test(size ?? '')) return { type: 'unknown' };
    const body = out.subarray(pos, pos + Number(size));
    pos += Number(size) + 1;
    return { type, body };
  };
  if (next()?.type !== 'commit') return result;
  for (const p of relPaths) {
    const obj = next();
    if (obj === undefined) break;
    if (obj.type === 'missing') result.set(p, undefined);
    else if (obj.type === 'blob' && obj.body) result.set(p, obj.body.toString('utf8'));
  }
  return result;
}

/**
 * The version-lag rows for a set of divergences, one per (type, client).
 *
 * Extracted from `main()` because everything here was reachable only through
 * it, and `main()` has no unit coverage: the composition of
 * {@link clientsForType} with {@link sdkClientVersions}, the per-client memo,
 * and the de-duplication were all unfalsifiable
 * while each PIECE was pinned. Two review rounds found real defects in exactly
 * this code (the first-import client, then an unrelated `client-sts` row), both
 * by running the script rather than by a test.
 *
 * Both collaborators are injected so a test needs no network: `npm view` is the
 * only outbound call in this file and it lives behind `versionLag`.
 *
 * @param {Array<{resourceType: string, bucket: string}>} divergences
 * @param {(resourceType: string) => Array<{client: string, version: string}>} clientsFor
 * @param {(client: string, installed: string) => {installed: string, latest: string, behind: boolean} | undefined} [versionLag]
 * @returns {SdkLagRow[]}
 */
export function buildSdkLag(divergences, clientsFor, versionLag = sdkVersionLag) {
  /** @type {SdkLagRow[]} */
  const out = [];
  /** @type {Map<string, {installed: string, latest: string, behind: boolean} | undefined>} */
  const byClient = new Map();
  const emitted = new Set();
  for (const d of divergences) {
    // Only a `definition-member-missing` can be an SDK lag; asking npm about an
    // `array-vs-wrapper` would render a lag reading for a finding no bump fixes.
    if (d.bucket !== 'definition-member-missing') continue;
    for (const { client, version, matched } of clientsForType(
      d.resourceType,
      clientsFor(d.resourceType)
    )) {
      if (!byClient.has(client)) byClient.set(client, versionLag(client, version));
      const lag = byClient.get(client);
      // One row per (type, client): several divergences routinely land on the
      // same type, and repeating its row reads as several findings.
      const key = `${d.resourceType}\u0000${client}`;
      if (lag && !emitted.has(key)) {
        emitted.add(key);
        out.push({ resourceType: d.resourceType, client, matched, ...lag });
      }
    }
  }
  return out;
}

/**
 * The interface and member a `definition-member-missing` finding is ABOUT.
 *
 * The producer writes exactly one shape
 * (`gen-nested-key-coverage.ts`'s definition sub-pass):
 *
 *     SDK interface `AuthenticationConfiguration` has no `BasicAuthenticationCredentials` member
 *
 * Anchored end to end and matched against the WHOLE detail, so a producer that
 * reworded or extended the sentence yields `undefined` — the divergence then
 * stays a decision, which is the direction a parse failure has to take. A loose
 * match would let a reworded detail bind the wrong two identifiers and settle a
 * finding from a question nobody asked.
 *
 * @param {string} detail the divergence's parenthesised detail, backticks and all
 * @returns {{definition: string, member: string} | undefined}
 */
export function parseDefinitionMemberMissing(detail) {
  const m = /^SDK interface `([A-Za-z0-9_$]+)` has no `([A-Za-z0-9_$]+)` member$/.exec(detail);
  return m ? { definition: m[1], member: m[2] } : undefined;
}

/**
 * Group the pending bumps by the dependency that resolves them.
 *
 * The unit of ACTION is a client bump, not a divergence: four
 * `AWS::Glue::Connection` findings against one lagging `@aws-sdk/client-glue`
 * are one thing to do. `countDecisions` and the rendered section both count
 * through here so the title's number and the body's labels cannot disagree.
 *
 * Returns the bumps THEMSELVES rather than encoded keys the caller splits back
 * apart. An encoded key is a round-trip that can silently fail — the first cut
 * joined on a separator the renderer then split on, and every group resolved to
 * an empty row set — while an object cannot be mis-parsed because it is never
 * parsed.
 *
 * @param {import('./diagnose-schema-refresh.d.mts').PendingSdkBump[]} pending
 * @returns {Array<{client: string, installed: string, latest: string}>} sorted
 */
export function pendingBumpGroups(pending) {
  /** @type {Map<string, {client: string, installed: string, latest: string}>} */
  const groups = new Map();
  for (const p of pending) {
    // Keyed on the PAIR: one client at two published versions is two bumps, and
    // keying on the client alone would silently merge them into one action.
    const key = `${p.client}@${p.latest}`;
    if (!groups.has(key)) {
      groups.set(key, { client: p.client, installed: p.installed, latest: p.latest });
    }
  }
  return [...groups.values()].sort((a, b) =>
    a.client === b.client ? a.latest.localeCompare(b.latest) : a.client.localeCompare(b.client)
  );
}

/**
 * Split the divergences a pending SDK bump already resolves out of the ones that
 * need a judgement, by re-asking each finding's OWN question at the version npm
 * publishes today (issue [#2819](https://github.com/go-to-k/cdkd/issues/2819)).
 *
 * **This is not a name lookup, and the distinction is the whole mechanism.**
 * `sdkVersionLag`'s comment records the measurement: the four live
 * `AWS::Glue::Connection` divergences carry names present in BOTH the installed
 * and the published client, because the finding is about a specific INTERFACE's
 * members. So the re-ask goes through the checker's own
 * `collectSdkInterfaces` index and asks the interface-scoped question verbatim —
 * `interfaces.get(definition).has(member)`.
 *
 * **What lands here is still a DECISION, deliberately.** Until the bump lands,
 * the installed SDK genuinely has no member to carry the value, so the template
 * key does not reach AWS — the live silent-drop class this whole job watches.
 * Moving these out of the count entirely would hide that for as long as the bump
 * stayed unmerged, and go-to-k/cdkd#2541 sat open for weeks. What the split
 * removes is the INVESTIGATION (four `npm view` / bump / re-check loops), not
 * the action: they collapse into one decision per lagging client.
 *
 * Scoped to `definition-member-missing` on purpose. Any other bucket (today
 * `array-vs-wrapper`, a shape question no SDK version changes) carries no
 * interface-scoped question to re-ask, so it escalates unchanged.
 *
 * Rows are tried MATCHED-first, and a client whose published index does not
 * declare the interface at all is skipped rather than read as "the member is
 * gone": `clientsForType` falls back to every imported client, so the row need
 * not name the type's own service. Every fetch failure degrades to escalation.
 *
 * @param {{
 *   divergences: NestedKeyDivergence[],
 *   sdkLag?: SdkLagRow[],
 *   publishedInterfaces?: (client: string, version: string) =>
 *     ReadonlyMap<string, ReadonlyMap<string, unknown>> | undefined,
 * }} input
 * @returns {{divergences: NestedKeyDivergence[],
 *   pendingSdkBump: import('./diagnose-schema-refresh.d.mts').PendingSdkBump[],
 *   unresolved: NestedKeyDivergence[]}} `unresolved` is the subset of
 *   `divergences` the published client did not SETTLE either way, so their
 *   SDK-lag reading is UNKNOWN rather than ruled out. Three routes reach it —
 *   no version row for the type, a lagging row whose published index could not
 *   be read, and lagging rows read fine that declare no such interface — and
 *   the report can separate only the FIRST from the other two, because that is
 *   all the version list distinguishes. It says so rather than enumerating
 *   causes it cannot attribute. Reporting any of them as ruled out would say
 *   the bump had been checked when nothing was, and the step it feeds ends in
 *   an allow-list entry, the one outcome that must not be reached on a guess.
 */
export function partitionPendingSdkBump({
  divergences,
  sdkLag = [],
  publishedInterfaces = requireEvidenceDeps().publishedSdkInterfaces,
}) {
  /** @type {import('./diagnose-schema-refresh.d.mts').PendingSdkBump[]} */
  const pendingSdkBump = [];
  /** @type {NestedKeyDivergence[]} */
  const remaining = [];
  /** @type {NestedKeyDivergence[]} */
  const unresolved = [];
  /** One download per client@version, however many divergences ride on it. */
  const fetched = new Map();
  const interfacesFor = (client, latest) => {
    const key = `${client} ${latest}`;
    if (!fetched.has(key)) fetched.set(key, publishedInterfaces(client, latest));
    return fetched.get(key);
  };

  for (const d of divergences) {
    const asked = d.bucket === 'definition-member-missing' ? parseDefinitionMemberMissing(d.detail) : undefined;
    if (asked === undefined) {
      remaining.push(d);
      continue;
    }
    // Kept SEPARATE from `rows` on purpose. An absent row means one of two
    // opposite things — `sdkVersionLag` could not reach npm, or it did and the
    // client is CURRENT — and only the second is an answer. Deciding off the
    // `behind`-filtered list alone conflated them, so with npm unreachable
    // (which the rendered text calls the ordinary case) EVERY type lost its
    // row, nothing was reported unknown, and the procedure went on asserting a
    // check that never ran. That is the exact failure this whole return value
    // was added for, and it survived the first cut of it.
    const typeRows = sdkLag.filter((l) => l.resourceType === d.resourceType);
    const rows = typeRows
      .filter((l) => l.behind)
      .sort((a, b) => Number(b.matched) - Number(a.matched));
    /** @type {import('./diagnose-schema-refresh.d.mts').PendingSdkBump | undefined} */
    let settled;
    /** Whether any client's published index actually declared the interface. */
    let answered = false;
    for (const row of rows) {
      const index = interfacesFor(row.client, row.latest);
      // COULD NOT READ is not the same as "this client does not declare it",
      // and collapsing the two delegates the question to a fallback client
      // `clientsForType` itself calls "may not be the type's own" — which, if
      // that one happens to declare a same-spelled interface carrying the name,
      // settles a real divergence from a client the checker never asked. Stop
      // instead, and let the finding be reported as UNKNOWN.
      if (index === undefined) break;
      const members = index.get(asked.definition);
      // Not this client's interface — keep looking rather than concluding the
      // member is absent from a client that never declared the shape.
      if (members === undefined) continue;
      answered = true;
      if (members.has(asked.member)) {
        settled = {
          ...d,
          client: row.client,
          installed: row.installed,
          latest: row.latest,
          definition: asked.definition,
          member: asked.member,
        };
      }
      // The declaring client has been found either way: a missing member here
      // IS the finding, and a further client could only confirm it.
      break;
    }
    if (settled) {
      pendingSdkBump.push(settled);
      continue;
    }
    remaining.push(d);
    // The ONE state that is a real answer without a published lookup: a row
    // exists for this type and none of them is behind, so the installed client
    // IS the latest and the checker's own verdict already stands. Reporting
    // that as unknown would send the maintainer to bump a current client.
    //
    // TWO states are real answers and neither is unknown: this one, and the
    // `answered` case above — a published index that declared the interface and
    // did not carry the member, which is the finding CONFIRMED and is this
    // module's own motivating measurement (the four Glue divergences in the
    // header).
    //
    // Everything else is unknown, by THREE routes: no row for the type at all;
    // a lagging row whose published index could not be downloaded or read,
    // which breaks out of the loop above; and lagging rows read fine that
    // declare no such interface, which exhausts it. (The first route has
    // several upstream causes — npm unreachable, npm answering with a string
    // that is not a version, no client resolved, an unreadable manifest — and
    // this function cannot tell them apart, which is why the rendered line does
    // not claim to either.)
    //
    // Nor are the second and third cleanly disjoint: a run that reads one row
    // without the interface and then fails to read the next satisfies neither
    // description alone. That is the reason the rendered line groups them and
    // says they are indistinguishable, rather than enumerating.
    const clientIsCurrent = typeRows.length > 0 && rows.length === 0;
    if (!answered && !clientIsCurrent) unresolved.push(d);
  }
  return { divergences: remaining, pendingSdkBump, unresolved };
}

/**
 * Walk the refreshed fixtures and split them into what needs a decision.
 *
 * Extracted from `main()` for the reason `buildSdkLag` was: everything here was
 * reachable only through it, `main()` has no unit coverage, and the one branch
 * that mattered — a fixture whose comparison THREW — could be deleted with the
 * whole suite green. That branch is not decoration: a type that throws vanishes
 * from the removal AND the addition accounting at once, so the residue reads as
 * "additions only" rather than as silent. It cannot be reached through a
 * directory seam either, since `committedOf` reads git HEAD and a scratch
 * fixture has no committed side to compare against.
 *
 * The readers are injected; nothing here touches the filesystem.
 *
 * @param {{
 *   files: string[],
 *   committedOf: (file: string) => string | undefined | typeof UNREADABLE,
 *   currentOf: (file: string) => string,
 *   providerFiles: Map<string, string>,
 *   declared: Map<string, Set<string>>,
 *   declarationCandidates?: typeof findDeclarationCandidates,
 *   sdkEvidence?: typeof sdkModelsMember,
 * }} input
 * @returns {{removed: RemovedEntry[], writableAdded: AddedEntry[], sdkUnwiredRemoved: RemovedDropEntry[], readOnlyAddedCount: number, unreadable: string[], identifierChanges: IdentifierChange[]}}
 */
export function collectFixtureDeltas({
  files,
  committedOf,
  currentOf,
  providerFiles,
  declared,
  declarationCandidates = findDeclarationCandidates,
  sdkEvidence = sdkModelsMember,
}) {
  /** @type {RemovedEntry[]} */
  const removed = [];
  /** @type {AddedEntry[]} */
  const writableAdded = [];
  /** @type {RemovedDropEntry[]} */
  const sdkUnwiredRemoved = [];
  /** @type {string[]} */
  const unreadable = [];
  /** @type {{resourceType: string, before: string[], after: string[]}[]} */
  const identifierChanges = [];
  let readOnlyAddedCount = 0;

  for (const file of files) {
    const committed = committedOf(file);
    if (committed === UNREADABLE) {
      unreadable.push(file);
      continue;
    }
    if (committed === undefined) continue; // Brand-new fixture: nothing to compare.
    let delta;
    let resourceType;
    /** @type {{before: string[], after: string[]} | undefined} */
    let identifierChange;
    /** @type {string} */
    let current;
    try {
      // ONE read per fixture, for EVERY consumer in this loop — the two
      // comparisons here and the routing question further down, which used to
      // call `currentOf` again. `currentOf` hits the filesystem, so a second
      // call is both a second read and a TOCTOU window: the answers could be
      // computed from different bytes.
      //
      // Two review rounds on go-to-k/cdkd#3349 landed here. The first added the
      // identifier comparison OUTSIDE this `try` with a comment claiming it was
      // inside — a `currentOf` throwing on its second call escaped the function
      // uncaught instead of landing in `unreadable`. The second found the fix
      // still left the third reader calling `currentOf` again, so the comment
      // saying READ ONCE was false in a new way. Hoisting the binding is what
      // makes the claim structural rather than a promise: there is one call,
      // and a reader added later has a `current` to reach for.
      current = currentOf(file);
      delta = comparePropertySets(committed, current);
      identifierChange = comparePrimaryIdentifier(committed, current);
      // The filename stem converted back, never the raw stem: it is hyphenated
      // and `renderName` rejects hyphens, so the fallback rendered
      // `**[name rejected]**` as the heading — the same shape as the two render
      // sites rounds 8 and 9 fixed. The declared-property lookup misses either
      // way, but a legible heading says which type it missed for.
      resourceType =
        JSON.parse(committed).resourceType ?? file.replace(/\.json$/, '').replace(/-/g, '::');
    } catch {
      // An unparseable side is the refresh's problem, not the report's — but it
      // is COUNTED, because a type that vanishes here vanishes from the removal
      // AND the addition accounting, and the residue can be "additions only".
      // The other two parsers grew shortfall counters in earlier rounds; this
      // one was the last silent skip.
      unreadable.push(file);
      continue;
    }

    readOnlyAddedCount += delta.added.length - delta.writableAdded.length;

    const providerRelPath = providerFiles.get(resourceType);
    const declaredHere = declared.get(resourceType) ?? new Set();
    const actionable = delta.removed.filter((/** @type {string} */ p) => declaredHere.has(p));
    if (actionable.length > 0) {
      /** @type {Record<string, string[]>} */
      const candidates = {};
      /** @type {Record<string, SdkEvidence | undefined>} */
      const sdk = {};
      /** @type {Record<string, string[]>} */
      const renameCandidates = {};
      for (const property of actionable) {
        candidates[property] = declarationCandidates(property, providerRelPath, resourceType);
        sdk[property] = sdkEvidence(property, providerRelPath);
        // Writable additions that plausibly ARE this property renamed —
        // one name containing the other. Unconditional pairing asserted a
        // rename for every unrelated addition, and with two removals and one
        // addition it claimed both, of which at most one can be true.
        // Read-only additions are excluded outright: a declaration cannot
        // target one, so "point the declaration at the new name" would just
        // produce the next bogus entry.
        renameCandidates[property] = pairRenames(property, delta.writableAdded);
      }
      removed.push({
        resourceType,
        properties: actionable,
        candidates,
        sdk,
        renameCandidates,
        providerPath: providerRelPath,
      });
    }
    if (delta.writableAdded.length > 0) {
      writableAdded.push({
        resourceType,
        properties: delta.writableAdded,
        createOnly: delta.createOnlyAdded,
      });
    }

    // The CHANGELOG's removal population, and it is the COMPLEMENT of
    // `actionable` above rather than a subset of it. A removed property the
    // provider DECLARES was never SDK-unwired — its removal makes the
    // declaration bogus, which is a decision the report already escalates, and
    // AWS having dropped the property from the schema is not a cdkd behaviour
    // delta. A removed property NOBODY declared was an `sdkUnwired` row, and
    // losing that row is what stops the resource auto-routing.
    // BOUND, stated rather than assumed: a fixture type with no row in
    // `property-coverage.generated.ts` has an EMPTY `declaredHere`, so every
    // writable removal reads as a lost `sdkUnwired` row though the type has no
    // coverage record at all. Zero today — 134 fixtures, 134 covered types —
    // and a type gaining a fixture before its coverage row is the shape that
    // would reach it.
    const sdkUnwiredGone = delta.writableRemoved.filter(
      (/** @type {string} */ p) => !declaredHere.has(p)
    );
    if (sdkUnwiredGone.length > 0) {
      // Does the type keep auto-routing on some OTHER property? Read off the
      // REFRESHED fixture, since that is the state the merge ships: a writable
      // property nobody declares is SDK-unwired, and one of those left means
      // the resource still takes the Cloud Control route.
      let retainsOtherDrops = false;
      try {
        // The SAME text the comparisons above parsed — see the hoist note at
        // the top of the loop. Re-reading here was the second call that made
        // "read once" untrue.
        const after = JSON.parse(current);
        const afterReadOnly = new Set(
          Array.isArray(after.readOnlyProperties) ? after.readOnlyProperties : []
        );
        retainsOtherDrops = (Array.isArray(after.properties) ? after.properties : []).some(
          (/** @type {string} */ p) => !afterReadOnly.has(p) && !declaredHere.has(p)
        );
      } catch {
        // UNREACHABLE at this commit, not merely unlikely: since the read was
        // hoisted this re-parses the exact string `comparePropertySets` already
        // parsed, so reaching the catch would mean `JSON.parse` disagreeing
        // with itself on one string. Kept because the answer is a CLAIM about
        // routing and an unreadable side must not default to the confident
        // reading — if a future edit gives this block its own input, the guard
        // is already here.
        //
        // The `identifierChanges` entry is recorded BELOW rather than above
        // for that future: this `continue` adds the file to `unreadable`, and
        // with the push ordered earlier the same file counted TWICE in
        // `countDecisions` (measured on the pre-hoist commits, review round 3).
        unreadable.push(file);
        continue;
      }
      sdkUnwiredRemoved.push({
        resourceType,
        properties: sdkUnwiredGone,
        retainsOtherDrops,
      });
    }

    // LAST in the loop body, after every `continue` that can add this file to
    // `unreadable` (review round 3). Recorded here rather than beside the
    // comparison so the two lists stay disjoint: a file counted in both would
    // be counted twice by `countDecisions`, which is what the pre-hoist
    // commits did when the routing branch's own read failed. `resourceType`
    // and `identifierChange` are both in scope from the `try` above.
    if (identifierChange !== undefined) {
      identifierChanges.push({ resourceType, ...identifierChange });
    }
  }

  return {
    removed,
    writableAdded,
    sdkUnwiredRemoved,
    readOnlyAddedCount,
    unreadable,
    identifierChanges,
  };
}

/**
 * The coverage table, refusing a MISSING module rather than reading it as empty.
 *
 * `parseDeclaredProperties('')` returns an empty map without throwing — the
 * by-hand case — so the caller's `existsSync(...) ? read : ''` turned an absent
 * file into "no provider declares anything", which filters every removal away
 * and renders the clean verdict. Measured on a real
 * `AWS::Route53::RecordSet.GeoProximityLocation` removal.
 *
 * Split out of `main()` so the refusal is reachable from a test; every other
 * refusal in this file already was.
 *
 * @param {string} [repoRoot]
 * @returns {Map<string, Set<string>>}
 */
export function loadDeclaredPropertiesSource(repoRoot = REPO_ROOT) {
  const generatedPath = join(repoRoot, 'src/provisioning/property-coverage.generated.ts');
  if (!existsSync(generatedPath)) {
    throw new Error(
      `${generatedPath} is missing — refusing to report from a coverage table that was ` +
        'never read.'
    );
  }
  return readFileSync(generatedPath, 'utf8');
}

export function loadDeclaredProperties(repoRoot = REPO_ROOT) {
  const generatedPath = join(repoRoot, 'src/provisioning/property-coverage.generated.ts');
  if (!existsSync(generatedPath)) {
    throw new Error(
      `${generatedPath} is missing — refusing to report which removals need a decision ` +
        'from a coverage table that was never read.'
    );
  }
  return parseDeclaredProperties(readFileSync(generatedPath, 'utf8'));
}

/**
 * Every flag this script accepts. Fenced as a SET against the synopsis — the
 * order here is for reading, not a checked property.
 *
 * EXPORTED so the header docblock and the argument readers cannot drift apart:
 * the synopsis documented `--property-coverage-rc` for two rounds after
 * `--failed-checks` replaced it, and with no unknown-flag guard, following the
 * script's own documented usage produced
 * "Nothing in this refresh needs a decision — additions only" over a red
 * `property-coverage` — the verdict six rounds went into closing, reached
 * through the documentation.
 */
export const KNOWN_FLAGS = [
  '--nested-key-log',
  '--nested-key-rc',
  '--failed-checks',
  '--sdk-wire-log',
  '--skipped-log',
  '--umbrella-checklist',
  '--backfill-issues',
  '--decision-count-out',
  '--changelog-out',
  '--write-auto-tolerated',
  '--auto-tolerated',
  // Test seam; see its use below.
  '--fixtures-dir',
];

/**
 * The flag a token names, or `undefined`.
 *
 * Shared with the entry point so it can tell a MISTYPED flag from a real mode
 * before loading anything: the load runs ahead of `main()`'s own guard, so on
 * the no-install runner `--umbrella-checklists` used to report "could not load
 * the evidence helpers" — pointing at the wrong file, which is exactly what the
 * loader's own comment argues against.
 *
 * @param {string} arg
 */
export function knownFlagFor(arg) {
  return KNOWN_FLAGS.find((f) => arg === f || arg.startsWith(`${f}=`));
}

/**
 * Refuse a fixture listing too small to have been produced by a real refresh.
 *
 * The LAST input in this file without a floor, and the same class as every
 * other one: `parseDeclaredProperties` throws on zero types and on a
 * recognised-entry shortfall, `loadDeclaredProperties` refuses a missing
 * module, `parseNestedKeyDivergences` counts a shortfall, the per-fixture
 * `catch` counts `unreadable` — while the directory listing went straight in.
 * An empty one yields empty removals AND empty additions, which renders as
 * "additions only".
 *
 * The bound is the DECLARED type count rather than a constant: the two move
 * together (134 and 134 today), a hand-picked number goes stale, and the
 * producer never deletes a fixture. Half is slack for a genuine mid-refresh
 * state, not a target.
 *
 * @param {number} fixtureCount
 * @param {number} declaredCount
 */
export function assertFixtureFloor(fixtureCount, declaredCount) {
  if (fixtureCount === 0) {
    throw new Error(
      'no schema fixtures found — refusing to report "nothing needs a decision" from a ' +
        'directory this run never read.'
    );
  }
  // No `declaredCount > 0` guard: `fixtureCount * 2 < 0` is unreachable for a
  // non-negative count, so it was dead code whose case could not fail.
  if (fixtureCount * 2 < declaredCount) {
    throw new Error(
      `only ${fixtureCount} schema fixtures against ${declaredCount} declared types — ` +
        'refusing to report from a listing this far short of the coverage table.'
    );
  }
}

/**
 * What `--umbrella-checklist` emits when the campaign is FINISHED.
 *
 * A zero-row render and a broken one are both "no rows", and the consuming
 * workflow has to tell them apart: it accepts rows-or-this and refuses
 * anything else, so a parse that produced nothing cannot be spliced in as
 * "the campaign is over". Exported because that workflow's fence pins the two
 * spellings against each other.
 */
export const UMBRELLA_EMPTY_SENTINEL =
  '_No remaining SDK-unwired properties — every declared type is fully covered._';

/**
 * The remaining SDK-unwired properties, as a checklist the umbrella issue owns.
 *
 * REGENERATED each cycle rather than appended to, and that is the whole point.
 * An append-only list cannot express a type that was ticked off and later
 * regained a property: the `[x]` row stays checked and a second row appears for
 * the same type, so the reader sees one entry saying "done" and another saying
 * "not". Dedup does not fix that — it is the append model that is wrong.
 *
 * The generated coverage map is the source of truth for what remains (the
 * umbrella's own completion criterion says so), so this renders FROM it. A type
 * that regains a property simply reappears, and one that is finished disappears,
 * with no state to maintain by hand and nothing to go stale.
 *
 * Human-written provenance — which pull request closed which slice — is NOT in
 * here. It cannot be recomputed, so it lives outside the generated block and is
 * never touched.
 *
 * @param {string} generatedSource
 * @returns {string[]} one `- [ ] \`Type\`: \`Prop\`` row per remaining property
 */
export function renderUmbrellaChecklist(generatedSource) {
  return parseSdkUnwiredByType(generatedSource).flatMap(({ type, properties }) =>
    properties.map((property) => `- [ ] ${renderName(type)}: ${renderName(property)}`)
  );
}

/**
 * @typedef {object} SdkUnwiredGroup
 * @property {string} type       the CloudFormation resource type
 * @property {string[]} properties  its remaining SDK-unwired property names
 */

/**
 * The rationale `scripts/gen-property-coverage.ts` gives a row nobody decided on.
 * Re-typed rather than imported because that module's graph is not free of
 * dependencies, and this one must run with none (go-to-k/cdkd#2858).
 * `diagnose-schema-refresh.test.ts` pins the two spellings together.
 */
export const NOT_IMPLEMENTED_RATIONALE = 'not yet implemented by cdkd';

/**
 * The remaining SDK-unwired properties, GROUPED by the resource type that owns
 * them, in the coverage map's own order.
 *
 * The single parse behind BOTH umbrella renderers. It is factored out rather
 * than copied because the two consumers disagree about shape but must never
 * disagree about CONTENT: the flat checklist and the per-type sub-issue plan
 * describe the same campaign, and a reader comparing the parent's index against
 * a sub-issue's rows is comparing two renders of one call. A second parser
 * would make "44 types" and "288 rows" independently derivable, which is how
 * they come to disagree by one.
 *
 * A type whose `sdkUnwired` map is present but EMPTY contributes no group, the
 * same as a type with no map at all — `new Map<string, string>()` is a finished
 * type. That matters more here than it did for the flat rows: a group with zero
 * properties would mint a sub-issue for a type with nothing left to do, and the
 * reconciler would then close it on the same run.
 *
 * The boundary pattern is what keeps a type name safe to use as a KEY. A group's
 * type is written into an HTML-comment marker the reconciler greps for, and
 * `[A-Z][\w:]+` admits only letters, digits, `_` and `:` — so a name cannot
 * carry `-->`, a quote, a newline or a backtick, and cannot end the marker
 * early. Property names are NOT so constrained (`[^']+`), which is why every one
 * of them reaches the page through {@link renderName} instead.
 *
 * Only rows carrying {@link NOT_IMPLEMENTED_RATIONALE} count. `sdkUnwired` also
 * holds every `unhandledByDesign` row, with its own rationale: a decision not to
 * wire the property, not remaining work. Counting those filed an issue for types
 * with nothing to do, 16 of 30 when measured, and no merge could ever close one.
 *
 * @param {string} generatedSource
 * @returns {SdkUnwiredGroup[]}
 */
export function parseSdkUnwiredByType(generatedSource) {
  const boundaries = [...generatedSource.matchAll(/\[\s*'([A-Z][\w:]+)'\s*,\s*\{/g)];
  if (boundaries.length === 0) {
    throw new Error(
      'property-coverage.generated.ts parsed to zero types — refusing to render an empty ' +
        'checklist over a module the parser could not read.'
    );
  }
  /** @type {SdkUnwiredGroup[]} */
  const groups = [];
  for (let i = 0; i < boundaries.length; i++) {
    const slice = generatedSource.slice(
      boundaries[i].index,
      i + 1 < boundaries.length ? boundaries[i + 1].index : undefined
    );
    const type = boundaries[i][1];
    // Only the populated shape carries rows; `new Map<string, string>()` is a
    // finished type and contributes nothing.
    const drop = /sdkUnwired:\s*new Map<[^>]*>\(\s*\[([\s\S]*?)\]\s*\)/.exec(slice);
    if (!drop) continue;
    const properties = [...drop[1].matchAll(/\[\s*'([^']+)'\s*,\s*'([^']*)'/g)]
      .filter((m) => m[2] === NOT_IMPLEMENTED_RATIONALE)
      .map((m) => m[1]);
    if (properties.length === 0) continue;
    groups.push({ type, properties });
  }
  return groups;
}

/** Written into the fragment where the PR number is not known yet; see {@link renderChangelogFragment}. */
export const PR_NUMBER_PLACEHOLDER = '__PR_NUMBER__';

/**
 * The same, for the cycle date. It rides in the HEADLINE because
 * `changelog-entry-uniqueness.test.ts` keys an entry on its bolded headline
 * and two cycles pushed onto one open refresh PR share a PR number: without
 * the date, two cycles that happened to add the same number of properties
 * would render byte-identical keys and red that fence.
 */
export const CYCLE_PLACEHOLDER = '__CYCLE__';

/**
 * The per-entry cap `tests/unit/scripts/changelog-entry-size.test.ts` enforces
 * over `changelog.d/entries/*.md`. Duplicated as a number rather than imported
 * because this file runs under plain `node` with nothing installed; the fence
 * is what enforces it, and a drift between the two only ever costs the
 * collapsed rendering below, never a red fragment.
 */
export const CHANGELOG_ENTRY_LIMIT = 2000;

/**
 * The resource types `STICKY_CC_MIGRATION_EXEMPT` lets return to their SDK
 * provider, read out of `provider-registry/sticky-exempt.ts` as TEXT.
 *
 * Only the changelog fragment reads this, and only to decide whether to state
 * that the auto-route pins `provisionedBy: 'cc-api'` ONE-WAY. That sentence is
 * false for an exempt type, so a parser that silently returned an empty set
 * would put a false claim in every future entry. It therefore REFUSES a source
 * it cannot read rather than reporting "nothing is exempt" — the same posture
 * as {@link parseSdkUnwiredByType}, and for the same reason: the caller cannot
 * tell an empty answer from a broken one.
 *
 * @param {string} registrySource
 * @returns {Set<string>}
 */
export function parseStickyCcMigrationExempt(registrySource) {
  // Bounded at the column-0 `]);` that closes the literal, so a later `new
  // Map` in the file cannot extend the slice. The KEYS are matched as the
  // first element of each two-element entry — not as "every AWS:: string in
  // the slice", which would also collect one quoted inside an entry's prose
  // fields and silently exempt a type nobody exempted.
  const table = /STICKY_CC_MIGRATION_EXEMPT[^=]*=\s*new Map(?:<[^>]*>)?\(\s*\[([\s\S]*?)\n\]\s*\)/.exec(
    registrySource
  );
  if (!table) {
    throw new Error(
      'could not read STICKY_CC_MIGRATION_EXEMPT out of provider-registry/sticky-exempt.ts — refusing to render a ' +
        'changelog fragment, because an unread table reads as "no type is exempt" and that is the ' +
        'polarity that ships a FALSE one-way-pin claim.'
    );
  }
  const types = [...table[1].matchAll(/\n\s*\[\s*\n\s*'(AWS::[\w:]+)'\s*,/g)].map((m) => m[1]);
  if (types.length === 0) {
    throw new Error(
      'STICKY_CC_MIGRATION_EXEMPT parsed to zero types — the table has entries in every shipped ' +
        'revision, so zero means the shape changed, not that the exemption was emptied.'
    );
  }
  // A PARTIAL parse is the dangerous outcome and the zero-check cannot see it:
  // an entry written on one line, or with a double-quoted key, is skipped while
  // its siblings match, and the skipped type then reads as NOT exempt — the
  // false ONE-WAY claim this function exists to prevent. So the matches are
  // cross-checked against a count of ENTRY OPENERS, which is shape-independent.
  const openers = [...table[1].matchAll(/\n\s{2}\[/g)].length;
  if (openers !== types.length) {
    throw new Error(
      `STICKY_CC_MIGRATION_EXEMPT has ${openers} entries but ${types.length} parsed as types — ` +
        'refusing a PARTIAL read, because a skipped entry reads as "not exempt" and ships a FALSE ' +
        'one-way-pin claim for that type.'
    );
  }
  return new Set(types);
}

/**
 * The resource types whose SDK provider OPTS OUT of the Cloud Control fallback
 * (`disableCcApiFallback = true`), read out of the provider sources.
 *
 * `ProviderRegistry.getProviderFor` THROWS `buildUnroutableSdkUnwiredMessage`
 * for such a type instead of auto-routing it, so a fragment that told the
 * issue-614 story about one would describe the opposite of what the deploy
 * does — a pre-flight refusal, not a value reaching AWS. Several providers opt
 * out and their fixtures are captured by the refresh, so this is a population
 * the renderer meets, not a hypothetical.
 *
 * Unreadable provider files are REPORTED rather than swallowed: a type whose
 * source could not be read is of unknown routing, and the caller words it as
 * such rather than assuming the ordinary path.
 *
 * @param {ReadonlyMap<string, string>} providerFiles type -> provider path, from {@link mapTypesToProviderFiles}
 * @param {string} [repoRoot]
 * @returns {{optedOut: Set<string>, unreadable: Set<string>}}
 */
export function parseCcFallbackOptOuts(providerFiles, repoRoot = REPO_ROOT) {
  /** @type {Set<string>} */
  const optedOut = new Set();
  /** @type {Set<string>} */
  const unreadable = new Set();
  for (const [resourceType, relPath] of providerFiles) {
    let source;
    try {
      source = readFileSync(join(repoRoot, relPath), 'utf8');
    } catch {
      unreadable.add(resourceType);
      continue;
    }
    // The optional type annotation may not span LINES: `[^=]*` did, so a doc
    // comment mentioning the field several lines above an unrelated `= true`
    // read as a declaration and would have turned the routed sentence into a
    // refusal that is false.
    if (/\bdisableCcApiFallback\s*(?::[^=\n]*)?=\s*true\b/.test(source)) optedOut.add(resourceType);
  }
  return { optedOut, unreadable };
}

/**
 * The types cdkd refuses outright rather than routing, read out of
 * `unsupported-types.generated.ts`.
 *
 * Same polarity argument as {@link parseStickyCcMigrationExempt}: an unread
 * table reads as "every type is routable", which is the direction that ships a
 * false claim, so an unparseable or empty set REFUSES.
 *
 * @param {string} generatedSource
 * @returns {Set<string>}
 */
export function parseNonProvisionableTypes(generatedSource) {
  const table = /NON_PROVISIONABLE_TYPES[^=]*=\s*new Set(?:<[^>]*>)?\(\s*\[([\s\S]*?)\n\]\s*\)/.exec(
    generatedSource
  );
  if (!table) {
    throw new Error(
      'could not read NON_PROVISIONABLE_TYPES out of unsupported-types.generated.ts — refusing to ' +
        'render a changelog fragment, because an unread table reads as "every type routes through ' +
        'Cloud Control" and that is the polarity that ships a FALSE auto-route claim.'
    );
  }
  const types = [...table[1].matchAll(/'([\w:]+::[\w:]+)'/g)].map((m) => m[1]);
  if (types.length === 0) {
    throw new Error(
      'NON_PROVISIONABLE_TYPES parsed to zero types — the generated set has entries in every ' +
        'shipped revision, so zero means the shape changed, not that AWS made everything routable.'
    );
  }
  return new Set(types);
}

/**
 * The registered SDK-provider types AWS reports NON_PROVISIONABLE, read out of
 * `SDK_PROVIDER_NON_PROVISIONABLE_TYPES` in `unsupported-types.ts` (issue
 * #3871). `getProviderFor` refuses their Cloud Control route per TYPE, whatever
 * the provider class declares, so they belong with the Tier 3 set rather than
 * with the provider-file opt-outs. Same refusal polarity as
 * {@link parseNonProvisionableTypes}: unread or empty REFUSES.
 *
 * @param {string} unsupportedTypesSource
 * @returns {Set<string>}
 */
export function parseSdkNonProvisionableTypes(unsupportedTypesSource) {
  const table =
    /SDK_PROVIDER_NON_PROVISIONABLE_TYPES[^=]*=\s*new Set(?:<[^>]*>)?\(\s*\[([\s\S]*?)\n\]\s*\)/.exec(
      unsupportedTypesSource
    );
  if (!table) {
    throw new Error(
      'could not read SDK_PROVIDER_NON_PROVISIONABLE_TYPES out of unsupported-types.ts — refusing ' +
        'to render a changelog fragment, because an unread table reads as "these types route ' +
        'through Cloud Control" and that is the polarity that ships a FALSE auto-route claim.'
    );
  }
  const types = [...table[1].replace(/\/\/.*$/gm, '').matchAll(/'(AWS::\w+::\w+)'/g)].map((m) => m[1]);
  if (types.length === 0) {
    throw new Error('SDK_PROVIDER_NON_PROVISIONABLE_TYPES parsed to zero types — the shape changed.');
  }
  return new Set(types);
}

/**
 * Every type Cloud Control has no handlers for, as the route reads it
 * (`hasNoCloudControlHandlers`): the generated Tier 3 set UNION the registered
 * NON_PROVISIONABLE types. Dropping either half would tell a changelog reader
 * that such a type's new property reaches AWS through Cloud Control.
 *
 * @param {string} [repoRoot]
 * @returns {Set<string>}
 */
export function loadNoCloudControlHandlerTypes(repoRoot = REPO_ROOT) {
  return new Set([
    ...parseNonProvisionableTypes(
      readFileSync(join(repoRoot, 'src/provisioning/unsupported-types.generated.ts'), 'utf-8')
    ),
    ...parseSdkNonProvisionableTypes(
      readFileSync(join(repoRoot, 'src/provisioning/unsupported-types.ts'), 'utf-8')
    ),
  ]);
}

/**
 * The changelog fragment a refresh cycle writes, or `null` when AWS added no
 * writable property and the cycle therefore ships no behaviour delta.
 *
 * **Every sentence here is derived, never judged.** The job renders this
 * unattended, so the fragment states only what the fixture diff and two
 * lookups settle: which type gained which property, that it is now a silent
 * drop routed through Cloud Control, whether the type is exempt from the
 * one-way `provisionedBy: 'cc-api'` pin, and whether the committed snapshot
 * marks it create-only. Anything needing a reading of WHY — how the property
 * interacts with a provider, which populations a claim holds over — belongs in
 * a maintainer's edit on top, not in a template: measured on PR
 * go-to-k/cdkd#3167, a hand-written fragment for exactly this delta needed
 * three review rounds to stop asserting things the code contradicted, and each
 * correction was a judgement call.
 *
 * Neither the PR number nor the cycle date is known when the diagnosis runs —
 * the pull request is created from the same job a step later — so both are
 * left as {@link PR_NUMBER_PLACEHOLDER} / {@link CYCLE_PLACEHOLDER} for the
 * publishing step to substitute. They are placeholders rather than omissions
 * so that a fragment which somehow reached `main` unsubstituted is GREPPABLE,
 * instead of quietly carrying no provenance. The DATE is in the headline
 * because `changelog-entry-uniqueness.test.ts` keys an entry on its bolded
 * headline: two cycles pushed onto one open refresh PR each render a fragment
 * with the same PR number, and without the date a same-sized pair of cycles
 * would collide and red that fence.
 *
 * `handledProperties` is subtracted because `gen-property-coverage.ts` skips a
 * handled property outright — it never becomes an `sdkUnwired` row, so every
 * sentence below would be false for it. The condition is reachable: measured
 * 2026-09-15, twelve properties across ten types are declared handled while
 * absent from the snapshot, and AWS republishing any of them is exactly the
 * event this renderer runs on.
 *
 * @param {{writableAdded: readonly AddedEntry[], exemptTypes: ReadonlySet<string>, unroutableTypes?: ReadonlySet<string>, unknownRoutingTypes?: ReadonlySet<string>, declared?: ReadonlyMap<string, ReadonlySet<string>>, sdkUnwiredRemoved?: readonly RemovedDropEntry[]}} input
 * @returns {string | null}
 */
export function renderChangelogFragment({
  writableAdded,
  exemptTypes,
  unroutableTypes = new Set(),
  unknownRoutingTypes = new Set(),
  declared = new Map(),
  sdkUnwiredRemoved = [],
}) {
  // A property the provider already DECLARES is not SDK-unwired and gets no
  // sentence; a type left with nothing gets no entry at all.
  const considered = writableAdded
    .map((e) => {
      const handled = declared.get(e.resourceType) ?? new Set();
      return {
        ...e,
        properties: e.properties.filter((p) => !handled.has(p)),
        createOnly: (e.createOnly ?? []).filter((p) => !handled.has(p)),
      };
    })
    .filter((e) => e.properties.length > 0);
  // The removal half needs no such filter: `collectFixtureDeltas` already
  // hands over the complement of the declared set, which is the only
  // population whose disappearance changes routing.
  const removedDrops = sdkUnwiredRemoved.filter((e) => e.properties.length > 0);
  if (considered.length === 0 && removedDrops.length === 0) return null;

  // Split BEFORE any sentence is written, into THREE buckets rather than two.
  // A type whose provider opts out of the Cloud Control fallback, or that AWS
  // reports NON_PROVISIONABLE, is REFUSED at pre-flight rather than auto-routed
  // (`provider-registry.ts` throws `buildUnroutableSdkUnwiredMessage`), so the
  // routed story is not merely incomplete for it — it says the opposite of what
  // a deploy does. And a type whose routing could not be ESTABLISHED at all
  // gets neither story: writing the refusal for it would assert a mechanism
  // nothing measured, which is the same false-claim class in the other
  // direction.
  const unknown = considered.filter((e) => unknownRoutingTypes.has(e.resourceType));
  const named = considered.filter((e) => !unknownRoutingTypes.has(e.resourceType));
  const routed = named.filter((e) => !unroutableTypes.has(e.resourceType));
  const unroutable = named.filter((e) => unroutableTypes.has(e.resourceType));

  const count = considered.reduce((n, e) => n + e.properties.length, 0);
  const pairs = considered.map(
    (e) => `${renderName(e.resourceType)}: ${e.properties.map(renderName).join(', ')}`
  );
  const pinned = routed.filter((e) => !exemptTypes.has(e.resourceType));
  const createOnly = considered.flatMap((e) =>
    (e.createOnly ?? []).map((p) => `${renderName(e.resourceType)}.${renderName(p)}`)
  );

  const removedCount = removedDrops.reduce((n, e) => n + e.properties.length, 0);
  const removedPairs = removedDrops.map(
    (e) => `${renderName(e.resourceType)}: ${e.properties.map(renderName).join(', ')}`
  );
  // The withdrawal half needs the SAME routing split as the addition half, and
  // for the same reason: on a type whose provider declines the Cloud Control
  // fallback, or that AWS reports NON_PROVISIONABLE, a remaining drop is
  // REFUSED at pre-flight rather than routed, so "still takes the Cloud
  // Control route" says the opposite of what a deploy does.
  const removedRoutable = removedDrops.filter(
    (e) => !unroutableTypes.has(e.resourceType) && !unknownRoutingTypes.has(e.resourceType)
  );
  const removedUnroutable = removedDrops.filter(
    (e) => unroutableTypes.has(e.resourceType) && !unknownRoutingTypes.has(e.resourceType)
  );
  const stillRouted = removedRoutable.filter((e) => e.retainsOtherDrops);
  // Split again on the sticky EXEMPTION: `wouldReturnToSdkProvider` lets a
  // 'cc-broken' type escape unconditionally and an 'sdk-coverage' type escape
  // exactly when both bags are drop-free — which IS this state — so the
  // "an existing cc-api record stays put" clause is false for both.
  const backToSdkSticky = removedRoutable.filter(
    (e) => !e.retainsOtherDrops && !exemptTypes.has(e.resourceType)
  );
  // BOUND: unreachable against the SHIPPED tables — both exempt types carry
  // zero `sdkUnwired` rows (`AWS::SNS::Topic` by its admission requirement,
  // `AWS::Scheduler::Schedule` as measured), so neither can appear in
  // `sdkUnwiredRemoved`. Kept because the exemption table is a curated list
  // that grows, and the arm it replaces asserted the opposite.
  const backToSdkExempt = removedRoutable.filter(
    (e) => !e.retainsOtherDrops && exemptTypes.has(e.resourceType)
  );

  // ONE headline covering whichever halves the cycle has. A refresh that only
  // withdraws properties ships a delta too -- the withdrawn key loses the
  // `sdkUnwired` row the issue-614 auto-route reads -- so it may not render an
  // addition-shaped headline over an empty addition list.
  const added = `${count} writable propert${count === 1 ? 'y' : 'ies'}`;
  const withdrawn = `${removedCount} writable propert${removedCount === 1 ? 'y' : 'ies'}`;
  const provenance =
    `(PR [#${PR_NUMBER_PLACEHOLDER}]` +
    `(https://github.com/go-to-k/cdkd/pull/${PR_NUMBER_PLACEHOLDER}))`;
  const changed =
    `Changed: \`tests/fixtures/cfn-schemas/\`, ` +
    `\`src/provisioning/property-coverage.generated.ts\` (regenerated).`;

  let headline;
  if (count > 0 && removedCount > 0) {
    headline =
      `- **The ${CYCLE_PLACEHOLDER} schema refresh adds ${added} and withdraws ${withdrawn}, ` +
      `so cdkd starts classifying the first set, and a template still carrying one of the second ` +
      `treats it as unrecognized ${provenance}** -- ` +
      `added: ${pairs.join('; ')}; withdrawn: ${removedPairs.join('; ')}. ${changed}`;
  } else if (count > 0) {
    headline =
      `- **AWS published ${added} the ${CYCLE_PLACEHOLDER} schema refresh now carries, so cdkd ` +
      `classifies ${count === 1 ? 'it' : 'each'} instead of treating ` +
      `${count === 1 ? 'it' : 'them'} as unrecognized ${provenance}** -- ` +
      `${pairs.join('; ')}. ${changed}`;
  } else {
    headline =
      `- **AWS withdrew ${withdrawn} in the ${CYCLE_PLACEHOLDER} schema refresh, so cdkd stops ` +
      `classifying ${removedCount === 1 ? 'it' : 'them'} and a template still carrying ` +
      `${removedCount === 1 ? 'it' : 'one'} treats it as unrecognized ${provenance}** -- ` +
      `${removedPairs.join('; ')}. ${changed}`;
  }

  const sentences = [headline];
  // How readily the last-resort trim gives each sentence up: HIGHER goes
  // first. Position is the wrong order — measured on a saturated cycle, the
  // addition half's long explanatory sentences survived while every
  // withdrawal note went, including the pre-flight-refusal-goes-away one this
  // half exists to report. Sentence 0 carries no priority and is never given
  // up: it holds both lists, the counts and the warn/drop outcome.
  /** @type {number[]} */
  const priority = [0];
  /** @param {string} text @param {number} giveUpFirst */
  const push = (text, giveUpFirst) => {
    sentences.push(text);
    priority.push(giveUpFirst);
  };
  /** Never given up while anything else remains: the largest delta this half reports. */
  const KEEP_LONGEST = 1;
  /** A per-type consequence: what happens to a stack of that type. */
  const CONSEQUENCE = 3;
  /** Explains a mechanism the code already enforces. */
  const EXPLANATION = 6;
  /** Reports an ABSENCE — nothing changed — so it is the cheapest to lose. */
  const ABSENCE = 9;
  // Indices the LAST-RESORT trim may drop, in the order it drops them. Both
  // are EXPLANATORY: the create-only sentence and the withdrawn-row mechanism
  // restate what the code does, while the headline and the per-type
  // consequence sentences say what happens to a user's stack. A cycle wide
  // enough to need this is one where the per-type lists have already
  // collapsed to counts, so the prose is all that is left to give up.
  /** @type {number[]} */
  const droppable = [];

  const routedCount = routed.reduce((n, e) => n + e.properties.length, 0);
  const routedNames = routed.map((e) => renderName(e.resourceType));
  if (routed.length > 0) {
    push(
      // The pronoun follows THIS sentence's own population: the global count
      // includes properties on refused types, so testing it said "them" of a
      // single routed property whenever an unroutable type rode along.
      `On ${routedNames.join(' / ')}, no SDK provider writes ${routedCount === 1 ? 'it' : 'them'} ` +
        `yet (\`not yet implemented by cdkd\`), so pre-flight classifies each as SDK-unwired and the ` +
        `issue [#614](https://github.com/go-to-k/cdkd/issues/614) auto-route sends a resource whose ` +
        `template carries one through Cloud Control, which forwards the full property map. Since issue ` +
        `#3713 a key absent from the snapshot already routed so, unless the state record held it with ` +
        `the declared value; such a resource moves on its next deploy.`,
      EXPLANATION
    );
  }

  const unroutableNames = unroutable.map((e) => renderName(e.resourceType));
  if (unroutable.length > 0) {
    push(
      `${unroutableNames.join(' / ')} cannot take that route — ` +
        `${unroutable.length === 1 ? 'its provider declines' : 'their providers decline'} the Cloud ` +
        `Control fallback, or AWS reports the type NON_PROVISIONABLE — so a template carrying one is ` +
        `REFUSED at pre-flight with the unroutable-property message instead of deploying.`,
      CONSEQUENCE
    );
  }

  const unknownNames = unknown.map((e) => renderName(e.resourceType));
  if (unknown.length > 0) {
    // What was actually established is "cdkd could not read the declaration",
    // and that is all this says. Writing the refusal sentence here would assert
    // a mechanism nothing measured — the class this whole template exists to
    // avoid — and writing the routed one would be worse still.
    push(
      // The two behaviours are NAMED rather than referred to: this sentence is
      // the only routing text in the fragment exactly when it stands alone, so
      // "either behaviour" would point at nothing.
      `cdkd could not read the routing declaration for ${unknownNames.join(' / ')}, so this entry ` +
        `does not state how a template carrying one deploys; check each type's provider before ` +
        `relying on it either auto-routing to Cloud Control or being refused at pre-flight.`,
      CONSEQUENCE
    );
  }

  const pinnedNames = pinned.map((e) => renderName(e.resourceType));
  if (pinned.length > 0) {
    push(
      `${pinnedNames.join(' / ')} ${pinned.length === 1 ? 'is' : 'are'} ` +
        `not in \`STICKY_CC_MIGRATION_EXEMPT\`, so an existing SDK-provisioned resource of ` +
        `${pinned.length === 1 ? 'that type' : 'those types'} whose template gains one moves to Cloud ` +
        `Control and pins \`provisionedBy: 'cc-api'\` ONE-WAY.`,
      CONSEQUENCE
    );
  }

  if (removedDrops.length > 0) {
    push(
      `The withdrawn ${removedCount === 1 ? 'key loses' : 'keys lose'} the \`sdkUnwired\` row that ` +
        `made the issue [#614](https://github.com/go-to-k/cdkd/issues/614) auto-route apply to ` +
        `${removedCount === 1 ? 'it' : 'them'}, so a template still carrying ` +
        `${removedCount === 1 ? 'it' : 'one'} is an UNRECOGNIZED property from this merge on: ` +
        `Cloud Control rejects it unless it is unchanged.`,
      EXPLANATION
    );
  }
  // Split on the same axis as the routable half, because the two states carry
  // OPPOSITE news. With a drop left the type stays refusable; with none left
  // the refusal itself goes away — and that is the largest delta this half can
  // report. `AWS::Logs::LogGroup` is the live shape: one sdkUnwired row
  // (`ResourcePolicyDocument`) on a provider that declines the CC fallback, so
  // AWS withdrawing it flips a HARD pre-flight refusal into an ordinary SDK
  // deploy that warns.
  const unroutableKeeping = removedUnroutable.filter((e) => e.retainsOtherDrops);
  const unroutableCleared = removedUnroutable.filter((e) => !e.retainsOtherDrops);
  // FIRST of the withdrawal notes, because the truncation arm gives up
  // notes from the END and this is the largest delta the half can report: a
  // template that pre-flight REFUSED outright now deploys. Push order is
  // severity order for whatever survives a saturated cycle.
  const unroutableClearedNames = unroutableCleared.map((e) => renderName(e.resourceType));
  if (unroutableCleared.length > 0) {
    push(
      `${unroutableClearedNames.join(' / ')} could not take that route — ` +
        `${unroutableCleared.length === 1 ? 'its provider declines' : 'their providers decline'} the ` +
        `Cloud Control fallback, or AWS reports the type NON_PROVISIONABLE — and now ` +
        `${unroutableCleared.length === 1 ? 'has' : 'have'} no ` +
        `actionable drop left, so the pre-flight REFUSAL goes with the withdrawn key: a template that ` +
        `was rejected outright now deploys on the SDK path, warning about the unrecognized property.`,
      KEEP_LONGEST
    );
  }
  const stillRoutedNames = stillRouted.map((e) => renderName(e.resourceType));
  if (stillRouted.length > 0) {
    // Scoped to a RESOURCE whose template carries one of the remaining drops,
    // the way the addition half is: routing is decided per resource from its
    // own property bag, not per type.
    push(
      `${stillRoutedNames.join(' / ')} still ${stillRouted.length === 1 ? 'carries' : 'carry'} ` +
        `another actionable drop, so a resource whose template sets one keeps taking the Cloud ` +
        `Control route and only the withdrawn ` +
        `${removedCount === 1 ? 'key stops' : 'keys stop'} reaching AWS.`,
      CONSEQUENCE
    );
  }
  const backToSdkNames = backToSdkSticky.map((e) => renderName(e.resourceType));
  if (backToSdkSticky.length > 0) {
    push(
      `${backToSdkNames.join(' / ')} ${backToSdkSticky.length === 1 ? 'has' : 'have'} no actionable ` +
        `drop left, so a NEW resource of ` +
        `${backToSdkSticky.length === 1 ? 'that type' : 'those types'} takes the SDK path; one whose ` +
        `state already records \`provisionedBy: 'cc-api'\` stays on Cloud Control.`,
      CONSEQUENCE
    );
  }
  const backToSdkExemptNames = backToSdkExempt.map((e) => renderName(e.resourceType));
  if (backToSdkExempt.length > 0) {
    // The sticky record does NOT hold these: `wouldReturnToSdkProvider` lets a
    // 'cc-broken' type out unconditionally, and an 'sdk-coverage' type out once
    // both bags are drop-free — which is exactly the state this arm describes.
    push(
      `${backToSdkExemptNames.join(' / ')} ${backToSdkExempt.length === 1 ? 'has' : 'have'} no ` +
        `actionable drop left and ${backToSdkExempt.length === 1 ? 'is' : 'are'} in ` +
        `\`STICKY_CC_MIGRATION_EXEMPT\`, so even a resource recorded ` +
        `\`provisionedBy: 'cc-api'\` returns to its SDK provider on the next mutating deploy.`,
      CONSEQUENCE
    );
  }
  const removedUnroutableNames = unroutableKeeping.map((e) => renderName(e.resourceType));
  if (unroutableKeeping.length > 0) {
    push(
      `${removedUnroutableNames.join(' / ')} never took that route — ` +
        `${unroutableKeeping.length === 1 ? 'its provider declines' : 'their providers decline'} the ` +
        `Cloud Control fallback, or AWS reports the type NON_PROVISIONABLE — so the SDK-unwired ` +
        `properties it still carries are REFUSED at pre-flight there rather than routed.`,
      CONSEQUENCE
    );
  }
  const removedUnknownNames = removedDrops
    .filter((e) => unknownRoutingTypes.has(e.resourceType))
    .map((e) => renderName(e.resourceType));
  if (removedUnknownNames.length > 0) {
    push(
      `cdkd could not read the routing declaration for ${removedUnknownNames.join(' / ')}, so this ` +
        `entry does not state what a remaining drop does there.`,
      CONSEQUENCE
    );
  }

  const createOnlySentence = (list) =>
    list === null
      ? `The snapshot marks none of them create-only, so \`createOnlyDrops\` and the record narrowing ` +
        `are unchanged; the capture is top-level-only, so it says nothing about a nested create-only path.`
      : `The snapshot marks ${list} create-only, so ${createOnly.length === 1 ? 'it joins' : 'they join'} ` +
        `\`createOnlyDrops\` and the record narrowing keeps ${createOnly.length === 1 ? 'it' : 'them'} in the ` +
        `record; the capture is top-level-only, so it says nothing about a nested create-only path.`;
  // Only when the cycle ADDED something: the sentence is about what joins
  // `createOnlyDrops`, and a removal-only cycle joins nothing.
  if (considered.length > 0) {
    push(createOnlySentence(createOnly.length === 0 ? null : createOnly.join(', ')), ABSENCE);
  }

  const assemble = () => `${sentences.filter((line) => line !== '').join(' ')}\n`;
  if (assemble().trimEnd().length <= CHANGELOG_ENTRY_LIMIT) return assemble();

  // A cycle adding many properties would otherwise render a fragment the size
  // fence REJECTS, which reds CI on a PR whose whole point is to be merged
  // unattended. EVERY per-type list collapses — there are four of them, and
  // collapsing only the first still left a wide cycle over the cap (measured).
  // The claims survive; the fixture diff in the same PR still names each
  // property.
  const collapseList = (index, from, to) => {
    if (index < 0 || index >= sentences.length) return;
    sentences[index] = sentences[index].replace(from, to);
  };
  // The headline is always sentence 0, and carries one list per half.
  const summarise = (/** @type {number} */ n, /** @type {number} */ types) =>
    `${n} across ${types} resource type${types === 1 ? '' : 's'}, listed in this PR's fixture diff`;
  if (count > 0) {
    collapseList(0, pairs.join('; '), summarise(count, considered.length));
  }
  if (removedCount > 0) {
    collapseList(0, removedPairs.join('; '), summarise(removedCount, removedDrops.length));
  }
  // Each replacement says what it COUNTS. "of them" after the headline
  // collapsed to a type count reads as a count of TYPES, which the create-only
  // list is not — it holds one entry per PROPERTY, so a 30-type cycle with two
  // create-only properties each would have claimed 60 of 30 types.
  for (const [names, replacement] of /** @type {Array<[string[], string]>} */ ([
    [routedNames, `${routed.length} of those types`],
    [unroutableNames, `${unroutable.length} of those types`],
    [unknownNames, `${unknown.length} of those types`],
    [pinnedNames, `${pinned.length} of those types`],
    [stillRoutedNames, `${stillRouted.length} of the withdrawing types`],
    [backToSdkNames, `${backToSdkSticky.length} of the withdrawing types`],
    [backToSdkExemptNames, `${backToSdkExempt.length} of the withdrawing types`],
    [removedUnroutableNames, `${unroutableKeeping.length} of the withdrawing types`],
    [unroutableClearedNames, `${unroutableCleared.length} of the withdrawing types`],
    [removedUnknownNames, `${removedUnknownNames.length} of the withdrawing types`],
  ])) {
    if (names.length === 0) continue;
    const joined = names.join(' / ');
    const at = sentences.findIndex((s) => s.includes(joined));
    collapseList(at, joined, replacement);
  }
  if (createOnly.length > 0) {
    const at = sentences.findIndex((s) => s.includes(createOnly.join(', ')));
    collapseList(
      at,
      createOnly.join(', '),
      `${createOnly.length} of the added propert${createOnly.length === 1 ? 'y' : 'ies'}`
    );
  }
  if (assemble().trimEnd().length <= CHANGELOG_ENTRY_LIMIT) return assemble();

  // Still over: a cycle carrying BOTH halves wide pays for two headline lists
  // and two mechanism sentences, and the collapsed lists alone do not get it
  // under (measured, 30 added + 30 withdrawn: 2057 against the 2000 cap). Drop
  // the EXPLANATORY sentences one at a time, never the consequences.
  // Give up in DESCENDING priority, so an absence goes before an explanation
  // and an explanation before any per-type consequence; ties break on
  // position, latest first. Never sentence 0. When anything goes, say how many
  // so a reader knows to read the pull request rather than assuming the entry
  // is complete.
  // Descending priority, position breaking ties. Interleaving the two halves
  // within a tier was tried and REVERTED, on a measurement taken over a FULLY
  // saturated cycle (every one of the twelve sentence slots populated): the
  // position tiebreak keeps 3 addition notes and 2 withdrawal ones, the
  // interleave 1 and 4. Both keep five; neither is balanced, they favour
  // opposite halves — so the simpler one, already pinned by the case below,
  // stays. Reachable only in theory: two of those twelve slots cannot fire
  // against the shipped tables at all.
  const order = sentences
    .map((_, index) => index)
    .filter((index) => index > 0)
    .sort((a, b) => priority[b] - priority[a] || b - a);
  let omitted = 0;
  for (const index of order) {
    if (sentences[index] === '') continue;
    sentences[index] = '';
    omitted += 1;
    // The exit test includes the NOTE, because an entry that silently lost a
    // sentence is the failure this arm exists to avoid: a reader would take it
    // for complete. So keep giving up until the remainder fits WITH the note.
    const note =
      `${omitted} further note${omitted === 1 ? '' : 's'} omitted to fit the entry cap; ` +
      `the pull request's diagnosis lists every type.`;
    const withNote = `${[...sentences.filter((line) => line !== ''), note].join(' ')}\n`;
    if (withNote.trimEnd().length <= CHANGELOG_ENTRY_LIMIT) {
      sentences.push(note);
      return assemble();
    }
  }
  return assemble();
}

/**
 * The whole document `--umbrella-checklist` writes: the rows, or the
 * finished-campaign sentinel when there are none.
 *
 * Split out of `main()` because the empty arm is otherwise UNREACHABLE from a
 * test — the real coverage map always has rows, so a mutation deleting the
 * sentinel survived every case (measured). The consuming workflow accepts rows
 * OR this sentinel and refuses anything else, so the branch that chooses
 * between them is exactly what has to be pinned.
 *
 * @param {string} generatedSource
 * @returns {string}
 */
export function renderUmbrellaDocument(generatedSource) {
  const rows = renderUmbrellaChecklist(generatedSource);
  return rows.length > 0 ? rows.join('\n') : UMBRELLA_EMPTY_SENTINEL;
}

/**
 * The HTML comment that makes a sub-issue findable BY TYPE.
 *
 * The reconciler has to answer "does `AWS::RDS::DBInstance` already have an
 * issue" on every run, and the honest key is neither the title nor the number.
 * A number needs state the workflow does not own; a title is human-editable and
 * a one-character edit would mint a duplicate on the next run and leave the
 * original open forever. A marker in the BODY is regenerated on every sync, so
 * it self-heals, and it is invisible to a reader.
 *
 * Exported so the workflow's fence pins this spelling against the reader in
 * `scripts/sync-backfill-issues.ts` — the failure mode of a drifted marker is silent DUPLICATE issue
 * creation, once per type per run, which is the worst thing this design can do.
 */
export const SUBISSUE_TYPE_MARKER_PREFIX = '<!-- backfill-type: ';

/** The closing half of {@link SUBISSUE_TYPE_MARKER_PREFIX}. */
export const SUBISSUE_TYPE_MARKER_SUFFIX = ' -->';

/**
 * The marker line identifying a per-type backfill sub-issue.
 *
 * @param {string} type
 */
export function subIssueTypeMarker(type) {
  return `${SUBISSUE_TYPE_MARKER_PREFIX}${type}${SUBISSUE_TYPE_MARKER_SUFFIX}`;
}

/**
 * The `Effort` band a type's remaining count implies.
 *
 * Derived rather than constant because the spread is two orders of magnitude —
 * 25 of the 44 live types hold 1-3 properties and three hold 24, 40 and 62 — and
 * a single band across that range makes the `effort:*` label (applied from this
 * line by `scripts/check-issue-classification-labels.ts`) useless for exactly
 * the filtering it exists for. The boundaries are the campaign's own shape, not
 * a guess: `<= 3` is the one-pull-request majority, `<= 12` still fits a single
 * review, and above that the type closes incrementally whatever anyone intends.
 *
 * @param {number} count
 * @returns {'small (S)' | 'medium (M)' | 'large (L)'}
 */
export function subIssueEffort(count) {
  if (count <= 3) return 'small (S)';
  if (count <= 12) return 'medium (M)';
  return 'large (L)';
}

/**
 * One per-type sub-issue's BODY, rendered whole.
 *
 * EVERY line is generated, and the body says so in its own first screen. There
 * is no human-owned half and no protected region: a per-type issue carries only
 * what the coverage map already knows, so there is nothing here a rewrite could
 * destroy. Anything a person wants to add belongs in a COMMENT, which the
 * reconciler never touches.
 *
 * That is also why the checkboxes are always rendered unchecked. A tick would be
 * overwritten on the next sync, so the box is a progress ILLUSION; what actually
 * closes a row is the property leaving `sdkUnwired`, at which point the row
 * disappears on its own.
 *
 * The classification block is not decoration. `.github/workflows/issue-conventions.yml`
 * runs `check-issue-dup-check.ts` on every `issues: opened` event with NO bot
 * exclusion, so a body without a `Dup-check:` line earns a failing check and a
 * posted comment on each of the forty-odd issues this mints. The line is true as
 * written: the reconciler looks for an existing issue for this exact type, by
 * marker, before creating one.
 *
 * @param {SdkUnwiredGroup} group
 * @returns {string}
 */
export function renderSubIssueBody({ type, properties }) {
  const count = properties.length;
  return [
    subIssueTypeMarker(type),
    '',
    '> **Generated — every line of this body is rewritten by**',
    '> **`.github/workflows/backfill-issues-sync.yml`** from `main`\'s copy of',
    '> `src/provisioning/property-coverage.generated.ts`. Hand edits are',
    '> overwritten on the next sync; comments are never touched, so discussion',
    '> belongs there. This issue is CLOSED automatically when the list below',
    '> empties; if the type regains a property, a new issue links back here.',
    '',
    `${count} writable ${count === 1 ? 'property' : 'properties'} of ${renderName(type)} ` +
      `${count === 1 ? 'is' : 'are'} in the coverage map's \`sdkUnwired\` set: the SDK provider ` +
      `does not wire ${count === 1 ? 'it' : 'them'}.`,
    '',
    '**A template using one does not lose it.** `ProviderRegistry.getProviderFor` sees the',
    'unwired property and auto-routes the whole resource through Cloud Control, which',
    'forwards the full property map to AWS (issue',
    '[#614](https://github.com/go-to-k/cdkd/issues/614)). The value reaches AWS and works.',
    'What the resource loses is the SDK fast path — and the route is STICKY, recorded as',
    '`provisionedBy: "cc-api"` on its state record.',
    '',
    'So backfilling is a PERFORMANCE and coverage job, not a data-loss fix.',
    '',
    '**Wiring alone only helps resources deployed AFTER it.** The cc-api route is',
    'recorded on the state record and is sticky, so an EXISTING resource stays on Cloud',
    'Control however complete its provider becomes. Returning those needs the type',
    'admitted to `STICKY_CC_MIGRATION_EXEMPT` in `src/provisioning/provider-registry/sticky-exempt.ts`',
    'as `mode: "sdk-coverage"` — and that entry demands evidence, not assertion: a',
    '`physicalIdForm` measured to be the SAME under both layers (false in general, for',
    'composite ids and ARN-vs-name divergences) and an `integFixture` naming a real',
    'directory with a row in the integ ledger. `sticky-exempt-registry.test.ts` fails the',
    'unit suite for an entry whose parity arm was never run against real AWS. Budget that',
    'separately from the wiring below; a pull request may reasonably do only the wiring',
    'and say so.',
    '',
    'Two edges. A provider declaring `disableCcApiFallback` (or a non-provisionable type)',
    'has no Cloud Control to fall back to, so cdkd refuses the deploy with an explicit',
    'error instead.',
    '',
    'And `--prefer-sdk-route` (formerly `--allow-unsupported-properties`) runs the OTHER way:',
    'it keeps the resource on the SDK path and accepts that the value is not written —',
    'the point being that the Cloud Control route is sticky. It is',
    'not the flag that reaches Cloud Control — `--recreate-via-cc-api` is. (Nor is',
    '`--allow-unsupported-types`: its route is only reachable when NO SDK provider is',
    'registered, and every type in this campaign has one.) Routing is per RESOURCE',
    'while the allow list is per `<Type>:<Prop>`, so the flag only keeps a resource on the',
    'SDK path when EVERY SDK-unwired property on it is allow-listed: one un-allowed sibling sends the',
    'whole resource to Cloud Control, and then the allow-listed properties reach AWS too.',
    '',
    '## Remaining',
    '',
    ...properties.map((property) => `- [ ] ${renderName(property)}`),
    '',
    '## Procedure',
    '',
    'Claim this type with a comment on this issue before starting. Comments are never',
    'rewritten by the sync, so claims, measurements and decisions live there.',
    '',
    'To decide a property will not be wired, declare it in the provider\'s',
    '`unhandledByDesign` with a rationale. It then leaves this list.',
    '',
    'Each backfill pull request:',
    '',
    '1. Picks this type (or a small related set) and one or more of the properties above.',
    '2. Wires each property into the provider\'s `create()` / `update()` SDK call.',
    '3. Optionally adds `readCurrentState` support so drift detection sees the field.',
    '4. Adds the property to the provider\'s `handledProperties`, and removes it from',
    '   `tests/fixtures/cfn-schemas/_todo-backfill.json` if it is listed there.',
    '5. Regenerates `src/provisioning/property-coverage.generated.ts` with',
    '   `vp run gen:property-coverage && vp run format`.',
    '6. Adds or extends an integ fixture that exercises the property. The integ MUST',
    '   ASSERT the value reached AWS (read it back via the relevant Describe/Get), not',
    '   merely deploy and destroy, and assert `provisionedBy=sdk` as a routing guard.',
    '   A clean destroy proves nothing about a property on an already-registered',
    '   provider: a wrong wire shape or a flipped CC-API route still passes it.',
    '',
    '**Write `Closes` only if the pull request takes this type to zero.** Otherwise',
    'write `Refs` and let the sync close this issue when the coverage map says so.',
    'A premature `Closes` splits the work: the next sync files a new issue for',
    'what is left, and claims on this one do not move with it.',
    '',
    '## Classification',
    '',
    `Dup-check: the sync reconciles by the \`backfill-type\` marker above, so this issue exists only because no OPEN issue carried the marker for ${renderName(type)}.`,
    '',
    'Session-fit: next (not this session) — a standing campaign, taken up when a',
    'lane chooses this type; nothing here is time-critical.',
    `Severity: low — by default nothing is lost: the resource auto-routes through Cloud Control and the value is applied. The cost is the SDK fast path, plus the sticky cc-api route that follows it. The value IS dropped for anyone who opted in with \`--allow-unsupported-properties\`, which is the case this backfill removes the need for.`,
    `Effort: ${subIssueEffort(count)} — ${count} ${count === 1 ? 'property' : 'properties'} to wire, each needing its SDK input shape, its drift read-back and an integration assertion that the value reached AWS. Returning ALREADY-DEPLOYED resources to the SDK path is separate and costs a measured physicalId-parity arm plus its own integ fixture; a pull request may do the wiring alone.`,
    'Estimate: ~1-2 h per property — the wire-side change is small; what eats the',
    'time is the integration fixture arm that reads the value back from AWS.',
    '',
  ].join('\n');
}

/**
 * The reconciliation PLAN `--backfill-issues` emits: one entry per resource
 * type that still has SDK-unwired properties, each carrying the title and body
 * its sub-issue should hold.
 *
 * Rendered HERE rather than in the workflow because a body is multi-line
 * attacker-adjacent text assembled from a generated file, and shell is the worst
 * place to assemble one — `scripts/sync-backfill-issues.ts` writes each body to a
 * file and never interpolates it into a command. It is also the half that can be
 * tested: a workflow's heredoc cannot.
 *
 * JSON rather than the parent's Markdown because the consumer is a loop, not a
 * splice. The `types` wrapper is deliberate: a bare array's empty case and a
 * failed parse both render as `[]`, and this mode has the same
 * finished-versus-broken ambiguity `UMBRELLA_EMPTY_SENTINEL` exists to resolve
 * for the flat checklist. An object makes "the key is present and empty"
 * distinguishable from "there is no document".
 *
 * @param {string} generatedSource
 * @returns {string}
 */
export function renderSubIssuePlan(generatedSource) {
  const groups = parseSdkUnwiredByType(generatedSource);
  return JSON.stringify(
    {
      types: groups.map(({ type, properties }) => ({
        type,
        count: properties.length,
        title: `Backfill SDK-unwired properties: ${type}`,
        body: renderSubIssueBody({ type, properties }),
      })),
    },
    null,
    2
  );
}

/**
 * Flags that take no value, so a following token is never theirs.
 *
 * EXPORTED for its fence: this is a second copy of a `KNOWN_FLAGS` fact, and
 * nothing compared them — a future boolean flag left out re-opens the swallowed
 * positional this set exists to stop, and a value-taking flag wrongly added
 * makes its value report as unrecognized. `tests/unit/scripts/umbrella-checklist-no-deps.test.ts`
 * pins the partition.
 */
export const VALUELESS_FLAGS = new Set(['--umbrella-checklist', '--backfill-issues']);

/**
 * The modes that render one committed file and exit — no dependency load, no
 * fixture walk, no `git show`, and a failure that must reach the caller as a
 * non-zero exit rather than as a sentence on stdout.
 *
 * ONE set, because the property it names was previously spelled out at THREE
 * call sites as `args.includes('--umbrella-checklist')`: the early return in
 * {@link main}, the entry point's skip-the-loader arm, and the `catch`'s
 * `consumedByAWorkflow`. Those three have to agree — a mode in the first two but
 * not the third renders its crash as `_The automated diagnosis failed to run_`
 * at exit 0, which the consuming workflow writes into an issue as if it were the
 * content — and three literals agreeing is a property nothing checked. Adding
 * `--backfill-issues` would have had to be remembered three times.
 *
 * Membership implies both `KNOWN_FLAGS` (or the invocation is refused before the
 * mode runs) and {@link VALUELESS_FLAGS} (the workflows pass these bare); both
 * containments are fenced in `tests/unit/scripts/umbrella-checklist-no-deps.test.ts`
 * rather than restated as a second literal here.
 */
export const RENDER_ONLY_FLAGS = new Set(['--umbrella-checklist', '--backfill-issues']);

/**
 * Classify an argv list the way {@link main} does — ONE implementation, because
 * the entry point has to make the same call BEFORE loading anything and two
 * spellings of "is this argv valid" is how they come to disagree. It already
 * had: the first cut tested only dash-leading tokens, so `failed-checks
 * property-coverage` still reported a missing dependency and named the wrong
 * file, which is the misreport the pre-check exists to remove.
 *
 * @param {string[]} args
 * @returns {{ unknown: string[], repeated: string[], valued: string[] }}
 */
export function classifyArgs(args) {
  /** @type {string[]} */
  const unknown = [];
  /** @type {string[]} */
  const repeated = [];
  /** Valueless flags given a glued value. */
  const valued = [];
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    // One classification per token, so the glued and space spellings take the
    // SAME path — an earlier revision `continue`d on the glued form before the
    // repeat check and `--nested-key-rc=0 --nested-key-rc=3` still rendered
    // clean.
    //
    // The `valued` arm below DOES `continue` before `seen`, and that is not
    // the same hazard: it refuses the invocation outright, so a repeat it
    // leaves unreported changes nothing about the outcome. Traced:
    // `--umbrella-checklist --umbrella-checklist=x` reports the glued value,
    // not the repeat, and still exits 1 on stderr.
    const flag = knownFlagFor(a);
    if (flag === undefined) {
      unknown.push(a);
      continue;
    }
    // A GLUED spelling of a flag that takes no value is not a valid
    // invocation, and accepting it was worse than cosmetic: `main()` selects
    // the checklist mode with `args.includes('--umbrella-checklist')`, which
    // the `=` form misses, so `--umbrella-checklist=x` fell through to the full
    // refresh-report path — reporting a missing dependency and naming the wrong
    // file on the no-install runner, the exact misread this classifier exists
    // to remove.
    if (a !== flag && VALUELESS_FLAGS.has(flag)) {
      // Its own bucket, not `unknown`: reporting it there produced a
      // self-contradicting sentence — "unrecognized flag(s):
      // --umbrella-checklist=true — known flags are …, --umbrella-checklist, …"
      // — leaving the reader to spot the `=true` themselves.
      valued.push(flag);
      continue;
    }
    // A REPEAT is not a valid invocation: `rawArg` reads exactly ONE of them and
    // WHICH one depends on the spelling — it looks for the glued form before
    // the space form, so `--nested-key-rc 0 --nested-key-rc=3` reads 3 while
    // the other three orderings read 0. Either way a value is silently
    // discarded, which rendered the clean verdict over a failing checker: the
    // last argv shape that still reached a confident answer.
    if (seen.has(flag)) repeated.push(flag);
    seen.add(flag);
    if (a === flag && !VALUELESS_FLAGS.has(flag)) {
      // Its value is consumed only if it could BE one. A dash-leading token is
      // not a value here — the same rule `rawArg` applies — so consuming it
      // blindly would let `--failed-checks --skipped-log <path>` swallow the
      // second flag and report the PATH as the unknown argument.
      //
      // And only for a flag that TAKES one: `--umbrella-checklist` is boolean,
      // so it used to swallow a following positional and render a full
      // checklist for an invocation nobody wrote.
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('-')) i += 1;
    }
  }
  return { unknown, repeated, valued };
}

function main() {
  const args = process.argv.slice(2);

  // An unrecognised flag must NOT silently fall through: every reader's
  // absent-flag arm is the permissive one (`''` for the logs, "nothing failed"
  // for the check list), so a typo, a retired flag or a single-dash spelling
  // all render as clean. Same guard, and the same reasoning, as the sibling
  // producer `refresh-cfn-schemas.mjs` carries.
  // EVERY unrecognised argument, not just the dash-leading ones: this script
  // takes no positionals, and `failed-checks property-coverage` — one spelling
  // over from the `-failed-checks` the first guard caught — fell straight
  // through to the permissive arms and rendered the clean verdict. A guard
  // covering fewer spellings than its subject accepts is the shape this whole
  // file kept producing.
  const { unknown, repeated, valued } = classifyArgs(args);

  if (repeated.length > 0) {
    throw new Error(
      `flag(s) given more than once: ${[...new Set(repeated)].join(', ')} — only one would ` +
        'have been read, and which one depends on the spelling. Refusing to report from an ' +
        'invocation this script did not understand.'
    );
  }
  if (valued.length > 0) {
    throw new Error(
      `${[...new Set(valued)].join(', ')} takes no value — the \`=\` spelling is not the same ` +
        'flag, and this script selects that mode by an exact match, so it would have run ' +
        'something else entirely. Refusing to report from an invocation this script did not ' +
        'understand.'
    );
  }
  if (unknown.length > 0) {
    throw new Error(
      `unrecognized flag(s): ${unknown.join(', ')} — known flags are ${KNOWN_FLAGS.join(', ')}. ` +
        'Refusing to report from an invocation this script did not understand.'
    );
  }

  // `--umbrella-checklist` renders the generated block and exits; it shares this
  // script only because the coverage-module parser already lives here.
  //
  // It returns HERE, before any of the refresh-report setup, and that position
  // is load-bearing rather than tidy. The mode reads one file —
  // `property-coverage.generated.ts` — but sitting further down it first ran
  // `loadDeclaredProperties`, `readdirSync` over the fixtures,
  // `assertFixtureFloor` and `collectFixtureDeltas`, the last of which shells
  // out to `git show` once per fixture to fetch the committed version. None of
  // that feeds the checklist, and all of it can FAIL: the umbrella sync
  // workflow (go-to-k/cdkd#2774) runs this mode from a plain `main` checkout
  // with no refresh in front of it, so a floor tuned for the refresh's
  // population, or a git object the sync's shallow clone lacks, would abort a
  // render whose own input was sitting there readable.
  if (args.includes('--umbrella-checklist')) {
    process.stdout.write(renderUmbrellaDocument(loadDeclaredPropertiesSource()) + '\n');
    return;
  }
  // The same early position, for the same reasons, and reading the same one
  // file: this mode renders the PER-TYPE plan the sub-issue reconciler consumes.
  // Both arms are in RENDER_ONLY_FLAGS, which is what keeps the entry point and
  // the top-level `catch` treating them alike.
  if (args.includes('--backfill-issues')) {
    process.stdout.write(renderSubIssuePlan(loadDeclaredPropertiesSource()) + '\n');
    return;
  }
  // The third reader, and it was the last one still silent on both counts: a
  // flag with no value AND a path that does not exist both returned `''`.
  // `--nested-key-log` is rescued by its `--nested-key-rc` companion, but
  // `--skipped-log` has none and the section is omitted when empty — so an
  // unread log was byte-identical to "everything was refreshed".
  /**
   * The raw value of a flag, in either spelling, or `undefined` when absent.
   *
   * `--flag=value` was invisible to all three readers: `args.indexOf(flag)`
   * returns -1, so a mistyped invocation fell through to each reader's
   * absent-flag arm — `''` for the log readers and 0 ("the checker succeeded")
   * for the status one. Only the workflow's space form held it shut, and the
   * fence for THAT accepted `--skipped-log=...` too.
   *
   * A value that is itself a flag is no value at all, in either dash spelling:
   * the guard covered `--x` only, so `--failed-checks -property-coverage`
   * fabricated a failed check named `-property-coverage`.
   */
  const rawArg = (/** @type {string} */ flag) => {
    // BOTH spellings take the dash test. The glued branch returned early and
    // skipped it, so `--failed-checks=-property-coverage` fabricated exactly
    // the check the space-form guard was written to kill — the two halves were
    // added to this function in the same round and never crossed.
    const glued = args.find((a) => a.startsWith(`${flag}=`));
    if (glued !== undefined) {
      const value = glued.slice(flag.length + 1);
      return /^-/.test(value) ? null : value;
    }
    const i = args.indexOf(flag);
    if (i === -1) return undefined;
    const value = args[i + 1];
    return value === undefined || /^-/.test(value) ? null : value;
  };

  const readArg = (/** @type {string} */ flag) => {
    const path = rawArg(flag);
    if (path === undefined) return '';
    if (path === null || path === '') {
      throw new Error(`${flag} was given with no value — refusing to report from an unread file.`);
    }
    if (!existsSync(path)) {
      throw new Error(
        `${flag} names ${path}, which does not exist — refusing to report from an unread file.`
      );
    }
    if (statSync(path).isDirectory()) {
      throw new Error(
        `${flag} names ${path}, which is a directory — refusing to report from an unread file.`
      );
    }
    return readFileSync(path, 'utf8');
  };

  const providerFiles = mapTypesToProviderFiles(readProviderRegistrationSource(REPO_ROOT));

  // Which properties each provider DECLARES. A removal only needs a decision
  // when something declares the property — otherwise the property leaving the
  // schema changes nothing and reporting it is pure noise. Measured on real
  // drift before this filter: 5 removals reported, of which 4 were `Id` on
  // types no provider declares it for.
  //
  // Read from the generated coverage module rather than re-parsing providers:
  // `gen-property-coverage.ts` writes `handled` VERBATIM from the declaration
  // and does not intersect it with the fixture, so a property AWS just removed
  // is still listed there — which is exactly the "now bogus" condition.
  const declared = loadDeclaredProperties();

  // `--fixtures-dir=` is a TEST SEAM, the same shape `gen-nested-key-coverage.ts`
  // uses for `--providers-dir=`. It exists because the floor's call site was
  // otherwise unreachable and got covered by a source-shape assertion instead —
  // and that assertion could not see the call wrapped in `try {} catch {}`,
  // which measured as printing the exact clean verdict the floor exists to
  // prevent. A seam that makes the real path testable beats a fence over its
  // spelling.
  const fixturesDir = rawArg('--fixtures-dir') || FIXTURES_DIR;
  const fixtureFiles = readdirSync(fixturesDir).filter(
    (f) => f.endsWith('.json') && !f.startsWith('_')
  );
  assertFixtureFloor(fixtureFiles.length, declared.size);
  const fixturesRel = relative(REPO_ROOT, fixturesDir);
  const committed = committedVersions(fixtureFiles.map((file) => `${fixturesRel}/${file}`));
  const {
    removed,
    writableAdded,
    sdkUnwiredRemoved,
    readOnlyAddedCount,
    unreadable,
    identifierChanges,
  } = collectFixtureDeltas({
    files: fixtureFiles,
    // Follows the seam too. Leaving this hard-coded while `currentOf` moved is
    // harmless for the empty directory the test uses, and wrong for any other:
    // it would diff scratch content against the real committed fixtures.
    committedOf: (file) => {
      const key = `${fixturesRel}/${file}`;
      return committed.has(key) ? committed.get(key) : UNREADABLE;
    },
    currentOf: (file) => readFileSync(join(fixturesDir, file), 'utf8'),
    providerFiles,
    declared,
  });

  // The WRITE mode, and it returns here — before the report, the checkers and
  // the nested-key log are even read. It runs as its own workflow step, BEFORE
  // the checks, because the whole point is that `property-coverage` should be
  // green by the time it runs on a property nothing was ever going to decide
  // differently.
  const autoOut = rawArg('--write-auto-tolerated');
  if (autoOut === null || autoOut === '') {
    throw new Error(
      '--write-auto-tolerated was given with no value — there is nowhere to record which ' +
        'properties were settled automatically, and the report renders that file.'
    );
  }
  if (autoOut !== undefined) {
    writeFileSync(
      autoOut,
      `${JSON.stringify(writeAutoTolerated(removed, providerFiles), null, 2)}\n`
    );
    return;
  }

  // An UNREADABLE status is not a successful one: a mistyped value used to
  // return 0 — "the checker succeeded" — silently restoring the behaviour where
  // a checker that never ran renders as "additions only".
  //
  // An ABSENT flag is different and stays 0: this script is also run by hand
  // (the runbook's `vp run audit:nested-key-coverage:check` loop), and refusing
  // every manual invocation is not a safety property. The risk the absent arm
  // carries — the WORKFLOW dropping the flag — is guarded where the evidence
  // still exists, by the workflow test asserting it passes the variable.
  // A flag PRESENT with no value is unreadable, not empty — the same
  // distinction `readNumArg` draws, and its twin here fails open the same way:
  // an empty list reads as "nothing failed".
  const readArgValue = (/** @type {string} */ flag) => {
    const raw = rawArg(flag);
    if (raw === undefined) return '';
    if (raw === null) {
      throw new Error(`${flag} was given with no value — refusing to report from an unread list.`);
    }
    return raw;
  };
  const readNumArg = (/** @type {string} */ flag) => {
    const raw = rawArg(flag);
    if (raw === undefined) return 0;
    if (raw === null || raw.trim() === '') return 1;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 1;
  };
  const nestedKey = parseNestedKeyDivergences(
    readArg('--nested-key-log'),
    readNumArg('--nested-key-rc')
  );
  // Properties the WRITE step already settled, subtracted from `removed` so
  // they are not also reported as needing a decision. They keep their own
  // section below: an automatic write is exactly the thing a reader should be
  // able to audit, and burying it would make the job's own silence the only
  // evidence it happened.
  const autoRecord = readArg('--auto-tolerated');
  /** @type {Array<{resourceType: string, property: string, rationale: string}>} */
  let autoTolerated = [];
  /** @type {Array<{resourceType: string, property: string, reason: string}>} */
  let autoEscalated = [];
  if (autoRecord !== '') {
    const parsed = JSON.parse(autoRecord);
    autoTolerated = Array.isArray(parsed.written) ? parsed.written : [];
    autoEscalated = Array.isArray(parsed.escalated) ? parsed.escalated : [];
  }
  // The record's own claim, checked against the FILE. `written` says the run
  // meant to write an entry; only the tolerance file says one is there, and the
  // list is what suppresses a decision and lowers the count. A stale record
  // from an earlier run — or one naming a property this cycle did not settle —
  // would otherwise hide a live decision behind a write that is not on the
  // branch.
  // REPO_ROOT, deliberately, and NOT the `--fixtures-dir` seam. The three
  // readers of this file must name one path or "settled" means different
  // things in different places, which is the whole defect go-to-k/cdkd#3005
  // turned out to carry: `writeAutoTolerated` takes a `repoRoot` seam and is
  // called here with the default, and the CI-side oracle
  // (`tests/unit/provisioning/_property-coverage-utils.ts`) resolves it from
  // its own location. Pointing this read at `fixturesDir` was tried and
  // REVERTED: it would have had the Settle step write one file while the
  // diagnosis read another. It changed nothing observable either way —
  // measured 2026-09-12, a `--fixtures-dir` run pointed OUTSIDE a repository
  // reports all 134 fixtures "could not read", because `committedOf` follows
  // the seam too and git cannot resolve such a path, so `removed` is empty
  // there and this map is never consulted for a subtraction. The qualifier is
  // load-bearing because the fixtures RESOLVE inside one — which is how the
  // tolerance-file arm cases reach this read at all, by relocating the SCRIPT.
  // They reach the read with `removed` still empty, though: their scratch repo
  // commits the fixtures verbatim, so the committed and working-tree sides
  // agree and the report says "additions only" (measured 2026-09-12). A cycle
  // carrying a real removal is what consults the map.
  const tolerancePath = join(REPO_ROOT, 'tests/fixtures/cfn-schemas/_todo-backfill.json');
  /** @type {Record<string, Record<string, string>>} */
  let liveTolerance = {};
  if (existsSync(tolerancePath)) {
    // Wrapped, and the empty fallback is the SAFE direction: settling nothing
    // OVER-counts, while throwing here would kill the run before
    // `renderDiagnosis` writes anything — and the report going out is the
    // priority this file argues for at the render call below, because the pull request
    // is how the human finds out at all. An unparseable tolerance file also
    // reds `property-coverage` on its own, so the state is reported rather than
    // swallowed.
    //
    // On the WORKFLOW path this guard is inert and the comment should not
    // pretend otherwise: `writeAutoTolerated` parses the same file UNWRAPPED in
    // the Settle step, which runs first under the same `if:` and
    // `set -euo pipefail`, so an unparseable file fails there and Diagnose is
    // skipped. What this covers is the by-hand invocation and any future
    // ordering where Diagnose reaches the file first.
    try {
      liveTolerance = JSON.parse(readFileSync(tolerancePath, 'utf8')).bogusTolerated ?? {};
    } catch (/** @type {any} */ error) {
      process.stderr.write(
        `could not read ${tolerancePath} (${error?.message ?? error}) — no removal will be ` +
          'treated as settled, so this report OVER-counts rather than hiding a decision.' +
          // Gated, like the absent-file arm below: a by-hand run passes no
          // `--auto-tolerated` record, and "The 0 write(s) … are dropped" reads
          // as a second, invented failure.
          (autoTolerated.length > 0
            ? ` The ${autoTolerated.length} write(s) this cycle recorded are dropped from the ` +
              'report with them, for the same reason.'
            : '') +
          '\n'
      );
    }
  } else if (autoTolerated.length > 0) {
    // An ABSENT file with a non-empty `written` record is contradictory —
    // `writeAutoTolerated` reads the file before writing it, so it cannot have
    // written to one that is not there. The cross-check below empties
    // `autoTolerated` in that state, which silently removes the whole "the job
    // SETTLED itself" section, so the state is announced rather than left to be
    // read as "this cycle settled nothing".
    //
    // Covered, by `main()`'s tolerance-file arms — and the route there is worth
    // naming, because an earlier revision of this comment claimed the arm was
    // unreachable without editing the repo and was WRONG. `REPO_ROOT` is
    // `join(__dirname, '..')`, so a COPY of this script under a scratch root
    // relocates the pin with it; the case spawns that copy with the tolerance
    // file absent. The same seam covers the catch arm above and the
    // cross-check filter below, which that revision also wrote off.
    process.stderr.write(
      `${tolerancePath} does not exist, but the auto-tolerated record names ` +
        `${autoTolerated.length} write(s) — dropping them from the report; nothing is treated ` +
        'as settled, so this report OVER-counts rather than hiding a decision\n'
    );
  }
  autoTolerated = autoTolerated.filter(
    (w) => liveTolerance[w.resourceType]?.[w.property] !== undefined
  );
  // `autoTolerated` is passed so the two sections cannot both claim a property:
  // the Settle step wrote this cycle's entries into the file this map was read
  // from, so without it every auto-settled property renders twice, the second
  // time under prose saying an earlier cycle wrote it.
  const { remaining: removedForReport, settled: alreadyTolerated } = partitionSettledRemovals(
    removed,
    liveTolerance,
    autoTolerated
  );

  const failedChecks = readArgValue('--failed-checks')
    .split(',')
    .map((c) => c.trim())
    .filter((c) => c !== '');
  // A log naming missing paths IS a red sdk-wire run, whatever the list says:
  // the paths must not render with no failed check to sit under (and count).
  const wireMissingNested = parseWireMissingNested(readArg('--sdk-wire-log'));
  if (wireMissingNested.length > 0 && !failedChecks.includes('sdk-wire-coverage')) {
    failedChecks.push('sdk-wire-coverage');
  }
  const allDivergences = nestedKey.divergences;
  const skipped = readArg('--skipped-log')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^AWS::/.test(l));

  // Version lag is asked only when a divergence needs it — never on the happy
  // path — and for EVERY divergent type's clients rather than the first one's
  // first import. Each distinct client is asked once; the failure of any single
  // lookup is silent by construction and shows up as an absent row, which the
  // rendered section names as UNKNOWN rather than ruled out.
  const sdkLag = buildSdkLag(allDivergences, (t) => sdkClientVersions(providerFiles.get(t)));

  // Runs AFTER `buildSdkLag` because it consumes its rows, and BEFORE anything
  // reads `divergences`: the report and the count must both see the narrowed
  // list, or the body would label a finding the title does not count. Only a
  // client already known to be BEHIND is ever downloaded, so a refresh with no
  // lagging client makes no request at all.
  const {
    divergences,
    pendingSdkBump,
    unresolved: unresolvedSdkLag,
  } = partitionPendingSdkBump({
    divergences: allDivergences,
    sdkLag,
  });

  // Written as a SIDE EFFECT of the same invocation that renders the report,
  // rather than exposed as a second mode the workflow runs again. A second run
  // would re-read `--nested-key-log` and `--failed-checks` from its own argv,
  // so a workflow that passed one of them to the report and not to the count
  // would mark a PR "no decisions needed" over a report listing several —
  // exactly the shape `--failed-checks` already produced once, and the shape
  // this file's argv guards exist to refuse. One invocation cannot disagree
  // with itself.
  const countOut = rawArg('--decision-count-out');
  if (countOut === null || countOut === '') {
    throw new Error(
      '--decision-count-out was given with no value — there is no file to write the count to, ' +
        'and an unwritten count is what the marking step refuses to re-mark from.'
    );
  }
  // The REPORT goes out first, and a failure to write the count does not stop
  // it. This ordering is load-bearing, and getting it backwards reversed the
  // job's own stated priority: `--decision-count-out` rides on the SAME
  // invocation that renders the PR body, so a throw here failed the Diagnose
  // step, and Publish and Mark carry plain `if:` conditions — which GitHub
  // ANDs with an implicit `success()` — so the drift went uncommitted and NO
  // PR opened at all. The workflow comment two steps up says exactly why that
  // is the wrong trade: the PR is how the human finds out.
  //
  // Nothing is lost by being forgiving here, because the marking step refuses
  // an absent or empty count file rather than reading it as zero. The failure
  // is still LOUD — it reddens that step — but it reddens it beside a PR that
  // exists.
  process.stdout.write(
    renderDiagnosis({
      removed: removedForReport,
      autoTolerated,
      alreadyTolerated,
      autoEscalated,
      writableAdded,
      readOnlyAddedCount,
      divergences,
      pendingSdkBump,
      unresolvedSdkLag,
      nestedKeyUnparsed: nestedKey.unparsedFailure,
      failedChecks,
      wireMissingNested,
      unreadable,
      identifierChanges,
      skipped,
      sdkLag,
    }) + '\n'
  );

  if (countOut !== undefined) {
    try {
      writeFileSync(
        countOut,
        `${countDecisions({ removed: removedForReport, divergences, pendingSdkBump, nestedKeyUnparsed: nestedKey.unparsedFailure, failedChecks, unreadable, identifierChanges })}\n`
      );
    } catch (err) {
      process.stderr.write(
        `diagnose-schema-refresh: could not write the decision count to ${countOut} ` +
          `(${err instanceof Error ? err.message : String(err)}). The marking step will refuse ` +
          'to re-mark from a missing count.\n'
      );
    }
  }

  // Same invocation, same reason as the count: the fragment is a reading of
  // THIS diagnosis's fixture deltas, and a second run after Publish would
  // compare the fixtures against themselves and render nothing. Forgiving on
  // failure for the same reason too — a fragment that fails to write must not
  // cost the PR, which is how the human finds out at all. The publishing step
  // refuses to commit a fragment it cannot substitute the PR number into, so a
  // missing one degrades to "no changelog entry", never to a wrong one.
  const changelogOut = rawArg('--changelog-out');
  if (changelogOut === null || changelogOut === '') {
    throw new Error(
      '--changelog-out was given with no value — there is no file to write the fragment to.'
    );
  }
  if (changelogOut !== undefined) {
    try {
      const optOuts = parseCcFallbackOptOuts(providerFiles);
      const nonProvisionable = loadNoCloudControlHandlerTypes();
      const fragment = renderChangelogFragment({
        writableAdded,
        exemptTypes: parseStickyCcMigrationExempt(
          readFileSync(join(REPO_ROOT, 'src/provisioning/provider-registry/sticky-exempt.ts'), 'utf-8')
        ),
        // A type whose provider source could not be READ is treated as
        // unroutable: the routed sentence is the one that can be false in the
        // dangerous direction (it tells a user the value reaches AWS), and the
        // refusal sentence is the conservative reading of an unknown.
        unroutableTypes: new Set([...nonProvisionable, ...optOuts.optedOut]),
        // Routing NOT ESTABLISHED, which is a third answer and not a synonym
        // for either. `mapTypesToProviderFiles` DROPS a registration whose
        // path it cannot resolve, so a type can be missing from the opt-out
        // scan without ever being reported unreadable — and it would then take
        // the routed story by default, which is how the refusal case reopens
        // through a different door.
        // NON_PROVISIONABLE is excluded from BOTH arms: `getProviderFor`
        // refuses such a type on that disjunct alone, without consulting the
        // provider source, so its routing IS established even when the source
        // is unreadable or its registration never mapped.
        unknownRoutingTypes: new Set(
          [
            ...optOuts.unreadable,
            ...[...writableAdded, ...sdkUnwiredRemoved]
            .map((e) => e.resourceType)
            .filter((t) => !providerFiles.has(t)),
          ].filter((t) => !nonProvisionable.has(t))
        ),
        // What each provider already DECLARES. A declared property never
        // becomes an `sdkUnwired` row (`gen-property-coverage.ts` skips it), so
        // every sentence the fragment writes would be false for one.
        declared,
        // The removal half. Its population is the COMPLEMENT of `removed`:
        // a withdrawn property the provider declares was never a drop, and
        // the report escalates that as a bogus declaration instead.
        sdkUnwiredRemoved,
      });
      // An empty file, not a missing one: the publishing step distinguishes
      // "this cycle ships no behaviour delta" from "the diagnosis died before
      // it got here", and only the first may pass silently.
      writeFileSync(changelogOut, fragment ?? '');
    } catch (err) {
      process.stderr.write(
        `diagnose-schema-refresh: could not write the changelog fragment to ${changelogOut} ` +
          `(${err instanceof Error ? err.message : String(err)}). The refresh PR will carry no ` +
          'changelog entry; write one by hand before merging if it adds a writable property.\n'
      );
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // The one mode that must run with NO dependencies installed keeps its graph to
  // `node:` builtins; every other mode loads the evidence helpers first. Written
  // as a positive test of THIS mode rather than a list of the others, so a mode
  // added later loads them by default — the safe direction, since the cost is an
  // install the workflow already performs and the alternative is a mode that
  // silently reaches `requireEvidenceDeps`'s refusal.
  //
  // OUTSIDE the swallow below, deliberately. A failure HERE is not a failed
  // diagnosis — it is the run never having had its inputs — and the swallow's
  // justification ("a broken diagnosis must not take down the PR it describes")
  // does not carry: rendering the could-not-run sentence at exit 0 would report
  // a missing dependency as a report cdkd chose to write, which is the same
  // misread the lazy import removes one layer down.
  let inputsReady = true;
  // A BAD INVOCATION must reach `main()`'s own guard rather than the loader: the
  // load runs first, so without this a typo on the no-install runner reports a
  // missing dependency and names the wrong file. Classified by the SAME
  // function `main()` uses, so the two cannot disagree about what "bad" means —
  // the first cut tested only dash-leading tokens and left the non-dash
  // spelling, which `main()`'s own comment calls the load-bearing one.
  const argv = process.argv.slice(2);
  const { unknown, repeated, valued } = classifyArgs(argv);
  const badInvocation = unknown.length > 0 || repeated.length > 0 || valued.length > 0;
  if (!argv.some((a) => RENDER_ONLY_FLAGS.has(a)) && !badInvocation) {
    try {
      await loadEvidenceDeps();
    } catch (err) {
      process.stderr.write(
        `diagnose-schema-refresh: could not load the evidence helpers ` +
          `(${err instanceof Error ? err.message : String(err)}). This run read nothing; ` +
          'do not treat its output as a diagnosis.\n'
      );
      process.exitCode = 1;
      inputsReady = false;
    }
  }
  // The `try` wraps nothing when the load failed, which is deliberate rather
  // than dead: hoisting `main()` into an `else` on the arm above would need a
  // second copy of this catch, and the two copies are exactly what drifts.
  try {
    if (inputsReady) main();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A broken diagnosis must never take down the PR it describes — but that
    // reasoning is about the HUMAN-READABLE report, and it does not carry to
    // the two modes a workflow CONSUMES.
    //
    // `--umbrella-checklist`: swallowing wrote one error sentence to stdout at
    // exit 0, so the sync workflow's redirect produced a non-empty file and its
    // size guard passed — splicing that sentence into the umbrella in place of
    // the entire checklist, on a green run.
    //
    // `--decision-count-out` is deliberately NOT in this set, and the reason is
    // the whole shape of the trade. It rides on the invocation that renders the
    // PR BODY, so exiting non-zero for it fails the Diagnose step and — through
    // the implicit `success()` on the steps below — stops the PR from opening
    // at all. Its unwritten count is caught one step later instead, where the
    // marking step refuses an absent file rather than reading it as zero. The
    // write itself is wrapped where it happens, above.
    // By the FLAG, not the exact token: `--umbrella-checklist=x` is refused, and
    // routing that refusal to stdout at exit 0 would hand the workflow's
    // redirect a file whose only content is an error sentence.
    const consumedByAWorkflow = process.argv.slice(2).some((a) => {
      const flag = knownFlagFor(a);
      return flag !== undefined && RENDER_ONLY_FLAGS.has(flag);
    });
    if (consumedByAWorkflow) {
      // `process.exitCode`, and no `return`: this catch sits at MODULE top
      // level, not inside a function, so a `return` here is a SyntaxError that
      // makes the whole file unparseable — which reads, from a shell, exactly
      // like the runtime failure being handled.
      process.stderr.write(`diagnose-schema-refresh: ${message}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(
        `_The automated diagnosis failed to run (${message}). Read the CI log for the failing checks._\n`
      );
    }
  }
}
