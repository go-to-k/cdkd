#!/usr/bin/env node
// @ts-check

/**
 * Refresh CFn schema property-name fixtures for the SDK Provider coverage test.
 *
 * The OPERATOR's side of the daily job that runs this — what arrives, what to do
 * with each class, and what to do when nothing arrives because the job failed or
 * never fired — is `docs/schema-refresh-runbook.md`. Linked here because that
 * page is `unlisted` and its other inbound links are written by a pull request
 * which, in exactly the failure case, does not exist.
 *
 * For each resource type registered via `registerAllProviders` in
 * `src/provisioning/register-providers.ts`, this script:
 *   1. Calls `cloudformation:DescribeType` (RESOURCE) to fetch the canonical
 *      AWS-published schema.
 *   2. Extracts the top-level `properties` keys (mirrors what the deploy
 *      engine's `selectProviderWithSafetyNet` compares against).
 *   3. Writes a small JSON fixture at
 *      `tests/fixtures/cfn-schemas/<sanitized-type>.json` containing the
 *      property name array — NOT the full schema. Keeps fixtures < 2KB each.
 *
 * Re-run on demand when:
 *   - A new provider is added → fetches the new type's schema.
 *   - AWS publishes new properties on an existing type → diff surfaces as a
 *     gap in `tests/unit/provisioning/property-coverage.test.ts`.
 *
 * Requires AWS credentials with `cloudformation:DescribeType` permission
 * (read-only). Defaults to `us-east-1` since `AWS::*` schemas are
 * region-agnostic; override with `AWS_REGION` if your credentials are pinned
 * elsewhere.
 *
 * Concurrency is capped at 8 in-flight DescribeType calls to be polite to
 * the CFn registry; the full sweep typically completes in 30-60 seconds.
 */

import {
  CloudFormationClient,
  DescribeTypeCommand,
} from '@aws-sdk/client-cloudformation';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
// A `.ts` LEAF under src/: the live resolver parses a DescribeType schema with
// the same function, so the shipped offline fallback cannot disagree with the
// live answer for one schema (issue #3718). Loaded through Node's type
// stripping, like the `.ts` modules `diagnose-schema-refresh.mjs` imports:
// the default from Node 22.18 (the repo pins 26 in `.node-version` and CI),
// and `node --experimental-strip-types` below that, which the
// `gen:cfn-schemas-from-zip` task passes. Duplicating the parser in plain JS
// instead would re-open the two-spellings drift this import exists to close.
import { parseCreateOnlyPropertyPointers } from '../src/provisioning/create-only-paths.ts';
// Same reason (go-to-k/cdkd#8009): the read-only snapshot's capture.
import { parseReadOnlyPropertyPointers } from '../src/provisioning/read-only-paths.ts';
// Same reason (issue #7944): the nested undeclared-member pre-flight confirms
// a snapshot hit against the live schema with this function.
import { extractClosedObjectMembers } from '../src/provisioning/closed-object-members.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const REGISTER_PROVIDERS_PATH = join(
  REPO_ROOT,
  'src/provisioning/register-providers.ts'
);
const FIXTURES_DIR = join(REPO_ROOT, 'tests/fixtures/cfn-schemas');
// CloudFormation DescribeType is aggressively throttled per-account
// (~10 RPS measured); keep concurrency low and let withRetry handle the rest.
const CONCURRENCY = 3;
const MAX_RETRIES = 6;
/**
 * Caps on {@link extractNestedPropertyPaths}, whose per-branch cycle guard is
 * combinatorial rather than linear (see that function). Both are far above any
 * registered type's real yield — the deepest chain across the ~135 fixtures is
 * 6 segments and the largest single top-level is 223 paths — so they only fire
 * on the runaway shape, and they fire LOUDLY rather than emitting a
 * multi-megabyte fixture.
 */
const MAX_NESTED_PATHS_PER_PROPERTY = 5000;
const MAX_NESTED_PATH_DEPTH = 12;

/**
 * Convert a CFn resource type to a filesystem-safe filename.
 * `AWS::Lambda::Function` → `AWS-Lambda-Function.json`
 *
 * @param {string} type
 * @returns {string}
 */
export function fixtureFilename(type) {
  return type.replace(/::/g, '-') + '.json';
}

/**
 * Statically scan `register-providers.ts` for `registry.register('AWS::...')`
 * patterns. Avoids importing the TS source (no tsx dep) and avoids requiring
 * a prior `vp run build` step.
 *
 * @param {string} source
 * @returns {string[]}
 */
export function extractRegisteredTypes(source) {
  const re = /registry\.register\(\s*['"]([A-Z][\w:]+)['"]/g;
  const types = new Set();
  let m;
  while ((m = re.exec(source)) !== null) {
    types.add(m[1]);
  }
  return Array.from(types).sort();
}

/**
 * Parse the CFn schema JSON returned by DescribeType and pull the top-level
 * property name list. The deploy engine's safety net compares against the
 * template's top-level property keys, so that is the right level of
 * granularity for this fixture.
 *
 * @param {string} schemaJson
 * @returns {string[]}
 */
export function extractTopLevelProperties(schemaJson) {
  /** @type {{properties?: Record<string, unknown>, readOnlyProperties?: string[]}} */
  const schema = JSON.parse(schemaJson);
  if (!schema.properties || typeof schema.properties !== 'object') {
    return [];
  }
  return Object.keys(schema.properties).sort();
}

/**
 * Extract the per-type read-only property list (CFn-side: properties AWS
 * computes and returns but never accepts as input). Saved alongside the
 * full property list so the coverage test can EXCLUDE them from the "gap"
 * — providers cannot wire a read-only property to a Create/Update call by
 * definition.
 *
 * Schema entries are JSON-pointer paths like `/properties/Arn`; we strip
 * the prefix and filter to top-level paths only.
 *
 * @param {string} schemaJson
 * @returns {string[]}
 */
export function extractReadOnlyProperties(schemaJson) {
  /** @type {{readOnlyProperties?: string[]}} */
  const schema = JSON.parse(schemaJson);
  if (!Array.isArray(schema.readOnlyProperties)) {
    return [];
  }
  return schema.readOnlyProperties
    .filter((p) => typeof p === 'string' && p.startsWith('/properties/'))
    .map((p) => p.replace(/^\/properties\//, ''))
    .filter((p) => !p.includes('/')) // top-level only
    .sort();
}

/**
 * Extract the per-type create-only property list (immutable on update —
 * AWS rejects modify calls). Surfaced so the coverage test report can
 * annotate them in the gap output.
 *
 * @param {string} schemaJson
 * @returns {string[]}
 */
export function extractCreateOnlyProperties(schemaJson) {
  /** @type {{createOnlyProperties?: string[]}} */
  const schema = JSON.parse(schemaJson);
  if (!Array.isArray(schema.createOnlyProperties)) {
    return [];
  }
  return schema.createOnlyProperties
    .filter((p) => typeof p === 'string' && p.startsWith('/properties/'))
    .map((p) => p.replace(/^\/properties\//, ''))
    .filter((p) => !p.includes('/'))
    .sort();
}

/**
 * Extract the per-type create-only property PATHS, nested entries included,
 * as segment arrays after `/properties/` (issue #3718). The twin of
 * {@link extractCreateOnlyProperties}, which keeps only the top-level names
 * other readers depend on; this one is what `cdkd` ships as the offline
 * fallback when the live `DescribeType` lookup fails, so it must be the SAME
 * parse the live resolver applies.
 *
 * Sorted (element-wise, by code unit) so a reordering in AWS's schema is not
 * reported as drift.
 *
 * @param {string} schemaJson
 * @returns {string[][]}
 */
export function extractCreateOnlyPropertyPaths(schemaJson) {
  /** @type {{createOnlyProperties?: unknown}} */
  const schema = JSON.parse(schemaJson);
  return parseCreateOnlyPropertyPointers(schema.createOnlyProperties).sort(comparePaths);
}

/**
 * Extract the per-type CONDITIONALLY create-only property paths: the
 * properties whose update CloudFormation may answer with a replacement,
 * depending on the change (go-to-k/cdkd#7038). Same parse and order as
 * {@link extractCreateOnlyPropertyPaths}. cdkd's replacement-evidence check
 * requires a recorded reason for its verdict on each of them.
 *
 * @param {string} schemaJson
 * @returns {string[][]}
 */
export function extractConditionalCreateOnlyPropertyPaths(schemaJson) {
  /** @type {{conditionalCreateOnlyProperties?: unknown}} */
  const schema = JSON.parse(schemaJson);
  return parseCreateOnlyPropertyPointers(schema.conditionalCreateOnlyProperties).sort(comparePaths);
}

/**
 * Extract the per-type read-only property paths as segment arrays after
 * `/properties/` (go-to-k/cdkd#8009), the source of the offline fallback
 * `getReadOnlyPropertyPaths` answers when the live `DescribeType` lookup
 * fails. The live resolver's own parse, sorted like
 * {@link extractCreateOnlyPropertyPaths}.
 *
 * @param {string} schemaJson
 * @returns {string[][]}
 */
export function extractReadOnlyPropertyPaths(schemaJson) {
  /** @type {{readOnlyProperties?: unknown}} */
  const schema = JSON.parse(schemaJson);
  return parseReadOnlyPropertyPointers(schema.readOnlyProperties).sort(comparePaths);
}

/**
 * @param {string[]} a
 * @param {string[]} b
 * @returns {number}
 */
function comparePaths(a, b) {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

/**
 * Extract the per-type primary-identifier property list (the property names
 * whose values together form the CC-API physicalId). cdkd's intrinsic resolver
 * resolves a `Fn::GetAtt` against the primaryIdentifier correctly via the
 * physicalId fallback, so a readOnly attribute that IS the primaryIdentifier
 * does NOT need enrichment — consumed by scripts/gen-enrichment-coverage.ts to
 * auto-classify those as not-a-gap instead of requiring a hand-written
 * ENRICHMENT_ALLOW_LIST entry per type. Same top-level JSON-pointer stripping
 * as the read-only / create-only extractors above.
 *
 * @param {string} schemaJson
 * @returns {string[]}
 */
export function extractPrimaryIdentifier(schemaJson) {
  /** @type {{primaryIdentifier?: string[]}} */
  const schema = JSON.parse(schemaJson);
  if (!Array.isArray(schema.primaryIdentifier)) {
    return [];
  }
  return schema.primaryIdentifier
    .filter((p) => typeof p === 'string' && p.startsWith('/properties/'))
    .map((p) => p.replace(/^\/properties\//, ''))
    .filter((p) => !p.includes('/'))
    .sort();
}

/**
 * Extract, per top-level property, the set of NESTED property names reachable
 * beneath it (following local `#/definitions/...` refs, cycle-guarded).
 *
 * Consumed by `scripts/gen-nested-key-coverage.ts` (issue #1373): the AWS SDK
 * v3 serializer silently drops unknown keys, so an SDK provider forwarding a
 * nested CFn config blob must convert every key whose spelling diverges from
 * the SDK model — and the pre-flight `property-coverage` check compares
 * TOP-LEVEL names only. This capture first gave the critic the CFn-side nested
 * key names to diff against the SDK client's model; the critic and the sdk-wire
 * suites (`tests/unit/provisioning/sdk-wire-harness.ts`) now read the per-path
 * sibling capture below, {@link extractNestedPropertyPaths}, and this flattened
 * one is still emitted alongside it.
 *
 * Only top-level properties with at least one nested name get an entry, so
 * scalar-heavy fixtures stay small.
 *
 * @param {string} schemaJson
 * @returns {Record<string, string[]>}
 */
export function extractNestedPropertyNames(schemaJson) {
  /** @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>}} */
  const schema = JSON.parse(schemaJson);
  if (!schema.properties || typeof schema.properties !== 'object') {
    return {};
  }
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};

  /**
   * @param {unknown} node
   * @param {Set<string>} names
   * @param {Set<string>} seenRefs
   */
  function walk(node, names, seenRefs) {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, names, seenRefs);
      return;
    }
    const obj = /** @type {Record<string, unknown>} */ (node);
    const ref = obj['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const defName = ref.slice('#/definitions/'.length);
      if (!seenRefs.has(defName)) {
        seenRefs.add(defName);
        walk(definitions[defName], names, seenRefs);
      }
    }
    const props = obj['properties'];
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [key, sub] of Object.entries(props)) {
        names.add(key);
        walk(sub, names, seenRefs);
      }
    }
    // Schema combinators / containers that can hold further property maps.
    // `patternProperties` KEYS are regexes, not property names — walk only the
    // value schemas.
    for (const key of ['items', 'additionalProperties', 'oneOf', 'anyOf', 'allOf']) {
      if (obj[key] && typeof obj[key] === 'object') walk(obj[key], names, seenRefs);
    }
    const patternProps = obj['patternProperties'];
    if (patternProps && typeof patternProps === 'object' && !Array.isArray(patternProps)) {
      for (const sub of Object.values(patternProps)) walk(sub, names, seenRefs);
    }
  }

  /** @type {Record<string, string[]>} */
  const out = {};
  for (const [topName, sub] of Object.entries(schema.properties)) {
    const names = new Set();
    walk(sub, names, new Set());
    if (names.size > 0) {
      out[topName] = Array.from(names).sort();
    }
  }
  return out;
}

/**
 * Extract, per top-level property, the set of NESTED property PATHS reachable
 * beneath it — the full `A.B.C` chain rather than the flattened bag of names
 * {@link extractNestedPropertyNames} produces (issue #1464).
 *
 * Same walk, same `$ref` resolution, same container handling; the only
 * differences are that the chain is KEPT and that the cycle guard is
 * PER-BRANCH rather than per-top-level. The flattened capture could share one
 * `seenRefs` set across the whole top-level because a definition visited twice
 * contributes the same NAMES both times. Paths are different: `EnvironmentImage`
 * reached under `Environment` and under `Environment.Fleet` are two distinct
 * facts, so the guard has to be "is this definition already an ANCESTOR of the
 * current path" (which stops infinite recursion) rather than "has it been seen
 * anywhere" (which would silently drop sibling occurrences).
 *
 * Chains are stored RELATIVE to the top-level property (the map key already
 * carries it), and ARRAYS ARE TRANSPARENT: `EnvironmentVariables` being a list
 * of `EnvironmentVariable` yields `EnvironmentVariables.Name`, not
 * `EnvironmentVariables[].Name`. That matches the write side, where
 * `envs.map((e) => ({ name: … }))` puts `name` exactly one level beneath
 * `environmentVariables`.
 *
 * Emitted ALONGSIDE `nestedProperties`, not instead of it. These paths are
 * what `scripts/gen-nested-key-coverage.ts`'s shape pass and per-target
 * `minNestedKeys` floors read, and the sdk-wire suites
 * (`tests/unit/provisioning/sdk-wire-harness.ts`) require every listed path to
 * be carried by a wire bag.
 *
 * BOUNDED, because per-branch ancestry trades the flattened walk's linear cost
 * for a combinatorial one: a DIAMOND-shaped definition graph (a definition
 * reachable down two sibling branches, whose children are the same shape again)
 * yields `2^k` paths, and a k=18 synthetic schema measured 786,430 paths in
 * about a second. The registered types are nowhere near that today (the biggest
 * is `AWS::S3::Bucket` at 223 paths, max depth 6), but `processType` runs this
 * for EVERY refreshed type, so an AWS schema that IS that shape would hang the
 * refresher and emit a multi-megabyte fixture. Both caps below throw a NAMED
 * error instead — the operator learns which type and which limit, and the
 * fixture is not written at all.
 *
 * @param {string} schemaJson
 * @param {string} [typeName] resource type, for the error message
 * @returns {Record<string, string[]>}
 */
export function extractNestedPropertyPaths(schemaJson, typeName = '<schema>') {
  /** @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>}} */
  const schema = JSON.parse(schemaJson);
  if (!schema.properties || typeof schema.properties !== 'object') {
    return {};
  }
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};

  /**
   * @param {unknown} node
   * @param {readonly string[]} prefix
   * @param {ReadonlySet<string>} ancestorRefs
   * @param {Set<string>} paths
   */
  function walk(node, prefix, ancestorRefs, paths) {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, prefix, ancestorRefs, paths);
      return;
    }
    if (prefix.length >= MAX_NESTED_PATH_DEPTH) return;
    const obj = /** @type {Record<string, unknown>} */ (node);
    const ref = obj['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const defName = ref.slice('#/definitions/'.length);
      if (!ancestorRefs.has(defName)) {
        walk(definitions[defName], prefix, new Set([...ancestorRefs, defName]), paths);
      }
    }
    const props = obj['properties'];
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [key, sub] of Object.entries(props)) {
        const next = [...prefix, key];
        paths.add(next.join('.'));
        walk(sub, next, ancestorRefs, paths);
      }
    }
    // Same combinator / container set as the flattened walk, and for the same
    // reason: `patternProperties` KEYS are regexes, not property names.
    for (const key of ['items', 'additionalProperties', 'oneOf', 'anyOf', 'allOf']) {
      if (obj[key] && typeof obj[key] === 'object') {
        walk(obj[key], prefix, ancestorRefs, paths);
      }
    }
    const patternProps = obj['patternProperties'];
    if (patternProps && typeof patternProps === 'object' && !Array.isArray(patternProps)) {
      for (const sub of Object.values(patternProps)) walk(sub, prefix, ancestorRefs, paths);
    }
  }

  /** @type {Record<string, string[]>} */
  const out = {};
  for (const [topName, sub] of Object.entries(schema.properties)) {
    /** @type {Set<string>} */
    const paths = new Set();
    walk(sub, [], new Set(), paths);
    if (paths.size > MAX_NESTED_PATHS_PER_PROPERTY) {
      throw new Error(
        `${typeName}: nested path capture for "${topName}" exceeded ` +
          `${MAX_NESTED_PATHS_PER_PROPERTY} paths (${paths.size}) — a diamond-shaped ` +
          'definition graph makes the per-branch walk combinatorial. Raise ' +
          'MAX_NESTED_PATHS_PER_PROPERTY in scripts/refresh-cfn-schemas.mjs only after ' +
          'confirming the fixture stays reviewable.'
      );
    }
    if (paths.size > 0) {
      out[topName] = Array.from(paths).sort();
    }
  }
  return out;
}

/**
 * Classify a schema node's terminal type kind, resolving local `$ref`s
 * (cycle-guarded — a cycle resolves to 'object', which is what a
 * self-referential definition is).
 *
 * @param {unknown} node
 * @param {Record<string, unknown>} definitions
 * @param {Set<string>} seenRefs
 * @returns {'array' | 'object' | 'scalar' | 'mixed'}
 */
function classifyShape(node, definitions, seenRefs) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return 'scalar';
  const obj = /** @type {Record<string, unknown>} */ (node);
  const ref = obj['$ref'];
  if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
    const defName = ref.slice('#/definitions/'.length);
    if (seenRefs.has(defName)) return 'object';
    seenRefs.add(defName);
    return classifyShape(definitions[defName], definitions, seenRefs);
  }
  // JSON-Schema array-form `type: ["array", "string"]` is legal in registry
  // schemas — surface it as 'mixed' (visible) rather than falling through to
  // a silent 'scalar'.
  if (Array.isArray(obj['type'])) return 'mixed';
  if (obj['type'] === 'array') return 'array';
  if (
    obj['type'] === 'object' ||
    obj['properties'] !== undefined ||
    obj['patternProperties'] !== undefined ||
    obj['additionalProperties'] !== undefined
  ) {
    return 'object';
  }
  if (typeof obj['type'] === 'string') return 'scalar';
  // oneOf / anyOf / allOf with no own type — classify each arm; agree or 'mixed'.
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    const arms = obj[key];
    if (Array.isArray(arms) && arms.length > 0) {
      const kinds = new Set(arms.map((a) => classifyShape(a, definitions, new Set(seenRefs))));
      return kinds.size === 1 ? /** @type {any} */ ([...kinds][0]) : 'mixed';
    }
  }
  return 'scalar';
}

/**
 * Extract, per schema DEFINITION, its member names each classified to a
 * terminal type kind ('array' | 'object' | 'scalar' | 'mixed', `$ref`s
 * resolved). Consumed by the SHAPE pass of
 * `scripts/gen-nested-key-coverage.ts` (issue #1378): a CFn member that is a
 * bare array where the SDK member is a `{Quantity, Items}` wrapper, or a CFn
 * member missing from its same-named SDK interface (the CloudFront
 * `CachedMethods` sibling-vs-nested class), is invisible to the v1
 * key-spelling pass because the spelling exists SOMEWHERE in the SDK model.
 *
 * The top-level `properties` block is included under the reserved key
 * `#top` so top-level shapes are auditable through the same map (no CFn
 * definition may legally be named `#top` — `#` starts a JSON-pointer).
 *
 * @param {string} schemaJson
 * @returns {Record<string, Record<string, string>>}
 */
export function extractDefinitionShapes(schemaJson) {
  /** @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>}} */
  const schema = JSON.parse(schemaJson);
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};

  /** @type {Record<string, Record<string, string>>} */
  const out = {};
  /**
   * @param {string} name
   * @param {unknown} def
   */
  const addDefinition = (name, def) => {
    if (def === null || typeof def !== 'object') return;
    const props = /** @type {Record<string, unknown>} */ (def)['properties'];
    if (!props || typeof props !== 'object' || Array.isArray(props)) return;
    /** @type {Record<string, string>} */
    const members = {};
    for (const [memberName, sub] of Object.entries(props)) {
      members[memberName] = classifyShape(sub, definitions, new Set());
    }
    if (Object.keys(members).length > 0) out[name] = members;
  };

  addDefinition('#top', { properties: schema.properties });
  for (const [name, def] of Object.entries(definitions)) {
    addDefinition(name, def);
  }
  return out;
}

/**
 * Extract, per schema DEFINITION, its `required` member list — the members
 * CloudFormation's own model validation refuses a payload for omitting
 * (issue #1800).
 *
 * Captured because a whole class of parity verdicts rests ENTIRELY on it. The
 * #1225 classification of `AWS::ECS::Service.DeploymentConfiguration` concluded
 * that cdkd's verbatim pass-through is CloudFormation parity at depth 2 only
 * because CFn REFUSES a kept-but-partial `DeploymentCircuitBreaker`
 * (`required: [Enable, Rollback]`), making the shape unreachable from a valid
 * template. Without this capture, the strongest available assertion is that the
 * member paths are still MODELLED — which stays true the day AWS relaxes the
 * `required` list, silently turning a "parity by loud reject" verdict into a
 * real silent drop with no test failing. `docs/provider-development.md` already
 * tells provider authors to check the nested definition's `required` list
 * before treating a depth-2 replace as reachable; this is the data that makes
 * that checkable.
 *
 * The top-level `required` block is included under the reserved key `#top`,
 * matching {@link extractDefinitionShapes} (no CFn definition may legally be
 * named `#top` — `#` starts a JSON-pointer).
 *
 * A definition with no `required` list, or an empty one, gets NO entry — the
 * absence IS the fact ("nothing is required here"), and emitting `[]` for the
 * ~90% of definitions in that state would triple the fixture size for no
 * signal. Consumers must therefore read a missing key as "no required members",
 * not as "not captured".
 *
 * The SECTION's presence does NOT distinguish the two, and an earlier revision
 * of this note claimed it did: seven re-captured fixtures legitimately carry no
 * `definitionRequired` at all, because nothing in those schemas requires
 * anything (`AWS-Glue-Workflow`, `AWS-ECS-Cluster`, `AWS-ApiGateway-Account`,
 * `AWS-ApiGatewayV2-Api`, `AWS-CloudFormation-WaitConditionHandle`, and the two
 * `AWS-BedrockAgentCore-*` types). The working discriminator is `generatedAt`:
 * a capture dated on or after 2026-08-13 ran this extractor.
 *
 * KNOWN BOUND, and it narrows the sentence above: only a definition's OWN,
 * top-level `required` array is captured. CloudFormation registry schemas also
 * express required-ness two other ways, and both are silently absent here:
 *
 * - inside a COMBINATOR — `AWS::S3::Bucket`'s `TargetObjectKeyFormat` is
 *   `oneOf: [{required: ['SimplePrefix']}, {required: ['PartitionedPrefix']}]`
 *   with no root `required` (measured live, us-east-1, 2026-08-13);
 * - on an INLINE nested object rather than a named definition —
 *   `AWS::WAFv2::WebACL`'s `FieldToMatch.SingleHeader` carries
 *   `required: ['Name']` and has no key of its own to hang an entry on.
 *
 * So for those shapes a missing entry means "no PLAIN required list", NOT
 * "CloudFormation requires nothing" — and a consumer that read it the strong
 * way would derive exactly the false "a kept-but-partial block is reachable"
 * verdict this capture exists to prevent. Treat a missing entry as UNKNOWN
 * rather than as proof of permissiveness before concluding a parity verdict;
 * measure the shape against the live schema first. Capturing the combinator
 * and inline forms is left undone deliberately: both need a shape richer than
 * `Record<string, string[]>` (an arm is an ALTERNATIVE, not an addition), and
 * no consumer needs them yet.
 *
 * @param {string} schemaJson
 * @returns {Record<string, string[]>}
 */
export function extractDefinitionRequired(schemaJson) {
  /** @type {{properties?: Record<string, unknown>, required?: unknown, definitions?: Record<string, unknown>}} */
  const schema = JSON.parse(schemaJson);
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};

  /** @type {Record<string, string[]>} */
  const out = {};
  /**
   * @param {string} name
   * @param {unknown} required
   */
  const addRequired = (name, required) => {
    if (!Array.isArray(required)) return;
    const members = required.filter((m) => typeof m === 'string').sort();
    if (members.length > 0) out[name] = members;
  };

  addRequired('#top', schema.required);
  for (const [name, def] of Object.entries(definitions)) {
    if (def === null || typeof def !== 'object') continue;
    addRequired(name, /** @type {Record<string, unknown>} */ (def)['required']);
  }
  return out;
}

/**
 * Extract, per NESTED property PATH, the `required` member list of the object
 * found there — the data behind the deploy pre-flight refusal of a kept-but-
 * partial nested block (issue #1802, `src/provisioning/nested-required.ts`).
 *
 * Keyed by the full dotted path INCLUDING the top-level property
 * (`DeploymentConfiguration.DeploymentCircuitBreaker`), with arrays transparent
 * exactly as in {@link extractNestedPropertyPaths}: a list of `Tag` objects
 * yields `Tags`, and the runtime check applies the list to each element. The
 * top-level `required` block is deliberately NOT included (the #1802 scope is
 * the nested definition, whose API replaces the struct wholesale).
 *
 * Unlike {@link extractDefinitionRequired} this is keyed by WHERE the object
 * sits, so a consumer can apply it to a template without re-resolving `$ref`s,
 * and it also captures an INLINE nested object's `required`, which has no
 * definition name to hang an entry on.
 *
 * This table holds only what the walk reaches through `properties`, `$ref`
 * and `items`. A struct reached through a combinator is captured by
 * {@link extractCombinatorNestedRequired}, and one under a definition no
 * property reaches by {@link extractOrphanNestedRequired}, each into its own
 * fixture section: the pre-flight refuses a path of those two only once it
 * is measured, so a schema refresh that adds one cannot widen what a type
 * enforced whole refuses (issue #7953). Map values
 * (`additionalProperties` / `patternProperties`) sit under a user-chosen KEY,
 * so recording them at the map's own path would apply the value's `required`
 * to the map object itself; they are left out, which under-refuses (the safe
 * direction). Should one path ever be reached twice with different lists, the
 * INTERSECTION is kept, for the same reason.
 *
 * The capture says what the SCHEMA requires, not what CloudFormation enforces:
 * some types' `required` lists are not checked by CloudFormation at all
 * (measured, see `CFN_ENFORCED_TYPES` / `CFN_ENFORCED_PATHS` in
 * `src/provisioning/nested-required.ts`), and the runtime refuses only for the
 * types and paths measured to enforce them.
 *
 * @param {string} schemaJson
 * @returns {Record<string, string[]>}
 */
export function extractNestedRequired(schemaJson) {
  return walkNestedRequired(schemaJson).direct;
}

/**
 * The nested `required` lists the walk reaches only THROUGH a combinator
 * (issue #7953): a struct declared inside a `oneOf` / `anyOf` arm's
 * `properties` (BedrockAgentCore Runtime's `PrivateEndpoint.ManagedVpcResource`),
 * and every list inside an `allOf` member, whose members all apply at their
 * shared path (two members' own lists there are intersected like any path
 * reached twice, which under-refuses). Keyed like {@link extractNestedRequired};
 * a path that table already holds is left out here.
 *
 * An arm's OWN `required` list (and that of the definition an arm `$ref`s) is
 * never recorded: it is an ALTERNATIVE, recorded at the shared path it would
 * refuse a payload matching another arm. `extractRequiredAlternatives` owns
 * it. The same holds for the arm's `items`, which sit at the same path.
 *
 * @param {string} schemaJson
 * @returns {Record<string, string[]>}
 */
export function extractCombinatorNestedRequired(schemaJson) {
  return walkNestedRequired(schemaJson).combinator;
}

/**
 * The nested `required` lists under a definition no property reaches, by any
 * keyword (issue #7953). Route53 RecordSet's registry schema carries the
 * `GeoProximityLocation` definition but not the property, while
 * CloudFormation accepts and enforces the property. Each root definition is
 * walked as if it were a top-level property named after it, so its key is
 * `<Definition>.<path>` (its own list at `<Definition>`). That spelling is a
 * template path only when the template property shares the definition's name,
 * which a measured entry in `src/provisioning/nested-required.ts` asserts.
 * Orphans referencing only each other get a root too, and a key
 * {@link extractNestedRequired} already holds (a dead definition named like a
 * declared property) is left out.
 *
 * @param {string} schemaJson
 * @returns {Record<string, string[]>}
 */
export function extractOrphanNestedRequired(schemaJson) {
  return walkNestedRequired(schemaJson).orphan;
}

/**
 * Schema keywords that make a `required` list CONDITIONAL. The capture has no
 * shape for a condition, so meeting one throws rather than drops the list
 * (none occurs in the committed fixtures' schemas, 2026-12-10). The ARRAY
 * form of `dependencies` (`{A: ['B']}`, "B is required when A is set") names
 * members, never a struct, and is left to the provider.
 */
const CONDITIONAL_KEYWORDS = ['not', 'if', 'then', 'else', 'dependentSchemas', 'dependentRequired'];

/**
 * The ROOTS of a schema's orphan definitions: definitions no `$ref` reachable
 * from `from` names, by ANY keyword (a map value or an arm reaches its
 * definition), that no other orphan references either. Orphans referencing
 * only each other (A <-> B) get a root too: each one not reached from a root
 * so far becomes one, in name order. Shared by {@link extractOrphanNestedRequired}
 * and {@link extractOrphanRequiredAlternatives} (issue #7953).
 *
 * @param {unknown} from where the caller's walk starts: `properties` for the
 *   nested-required walk, the whole schema minus `definitions` for the
 *   member-alternatives walk (which reads top-level combinators too)
 * @param {Record<string, unknown>} definitions
 * @returns {string[]}
 */
function orphanRoots(from, definitions) {
  const defOf = (/** @type {string} */ name) =>
    Object.hasOwn(definitions, name) ? definitions[name] : undefined;
  /** @param {unknown} node @param {Set<string>} into */
  const refsIn = (node, into) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) refsIn(n, into);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string' && v.startsWith('#/definitions/')) {
        into.add(v.slice('#/definitions/'.length));
      } else refsIn(v, into);
    }
  };
  /** @param {Set<string>} set */
  const close = (set) => {
    for (let grew = true; grew; ) {
      grew = false;
      for (const name of [...set]) {
        const inner = new Set();
        refsIn(defOf(name), inner);
        for (const r of inner) if (!set.has(r)) (set.add(r), (grew = true));
      }
    }
  };
  /** @type {Set<string>} */
  const reached = new Set();
  refsIn(from, reached);
  close(reached);
  const orphans = Object.keys(definitions).filter((name) => !reached.has(name));
  const fromOrphans = new Set();
  for (const name of orphans) {
    const inner = new Set();
    refsIn(defOf(name), inner);
    for (const r of inner) if (r !== name) fromOrphans.add(r);
  }
  const roots = orphans.filter((n) => !fromOrphans.has(n)).sort();
  const covered = new Set(roots);
  for (;;) {
    close(covered);
    const left = orphans.filter((n) => !covered.has(n)).sort();
    if (left.length === 0) return roots;
    roots.push(/** @type {string} */ (left[0]));
    covered.add(/** @type {string} */ (left[0]));
  }
}

/**
 * The one walk behind {@link extractNestedRequired},
 * {@link extractCombinatorNestedRequired} and {@link extractOrphanNestedRequired}.
 *
 * @param {string} schemaJson
 * @returns {{direct: Record<string, string[]>, combinator: Record<string, string[]>, orphan: Record<string, string[]>}}
 */
function walkNestedRequired(schemaJson) {
  /** @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>}} */
  const schema = JSON.parse(schemaJson);
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};
  const properties =
    schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  /** An OWN definition only: `__proto__` / `constructor` never reach Object.prototype. */
  const defOf = (/** @type {string} */ name) =>
    Object.hasOwn(definitions, name) ? definitions[name] : undefined;

  /** @typedef {Map<string, Set<string>>} Lists */
  /**
   * @param {Lists} out
   * @param {readonly string[]} prefix
   * @param {unknown} required
   */
  const record = (out, prefix, required) => {
    if (!Array.isArray(required)) return;
    const members = new Set(required.filter((m) => typeof m === 'string'));
    const key = prefix.join('.');
    const seen = out.get(key);
    out.set(key, seen ? new Set([...seen].filter((m) => members.has(m))) : members);
  };

  /**
   * @param {{direct: Lists, combinator: Lists}} out
   * @param {unknown} node
   * @param {readonly string[]} prefix
   * @param {ReadonlySet<string>} ancestorRefs
   * @param {boolean} inCombinator reached through a combinator member
   * @param {boolean} isArm the node is a `oneOf` / `anyOf` arm (or what one
   *   `$ref`s / lists in `items`): its own `required` is an alternative
   */
  function walk(out, node, prefix, ancestorRefs, inCombinator, isArm) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    if (prefix.length >= MAX_NESTED_PATH_DEPTH) return;
    const obj = /** @type {Record<string, unknown>} */ (node);
    const where = prefix.join('.') || '#top';
    for (const keyword of CONDITIONAL_KEYWORDS) {
      if (obj[keyword] !== undefined) {
        throw new Error(
          `extractNestedRequired: '${where}' carries \`${keyword}\`, a conditional this capture does not model; classify it by hand`
        );
      }
    }
    const deps = obj['dependencies'];
    if (deps && typeof deps === 'object') {
      for (const [name, dep] of Object.entries(deps)) {
        if (!Array.isArray(dep)) {
          throw new Error(
            `extractNestedRequired: '${where}' carries a schema dependency on '${name}', a conditional this capture does not model; classify it by hand`
          );
        }
      }
    }
    const ref = obj['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const defName = ref.slice('#/definitions/'.length);
      if (!ancestorRefs.has(defName)) {
        walk(out, defOf(defName), prefix, new Set([...ancestorRefs, defName]), inCombinator, isArm);
      }
    }
    if (!isArm) record(inCombinator ? out.combinator : out.direct, prefix, obj['required']);
    for (const kind of ['oneOf', 'anyOf']) {
      const arms = obj[kind];
      if (Array.isArray(arms)) {
        for (const arm of arms) walk(out, arm, prefix, ancestorRefs, true, true);
      }
    }
    if (Array.isArray(obj['allOf'])) {
      for (const member of obj['allOf']) walk(out, member, prefix, ancestorRefs, true, isArm);
    }
    const props = obj['properties'];
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [name, sub] of Object.entries(props)) {
        walk(out, sub, [...prefix, name], ancestorRefs, inCombinator, false);
      }
    }
    if (obj['items'] && typeof obj['items'] === 'object') {
      walk(out, obj['items'], prefix, ancestorRefs, inCombinator, isArm);
    }
  }

  // `Object.fromEntries` and `Object.hasOwn`, not `result[key] =` and `in`: a
  // property named `__proto__` or `constructor` stays an ordinary key.
  /** @param {Lists} lists @returns {Record<string, string[]>} */
  const finish = (lists) =>
    Object.fromEntries(
      [...lists.keys()]
        .sort()
        .map((key) => /** @type {[string, string[]]} */ ([key, [...(lists.get(key) ?? [])].sort()]))
        .filter(([, members]) => members.length > 0)
    );

  const main = { direct: new Map(), combinator: new Map() };
  for (const [topName, sub] of Object.entries(properties)) {
    walk(main, sub, [topName], new Set(), false, false);
  }
  const direct = finish(main.direct);
  const combinator = finish(main.combinator);
  for (const key of Object.keys(combinator)) if (Object.hasOwn(direct, key)) delete combinator[key];

  const roots = orphanRoots(properties, definitions);
  const orphanOut = { direct: new Map(), combinator: new Map() };
  for (const name of roots) {
    walk(orphanOut, defOf(name), [name], new Set([name]), false, false);
  }
  const orphan = finish(new Map([...orphanOut.combinator, ...orphanOut.direct]));
  // A root sharing a declared property's name (WAFv2's dead `Rules`) repeats
  // that property's rows: keep only what the direct table lacks.
  for (const key of Object.keys(orphan)) if (Object.hasOwn(direct, key)) delete orphan[key];
  return { direct, combinator, orphan };
}

/**
 * Extract, per property PATH, every `oneOf` / `anyOf` whose arms each require a
 * member set — "declare exactly one of" / "at least one of" (issue #7942). Read
 * by `tests/unit/provisioning/required-alternatives-coverage.test.ts`, which
 * holds each one to the measured pre-flight table in
 * `src/provisioning/required-alternatives.ts` or to its unmeasured list.
 *
 * Keyed like {@link extractNestedRequired} (dotted path, arrays transparent),
 * plus `#top` for a combinator on the resource's own properties. Only a
 * combinator ALL of whose arms carry a non-empty `required` list is captured:
 * an arm without one (a `relationshipRef` or a bare `type`) makes the
 * combinator a value-type union, not member alternatives. Arms are sorted, and
 * members within an arm.
 *
 * @param {string} schemaJson
 * @returns {Record<string, {kind: 'oneOf' | 'anyOf', arms: string[][]}>}
 */
export function extractRequiredAlternatives(schemaJson) {
  return walkRequiredAlternatives(schemaJson).direct;
}

/**
 * The member alternatives under a schema definition no property reaches
 * (issue #7953), keyed `<Definition>.<path>` like
 * {@link extractOrphanNestedRequired}: Route53 RecordSet's `GeoProximityLocation`
 * ("one of `AWSRegion`, `LocalZoneGroup`, `Coordinates`") sits under a property
 * the registry schema omits. A key {@link extractRequiredAlternatives} already
 * holds is left out.
 *
 * @param {string} schemaJson
 * @returns {Record<string, {kind: 'oneOf' | 'anyOf', arms: string[][]}>}
 */
export function extractOrphanRequiredAlternatives(schemaJson) {
  return walkRequiredAlternatives(schemaJson).orphan;
}

/**
 * The walk behind {@link extractRequiredAlternatives} and
 * {@link extractOrphanRequiredAlternatives}. Besides `properties`, `$ref`,
 * `items` and `allOf`, it enters each `oneOf` / `anyOf` arm's `properties`, so
 * a combinator inside a struct declared only in an arm is captured at that
 * struct's path. The arm itself is not re-read as a combinator owner: a
 * combinator directly on an arm would be an alternative inside an
 * alternative, which this shape cannot hold, so it throws.
 *
 * @param {string} schemaJson
 */
function walkRequiredAlternatives(schemaJson) {
  /** @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>} & Record<string, unknown>} */
  const schema = JSON.parse(schemaJson);
  /** @typedef {Record<string, {kind: 'oneOf' | 'anyOf', arms: string[][]}>} Alternatives */
  if (!schema.properties || typeof schema.properties !== 'object') {
    return { direct: /** @type {Alternatives} */ ({}), orphan: /** @type {Alternatives} */ ({}) };
  }
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};
  const defOf = (/** @type {string} */ name) =>
    Object.hasOwn(definitions, name) ? definitions[name] : undefined;

  /**
   * @param {Map<string, {kind: 'oneOf' | 'anyOf', arms: string[][]}>} out
   * @param {unknown} node
   * @param {readonly string[]} prefix
   * @param {ReadonlySet<string>} ancestorRefs
   * @param {boolean} isArm the node is a `oneOf` / `anyOf` arm (or what one `$ref`s)
   */
  function walk(out, node, prefix, ancestorRefs, isArm) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    if (prefix.length >= MAX_NESTED_PATH_DEPTH) return;
    const obj = /** @type {Record<string, unknown>} */ (node);
    const ref = obj['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const defName = ref.slice('#/definitions/'.length);
      if (!ancestorRefs.has(defName)) {
        walk(out, defOf(defName), prefix, new Set([...ancestorRefs, defName]), isArm);
      }
    }
    for (const kind of /** @type {const} */ (['oneOf', 'anyOf'])) {
      const arms = obj[kind];
      if (!Array.isArray(arms) || arms.length === 0) continue;
      const required = arms.map((arm) =>
        arm && typeof arm === 'object' && Array.isArray(arm.required)
          ? arm.required.filter((/** @type {unknown} */ m) => typeof m === 'string')
          : []
      );
      // Walk each arm's own struct members (issue #7953): a combinator under a
      // struct the arm declares sits at that struct's own path.
      for (const arm of arms) walk(out, arm, prefix, ancestorRefs, true);
      // No arm requiring anything: a value-type union, not member alternatives.
      if (required.every((members) => members.length === 0)) continue;
      if (isArm) {
        throw new Error(
          `extractRequiredAlternatives: ${kind} at '${prefix.join('.') || '#top'}' sits inside another combinator's arm; classify it by hand`
        );
      }
      // Some arms requiring members and some not is a shape this capture does
      // not model; refuse it LOUDLY so a refresh cannot let it slip past the
      // coverage test.
      if (required.some((members) => members.length === 0)) {
        throw new Error(
          `extractRequiredAlternatives: ${kind} at '${prefix.join('.') || '#top'}' mixes arms that require members with arms that do not; classify it by hand`
        );
      }
      const key = prefix.length === 0 ? '#top' : prefix.join('.');
      const sorted = required
        .map((members) => [...members].sort())
        .sort((a, b) => a.join('+').localeCompare(b.join('+')));
      const entry = { kind, arms: sorted };
      // Two combinators at one path (oneOf beside anyOf, or a node's own
      // beside its `$ref` target's) would otherwise overwrite each other.
      const seen = out.get(key);
      if (seen && JSON.stringify(seen) !== JSON.stringify(entry)) {
        throw new Error(
          `extractRequiredAlternatives: '${key}' carries two different member-alternative combinators; classify it by hand`
        );
      }
      out.set(key, entry);
    }
    // `allOf` members all apply at this same path, so a combinator inside one
    // is the block's own; walking them keeps it inside the coverage ratchet.
    if (Array.isArray(obj['allOf'])) {
      for (const member of obj['allOf']) walk(out, member, prefix, ancestorRefs, isArm);
    }
    const props = obj['properties'];
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [name, sub] of Object.entries(props)) {
        walk(out, sub, [...prefix, name], ancestorRefs, false);
      }
    }
    if (obj['items'] && typeof obj['items'] === 'object') {
      walk(out, obj['items'], prefix, ancestorRefs, isArm);
    }
  }

  /** @param {Map<string, {kind: 'oneOf' | 'anyOf', arms: string[][]}>} m @returns {Alternatives} */
  const finish = (m) => Object.fromEntries([...m.keys()].sort().map((k) => [k, /** @type {never} */ (m.get(k))]));
  const main = new Map();
  walk(main, schema, [], new Set(), false);
  const direct = finish(main);
  const orphanOut = new Map();
  // Reachability from where `walk` started (the schema root, so a top-level
  // `oneOf` / `allOf` reaches its definitions), never `definitions` itself.
  const walked = Object.entries(schema).filter(([k]) => k !== 'definitions');
  for (const name of orphanRoots(walked, definitions)) {
    walk(orphanOut, defOf(name), [name], new Set([name]), false);
  }
  const orphan = finish(orphanOut);
  for (const k of Object.keys(orphan)) if (Object.hasOwn(direct, k)) delete orphan[k];
  return { direct, orphan };
}

/**
 * @typedef {object} ShapeNode
 * @property {Set<string> | undefined} types JSON kinds the node admits
 *   (`array` / `object` / `scalar`); `undefined` admits anything.
 * @property {Set<string> | undefined} raw the JSON Schema `type` names the
 *   node admits (`string` / `integer` / ...); `undefined` admits anything.
 * @property {Map<string, unknown> | undefined} enum the values the node admits,
 *   keyed by their JSON text; `undefined` admits any value of its type.
 * @property {Map<string, ShapeNode>} props
 * @property {boolean} closed every key outside `props` is refused
 * @property {ShapeNode | undefined} items
 */

/** @returns {ShapeNode} */
function anyShape() {
  return {
    types: undefined,
    raw: undefined,
    enum: undefined,
    props: new Map(),
    closed: false,
    items: undefined,
  };
}

/**
 * Both constraints at once: the intersection, or the one side that constrains.
 * An empty intersection is unsatisfiable, read as "anything" like `joinShapes`.
 *
 * @template T
 * @param {Map<string, T> | undefined} a
 * @param {Map<string, T> | undefined} b
 * @returns {Map<string, T> | undefined}
 */
function joinMaps(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const both = new Map([...a].filter(([k]) => b.has(k)));
  return both.size > 0 ? both : undefined;
}

/**
 * Either constraint: the union, unless one side admits anything.
 *
 * @template T
 * @param {readonly (Map<string, T> | undefined)[]} maps
 * @returns {Map<string, T> | undefined}
 */
function meetMaps(maps) {
  /** @type {Map<string, T>} */
  const out = new Map();
  for (const m of maps) {
    if (m === undefined) return undefined;
    for (const [k, v] of m) out.set(k, v);
  }
  return out;
}

/** @param {Set<string> | undefined} set */
const asMap = (set) => (set === undefined ? undefined : new Map([...set].map((t) => [t, t])));
/** @param {Map<string, string> | undefined} map */
const asSet = (map) => (map === undefined ? undefined : new Set(map.keys()));

/**
 * allOf: every constraint holds. Two contradicting kinds make the schema
 * unsatisfiable; that is read as "anything", the direction that never refuses.
 *
 * @param {ShapeNode} a
 * @param {ShapeNode} b
 * @returns {ShapeNode}
 */
function joinShapes(a, b) {
  /** @type {Set<string> | undefined} */
  let types;
  if (a.types === undefined) types = b.types;
  else if (b.types === undefined) types = a.types;
  else {
    const both = new Set([...a.types].filter((t) => b.types?.has(t)));
    types = both.size > 0 ? both : undefined;
  }
  const props = new Map(a.props);
  for (const [key, node] of b.props) {
    const mine = props.get(key);
    props.set(key, mine ? joinShapes(mine, node) : node);
  }
  const items =
    a.items && b.items ? joinShapes(a.items, b.items) : (a.items ?? b.items);
  return {
    types,
    raw: asSet(joinMaps(asMap(a.raw), asMap(b.raw))),
    enum: joinMaps(a.enum, b.enum),
    props,
    closed: a.closed || b.closed,
    items,
  };
}

/**
 * oneOf / anyOf: a constraint holds only when EVERY arm the value could match
 * imposes it. An object value can match only an arm admitting objects, and an
 * open arm that does not name a key leaves that key unconstrained.
 *
 * @param {readonly ShapeNode[]} arms
 * @returns {ShapeNode}
 */
function meetShapes(arms) {
  if (arms.length === 0) return anyShape();
  /** @type {Set<string> | undefined} */
  let types = new Set();
  for (const arm of arms) {
    if (arm.types === undefined) {
      types = undefined;
      break;
    }
    for (const t of arm.types) types.add(t);
  }
  const objectArms = arms.filter((a) => a.types === undefined || a.types.has('object'));
  const props = new Map();
  const keys = new Set(objectArms.flatMap((a) => [...a.props.keys()]));
  for (const key of keys) {
    /** @type {ShapeNode[]} */
    const nodes = [];
    let constrained = true;
    for (const arm of objectArms) {
      const node = arm.props.get(key);
      if (node) nodes.push(node);
      else if (!arm.closed) constrained = false;
    }
    if (constrained && nodes.length > 0) props.set(key, meetShapes(nodes));
  }
  const arrayArms = arms.filter((a) => a.types === undefined || a.types.has('array'));
  const items =
    arrayArms.length > 0 && arrayArms.every((a) => a.items)
      ? meetShapes(arrayArms.map((a) => /** @type {ShapeNode} */ (a.items)))
      : undefined;
  return {
    types,
    raw: asSet(meetMaps(arms.map((a) => asMap(a.raw)))),
    // Conservative: an arm admitting any value of some type leaves every
    // value open, even where that arm's type could not hold the value.
    enum: meetMaps(arms.map((a) => a.enum)),
    props,
    closed: objectArms.length > 0 && objectArms.every((a) => a.closed),
    items,
  };
}

/**
 * Extract, per property PATH, the JSON kind (`array` or `object`) the schema
 * requires there — the data behind the deploy pre-flight refusal of a list
 * where an object is wanted, or the reverse (issue #4357,
 * `src/provisioning/property-shape.ts`, through
 * `scripts/gen-property-shape.ts`).
 *
 * Keyed by dotted path from the top-level property, with `[]` marking an
 * array's ELEMENTS (`Tags` is `array`, `Tags[]` is `object`). Only paths whose
 * kind is EXACTLY one of the two are emitted; a scalar, a type list
 * (`["object", "string"]`) or an unconstrained node gets no entry, though its
 * children still do, since `properties` / `items` constrain whatever value of
 * that kind is given. Every rule below is chosen so an entry is emitted only
 * where JSON Schema itself refuses the other kind, since a false entry refuses
 * a deploy CloudFormation accepts:
 *
 * - the kind comes from an explicit `type` only — `properties` without `type`
 *   does not refuse an array;
 * - a `$ref` resolves to its definition and its siblings are ignored (draft-07
 *   semantics); a cyclic `$ref` constrains nothing;
 * - `allOf` arms add up, `oneOf` / `anyOf` arms keep only what every arm a
 *   value could match agrees on ({@link meetShapes});
 * - `additionalProperties` / `patternProperties` VALUES are not followed: they
 *   sit under user-chosen keys;
 * - a schema without `handlers` (a legacy type) yields nothing at all.
 *
 * @param {string} schemaJson
 * @returns {Record<string, string>}
 */
export function extractPropertyShapes(schemaJson) {
  /** @type {Map<string, string>} */
  const out = new Map();
  /**
   * @param {ShapeNode} node
   * @param {string} path
   */
  function flatten(node, path) {
    if (node.types?.size === 1) {
      const [kind] = node.types;
      if (kind === 'array' || kind === 'object') out.set(path, kind);
    }
    for (const [name, child] of node.props) flatten(child, `${path}.${name}`);
    if (node.items) flatten(node.items, `${path}[]`);
  }
  for (const [topName, tree] of shapeTrees(schemaJson)) flatten(tree, topName);
  /** @type {Record<string, string>} */
  const result = {};
  for (const key of [...out.keys()].sort()) result[key] = /** @type {string} */ (out.get(key));
  return result;
}

/**
 * Extract, per property PATH, the JSON Schema `type` names and the `enum`
 * values the schema admits there: the data the wire harness checks every
 * hand-written property bag against (issue #3723,
 * `tests/unit/provisioning/sdk-wire-harness.ts`), so a bag cannot carry a
 * value no valid template holds, and a vary probe can draw an enum leaf's
 * alternative from the schema.
 *
 * Keyed exactly as {@link extractPropertyShapes} (dotted from the top-level,
 * `[]` for an array's elements), and built from the same tree, so the same
 * rules decide where an entry holds: a `$ref`'s siblings are ignored, `allOf`
 * arms add up, `oneOf` / `anyOf` keep only what every arm agrees on (a union
 * of their types and enums; an arm without a `type` or `enum` leaves the path
 * open), map values are not followed, and a legacy schema yields nothing.
 * `types` is the sorted type list joined by `|` (`object|string` for a policy
 * document a template may spell either way); `enum` lists the values sorted
 * by their JSON text, a `const` counting as a one-value enum. A path neither
 * constrains gets no entry.
 *
 * @param {string} schemaJson
 * @returns {{propertyTypes: Record<string, string>, propertyEnums: Record<string, unknown[]>}}
 */
export function extractPropertyTypes(schemaJson) {
  /** @type {Map<string, string>} */
  const types = new Map();
  /** @type {Map<string, unknown[]>} */
  const enums = new Map();
  /**
   * @param {ShapeNode} node
   * @param {string} path
   */
  function flatten(node, path) {
    if (node.raw !== undefined) types.set(path, [...node.raw].sort().join('|'));
    if (node.enum !== undefined) {
      const sorted = [...node.enum.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      enums.set(
        path,
        sorted.map(([, v]) => v)
      );
    }
    for (const [name, child] of node.props) flatten(child, `${path}.${name}`);
    if (node.items) flatten(node.items, `${path}[]`);
  }
  for (const [topName, tree] of shapeTrees(schemaJson)) flatten(tree, topName);
  /** @param {Map<string, unknown>} m */
  const sortedRecord = (m) => Object.fromEntries([...m.keys()].sort().map((k) => [k, m.get(k)]));
  return { propertyTypes: sortedRecord(types), propertyEnums: sortedRecord(enums) };
}

/**
 * Each top-level property's constraint tree, in schema order, for
 * {@link extractPropertyShapes} and {@link extractPropertyTypes}: empty for a
 * schema without `properties`, or without `handlers` (a legacy type).
 *
 * @param {string} schemaJson
 * @returns {Map<string, ShapeNode>}
 */
function shapeTrees(schemaJson) {
  /** @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>, handlers?: unknown}} */
  const schema = JSON.parse(schemaJson);
  if (!schema.properties || typeof schema.properties !== 'object') return new Map();
  // A schema with no `handlers` belongs to a legacy type CloudFormation does
  // not validate against it, and such schemas are known to be wrong:
  // `AWS::CodeBuild::Project`'s `FilterGroup` is an empty closed object where
  // the real shape (and CDK's output) is a list of filters.
  if (!schema.handlers || typeof schema.handlers !== 'object') return new Map();
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};

  /**
   * @param {unknown} node
   * @param {ReadonlySet<string>} ancestorRefs
   * @param {number} depth
   * @returns {ShapeNode}
   */
  function shapeOf(node, ancestorRefs, depth) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return anyShape();
    if (depth >= MAX_NESTED_PATH_DEPTH) return anyShape();
    const obj = /** @type {Record<string, unknown>} */ (node);
    const ref = obj['$ref'];
    if (typeof ref === 'string') {
      if (!ref.startsWith('#/definitions/')) return anyShape();
      const defName = ref.slice('#/definitions/'.length);
      if (ancestorRefs.has(defName)) return anyShape();
      return shapeOf(definitions[defName], new Set([...ancestorRefs, defName]), depth);
    }
    const kindOf = (/** @type {unknown} */ t) =>
      t === 'array' || t === 'object' ? t : 'scalar';
    const rawType = obj['type'];
    /** @type {ShapeNode} */
    let result = {
      types:
        typeof rawType === 'string'
          ? new Set([kindOf(rawType)])
          : Array.isArray(rawType) && rawType.length > 0
            ? new Set(rawType.map(kindOf))
            : undefined,
      raw:
        typeof rawType === 'string'
          ? new Set([rawType])
          : Array.isArray(rawType) && rawType.length > 0
            ? new Set(rawType.map(String))
            : undefined,
      enum: Array.isArray(obj['enum'])
        ? new Map(obj['enum'].map((v) => [JSON.stringify(v), v]))
        : 'const' in obj
          ? new Map([[JSON.stringify(obj['const']), obj['const']]])
          : undefined,
      props: new Map(),
      closed: obj['additionalProperties'] === false && obj['patternProperties'] === undefined,
      items: undefined,
    };
    const props = obj['properties'];
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [name, sub] of Object.entries(props)) {
        result.props.set(name, shapeOf(sub, ancestorRefs, depth + 1));
      }
    }
    const items = obj['items'];
    if (items && typeof items === 'object' && !Array.isArray(items)) {
      result.items = shapeOf(items, ancestorRefs, depth + 1);
    }
    const allOf = obj['allOf'];
    if (Array.isArray(allOf)) {
      for (const arm of allOf) result = joinShapes(result, shapeOf(arm, ancestorRefs, depth));
    }
    for (const key of ['oneOf', 'anyOf']) {
      const arms = obj[key];
      if (Array.isArray(arms) && arms.length > 0) {
        result = joinShapes(result, meetShapes(arms.map((a) => shapeOf(a, ancestorRefs, depth))));
      }
    }
    return result;
  }

  /** @type {Map<string, ShapeNode>} */
  const trees = new Map();
  for (const [topName, sub] of Object.entries(schema.properties)) {
    trees.set(topName, shapeOf(sub, new Set(), 0));
  }
  return trees;
}

/**
 * Retry on CloudFormation's throttling shape ("Rate exceeded" / HTTP 429).
 * Exponential backoff with jitter, 1s -> 2s -> 4s -> 8s -> 16s -> 32s.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        err && typeof err === 'object' && 'name' in err ? String(err.name) : '';
      const status =
        err && typeof err === 'object' && '$metadata' in err
          ? /** @type {{httpStatusCode?: number}} */ (err.$metadata)?.httpStatusCode
          : undefined;
      const retryable =
        /Rate exceeded|Throttl|TooManyRequests/i.test(msg) ||
        /Throttl/i.test(code) ||
        status === 429 ||
        status === 503;
      if (!retryable || attempt === MAX_RETRIES - 1) {
        throw err;
      }
      const baseMs = 1000 * 2 ** attempt;
      const jitterMs = Math.floor(Math.random() * 500);
      await new Promise((r) => setTimeout(r, baseMs + jitterMs));
    }
  }
  throw lastErr;
}

/** Capture date, `YYYY-MM-DD`. @returns {string} */
function today() {
  // Date only, so an unchanged schema produces an unchanged fixture (a full
  // timestamp would churn the git diff on every refresh).
  return /** @type {string} */ (new Date().toISOString().split('T')[0]);
}

/**
 * Build the committed fixture object from one raw registry schema.
 *
 * THE one place the fixture shape is defined, shared by both capture sources
 * (`DescribeType` and the public schema bundle). That sharing is load-bearing
 * rather than tidiness: a second capture path formatting even one field
 * differently would rewrite every fixture the other source had produced, and
 * the resulting phantom diff is indistinguishable from real AWS drift — which
 * is precisely the signal the zip mode exists to compute. Measured before the
 * split: with the extractors shared, 114 of the 132 comparable fixtures
 * captured from the public bundle are BYTE-IDENTICAL to their
 * `DescribeType`-captured selves, and the 18 that differ are all real AWS
 * changes (issue [#2718](https://github.com/go-to-k/cdkd/issues/2718)).
 *
 * @param {string} schemaJson
 * @param {string} resourceType
 * @param {string} generatedAt `YYYY-MM-DD`
 * @returns {{resourceType: string, generatedAt: string, properties: string[], readOnlyProperties: string[], createOnlyProperties: string[], createOnlyPropertyPaths: string[][], primaryIdentifier: string[]} & Record<string, unknown>}
 */
export function buildFixture(schemaJson, resourceType, generatedAt) {
  const nestedProperties = extractNestedPropertyNames(schemaJson);
  const nestedPropertyPaths = extractNestedPropertyPaths(schemaJson, resourceType);
  const definitionShapes = extractDefinitionShapes(schemaJson);
  const definitionRequired = extractDefinitionRequired(schemaJson);
  const nestedRequired = extractNestedRequired(schemaJson);
  const combinatorNestedRequired = extractCombinatorNestedRequired(schemaJson);
  const orphanNestedRequired = extractOrphanNestedRequired(schemaJson);
  const requiredAlternatives = extractRequiredAlternatives(schemaJson);
  const orphanRequiredAlternatives = extractOrphanRequiredAlternatives(schemaJson);
  const propertyShapes = extractPropertyShapes(schemaJson);
  const { propertyTypes, propertyEnums } = extractPropertyTypes(schemaJson);
  const conditionalCreateOnlyPropertyPaths = extractConditionalCreateOnlyPropertyPaths(schemaJson);
  const closedObjectMembers = extractClosedObjectMembers(JSON.parse(schemaJson)) ?? {};
  return {
    resourceType,
    generatedAt,
    properties: extractTopLevelProperties(schemaJson),
    readOnlyProperties: extractReadOnlyProperties(schemaJson),
    createOnlyProperties: extractCreateOnlyProperties(schemaJson),
    // Always emitted, `[]` included: the runtime fallback reads "no entry" as
    // "no snapshot for this type", which must stay distinct from "the snapshot
    // says none" (issue #3718).
    createOnlyPropertyPaths: extractCreateOnlyPropertyPaths(schemaJson),
    primaryIdentifier: extractPrimaryIdentifier(schemaJson),
    // go-to-k/cdkd#7038. Omitted when empty, so a type without any keeps its
    // byte shape.
    ...(conditionalCreateOnlyPropertyPaths.length > 0 ? { conditionalCreateOnlyPropertyPaths } : {}),
    // Omitted entirely when the type has no nested property (keeps
    // scalar-only fixtures byte-stable vs the pre-#1373 shape).
    ...(Object.keys(nestedProperties).length > 0 ? { nestedProperties } : {}),
    // The PER-PATH twin (issue #1464), emitted alongside the flattened
    // capture rather than replacing it — see
    // {@link extractNestedPropertyPaths}. Same omit-when-empty rule, so a
    // scalar-only fixture keeps its pre-#1464 byte shape.
    ...(Object.keys(nestedPropertyPaths).length > 0 ? { nestedPropertyPaths } : {}),
    // `#top` is always present, so this field only stays out for a
    // fixture with no properties at all.
    ...(Object.keys(definitionShapes).length > 0 ? { definitionShapes } : {}),
    // The required-ness capture (issue #1800). Same omit-when-empty rule as
    // the two above — but here the omission is common rather than degenerate:
    // a type whose schema requires nothing anywhere legitimately has no
    // section at all.
    ...(Object.keys(definitionRequired).length > 0 ? { definitionRequired } : {}),
    // The per-PATH twin (issue #1802), read by the deploy pre-flight through
    // `scripts/gen-nested-required.ts`. Same omit-when-empty rule.
    ...(Object.keys(nestedRequired).length > 0 ? { nestedRequired } : {}),
    // The lists reached only through a combinator, or under a definition no
    // property reaches (issue #7953); the pre-flight refuses their paths only
    // once measured. Same omit-when-empty rule.
    ...(Object.keys(combinatorNestedRequired).length > 0 ? { combinatorNestedRequired } : {}),
    ...(Object.keys(orphanNestedRequired).length > 0 ? { orphanNestedRequired } : {}),
    // The member alternatives (issue #7942), held to the measured pre-flight
    // table by a coverage test. Same omit-when-empty rule.
    ...(Object.keys(requiredAlternatives).length > 0 ? { requiredAlternatives } : {}),
    // The same under unreferenced definitions (issue #7953). Same rule.
    ...(Object.keys(orphanRequiredAlternatives).length > 0 ? { orphanRequiredAlternatives } : {}),
    // The per-PATH array / object kinds (issue #4357), read by the deploy
    // pre-flight through `scripts/gen-property-shape.ts`. Same omit-when-empty rule.
    ...(Object.keys(propertyShapes).length > 0 ? { propertyShapes } : {}),
    // The per-PATH type names and enum values (issue #3723), which the wire
    // harness checks every property bag against. Same omit-when-empty rule.
    ...(Object.keys(propertyTypes).length > 0 ? { propertyTypes } : {}),
    ...(Object.keys(propertyEnums).length > 0 ? { propertyEnums } : {}),
    // The per-PATH member lists of CLOSED nested objects (issue #7944), read
    // by the deploy pre-flight through `scripts/gen-closed-object-members.ts`.
    // Same omit-when-empty rule.
    ...(Object.keys(closedObjectMembers).length > 0 ? { closedObjectMembers } : {}),
  };
}

/**
 * Serialize a fixture to its on-disk bytes. Kept beside {@link buildFixture}
 * for the same reason: the byte form is part of the shape.
 *
 * @param {Record<string, unknown>} fixture
 * @returns {string}
 */
export function serializeFixture(fixture) {
  return JSON.stringify(fixture, null, 2) + '\n';
}

/**
 * Whether a freshly captured fixture differs from the committed one in any
 * way OTHER than `generatedAt`.
 *
 * `generatedAt` is excluded because the refresh stamps it on every type it
 * captures, so including it would report all ~134 types as drifted every run.
 * Measured on the first real cycle: 132 fixtures rewritten, **114 of them
 * differing in `generatedAt` alone** — 86% of the diff carrying no
 * information. A scheduled job whose change signal counted that would open a
 * no-op PR every cycle, and a PR that is noise every time is a PR nobody
 * reads on the cycle that matters.
 *
 * Compared through the SERIALIZED form rather than a structural deep-equal, so
 * the predicate answers exactly the question the caller acts on ("would
 * writing this change the file?") and cannot disagree with the write.
 * `committedText` being `undefined` (no fixture on disk yet) counts as
 * drifted.
 *
 * @param {Record<string, unknown>} candidate
 * @param {string | undefined} committedText
 * @returns {boolean}
 */
export function fixtureDiffersIgnoringDate(candidate, committedText) {
  if (committedText === undefined) return true;
  /** @type {Record<string, unknown>} */
  let committed;
  try {
    committed = JSON.parse(committedText);
  } catch {
    // An unparseable committed fixture is drift by definition — rewriting it
    // is the remedy, and reporting "unchanged" would leave it corrupt forever.
    return true;
  }
  const anchor = committed['generatedAt'];
  // Stamp the CANDIDATE with the committed date rather than deleting the field
  // from both: deleting changes key ORDER in the serialized form on one side
  // only, which would report every fixture as drifted.
  return (
    serializeFixture({ ...candidate, generatedAt: anchor }) !==
    serializeFixture({ ...committed, generatedAt: anchor })
  );
}

/**
 * The public, unauthenticated CloudFormation registry schema bundle.
 *
 * Every registry schema AWS publishes, in one zip, with no AWS identity
 * involved — which is what makes an unattended scheduled refresh possible at
 * all. The `DescribeType` path this script was built on needs credentials with
 * `cloudformation:DescribeType`, and provisioning a CI role for that was the
 * prerequisite that made a cron job expensive enough not to adopt (issue
 * [#2718](https://github.com/go-to-k/cdkd/issues/2718)); measured 2026-09-07 at
 * 2,989,693 bytes / 1729 type schemas, carrying exactly the sections the
 * extractors above read.
 *
 * Not a REPLACEMENT for the `DescribeType` path: the bundle does not carry
 * every type cdkd registers a provider for (measured: `AWS::BedrockAgentCore::Browser`
 * and `AWS::BedrockAgentCore::CodeInterpreter` have no entry), so those types
 * keep the authenticated path as their only refresh route.
 */
const PUBLIC_SCHEMA_ZIP_URL =
  'https://schema.cloudformation.us-east-1.amazonaws.com/CloudformationSchema.zip';

/**
 * Floor on the number of entries the bundle must carry before ANY of it is
 * believed. Measured 2026-09-07 at 1729; the floor is deliberately far below
 * that, because its job is not to track AWS's type count but to refuse a
 * truncated or replaced artifact that still unzips.
 *
 * This is the failure this guard exists for: a partially downloaded zip whose
 * central directory happens to parse yields FEWER entries, every missing entry
 * reads as "this type is not in the bundle", the skip path leaves those
 * fixtures untouched, and the run reports **no drift** — a green cycle that
 * looked at almost nothing. Aborting is the only safe answer, because "we
 * captured less than we thought" is indistinguishable downstream from "AWS
 * changed nothing".
 */
const MIN_ZIP_ENTRIES = 1000;

/**
 * Ceiling on the fraction of REGISTERED types that may be absent from the
 * bundle before the run aborts.
 *
 * The same failure one level up: a naming-convention or layout change in the
 * bundle (an added prefix directory, a different case rule) would make every
 * lookup miss while the zip itself is perfectly well-formed and passes
 * {@link MIN_ZIP_ENTRIES}. Every type would take the legitimate skip path and
 * the cycle would report a confident zero. Measured today: 2 of 134 absent =
 * 1.5%, so 10% leaves room for AWS to retire a handful of types without
 * tripping, while a wholesale miss still stops the run.
 */
const MAX_MISSING_TYPE_RATIO = 0.1;

/**
 * Cap on the DOWNLOADED bundle — the compressed bytes, nothing else. Measured
 * 2026-09-07 at 2,989,693, so this leaves ~4.2x headroom.
 *
 * AWS publishes no checksum or signature for this artifact, so it cannot be
 * pinned by content — TLS plus the origin host is the whole trust story, which
 * is what makes a size bound worth having at all.
 *
 * **It also bounds the CENTRAL-DIRECTORY parse, and that is why it is 12 MB
 * rather than something roomier.** `new AdmZip(buffer)` builds an object per
 * directory record before any check in this module runs, so a buffer that is
 * nothing but records is the cheapest attack on the runner. adm-zip refuses a
 * declared entry count above `(len - offset) / 46` (measured: a 1 KB buffer
 * declaring 0xFFFF entries throws `Number of disk entries is too large`), so
 * the buffer size genuinely bounds the count, and the worst case is
 * `MAX_DOWNLOAD_BYTES / 46 * 9,500` — about 2.6 GB here, which survives (peak
 * RSS measured at 2.75 GB), with the run then refused by
 * {@link MIN_ZIP_ENTRIES}, since a directory bomb yields almost no `.json`
 * entries. At 64 MB the same arithmetic gives ~13.9 GB, which OOM-kills the
 * job. The 9,500 is the conservative end of an independently measured
 * 9,210-9,434 B/entry, and it is the figure the test asserts. The per-entry cost is maximized at the SMALLEST
 * record: entries scale as `B/(46+n)` and cost as `base+n`, and since
 * `46 < base` the product falls as the filename grows.
 *
 * A hand-rolled End-Of-Central-Directory entry-count ceiling was tried instead
 * and DELETED rather than fixed a third time. Two independent reviews measured
 * four working bypasses: it read `ENDTOT` where adm-zip allocates from
 * `ENDSUB`, used `ZIP64TOT` where adm-zip uses `ZIP64SUB`, gated the ZIP64 path
 * on a `0xFFFF` sentinel adm-zip never consults, and took the highest EOCD
 * where adm-zip walks to the lowest. A correct version is possible, but it
 * mirrors adm-zip's internals, so a dependency bump can silently re-open it,
 * and it parses attacker-controlled bytes to defend against attacker-controlled
 * bytes. The arithmetic above needs neither.
 *
 * RAISING THIS IS A SECURITY DECISION, not a capacity one; the arithmetic is
 * pinned by `tests/unit/scripts/refresh-cfn-schemas-zip.test.ts`.
 */
export const MAX_DOWNLOAD_BYTES = 12 * 1024 * 1024;

/**
 * Cap on the cumulative UNCOMPRESSED bytes read out of the bundle — a
 * SEPARATE budget from the download, and separate for a reason learned the
 * hard way.
 *
 * These were ONE constant, and lowering it to bound the directory parse
 * silently lowered this bound below the real bundle: measured 2026-09-07, the
 * live artifact is 2,989,693 compressed but **13,991,910 uncompressed**, so
 * `readSchemaBundle` threw on AWS's own bundle and the scheduled job would have
 * failed every cycle — the feature dead on arrival, with the test green
 * because it asserted headroom against the COMPRESSED number the cap was never
 * near. The two quantities differ by ~4.7x and are bounded for different
 * reasons: one guards the runner's parse cost, the other guards decompression.
 * They must not share a number.
 *
 * 48 MiB is ~3.6x the measured uncompressed total (and the download cap's
 * 12 MiB is ~4.2x the compressed one).
 */
export const MAX_UNCOMPRESSED_BYTES = 48 * 1024 * 1024;

/**
 * Convert a CFn resource type to its entry name in the public schema bundle.
 * `AWS::Lambda::Function` → `aws-lambda-function.json`. Note this is NOT
 * {@link fixtureFilename}'s convention (which preserves case and is the
 * committed file name) — the two namespaces are unrelated and must not be
 * folded together.
 *
 * @param {string} type
 * @returns {string}
 */
export function zipEntryName(type) {
  return type.toLowerCase().replace(/::/g, '-') + '.json';
}

/**
 * Refresh fixtures from an already-extracted map of bundle entries.
 *
 * Split from the download and the filesystem so the whole decision table is
 * unit-testable without a network or a zip on disk. WRITES ONLY DRIFTED
 * FIXTURES (see {@link fixtureDiffersIgnoringDate}) and returns the summary
 * the scheduled job reports.
 *
 * A registered type with no bundle entry is SKIPPED with its committed fixture
 * left byte-identical — never blanked. That distinction is the whole point:
 * treating absence as "this type now has no properties" would empty
 * `properties`, turn every one of the provider's `handledProperties`
 * declarations into a bogus entry, and destroy SDK-unwired routing for the
 * type — converting a missing input into a silent behavior change on the
 * deploy path.
 *
 * @param {object} args
 * @param {ReadonlyMap<string, string>} args.entries bundle entry name → schema JSON
 * @param {readonly string[]} args.types registered resource types
 * @param {string} args.fixturesDir
 * @param {string} args.generatedAt
 * @param {(path: string, text: string) => void} args.writeFixture
 * @param {(path: string) => string | undefined} args.readFixture
 * @returns {{drifted: string[], unchanged: string[], missing: string[], failed: Array<{type: string, error: string}>}}
 */
export function refreshFixturesFromEntries({
  entries,
  types,
  fixturesDir,
  generatedAt,
  writeFixture,
  readFixture,
}) {
  if (entries.size < MIN_ZIP_ENTRIES) {
    throw new Error(
      `Schema bundle carries only ${entries.size} entries (floor ${MIN_ZIP_ENTRIES}) — ` +
        'refusing to refresh from a bundle this small. A truncated or replaced artifact ' +
        'that still unzips would make every type look absent and the run report no drift.'
    );
  }
  // An EMPTY type list is the third shape of the same collapse the two floors
  // below guard, and it slips past both: a missing ratio of 0/0 clears the
  // ceiling, the entry floor is about the bundle rather than the population,
  // and the run returns four empty arrays that the workflow reads as "no
  // drift" — forever, silently. Reachable without anyone touching this file:
  // `extractRegisteredTypes` scrapes `register-providers.ts` with a regex, so
  // a refactor of how providers are registered empties it.
  if (types.length === 0) {
    throw new Error(
      'No registered resource types to refresh — refusing to report "no drift" over an ' +
        'empty population. Check that extractRegisteredTypes still matches ' +
        'src/provisioning/register-providers.ts.'
    );
  }
  const missing = types.filter((t) => !entries.has(zipEntryName(t)));
  const missingRatio = missing.length / types.length;
  if (missingRatio > MAX_MISSING_TYPE_RATIO) {
    throw new Error(
      `${missing.length} of ${types.length} registered types have no entry in the schema ` +
        `bundle (${(missingRatio * 100).toFixed(1)}%, ceiling ` +
        `${(MAX_MISSING_TYPE_RATIO * 100).toFixed(0)}%) — refusing to refresh. This is the ` +
        'shape an entry-naming or layout change takes, and it would otherwise read as ' +
        `"AWS changed nothing". First few: ${missing.slice(0, 5).join(', ')}`
    );
  }

  /** @type {string[]} */ const drifted = [];
  /** @type {string[]} */ const unchanged = [];
  /** @type {Array<{type: string, error: string}>} */ const failed = [];
  for (const resourceType of types) {
    const schemaJson = entries.get(zipEntryName(resourceType));
    if (schemaJson === undefined) continue; // Already collected in `missing`.
    const path = join(fixturesDir, fixtureFilename(resourceType));
    try {
      const candidate = buildFixture(schemaJson, resourceType, generatedAt);
      if (!fixtureDiffersIgnoringDate(candidate, readFixture(path))) {
        unchanged.push(resourceType);
        continue;
      }
      writeFixture(path, serializeFixture(candidate));
      drifted.push(resourceType);
    } catch (err) {
      failed.push({
        type: resourceType,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { drifted, unchanged, missing, failed };
}

/**
 * Read a schema bundle into an entry-name → JSON map.
 *
 * @param {Buffer} zipBuffer
 * @returns {Map<string, string>}
 */
export function readSchemaBundle(zipBuffer) {
  const zip = new AdmZip(zipBuffer);
  /** @type {Map<string, string>} */
  const entries = new Map();
  let uncompressed = 0;
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    if (!entry.entryName.endsWith('.json')) continue;
    // A deflate stream that declares ZERO uncompressed bytes is refused
    // OUTRIGHT rather than counted, and that is the whole defence — counting
    // it cannot work.
    //
    // adm-zip passes `maxOutputLength: header.size` to `inflateRawSync` only
    // when that size is > 0, so an entry declaring 0 inflates unbounded. An
    // earlier revision tried to cover this by adding
    // `max(size, compressedSize)` to the running total; that is
    // MATHEMATICALLY INERT, because the sum of every entry's compressed size
    // cannot exceed the zip buffer, which MAX_DOWNLOAD_BYTES already holds at
    // 12 MiB — below MAX_UNCOMPRESSED_BYTES. So the compressed arm can never
    // trip the cap, and the only arm that can is the very field the attacker
    // zeroes. Measured: a central header with `size=0, compressedSize=4080`
    // contributed 4 KB while `getData()` materialized 4 MB — 1029x past the
    // counter, which at the 12 MiB download budget scales to ~12.9 GB of
    // inflate.
    //
    // adm-zip reads the CENTRAL directory, where sizes are correct even for a
    // data-descriptor entry, so a zero here is a lie rather than a streaming
    // artifact — and AWS's bundle contains no such entry. This arm is exactly
    // what the running total below CANNOT do: a zero-declaring entry adds
    // nothing to it while inflating without limit.
    if (entry.header.size === 0 && entry.header.compressedSize > 0) {
      throw new Error(
        `Schema bundle entry "${entry.entryName}" declares 0 uncompressed bytes for ` +
          `${entry.header.compressedSize} compressed bytes — refusing to inflate an ` +
          'entry that opts out of its own size bound.'
      );
    }
    // Running total rather than a per-entry cap: the bomb shape is many small
    // entries, not one big one, and `getData()` materializes each in full.
    // Checked BEFORE `getData()`, so an entry lying LARGE is caught here and
    // one lying SMALL is caught by zlib's own `maxOutputLength`.
    uncompressed += entry.header.size;
    if (uncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Schema bundle expands past the ${MAX_UNCOMPRESSED_BYTES}-byte cap — refusing to continue.`
      );
    }
    // Basename only: the bundle is flat today, and keying on the full path
    // would make a future wrapper directory read as "every type is absent"
    // rather than as the same set of types one level down. It also means an
    // entry named `../../x.json` contributes only a map KEY — no write path is
    // ever built from it (fixture paths come from the repo's own registered
    // type list), so traversal is closed by construction rather than by a
    // sanitizer that could be bypassed.
    const name = entry.entryName.slice(entry.entryName.lastIndexOf('/') + 1);
    entries.set(name, entry.getData().toString('utf8'));
  }
  return entries;
}

/**
 * Download the public schema bundle.
 *
 * @param {string} url
 * @returns {Promise<Buffer>}
 */
export async function downloadSchemaBundle(url, fetchImpl = fetch) {
  // `redirect: 'error'` rather than the default `follow`: this runs unattended
  // in CI with a write-scoped token in the job, and a redirect would let the
  // response come from a host nobody reviewed. There is no integrity check
  // available to fall back on (see MAX_DOWNLOAD_BYTES), so the origin is the
  // only thing pinnable, and a legitimate redirect here would be a change
  // worth noticing rather than following.
  let resp;
  try {
    resp = await fetchImpl(url, { redirect: 'error' });
  } catch (err) {
    // A `redirect: 'error'` rejection surfaces as a bare `TypeError: fetch
    // failed`, naming neither the URL nor the reason — which would read as a
    // network blip rather than as "the endpoint started redirecting", the one
    // thing this mode exists to notice. (Measured 2026-09-07: the real
    // endpoint answers 200 with 0 redirects.)
    throw new Error(
      `GET ${url} failed (a redirect is refused on purpose — this job pins the origin ` +
        `because the bundle carries no checksum): ${
          err instanceof Error ? err.message : String(err)
        }${
          // `fetch` reports BOTH a refused redirect and an ordinary DNS/TCP
          // failure as a bare `TypeError: fetch failed`; the discriminating
          // detail lives only on `cause`. Dropping it made this wrapper
          // actively misdirect on a network blip.
          err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : ''
        }`
    );
  }
  if (!resp.ok) {
    throw new Error(`GET ${url} failed: HTTP ${resp.status} ${resp.statusText}`);
  }
  // The header is a CLAIM, checked only to fail FAST. `Number('')` is 0 and
  // `Number(garbage)` is NaN, so an absent or malformed header compares false
  // and falls through to the streaming bound below rather than passing a
  // check it never really satisfied.
  const declared = Number(resp.headers.get('content-length') ?? '');
  if (declared > MAX_DOWNLOAD_BYTES) {
    throw new Error(
      `Schema bundle declares ${declared} bytes, over the ${MAX_DOWNLOAD_BYTES} cap — refusing to download.`
    );
  }
  if (!resp.body) {
    throw new Error(`GET ${url} returned no body.`);
  }
  // STREAMED with a running total, NOT `await resp.arrayBuffer()`. That call
  // buffers the whole body before any size can be inspected, so a chunked
  // response — which carries no `content-length` at all — would exhaust the
  // runner before a post-hoc check could look at it. A bound has to sit where
  // the bytes ARRIVE, not after they have all arrived.
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  for await (const chunk of resp.body) {
    const buf = Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_DOWNLOAD_BYTES) {
      throw new Error(
        `Schema bundle exceeded the ${MAX_DOWNLOAD_BYTES}-byte cap mid-download — aborting.`
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * `--from-zip` driver: capture every registered type from the public schema
 * bundle (or a local copy) and rewrite only the fixtures that actually
 * drifted.
 *
 * @param {readonly string[]} types
 * @param {string | undefined} localZipPath
 * @returns {Promise<number>} process exit code
 */
async function refreshFromZip(types, localZipPath) {
  const source = localZipPath ?? PUBLIC_SCHEMA_ZIP_URL;
  console.log(`Reading CFn schema bundle from ${source}`);
  const buffer = localZipPath
    ? await readFile(localZipPath)
    : await downloadSchemaBundle(PUBLIC_SCHEMA_ZIP_URL);
  const entries = readSchemaBundle(buffer);
  console.log(`Bundle carries ${entries.size} type schema(s)`);

  const summary = refreshFixturesFromEntries({
    entries,
    types,
    fixturesDir: FIXTURES_DIR,
    generatedAt: today(),
    // tmp + rename, matching every sibling generator (`gen-unsupported-types.ts`):
    // an interrupted direct write leaves a truncated fixture, and while the NEXT
    // run's `JSON.parse` catch would rewrite it, any CI job in between reads a
    // corrupt file.
    writeFixture: (path, text) => {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, text, 'utf8');
      renameSync(tmp, path);
    },
    readFixture: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined),
  });

  console.log('');
  console.log(
    `${summary.drifted.length} drifted, ${summary.unchanged.length} unchanged, ` +
      `${summary.missing.length} not in the bundle`
  );
  for (const type of summary.drifted) console.log(`  drifted:  ${type}`);
  if (summary.missing.length > 0) {
    console.log('');
    console.log(
      'No entry in the public bundle — fixture left untouched; refresh these with the ' +
        'authenticated DescribeType path:'
    );
    for (const type of summary.missing) console.log(`  ${type}`);
  }
  if (summary.failed.length > 0) {
    console.error('');
    console.error(`${summary.failed.length} type(s) failed to capture:`);
    for (const f of summary.failed) console.error(`  - ${f.type}: ${f.error}`);
    return 2;
  }
  return 0;
}

/**
 * Process a single resource type: fetch schema, parse, write fixture.
 * Returns the outcome for the summary report.
 *
 * @param {CloudFormationClient} client
 * @param {string} resourceType
 * @returns {Promise<{type: string, ok: true, propertyCount: number} | {type: string, ok: false, error: string}>}
 */
async function processType(client, resourceType) {
  try {
    const resp = await withRetry(() =>
      client.send(new DescribeTypeCommand({ Type: 'RESOURCE', TypeName: resourceType }))
    );
    if (!resp.Schema) {
      return { type: resourceType, ok: false, error: 'DescribeType returned no Schema field' };
    }
    const fixture = buildFixture(resp.Schema, resourceType, today());
    const path = join(FIXTURES_DIR, fixtureFilename(resourceType));
    await writeFile(path, serializeFixture(fixture), 'utf8');
    return { type: resourceType, ok: true, propertyCount: fixture.properties.length };
  } catch (err) {
    return {
      type: resourceType,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Pool-based concurrent processor. Lighter than p-limit for a one-off script.
 *
 * @template T
 * @template R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function pooled(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, next));
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const usage =
    'Usage: node scripts/refresh-cfn-schemas.mjs [type-filter] [--only-missing]\n' +
    '       node scripts/refresh-cfn-schemas.mjs --from-zip[=<local.zip>]\n' +
    '  type-filter     substring (or exact) match against registered resource types;\n' +
    '                  WITHOUT it the FULL registered set (~135 types) is re-fetched\n' +
    '  --only-missing  fetch only types with no fixture file yet\n' +
    "  --from-zip      capture from AWS's PUBLIC schema bundle instead of DescribeType\n" +
    '                  (no AWS credentials needed) and rewrite ONLY the fixtures that\n' +
    '                  actually drifted, ignoring generatedAt-only churn. Optionally\n' +
    '                  takes a local zip path instead of downloading. This is the mode\n' +
    '                  the scheduled refresh workflow runs.\n';
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(usage);
    return;
  }
  // An unrecognized flag must NOT silently fall through to a FULL re-fetch:
  // `--help` did exactly that before this guard (issue #1378 rider) — the
  // absent positional meant "no filter" and all ~135 fixtures churned.
  // Single-dash args are guarded too: a `-x` typo is a flag attempt, not a
  // type filter.
  // `!a.startsWith('--from-zip')` was WRONG here and re-opened the exact hole
  // the unknown-flag guard exists to close: `--from-zipX` passed the filter,
  // then matched neither `fromZipArg` (which tests `=== '--from-zip'` or the
  // `=` form) nor the positional `typeFilter` (which skips `--` args), so the
  // run fell through to a FULL authenticated DescribeType refresh of every
  // registered type — rewriting all ~135 fixtures' `generatedAt` from a typo.
  const unknownFlags = args.filter(
    (a) =>
      a.startsWith('-') &&
      a !== '--only-missing' &&
      a !== '--from-zip' &&
      !a.startsWith('--from-zip=')
  );
  if (unknownFlags.length > 0) {
    process.stderr.write(`Unknown flag(s): ${unknownFlags.join(', ')}\n${usage}`);
    process.exit(1);
  }
  // An EMPTY positional is refused rather than ignored. `refresh.mjs "$TYPE"`
  // with `TYPE` unset yields `['']`, which is not caught by the flag filter
  // (`''.startsWith('-')` is false), leaves `typeFilter` falsy, and so falls
  // through to a FULL authenticated refresh of every registered type — the
  // same caller-bug shape the `--from-zip=` guard below refuses, one argument
  // position over.
  if (args.some((a) => a === '')) {
    process.stderr.write(`Empty argument — did a shell variable expand to nothing?\n${usage}`);
    process.exit(1);
  }
  const typeFilter = args.find((a) => !a.startsWith('--'));
  const onlyMissing = args.includes('--only-missing');
  const fromZipArg = args.find((a) => a === '--from-zip' || a.startsWith('--from-zip='));

  const source = await readFile(REGISTER_PROVIDERS_PATH, 'utf8');
  const allRegisteredTypes = extractRegisteredTypes(source);

  if (fromZipArg) {
    // The zip source is whole-set by construction: its whole job is to answer
    // "did ANYTHING drift", and a filtered run would answer that question
    // about a subset while looking like it answered it about the tree.
    // Refuse the combination rather than silently honoring one of the two.
    if (typeFilter !== undefined || onlyMissing) {
      process.stderr.write(
        '--from-zip captures the full registered set and cannot be combined with a ' +
          `type filter or --only-missing.\n${usage}`
      );
      process.exit(1);
    }
    await mkdir(FIXTURES_DIR, { recursive: true });
    const localZipPath = fromZipArg.startsWith('--from-zip=')
      ? fromZipArg.slice('--from-zip='.length)
      : undefined;
    if (localZipPath !== undefined && localZipPath.length === 0) {
      // An empty value is a caller bug (`--from-zip=$PATH` with PATH unset);
      // silently falling back to the network would refresh from a source the
      // caller did not name.
      process.stderr.write(`--from-zip= requires a path when the '=' form is used.\n${usage}`);
      process.exit(1);
    }
    process.exitCode = await refreshFromZip(allRegisteredTypes, localZipPath);
    return;
  }

  let types = allRegisteredTypes;
  if (typeFilter) {
    types = types.filter((t) => t === typeFilter || t.includes(typeFilter));
    if (types.length === 0) {
      console.error(`No registered type matched "${typeFilter}".`);
      process.exit(1);
    }
  }

  await mkdir(FIXTURES_DIR, { recursive: true });

  if (onlyMissing) {
    const existing = new Set(await readdir(FIXTURES_DIR));
    const before = types.length;
    types = types.filter((t) => !existing.has(fixtureFilename(t)));
    console.log(`--only-missing: ${before - types.length} fixture(s) already exist, fetching ${types.length}`);
  }

  console.log(`Refreshing CFn schemas for ${types.length} resource type(s)`);
  if (types.length === 0) {
    console.log('Nothing to do.');
    return;
  }

  const client = new CloudFormationClient({
    region: process.env.AWS_REGION || 'us-east-1',
  });

  const results = await pooled(types, CONCURRENCY, (type) => processType(client, type));

  const ok = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);

  console.log('');
  console.log(`✓ ${ok.length} schema(s) refreshed`);
  if (failed.length > 0) {
    console.error(`✗ ${failed.length} schema(s) failed:`);
    for (const f of failed) {
      console.error(`  - ${f.type}: ${'error' in f ? f.error : 'unknown'}`);
    }
    process.exit(2);
  }

  // Diff helper: list fixture files that exist on disk but are no longer
  // registered. The script does NOT delete them automatically — a fixture
  // file lingering for a since-removed provider is a signal worth surfacing
  // to the operator, not silently swept.
  // Files starting with `_` (e.g. `_todo-backfill.json`) are control
  // files maintained by the property-coverage test, not per-type fixtures.
  const onDisk = (await readdir(FIXTURES_DIR)).filter(
    (f) => f.endsWith('.json') && !f.startsWith('_')
  );
  const expected = new Set(allRegisteredTypes.map(fixtureFilename));
  const stale = onDisk.filter((f) => !expected.has(f));
  if (stale.length > 0) {
    console.log('');
    console.log('Stale fixture(s) — provider was unregistered. Delete manually:');
    for (const f of stale) {
      console.log(`  ${join('tests/fixtures/cfn-schemas', f)}`);
    }
  }
}

// Allow `import { extractRegisteredTypes } from '../../scripts/refresh-cfn-schemas.mjs'`
// in tests without running main().
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
