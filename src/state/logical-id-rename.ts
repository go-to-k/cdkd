import { subTarget } from '../utils/sub-target.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { stackInstanceIdCarriedFrom, type ResourceState, type StackState } from '../types/state.js';
import { defineOwnKey, hasOwnKey, hasPlainPrototype } from '../utils/own-keys.js';
import { dropHeldSuperseded } from '../deployment/superseded-resources.js';
import { retiredNameGenerationsAfter, withNameGenerationReached } from './name-generation.js';

export interface LogicalIdRename {
  from: string;
  to: string;
}

/** skippedOutputs is dropped, as by every writer that rebuilds state outside a deploy. */
export function applyLogicalIdRenames(
  state: StackState,
  renames: readonly LogicalIdRename[],
  template: CloudFormationTemplate
): StackState {
  const byFrom = new Map<string, string>();
  const targets = new Set<string>();
  for (const { from, to } of renames) {
    if (!hasOwnKey(state.resources, from)) {
      throw new Error(`Logical ID ${from} is not in the stack's state`);
    }
    if (hasOwnKey(state.resources, to)) {
      throw new Error(`Logical ID ${to} is already in the stack's state`);
    }
    if (byFrom.has(from) || targets.has(to) || from === to) {
      throw new Error(`Logical ID ${from} -> ${to} is named more than once`);
    }
    byFrom.set(from, to);
    targets.add(to);
  }

  const retiredBefore = state.retiredNameGenerations ?? {};
  const resources: Record<string, ResourceState> = {};
  const leaving: Array<{ logicalId: string; record: ResourceState }> = [];
  for (const [logicalId, record] of Object.entries(state.resources)) {
    const to = byFrom.get(logicalId);
    if (to === undefined) {
      defineOwnKey(resources, logicalId, rewriteRecordReferences(record, byFrom));
      continue;
    }
    leaving.push({ logicalId, record });
    const constructPath = constructPathOf(template, to);
    const retiredTo = hasOwnKey(retiredBefore, to) ? retiredBefore[to] : undefined;
    const moved = withNameGenerationReached(
      {
        ...rewriteRecordReferences(record, byFrom),
        ...(constructPath !== undefined && { constructPath }),
      },
      to,
      retiredTo
    );
    defineOwnKey(resources, to, moved);
  }

  const { skippedOutputs: _dropped, ...rest } = state;
  void _dropped;
  const retired = retiredNameGenerationsAfter(state, leaving);
  return {
    ...rest,
    ...stackInstanceIdCarriedFrom(state),
    resources,
    ...retired,
    ...(Array.isArray(state.supersededResources) && {
      supersededResources: state.supersededResources.map((entry) => {
        if (entry === null || typeof entry !== 'object') return entry;
        const to = byFrom.get(entry.logicalId);
        return {
          ...entry,
          ...(to !== undefined && { logicalId: to }),
          state: rewriteRecordReferences(entry.state, byFrom),
        };
      }),
    }),
    ...(Array.isArray(state.orphans) && {
      orphans: state.orphans.map((entry) =>
        entry === null || typeof entry !== 'object'
          ? entry
          : { ...entry, state: rewriteRecordReferences(entry.state, byFrom) }
      ),
    }),
    lastModified: Date.now(),
  };
}

function constructPathOf(template: CloudFormationTemplate, logicalId: string): string | undefined {
  const resources = template.Resources ?? {};
  if (!hasOwnKey(resources, logicalId)) return undefined;
  const metadata = (resources[logicalId] as { Metadata?: unknown }).Metadata;
  if (metadata === null || typeof metadata !== 'object') return undefined;
  const path = (metadata as Record<string, unknown>)['aws:cdk:path'];
  return typeof path === 'string' ? path : undefined;
}

function rewriteRecordReferences(
  record: ResourceState,
  renames: ReadonlyMap<string, string>
): ResourceState {
  if (record === null || typeof record !== 'object' || !hasPlainPrototype(record)) return record;
  const out: ResourceState = { ...record };
  if (Array.isArray(record.dependencies)) {
    const seen = new Set<string>();
    out.dependencies = [];
    for (const dependency of record.dependencies) {
      const renamed =
        typeof dependency === 'string' ? (renames.get(dependency) ?? dependency) : dependency;
      if (typeof renamed === 'string') {
        if (seen.has(renamed)) continue;
        seen.add(renamed);
      }
      out.dependencies.push(renamed);
    }
  }
  if (record.properties !== undefined) {
    out.properties = renameReferencesInValue(record.properties, renames) as Record<string, unknown>;
  }
  if (record.attributes !== undefined) {
    out.attributes = renameReferencesInValue(record.attributes, renames) as Record<string, unknown>;
  }
  return out;
}

export function renameReferencesInValue(
  value: unknown,
  renames: ReadonlyMap<string, string>
): unknown {
  if (Array.isArray(value)) return value.map((item) => renameReferencesInValue(item, renames));
  if (value === null || typeof value !== 'object' || !hasPlainPrototype(value)) return value;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 1) {
    const [key, arg] = entries[0]!;
    if (key === 'Ref' && typeof arg === 'string') {
      return { Ref: renames.get(arg) ?? arg };
    }
    if (key === 'Fn::GetAtt') return { 'Fn::GetAtt': renameGetAttArgument(arg, renames) };
    if (key === 'Fn::Sub') return { 'Fn::Sub': renameSubArgument(arg, renames) };
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of entries) {
    defineOwnKey(out, key, renameReferencesInValue(item, renames));
  }
  return out;
}

function renameGetAttArgument(arg: unknown, renames: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(arg) && arg.length >= 1 && typeof arg[0] === 'string') {
    const [target, ...rest] = arg as [string, ...unknown[]];
    return [
      renames.get(target) ?? target,
      ...rest.map((item) => renameReferencesInValue(item, renames)),
    ];
  }
  if (typeof arg === 'string') {
    const dot = arg.indexOf('.');
    if (dot > 0) {
      const target = arg.slice(0, dot);
      const renamed = renames.get(target);
      if (renamed !== undefined) return `${renamed}${arg.slice(dot)}`;
    }
    return arg;
  }
  return renameReferencesInValue(arg, renames);
}

function renameSubArgument(arg: unknown, renames: ReadonlyMap<string, string>): unknown {
  if (typeof arg === 'string') return renameSubTemplate(arg, renames, new Set());
  if (Array.isArray(arg) && arg.length >= 1 && typeof arg[0] === 'string') {
    const variables = arg[1];
    if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) {
      return [renameSubTemplate(arg[0], renames, new Set()), ...arg.slice(1)];
    }
    const bindings = Object.fromEntries(
      Object.entries(variables).map(([key, item]) => [key, renameReferencesInValue(item, renames)])
    );
    return [
      renameSubTemplate(arg[0], renames, new Set(Object.keys(bindings)), bindings),
      bindings,
      ...arg.slice(2).map((item) => renameReferencesInValue(item, renames)),
    ];
  }
  return renameReferencesInValue(arg, renames);
}

/** `${!Literal}` is CloudFormation's escape for a literal `${`; skip it. */
function renameSubTemplate(
  template: string,
  renames: ReadonlyMap<string, string>,
  shadowed: ReadonlySet<string>,
  bindings?: Record<string, unknown>
): string {
  let reserved: Set<string> | undefined;
  let next = 0;
  return template.replace(/\$\{([^}]*)\}/g, (whole, inner: string) => {
    const target = subTarget(inner, shadowed);
    if (!target) return whole;
    const renamed = renames.get(target);
    if (renamed === undefined) return whole;
    const suffix = inner.slice(target.length);
    if (bindings && shadowed.has(renamed + suffix)) {
      reserved ??= new Set([
        ...shadowed,
        ...renames.values(),
        ...Array.from(template.matchAll(/\$\{([^}]*)\}/g), (m) => m[1]!),
      ]);
      let alias: string;
      do {
        alias = `CdkdSub${next++}`;
      } while (reserved.has(alias));
      defineOwnKey(
        bindings,
        alias,
        suffix ? { 'Fn::GetAtt': [renamed, suffix.slice(1)] } : { Ref: renamed }
      );
      return `\${${alias}}`;
    }
    return `\${${renamed}${suffix}}`;
  });
}

export interface LogicalIdMove {
  from: string;
  to: string;
}

export function removeMovedRecords(state: StackState, moves: readonly LogicalIdMove[]): StackState {
  const leavingIds = new Set<string>();
  for (const { from } of moves) {
    if (!hasOwnKey(state.resources, from)) {
      throw new Error(`Logical ID ${from} is not in the source stack's state`);
    }
    leavingIds.add(from);
  }
  const resources: Record<string, ResourceState> = {};
  const leaving: Array<{ logicalId: string; record: ResourceState }> = [];
  for (const [logicalId, record] of Object.entries(state.resources)) {
    if (leavingIds.has(logicalId)) {
      leaving.push({ logicalId, record });
      continue;
    }
    defineOwnKey(resources, logicalId, withoutDependencies(record, leavingIds));
  }
  // Left behind, the entry would make this stack's next deploy delete the destination's resource.
  const carried = { ...state };
  dropHeldSuperseded(carried, state.resources);
  const { skippedOutputs: _dropped, ...rest } = carried;
  void _dropped;
  return {
    ...rest,
    ...stackInstanceIdCarriedFrom(carried),
    resources,
    ...retiredNameGenerationsAfter(state, leaving),
    ...(Array.isArray(state.orphans) && {
      orphans: state.orphans.map((entry) =>
        entry === null || typeof entry !== 'object'
          ? entry
          : { ...entry, state: withoutDependencies(entry.state, leavingIds) }
      ),
    }),
    lastModified: Date.now(),
  };
}

export function insertMovedRecords(
  state: StackState,
  moved: ReadonlyArray<LogicalIdMove & { record: ResourceState; source?: string }>,
  template: CloudFormationTemplate
): StackState {
  // Rename within each source stack only: two sources can share a logical id.
  const renamesBySource = new Map<string | undefined, Map<string, string>>();
  for (const m of moved) {
    const group = renamesBySource.get(m.source) ?? new Map<string, string>();
    group.set(m.from, m.to);
    renamesBySource.set(m.source, group);
  }
  const resources: Record<string, ResourceState> = {};
  for (const [logicalId, record] of Object.entries(state.resources)) {
    defineOwnKey(resources, logicalId, record);
  }
  const retired = state.retiredNameGenerations ?? {};
  for (const { to, record, source } of moved) {
    if (hasOwnKey(state.resources, to) || hasOwnKey(resources, to)) {
      throw new Error(`Logical ID ${to} is already in the destination stack's state`);
    }
    const group = renamesBySource.get(source)!;
    const coMoved = new Set(group.values());
    const renamed = rewriteRecordReferences(record, group);
    const kept =
      renamed !== null && typeof renamed === 'object' && Array.isArray(renamed.dependencies)
        ? {
            ...renamed,
            dependencies: renamed.dependencies.filter(
              (dep) => typeof dep !== 'string' || coMoved.has(dep)
            ),
          }
        : renamed;
    const constructPath = constructPathOf(template, to);
    defineOwnKey(
      resources,
      to,
      withNameGenerationReached(
        { ...kept, ...(constructPath !== undefined && { constructPath }) },
        to,
        hasOwnKey(retired, to) ? retired[to] : undefined
      )
    );
  }
  const { skippedOutputs: _dropped, ...rest } = state;
  void _dropped;
  return {
    ...rest,
    ...stackInstanceIdCarriedFrom(state),
    resources,
    lastModified: Date.now(),
  };
}

function withoutDependencies(record: ResourceState, drop: ReadonlySet<string>): ResourceState {
  if (record === null || typeof record !== 'object' || !Array.isArray(record.dependencies)) {
    return record;
  }
  return {
    ...record,
    dependencies: record.dependencies.filter((dep) => typeof dep !== 'string' || !drop.has(dep)),
  };
}
