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
 * The `--from-cfn-stack` attribute read-back for cdkd's own `local` commands
 * (go-to-k/cdkd#8431), over cdk-local's `prefetchStateAttributes`.
 *
 * A CloudFormation stack listing carries physical ids, not attribute values,
 * so an `Fn::GetAtt` the record does not capture (`QUEUE_ARN: Fn::GetAtt
 * <Queue>.Arn`) would drop. The CFn provider reads it from the deployed
 * resource through Cloud Control `GetResource` (as the caller); cdkd's S3
 * `--from-state` provider has no `resolveAttribute`, so there the read-back is
 * a no-op and the record is returned unchanged.
 *
 * The contract every caller keeps:
 * - after `load()` and before `dispose()`, on the SAME provider (in AWS
 *   Emulator mixed mode the workload's own, which owns the record);
 * - the returned map is a copy: substitute only the values passed against it,
 *   and keep the loaded map for any other reader (start-api's authorizers);
 * - pass only the values actually substituted: a key an `--env-vars` override
 *   replaces is never read back (for `run-task`, its `Parameters` and the
 *   container's own section, a `null` clear included);
 * - before the deployed-env fallback, which then fills only what is still
 *   unresolved;
 * - a failed read leaves the attribute absent, and the substitution's
 *   unresolved reason then names the read-back failure.
 */

/**
 * A state provider of either declaration: cdk-local's `LocalStateProvider`
 * declares `resolveAttribute`, cdkd's own interface (the S3 `--from-state`
 * provider, which has none) does not, so it is looked up at run time.
 */
type StateProviderLike = object;

/** The read-back method of `provider`, bound, or `undefined` when it has none. */
function readBackOf(
  provider: StateProviderLike | undefined
): Pick<LocalStateProvider, 'resolveAttribute'> | undefined {
  const p = provider as Partial<Pick<LocalStateProvider, 'resolveAttribute'>> | undefined;
  return typeof p?.resolveAttribute === 'function'
    ? { resolveAttribute: p.resolveAttribute.bind(provider) }
    : undefined;
}

/** cdk-local's resource map, which cdkd's loaded records satisfy. */
type StateResources = Parameters<typeof prefetchStateAttributes>[1];

/**
 * An attribute a Lambda / AgentCore env (or a name) never reads back: one that
 * holds a credential by its type ({@link isSecretValuedAttribute}) or its name
 * ({@link isSensitiveAttributeName}). Such a value would land on the
 * `docker run` argv as `-e KEY=<secret>`; left unread it stays unresolved, and
 * the deployed-env fallback (`local invoke` / `start-api`) fills it value-less
 * as before. `local run-task` reads its `Environment` keys instead (its
 * container resolver passes a secret value-less) and skips a secret-capable
 * argv element as cdk-local does.
 */
export function isSecretAttributeRead(resourceType: string, attribute: string): boolean {
  return isSecretValuedAttribute(resourceType, attribute) || isSensitiveAttributeName(attribute);
}

/**
 * Read back the uncaptured, non-secret `Fn::GetAtt` attributes `values` read,
 * returning the resource map to substitute THOSE values against. The same map
 * when nothing was read (no `resolveAttribute`, no such attribute).
 */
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

/** `run-task`'s `--env-vars` file: `Parameters` plus one section per container. */
type EcsEnvOverrides = Parameters<typeof overriddenEnvKeys>[0];

/**
 * `stack` with every container `Environment` entry and `Secrets` entry an
 * `--env-vars` override replaces removed (the runner never fetches such a
 * secret either, `ecs-task-runner.ts`), so the read-back never reads it; the
 * same stack when no override applies.
 */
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

/**
 * The ECS form for `local run-task`: every `Environment` value, `Secrets`
 * `ValueFrom` and non-secret `Command` / `EntryPoint` / `HealthCheck.Command`
 * element of the scoped task definitions and containers, minus the
 * `Environment` keys `envOverrides()` replaces (read only when a read-back can
 * happen). A secret attribute in `Environment` IS read: cdkd's container
 * resolver passes it value-less. One in an argv element, a `ValueFrom` (unless
 * it resolves to a secret's ARN) or a `Host.SourcePath` is refused
 * (`secretAttributeRead`, `secretCapableValueFromReason`, `secretCapableRead`).
 *
 * `target` limits the read to its task definitions (`ecsTargetTaskDefinitions`);
 * `containers` to the named containers (a mixed-mode group's own record), and
 * `shared` to every container but those routed apart (the base record's
 * share, cdk-local's `sharedEcsPrefetchScope`).
 */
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
  // The ECS resolver judges a read-back value by cdk-local's rule.
  markReadBackAttributes(resources, out);
  return out as unknown as R;
}

/** {@link readBackStateAttributes} over the values of an env map (none when absent). */
export function readBackEnvAttributes<R extends object>(
  provider: StateProviderLike | undefined,
  resources: R,
  env: Readonly<Record<string, unknown>> | undefined
): Promise<R> {
  return readBackStateAttributes(provider, resources, env ? Object.values(env) : []);
}
