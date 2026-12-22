import type { LocalStateProvider } from 'cdk-local';
import {
  ecsTargetTaskDefinitions,
  prefetchEcsStateAttributes,
  prefetchStateAttributes,
  sharedEcsPrefetchScope,
  type EcsPrefetchScope,
} from 'cdk-local/internal';
import { isSecretValuedAttribute, isSensitiveAttributeName } from '../utils/stringify.js';
import { overriddenEnvKeys } from './ecs-task-runner/docker-run-args.js';
import { markReadBackAttributes } from './read-back-marker.js';

/**
 * Call between `load()` and `dispose()` on the same provider, passing only values actually
 * substituted; use the returned copy for those values alone.
 */

type StateProviderLike = object;

function readBackOf(
  provider: StateProviderLike | undefined
): Pick<LocalStateProvider, 'resolveAttribute'> | undefined {
  const p = provider as Partial<Pick<LocalStateProvider, 'resolveAttribute'>> | undefined;
  return typeof p?.resolveAttribute === 'function'
    ? { resolveAttribute: p.resolveAttribute.bind(provider) }
    : undefined;
}

type StateResources = Parameters<typeof prefetchStateAttributes>[1];

/**
 * Lambda / AgentCore envs only: never read back a credential attribute, which would land on the
 * `docker run` argv. `run-task` passes it value-less instead.
 */
export function isSecretAttributeRead(resourceType: string, attribute: string): boolean {
  return isSecretValuedAttribute(resourceType, attribute) || isSensitiveAttributeName(attribute);
}

export async function readBackStateAttributes<R extends object>(
  provider: StateProviderLike | undefined,
  resources: R,
  values: readonly unknown[]
): Promise<R> {
  const readBack = readBackOf(provider);
  if (!readBack || values.length === 0) return resources;
  const out = await prefetchStateAttributes(
    readBack,
    resources as unknown as StateResources,
    values,
    isSecretAttributeRead
  );
  markReadBackAttributes(resources, out);
  return out as unknown as R;
}

type EcsEnvOverrides = Parameters<typeof overriddenEnvKeys>[0];

function withoutOverriddenEnv(stack: unknown, overrides: EcsEnvOverrides): unknown {
  if (!overrides) return stack;
  const s = stack as { template?: { Resources?: Record<string, unknown> } };
  const resources = s.template?.Resources;
  if (!resources) return stack;
  let changed = false;
  const view: Record<string, unknown> = {};
  for (const [logicalId, resource] of Object.entries(resources)) {
    const r = resource as { Type?: unknown; Properties?: Record<string, unknown> } | undefined;
    const defs = r?.Properties?.['ContainerDefinitions'];
    if (r?.Type !== 'AWS::ECS::TaskDefinition' || !Array.isArray(defs)) {
      Object.defineProperty(view, logicalId, { value: resource, enumerable: true });
      continue;
    }
    const nextDefs = defs.map((def: unknown) => {
      const c = def as Record<string, unknown> | null;
      if (!c || typeof c['Name'] !== 'string') return def;
      const overridden = new Set(overriddenEnvKeys(overrides, c['Name']));
      if (overridden.size === 0) return def;
      const keep = (e: unknown): boolean => {
        const name = (e as { Name?: unknown } | null)?.Name;
        return !(typeof name === 'string' && overridden.has(name));
      };
      const next = { ...c };
      for (const key of ['Environment', 'Secrets'] as const) {
        if (Array.isArray(c[key])) next[key] = (c[key] as unknown[]).filter(keep);
      }
      changed = true;
      return next;
    });
    Object.defineProperty(view, logicalId, {
      value: { ...r, Properties: { ...r.Properties, ContainerDefinitions: nextDefs } },
      enumerable: true,
    });
  }
  return changed ? { ...s, template: { ...s.template, Resources: view } } : stack;
}

/** A secret attribute in `Environment` IS read: the container resolver passes it value-less. */
export async function readBackEcsTaskAttributes<R extends object>(
  provider: StateProviderLike | undefined,
  resources: R,
  stack: unknown,
  scope: {
    target: string | undefined;
    containers?: readonly string[];
    shared?: boolean;
    envOverrides?: () => EcsEnvOverrides;
  }
): Promise<R> {
  const readBack = readBackOf(provider);
  if (!readBack) return resources;
  const cdkLocalStack = withoutOverriddenEnv(stack, scope.envOverrides?.()) as Parameters<
    typeof prefetchEcsStateAttributes
  >[2];
  const prefetchScope: EcsPrefetchScope = scope.shared
    ? sharedEcsPrefetchScope(cdkLocalStack, scope.target)
    : {
        taskDefinitions: ecsTargetTaskDefinitions(scope.target, cdkLocalStack),
        ...(scope.containers && {
          container: (name: string) => scope.containers!.includes(name),
        }),
      };
  const out = await prefetchEcsStateAttributes(
    readBack as LocalStateProvider,
    resources as unknown as StateResources,
    cdkLocalStack,
    prefetchScope
  );
  markReadBackAttributes(resources, out);
  return out as unknown as R;
}

export function readBackEnvAttributes<R extends object>(
  provider: StateProviderLike | undefined,
  resources: R,
  env: Readonly<Record<string, unknown>> | undefined
): Promise<R> {
  return readBackStateAttributes(provider, resources, env ? Object.values(env) : []);
}
