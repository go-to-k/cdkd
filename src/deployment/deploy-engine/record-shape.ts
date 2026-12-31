import { literalUsersOfAccessKey } from '../../analyzer/access-key-user-edge.js';
import { DagBuilder } from '../../analyzer/dag-builder.js';
import { movedAttrReaderEdges } from '../../analyzer/moved-attr-reader-edges.js';
import { TemplateParser } from '../../analyzer/template-parser.js';
import { findUnrewrittenAssetReferences } from '../../assets/asset-redirect.js';
import {
  acceptedCreateOnlyDropsEvidence,
  withoutSdkUnwiredProperties,
} from '../../provisioning/property-coverage.js';
import { withoutSdkUnmodelledNestedMembers } from '../../provisioning/sdk-unmodelled-nested-paths.js';
import { acceptedCreateOnlyDropsOf, isReadableBag, type ResourceState } from '../../types/state.js';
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

export function extractAllDependencies(
  template: CloudFormationTemplate | undefined,
  logicalId: string
): string[] | undefined {
  if (!template?.Resources) return undefined;
  const parser = new TemplateParser();
  const resource = parser.getResource(template, logicalId);
  if (!resource) return undefined;
  const deps = parser.resourceDependencies(template, resource);
  for (const id of acceptedImplicitDependencies(template, logicalId, parser)) {
    if (!deps.includes(id)) deps.push(id);
  }
  return deps.length > 0 ? deps : undefined;
}

const moversByReader = new WeakMap<CloudFormationTemplate, Map<string, string[]>>();

function moversReadBy(
  template: CloudFormationTemplate,
  logicalId: string,
  parser: TemplateParser
): string[] {
  let byReader = moversByReader.get(template);
  if (byReader === undefined) {
    byReader = new Map();
    for (const { moverId, readerId } of movedAttrReaderEdges(template, parser)) {
      byReader.set(readerId, [...(byReader.get(readerId) ?? []), moverId]);
    }
    moversByReader.set(template, byReader);
  }
  return byReader.get(logicalId) ?? [];
}

const implicitEdgeGraphs = new WeakMap<
  CloudFormationTemplate,
  ReturnType<DagBuilder['buildGraph']> | null
>();

/**
 * An access key's literal-name users and a moved attribute's suppliers, as far as the creation DAG
 * ordered the resource after them. An edge it skipped as a cycle must never be recorded, or the
 * delete graph closes that cycle; the graph takes every optional reference, so an edge recorded
 * here is one every deploy DAG accepts.
 */
function acceptedImplicitDependencies(
  template: CloudFormationTemplate,
  logicalId: string,
  parser: TemplateParser
): string[] {
  const wanted = [
    ...literalUsersOfAccessKey(template, logicalId),
    ...moversReadBy(template, logicalId, parser),
  ];
  if (wanted.length === 0) return [];
  let graph = implicitEdgeGraphs.get(template);
  if (graph === undefined) {
    try {
      graph = new DagBuilder({ updatePolicyReferences: true, quiet: true }).buildGraph(template);
    } catch {
      graph = null;
    }
    implicitEdgeGraphs.set(template, graph);
  }
  return graph === null ? [] : wanted.filter((id) => graph.hasEdge(id, logicalId));
}

/**
 * Successful deploys only. removalsOnly (nested child) adds no edges: a parent rollback could turn
 * one into a cycle.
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

export function withRecordedDependencies(
  resources: Readonly<Record<string, ResourceState>>,
  lists: Readonly<Record<string, readonly string[]>>,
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
 * Never add the written-from-template mark: the save would fingerprint a trimmed list and skip the
 * re-attach.
 */
export function withPropertiesMarksOf<T extends object>(original: unknown, rebuilt: T): T {
  return carryRedactionMarks(original, rebuilt);
}

/**
 * Record only what AWS holds (narrowed bag, SDK-unwired drops), else phantom drift and unsent
 * later updates.
 */
export function propertiesToRecord(
  desiredProperties: Record<string, unknown>,
  result: EffectivePropertiesResult,
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api'
): Record<string, unknown> {
  // Mark after narrowing (it returns a new object). No same-generation mark on
  // effectiveProperties: may hold old values.
  if (result.effectiveProperties) {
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
 * An older cdkd recorded a nested member its SDK write never sent. Returns the input itself when
 * nothing applies, so a malformed container still reaches the check that refuses it.
 */
export function withoutUnsentNestedMembers(
  resources: Record<string, ResourceState>
): Record<string, ResourceState> {
  if (!isReadableBag(resources)) return resources;
  let next = resources;
  for (const [logicalId, record] of Object.entries(resources)) {
    const bag = record?.properties as unknown;
    if (record?.provisionedBy === 'cc-api' || bag === null || typeof bag !== 'object') continue;
    const properties = withoutSdkUnmodelledNestedMembers(
      record.resourceType,
      bag as Record<string, unknown>
    );
    if (properties === bag) continue;
    if (next === resources) next = { ...resources };
    next[logicalId] = { ...record, properties };
  }
  return next;
}

/** Always returns both keys, so a spread clears a policy the user removed. */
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
 * In-place adds no entries (an update cannot set a create-only key). Always returns the key so a
 * spread clears it.
 */
export function acceptedCreateOnlyDropsField(
  recordedProperties: Record<string, unknown>,
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api',
  mode: 'new-resource' | 'in-place',
  previous?: Pick<ResourceState, 'acceptedCreateOnlyDrops'>
): { acceptedCreateOnlyDrops: string[] | undefined } {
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

export function secretNamedAttributesField(
  result: { readonly secretNamedAttributeNames?: readonly string[] | undefined },
  previous?: Pick<ResourceState, 'secretNamedAttributes'>
): { secretNamedAttributes?: string[] } {
  const reported = result.secretNamedAttributeNames;
  const source: unknown = reported !== undefined ? reported : previous?.secretNamedAttributes;
  if (!Array.isArray(source)) return {};
  const names = source.filter((name): name is string => typeof name === 'string' && name !== '');
  // An empty list is recorded on purpose: it tells a judged row from one an older cdkd wrote.
  return names.length > 0 || reported !== undefined || source.length === 0
    ? { secretNamedAttributes: names }
    : {};
}
