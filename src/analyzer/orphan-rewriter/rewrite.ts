import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { ResourceState, StackState } from '../../types/state.js';
import { stackInstanceIdCarriedFrom } from '../../types/state.js';
import { retiredNameGenerationsAfter } from '../../state/name-generation.js';
import {
  orphanableIds,
  dropHeldSuperseded,
  releaseSuperseded,
} from '../../deployment/superseded-resources.js';
import type {
  OrphanRewrite,
  OrphanRewriteOptions,
  OrphanRewriteResult,
  UnresolvableReference,
} from './types.js';
import { AttributeFetcher } from './attribute-fetcher.js';

export async function rewriteResourceReferences(
  state: StackState,
  orphanLogicalIds: string[],
  providerRegistry: ProviderRegistry,
  options: OrphanRewriteOptions = {}
): Promise<OrphanRewriteResult> {
  const recordedIds = orphanLogicalIds.filter((id) => Object.hasOwn(state.resources, id));
  const orphanSet = new Set(recordedIds);

  // Use hasOwn, not truthiness: a `null` entry is still present, and orphaning it is the way to
  // remove it.
  const orphans: Record<string, ResourceState> = Object.create(null);
  const orphanable = orphanableIds(state);
  for (const id of orphanLogicalIds) {
    if (!orphanable.has(id)) {
      throw new Error(`rewriteResourceReferences: orphan '${id}' not found in state.resources`);
    }
  }
  for (const id of recordedIds) orphans[id] = state.resources[id]!;

  const fetcher = new AttributeFetcher(orphans, providerRegistry, options);
  const rewrites: OrphanRewrite[] = [];
  const unresolvable: UnresolvableReference[] = [];

  const newResources: Record<string, ResourceState> = {};
  for (const [logicalId, resource] of Object.entries(state.resources ?? {})) {
    if (orphanSet.has(logicalId)) continue;

    const rewrittenProperties = await rewriteValue(
      resource.properties as unknown,
      `properties`,
      logicalId,
      orphanSet,
      fetcher,
      rewrites,
      unresolvable
    );

    const rewrittenAttributes = resource.attributes
      ? await rewriteValue(
          resource.attributes as unknown,
          `attributes`,
          logicalId,
          orphanSet,
          fetcher,
          rewrites,
          unresolvable
        )
      : undefined;

    const newDeps = (resource.dependencies ?? []).filter((dep) => {
      if (orphanSet.has(dep)) {
        rewrites.push({
          logicalId,
          path: 'dependencies',
          kind: 'dependency',
          before: dep,
          after: null,
          orphanLogicalId: dep,
        });
        return false;
      }
      return true;
    });

    newResources[logicalId] = {
      ...resource,
      properties: rewrittenProperties as Record<string, unknown>,
      ...(rewrittenAttributes !== undefined && {
        attributes: rewrittenAttributes as Record<string, unknown>,
      }),
      dependencies: newDeps,
    };
  }

  const newOutputs: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(state.outputs ?? {})) {
    newOutputs[name] = await rewriteValue(
      value,
      `outputs.${name}`,
      `<output:${name}>`,
      orphanSet,
      fetcher,
      rewrites,
      unresolvable
    );
  }

  // Drop `skippedOutputs`: substituting values can make a skipped output resolve. Also drop
  // superseded copies a record took back, or the next deploy deletes them.
  const carried = { ...state };
  dropHeldSuperseded(carried, state.resources ?? {});
  const releasedOldCopies = releaseSuperseded(carried, new Set(orphanLogicalIds));
  const { skippedOutputs: _droppedByOrphanRewrite, ...carriedState } = carried;
  return {
    state: {
      ...carriedState,
      ...stackInstanceIdCarriedFrom(carried),
      ...retiredNameGenerationsAfter(
        state,
        [
          ...recordedIds.map((logicalId) => ({ logicalId, record: orphans[logicalId] })),
          ...releasedOldCopies.map(({ logicalId, state: record }) => ({ logicalId, record })),
        ].filter(
          (entry): entry is { logicalId: string; record: ResourceState } =>
            entry.record !== null && typeof entry.record === 'object'
        )
      ),
      resources: newResources,
      outputs: newOutputs,
      lastModified: Date.now(),
    },
    rewrites,
    unresolvable,
    releasedOldCopies,
  };
}

export async function rewriteReferencesInValue(
  value: unknown,
  pathPrefix: string,
  ownerLogicalId: string,
  orphanSet: Set<string>,
  fetcher: AttributeFetcher,
  rewrites: OrphanRewrite[],
  unresolvable: UnresolvableReference[]
): Promise<unknown> {
  return rewriteValue(
    value,
    pathPrefix,
    ownerLogicalId,
    orphanSet,
    fetcher,
    rewrites,
    unresolvable
  );
}

async function rewriteValue(
  value: unknown,
  pathPrefix: string,
  ownerLogicalId: string,
  orphanSet: Set<string>,
  fetcher: AttributeFetcher,
  rewrites: OrphanRewrite[],
  unresolvable: UnresolvableReference[]
): Promise<unknown> {
  if (typeof value !== 'object' || value === null) return value;

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      out.push(
        await rewriteValue(
          value[i],
          `${pathPrefix}[${i}]`,
          ownerLogicalId,
          orphanSet,
          fetcher,
          rewrites,
          unresolvable
        )
      );
    }
    return out;
  }

  const obj = value as Record<string, unknown>;

  if ('Ref' in obj && Object.keys(obj).length === 1 && typeof obj['Ref'] === 'string') {
    const target = obj['Ref'];
    if (orphanSet.has(target)) {
      const result = await fetcher.refValue(target);
      if (!result.ok) {
        unresolvable.push({
          logicalId: ownerLogicalId,
          path: pathPrefix,
          orphanLogicalId: target,
          attribute: 'Ref',
          reason: result.reason,
        });
        return value;
      }
      rewrites.push({
        logicalId: ownerLogicalId,
        path: pathPrefix,
        kind: 'ref',
        before: { Ref: target },
        after: result.value,
        orphanLogicalId: target,
      });
      return result.value;
    }
    return value;
  }

  if ('Fn::GetAtt' in obj && Object.keys(obj).length === 1) {
    const arg = obj['Fn::GetAtt'];
    let target: string | undefined;
    let attribute: string | undefined;
    if (
      Array.isArray(arg) &&
      arg.length === 2 &&
      typeof arg[0] === 'string' &&
      typeof arg[1] === 'string'
    ) {
      target = arg[0];
      attribute = arg[1];
    } else if (typeof arg === 'string') {
      const dot = arg.indexOf('.');
      if (dot > 0) {
        target = arg.slice(0, dot);
        attribute = arg.slice(dot + 1);
      }
    }

    if (target && attribute && orphanSet.has(target)) {
      const result = await fetcher.getAtt(target, attribute);
      if (result.ok) {
        rewrites.push({
          logicalId: ownerLogicalId,
          path: pathPrefix,
          kind: 'getAtt',
          before: { 'Fn::GetAtt': [target, attribute] },
          after: result.value,
          orphanLogicalId: target,
        });
        return result.value;
      }
      unresolvable.push({
        logicalId: ownerLogicalId,
        path: pathPrefix,
        orphanLogicalId: target,
        attribute,
        reason: result.reason,
      });
      return value;
    }
    return value;
  }

  if ('Fn::Sub' in obj && Object.keys(obj).length === 1) {
    const arg = obj['Fn::Sub'];
    let template: string | undefined;
    let varMap: Record<string, unknown> | undefined;
    if (typeof arg === 'string') {
      template = arg;
    } else if (
      Array.isArray(arg) &&
      arg.length === 2 &&
      typeof arg[0] === 'string' &&
      typeof arg[1] === 'object' &&
      arg[1] !== null
    ) {
      template = arg[0];
      varMap = arg[1] as Record<string, unknown>;
    }

    if (template !== undefined) {
      const { rewritten, didChange, hasUnresolvable } = await rewriteSubTemplate(
        template,
        ownerLogicalId,
        pathPrefix,
        orphanSet,
        fetcher,
        rewrites,
        unresolvable,
        varMap
      );

      if (didChange) {
        const stillHasIntrinsics = /\$\{[^}]+\}/.test(rewritten);
        if (varMap && stillHasIntrinsics) {
          return { 'Fn::Sub': [rewritten, varMap] };
        }
        if (stillHasIntrinsics) {
          return { 'Fn::Sub': rewritten };
        }
        return rewritten;
      }
      void hasUnresolvable;
      return value;
    }
    return value;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = await rewriteValue(
      v,
      pathPrefix === '' ? k : `${pathPrefix}.${k}`,
      ownerLogicalId,
      orphanSet,
      fetcher,
      rewrites,
      unresolvable
    );
  }
  return out;
}

async function rewriteSubTemplate(
  template: string,
  ownerLogicalId: string,
  pathPrefix: string,
  orphanSet: Set<string>,
  fetcher: AttributeFetcher,
  rewrites: OrphanRewrite[],
  unresolvable: UnresolvableReference[],
  varMap?: Record<string, unknown>
): Promise<{ rewritten: string; didChange: boolean; hasUnresolvable: boolean }> {
  const placeholderRe = /\$\{([^}]+)\}/g;
  const matches = [...template.matchAll(placeholderRe)];
  if (matches.length === 0) {
    return { rewritten: template, didChange: false, hasUnresolvable: false };
  }

  let didChange = false;
  let hasUnresolvable = false;
  let cursor = 0;
  let out = '';
  for (const m of matches) {
    const inner = m[1] ?? '';
    const start = m.index ?? 0;
    out += template.slice(cursor, start);
    cursor = start + m[0].length;

    // Keep `in`, not hasOwn: over-shadowing (`constructor`, `toString`) is safe; rewriting a
    // placeholder the writer binds alters a live template.
    if (varMap && inner in varMap) {
      out += m[0];
      continue;
    }

    const dot = inner.indexOf('.');
    if (dot < 0) {
      if (orphanSet.has(inner)) {
        const result = await fetcher.refValue(inner);
        if (!result.ok) {
          unresolvable.push({
            logicalId: ownerLogicalId,
            path: pathPrefix,
            orphanLogicalId: inner,
            attribute: 'Ref',
            reason: result.reason,
          });
          out += m[0];
          hasUnresolvable = true;
        } else {
          rewrites.push({
            logicalId: ownerLogicalId,
            path: pathPrefix,
            kind: 'sub',
            before: m[0],
            after: result.value,
            orphanLogicalId: inner,
          });
          out += result.value;
          didChange = true;
        }
      } else {
        out += m[0];
      }
    } else {
      const target = inner.slice(0, dot);
      const attribute = inner.slice(dot + 1);
      if (orphanSet.has(target)) {
        const result = await fetcher.getAtt(target, attribute);
        if (result.ok) {
          const stringified = String(result.value);
          rewrites.push({
            logicalId: ownerLogicalId,
            path: pathPrefix,
            kind: 'sub',
            before: m[0],
            after: stringified,
            orphanLogicalId: target,
          });
          out += stringified;
          didChange = true;
        } else {
          unresolvable.push({
            logicalId: ownerLogicalId,
            path: pathPrefix,
            orphanLogicalId: target,
            attribute,
            reason: result.reason,
          });
          out += m[0];
          hasUnresolvable = true;
        }
      } else {
        out += m[0];
      }
    }
  }
  out += template.slice(cursor);
  return { rewritten: out, didChange, hasUnresolvable };
}
