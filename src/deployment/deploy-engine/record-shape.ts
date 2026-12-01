import { TemplateParser } from '../../analyzer/template-parser.js';
import { findUnrewrittenAssetReferences } from '../../assets/asset-redirect.js';
import {
  acceptedCreateOnlyDropsEvidence,
  withoutSdkUnwiredProperties,
} from '../../provisioning/property-coverage.js';
import { acceptedCreateOnlyDropsOf, type ResourceState } from '../../types/state.js';
import type { CloudFormationTemplate, EffectivePropertiesResult } from '../../types/resource.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  carryRedactionMarks,
  markLeafCertifiedBag,
  markSameGenerationBag,
} from '../secret-redaction.js';
import { markWrittenFromDeployedTemplate } from '../masked-property-fingerprints.js';
import type { DeployEngineOptions } from './options.js';

/**
 * Issue #1002 PR 2 — §7 step 3 post-resolution audit (defense in depth).
 * No-op in legacy mode (`options.assetRedirect` unset). In cdkd-assets
 * mode, a resolved property still naming a mapped SOURCE (CDK bootstrap)
 * bucket / repo means a template shape the §7 rewrite missed — fail the
 * resource loudly BEFORE provisioning instead of deploying a split-brain
 * reference (assets live in cdkd storage, the property points at the CDK
 * bootstrap bucket that `cdk gc` may have emptied).
 */
export function auditResolvedAssetReferences(
  options: Pick<DeployEngineOptions, 'assetRedirect'>,
  logicalId: string,
  resourceType: string,
  resolvedProps: Record<string, unknown>
): void {
  const redirect = options.assetRedirect;
  if (!redirect) return;
  const findings = findUnrewrittenAssetReferences(resolvedProps, redirect);
  if (findings.length === 0) return;
  // One line per finding, each value flattened (go-to-k/cdkd#2676); the joins
  // and the list's own newlines are cdkd's.
  const detail = findings
    .map((f) => safeMsg`  - ${f.path}: still references '${f.source}'`)
    .join('\n');
  throw new ProvisioningError(
    safeMsg`Unrewritten asset reference on '${logicalId}' (${resourceType}): this region uses ` +
      `cdkd-owned asset storage, but the following resolved properties still point at the ` +
      `CDK bootstrap storage that 'cdk gc' may garbage-collect:\n${detail}\n` +
      `This is a template shape cdkd's asset-reference rewrite did not cover — deploying it ` +
      `would split-brain the stack (assets in cdkd storage, properties reading the CDK ` +
      `bucket). Please report this at https://github.com/go-to-k/cdkd/issues with the ` +
      `property shape. Workaround: deploy with --use-cdk-bootstrap-assets to pin the ` +
      `legacy destinations for this app.`,
    resourceType,
    logicalId
  );
}

/**
 * Create a resource with retry for transient errors
 *
 * Some resources fail immediately after their dependencies are created due to
 * AWS eventual consistency (e.g., Lambda fails if IAM Role hasn't propagated yet).
 * CloudFormation handles this internally; cdkd retries with exponential backoff.
 */
/**
 * Extract ALL dependencies for a resource from the template.
 *
 * Uses TemplateParser.extractDependencies() to capture Ref, Fn::GetAtt,
 * and DependsOn dependencies. This ensures the state contains complete
 * dependency information for correct deletion ordering (not just DependsOn).
 *
 * Template Parameter names are filtered out (issue #1032): a `Ref` to a
 * CFn Parameter is not a provisioning-order edge, and the destroy-side
 * graph build (which reconstructs a pseudo-template from state with no
 * `Parameters` section) would warn `depends on <Param>, but <Param> not
 * found in template` for every parameter-referencing resource.
 */
export function extractAllDependencies(
  template: CloudFormationTemplate | undefined,
  logicalId: string
): string[] | undefined {
  const resource = template?.Resources?.[logicalId];
  if (!resource) return undefined;
  const parser = new TemplateParser();
  const parameterNames = new Set(Object.keys(template?.Parameters ?? {}));
  const deps = [...parser.extractDependencies(resource)].filter((dep) => !parameterNames.has(dep));
  return deps.length > 0 ? deps : undefined;
}

/**
 * go-to-k/cdkd#6308: `resources` with each record the deployed template still
 * declares carrying that template's `dependencies`, or `undefined` when every
 * record already does. Called on a SUCCESSFUL deploy's save (the change path
 * and the no-change path): the diff ignores `DependsOn`, so a record whose
 * only change was its dependencies diffs NO_CHANGE, is never provisioned, and
 * otherwise keeps the list an older template wrote. Destroy orders by these
 * lists, so a reversed explicit dependency left both directions recorded and
 * refused as a cycle. Not on a failed deploy's saves: a NO_CHANGE record
 * moved to the new template beside an updated one a rollback puts back could
 * record that cycle itself.
 *
 * `removalsOnly` (a nested child's engine): a record only DROPS the ids the
 * template no longer lists and gains none. A child's success leaves its
 * completed operations journaled until the ROOT succeeds, and a failed parent
 * puts each updated record back to its previous one, dependencies included:
 * a NO_CHANGE record that gained an edge to such a record (old U -> X, new
 * X -> U, U updated) would then record the cycle after the revert. Dropping an
 * edge can never form one. The rest is journaled with the child's ops
 * (go-to-k/cdkd#6314, `nestedDependencySnapshot`): the ROOT's success writes
 * the ids the child could not add, and a failed parent's revert puts back the
 * ids it dropped.
 *
 * Compared as sets, so a record listing the same ids in another order is
 * left as it is and a no-change deploy writes nothing for it. A changed
 * record is a copy (its bags are the same objects, keeping their marks); the
 * map returned is new, and `resources` is never mutated.
 */
export function withTemplateDependencies(
  resources: Readonly<Record<string, ResourceState>>,
  template: CloudFormationTemplate,
  { removalsOnly = false }: { removalsOnly?: boolean } = {}
): Record<string, ResourceState> | undefined {
  let refreshed: Record<string, ResourceState> | undefined;
  for (const [logicalId, record] of Object.entries(resources)) {
    if (!Object.hasOwn(template.Resources ?? {}, logicalId)) continue;
    const derived = extractAllDependencies(template, logicalId) ?? [];
    const have = Array.isArray(record.dependencies) ? record.dependencies : [];
    const haveSet = new Set(have);
    const want = removalsOnly ? [...haveSet].filter((id) => derived.includes(id)) : derived;
    if (want.length === haveSet.size && want.every((id) => haveSet.has(id))) continue;
    refreshed ??= { ...resources };
    const { dependencies: _stale, ...rest } = record;
    refreshed[logicalId] = want.length > 0 ? { ...rest, dependencies: want } : rest;
  }
  return refreshed;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((id) => set.has(id));
}

function dependenciesOf(record: ResourceState | undefined): string[] {
  return Array.isArray(record?.dependencies) ? record.dependencies : [];
}

/**
 * go-to-k/cdkd#6314: what a nested child's success journals beside its ops
 * about the removals-only refresh ({@link withTemplateDependencies}).
 * `previousDependencies`: the pre-deploy list of each record no op touched
 * whose list the refresh trimmed, for a failed parent's revert to put back.
 * `templateDependencies`: the full template list of each saved record lacking
 * part of it, for the root's success to write. `saved` is the record map the
 * child saved, or the pre-deploy one on the no-change path, which is
 * refreshed here exactly as that path's save did.
 */
export function nestedDependencySnapshot(
  previous: Readonly<Record<string, ResourceState>>,
  saved: Readonly<Record<string, ResourceState>>,
  template: CloudFormationTemplate,
  touchedLogicalIds: ReadonlySet<string>
): {
  previousDependencies?: Record<string, string[]>;
  templateDependencies?: Record<string, string[]>;
} {
  const final = withTemplateDependencies(saved, template, { removalsOnly: true }) ?? saved;
  const previousDependencies: Record<string, string[]> = {};
  const templateDependencies: Record<string, string[]> = {};
  for (const [logicalId, record] of Object.entries(final)) {
    if (!Object.hasOwn(template.Resources ?? {}, logicalId)) continue;
    const before = Object.hasOwn(previous, logicalId) ? previous[logicalId] : undefined;
    if (before !== undefined && !touchedLogicalIds.has(logicalId)) {
      const had = dependenciesOf(before);
      if (!sameIds(had, dependenciesOf(record))) previousDependencies[logicalId] = [...had];
    }
    const derived = extractAllDependencies(template, logicalId) ?? [];
    if (!sameIds(derived, dependenciesOf(record))) templateDependencies[logicalId] = derived;
  }
  return {
    ...(Object.keys(previousDependencies).length > 0 && { previousDependencies }),
    ...(Object.keys(templateDependencies).length > 0 && { templateDependencies }),
  };
}

/**
 * `resources` with each record `lists` names (and `resources` holds) carrying
 * that list, or `undefined` when nothing changes. Also `undefined` when the
 * result would hold a dependency cycle among `resources`' records, which
 * `cdkd destroy` refuses: the caller then keeps the records as they are.
 */
export function withRecordedDependencies(
  resources: Readonly<Record<string, ResourceState>>,
  lists: Readonly<Record<string, readonly string[]>>,
  /** Told when a change was held back because it would form a cycle. */
  onCycle?: () => void
): Record<string, ResourceState> | undefined {
  let next: Record<string, ResourceState> | undefined;
  for (const [logicalId, list] of Object.entries(lists)) {
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    if (record === undefined || sameIds(dependenciesOf(record), list)) continue;
    next ??= { ...resources };
    const { dependencies: _old, ...rest } = record;
    next[logicalId] = list.length > 0 ? { ...rest, dependencies: [...list] } : rest;
  }
  if (next === undefined) return undefined;
  if (!hasDependencyCycle(next)) return next;
  onCycle?.();
  return undefined;
}

/** Whether `resources`' recorded dependencies (among its own ids) form a cycle. */
export function hasDependencyCycle(resources: Readonly<Record<string, ResourceState>>): boolean {
  const state = new Map<string, 'open' | 'done'>();
  const visit = (id: string): boolean => {
    const mark = state.get(id);
    if (mark === 'done') return false;
    if (mark === 'open') return true;
    state.set(id, 'open');
    for (const dep of dependenciesOf(resources[id])) {
      if (Object.hasOwn(resources, dep) && visit(dep)) return true;
    }
    state.set(id, 'done');
    return false;
  };
  return Object.keys(resources).some((id) => visit(id));
}

/**
 * `rebuilt`, a spread copy of a record's `properties` that only drops elements
 * of the record's own lists (a lost attachment), with the REDACTION marks
 * `original` carries (`carryRedactionMarks`, go-to-k/cdkd#5076): a spread
 * drops every mark, so without them the copy persists under the `unproven`
 * claim, where a 1-3 character embedded secret stays in plaintext. Never
 * mints a mark `original` lacks.
 *
 * NOT the written-from-deployed-template mark: a trimmed holder list no longer
 * equals today's rendering, and the save would stamp today's template
 * fingerprint on it (`withMaskedPropertyFingerprints`), so a masked holder key
 * could read as unchanged and the next deploy skip the re-attach.
 */
export function withPropertiesMarksOf<T extends object>(original: unknown, rebuilt: T): T {
  return carryRedactionMarks(original, rebuilt);
}

/**
 * The properties to RECORD in cdkd state for a just-provisioned resource.
 *
 * Normally the DESIRED (resolved) bag: state is the record of what the user
 * asked for, and the #1160 absent-field removal derivation reads it as the
 * previous side on the next deploy, so it must stay template-shaped.
 *
 * A provider may override it by returning `effectiveProperties` when it
 * deliberately NARROWED what it sent (issue #1591). Recording the desired
 * bag there would describe something AWS does not hold, and since
 * `readCurrentState` can only return what AWS does hold, the difference is
 * PERMANENT phantom drift — reported by every `cdkd drift`, and "repaired"
 * by `drift --revert` into another `update()` that narrows and re-reports.
 * The provider is the only layer that knows what it dropped, so it says so
 * and the engine records that instead.
 *
 * The SECOND narrowing (issue #2750) is the ROUTE's, not a provider's, and
 * the provider cannot report it: an SDK-unwired property is one the SDK
 * Provider has no wiring for at all, so it never sees the key to say it
 * dropped it. `provisionedBy === 'sdk'` is the whole condition — on that
 * route `getProviderFor` has already established that every SDK-unwired property in
 * this bag is allow-listed (an un-allowed one would have auto-routed the
 * resource to Cloud Control, which forwards the full map), so "what the SDK
 * route writes" and "what this deploy's flags permit dropping" are the same
 * set and no flag needs re-reading here.
 *
 * Recording the wider bag is what reopened the silent-drop class through the
 * state file: the record claimed a value AWS did not hold, so the later
 * Cloud Control re-route diffed the property as unchanged and its JSON Patch
 * omitted it. Every other reader of the bag was told the same lie —
 * `cdkd drift` (for a provider with no `readCurrentState`), rollback replay,
 * `cdkd export`, `cdkd state`.
 */
export function propertiesToRecord(
  desiredProperties: Record<string, unknown>,
  result: EffectivePropertiesResult,
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api'
): Record<string, unknown> {
  // Issue #2516: the desired bag is THIS pass's own resolution of today's
  // template and the provider just succeeded with it, so the object state
  // will hold is marked same-generation — the one fact the persist choke
  // point needs to write an embedded 1-3 character secret as its token
  // rather than leaving it in plaintext below the value scan's needle
  // floor. An `effectiveProperties` replacement is NOT marked same-generation
  // HERE: a provider may carry previous-state values into it (the DynamoDB
  // global-table provider restores the previous GSIs and billing mode), so an
  // object-level mark on it would vouch for leaves this pass never resolved,
  // which the v12 reference-provenance rule reads. It takes the narrower
  // leaf-certified mark below instead (go-to-k/cdkd#5063). A provider that
  // built its bag from this pass's resolution alone may mark it itself
  // (`NestedStackProvider`, issue #4453); the narrowing below keeps that mark
  // only when it removes nothing, so such a provider narrows first.
  //
  // The mark goes on AFTER the route's SDK-unwired narrowing (issue #2750),
  // never before: that helper returns a NEW object whenever it drops a key,
  // so a mark taken first would sit on an object the record never holds.
  // Narrowing a bag this pass resolved leaves it this pass's own, so the
  // mark is still the engine's to make.
  //
  // Every branch is also marked as written from this deploy's template
  // (go-to-k/cdkd#4451), which licenses the save to rebuild the record's
  // `maskedPropertyFingerprints` from that template. Unlike the
  // same-generation mark this vouches for no leaf, so an
  // `effectiveProperties` bag takes it too.
  if (result.effectiveProperties) {
    // go-to-k/cdkd#5063: leaf-certified, a REDACTION claim only (see
    // `markLeafCertifiedBag`): the provider built it from this pass's resolved
    // bag, so a leaf equal to today's rendering is persisted as today's
    // reference, a sub-floor secret included. Marked after the narrowing,
    // which can return a new object.
    return markWrittenFromDeployedTemplate(
      markLeafCertifiedBag(
        provisionedBy === 'sdk'
          ? withoutSdkUnwiredProperties(resourceType, result.effectiveProperties)
          : result.effectiveProperties
      )
    );
  }
  const written =
    provisionedBy === 'sdk'
      ? withoutSdkUnwiredProperties(resourceType, desiredProperties)
      : desiredProperties;
  return markWrittenFromDeployedTemplate(markSameGenerationBag(written));
}

/**
 * Read `DeletionPolicy` / `UpdateReplacePolicy` from the synth template
 * so they can be persisted in `ResourceState` (schema v5+). Always returns
 * both keys (`undefined` when the template does not carry the attribute)
 * so that spreading into an existing `ResourceState` reliably overrides a
 * previously-recorded value back to `undefined` — required when the user
 * removes the attribute from their CDK code. `JSON.stringify` then omits
 * the `undefined` keys when state is serialized to S3.
 */
export function extractTemplateAttributes(
  template: CloudFormationTemplate | undefined,
  logicalId: string
): {
  deletionPolicy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;
  updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;
} {
  const resource = template?.Resources?.[logicalId];
  return {
    deletionPolicy: resource?.DeletionPolicy,
    updateReplacePolicy: resource?.UpdateReplacePolicy,
  };
}

/**
 * The `acceptedCreateOnlyDrops` field a record writer spreads beside
 * `properties` (issue [#2790](https://github.com/go-to-k/cdkd/issues/2790)) —
 * the EVIDENCE that a create-only key in the record never reached AWS.
 *
 * - `'new-resource'` (an SDK-route CREATE or REPLACEMENT): every create-only
 *   SDK-unwired property `recordedProperties` holds. On the SDK route each one was
 *   allow-listed (an un-allowed drop routes to Cloud Control) and the resource
 *   was built without it.
 * - `'in-place'` (an SDK-route UPDATE of the same physical resource): only the
 *   `previous` record's entries still present. An update cannot set a
 *   create-only key, so it proves nothing new — and asserting one here would
 *   brand a key an imported resource DOES hold. A carried entry the provider
 *   has since started writing stays too, while the record holds it (#5572).
 * - Cloud Control (`provisionedBy: 'cc-api'`): none; it sends the full bag.
 *
 * Always returns the key, `undefined` when empty, so spreading it over a
 * rebuilt record clears a stale value and `JSON.stringify` omits it.
 */
export function acceptedCreateOnlyDropsField(
  recordedProperties: Record<string, unknown>,
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api',
  mode: 'new-resource' | 'in-place',
  previous?: Pick<ResourceState, 'acceptedCreateOnlyDrops'>
): { acceptedCreateOnlyDrops: string[] | undefined } {
  // The rule itself lives in `acceptedCreateOnlyDropsEvidence`, shared with
  // the rollback replay's re-create (issue #5572).
  const carried = mode === 'in-place' ? acceptedCreateOnlyDropsOf(previous) : undefined;
  return {
    acceptedCreateOnlyDrops: acceptedCreateOnlyDropsEvidence(
      recordedProperties,
      resourceType,
      provisionedBy,
      carried
    ),
  };
}

/**
 * The `secretNamedAttributes` field of a record rebuilt from a provider result
 * (go-to-k/cdkd#3869): the result's `secretNamedAttributeNames` when it
 * reports them (a nested-stack row's create or update, which re-judged the
 * child), else `previous`'s, for an in-place update whose attributes were
 * carried forward. KEYS only. A reported list is kept even empty, as `[]`
 * (go-to-k/cdkd#7409), and so is an empty previous list; a previous list whose
 * every entry is malformed is dropped, and a non-array is absent.
 */
export function secretNamedAttributesField(
  result: { readonly secretNamedAttributeNames?: readonly string[] | undefined },
  previous?: Pick<ResourceState, 'secretNamedAttributes'>
): { secretNamedAttributes?: string[] } {
  const reported = result.secretNamedAttributeNames;
  const source: unknown = reported !== undefined ? reported : previous?.secretNamedAttributes;
  if (!Array.isArray(source)) return {};
  const names = source.filter((name): name is string => typeof name === 'string' && name !== '');
  // go-to-k/cdkd#7409: a nested row's create / update records the list even
  // EMPTY, so a reader can tell a row whose outputs were judged for a child
  // credential from one an older cdkd wrote (`nested-output-credentials.ts`).
  return names.length > 0 || reported !== undefined || source.length === 0
    ? { secretNamedAttributes: names }
    : {};
}
