import { SECRET_MASK } from '../../deployment/secret-redaction.js';
import { defineOwnKey } from '../../utils/own-keys.js';
import {
  producerSecretArgvReason,
  producerSecretCheckOf,
  producerSecretValueFromReason,
} from '../cross-stack-secrets.js';
import { watchResolved } from '../cross-stack-watch.js';
import { substituteAgainstStateAsync, type SubstitutionContext } from '../state-resolver.js';
import {
  argvValue,
  computedAttributeRead,
  secretAttributeRead,
  SECRET_POINTER_ARN,
  secretCapableValueFromReason,
  secretValueFromReason,
} from './container.js';
import { isCrossStackIntrinsic } from './needs.js';
import { pickString } from './pick.js';
import type { ResolvedEcsContainer, ResolvedEcsTask, UnresolvedCommandElement } from './types.js';

function argvTarget(
  container: ResolvedEcsContainer,
  field: UnresolvedCommandElement['field']
): string[] | undefined {
  if (field === 'Command') return container.command;
  if (field === 'EntryPoint') return container.entryPoint;
  return container.healthCheck?.command;
}

function rawArgv(
  c: Record<string, unknown>,
  field: UnresolvedCommandElement['field']
): unknown[] | undefined {
  let raw: unknown;
  if (field === 'Command') raw = c['Command'];
  else if (field === 'EntryPoint') raw = c['EntryPoint'];
  else {
    const h = c['HealthCheck'];
    raw = h && typeof h === 'object' ? (h as Record<string, unknown>)['Command'] : undefined;
  }
  return Array.isArray(raw) ? (raw as unknown[]) : undefined;
}

export async function applyCrossStackResolverToTask(
  task: ResolvedEcsTask,
  context: SubstitutionContext,
  scope?: { only?: ReadonlySet<string>; except?: ReadonlySet<string> }
): Promise<void> {
  if (!context.crossStackResolver) return;
  // No dynamic-reference hook for Secrets: no plaintext may land where an ARN is echoed.
  const { resolveDynamicReferences: _envOnly, ...secretContext } = context;
  // Read the producer-secret check from the original resolver, before any wrapper below hides it.
  const producerSecrets = producerSecretCheckOf(context.crossStackResolver);
  const props = task.resource.Properties ?? {};
  const rawContainers = props['ContainerDefinitions'];
  if (!Array.isArray(rawContainers)) return;

  for (let idx = 0; idx < task.containers.length; idx += 1) {
    const container = task.containers[idx]!;
    if (scope?.only && !scope.only.has(container.name)) continue;
    if (scope?.except?.has(container.name)) continue;
    const raw = rawContainers[idx];
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const containerName = pickString(c['Name']) ?? container.name;

    const resolvedEnvKeys = new Set<string>();
    const resolvedSecretNames = new Set<string>();

    if (Array.isArray(c['Environment'])) {
      for (const entry of c['Environment'] as unknown[]) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const key = pickString(e['Name']);
        const value = e['Value'];
        if (!key) continue;
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          continue;
        }
        // `Object.hasOwn`, not `in`: an env var may be named `constructor` or `toString`.
        if (Object.hasOwn(container.environment, key)) continue;
        if (!isCrossStackIntrinsic(value)) {
          continue;
        }
        let resolvedToken = false;
        const hook = context.resolveDynamicReferences;
        const keyContext: SubstitutionContext = hook
          ? {
              ...context,
              resolveDynamicReferences: async (v, producerRegion) => {
                const plain = await hook(v, producerRegion, { containerName: container.name });
                resolvedToken = true;
                return plain;
              },
            }
          : context;
        const watched = watchResolved(keyContext, producerSecrets);
        const sub = await substituteAgainstStateAsync(value, watched.context);
        if (sub.kind === 'literal') {
          defineOwnKey(container.environment, key, String(sub.value));
          resolvedEnvKeys.add(key);
          if (
            resolvedToken ||
            watched.seen.producerSecret !== undefined ||
            secretAttributeRead(value, context.resources) !== undefined
          ) {
            container.resolvedDynamicReferenceKeys = [
              ...(container.resolvedDynamicReferenceKeys ?? []),
              key,
            ];
          }
        }
      }
    }

    if (Array.isArray(c['Secrets'])) {
      for (const entry of c['Secrets'] as unknown[]) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const sName = pickString(e['Name']);
        const valueFromRaw = e['ValueFrom'];
        if (!sName) continue;
        if (typeof valueFromRaw === 'string' && valueFromRaw.length > 0) continue;
        if (container.secrets.some((s) => s.name === sName)) continue;
        if (!isCrossStackIntrinsic(valueFromRaw)) continue;
        if (secretValueFromReason(valueFromRaw, secretContext.resources) !== undefined) continue;
        const watched = watchResolved(secretContext, producerSecrets);
        const sub = await substituteAgainstStateAsync(valueFromRaw, watched.context);
        if (
          watched.seen.producerSecret !== undefined &&
          !(
            watched.seen.producerSecret.verdict !== 'secret' &&
            sub.kind === 'literal' &&
            typeof sub.value === 'string' &&
            SECRET_POINTER_ARN.test(sub.value)
          )
        ) {
          redropSecret(
            task,
            container,
            containerName,
            sName,
            producerSecretValueFromReason(watched.seen.producerSecret)
          );
          continue;
        }
        if (sub.kind === 'literal' && typeof sub.value === 'string' && sub.value.length > 0) {
          const capable = secretCapableValueFromReason(
            valueFromRaw,
            secretContext.resources,
            sub.value
          );
          if (capable !== undefined) {
            redropSecret(task, container, containerName, sName, capable);
            continue;
          }
          container.secrets.push({ name: sName, valueFrom: sub.value });
          resolvedSecretNames.add(sName);
          if (container.droppedSecretNames) {
            container.droppedSecretNames = container.droppedSecretNames.filter((n) => n !== sName);
          }
        }
      }
    }

    // No dynamic-reference hook: plaintext must not land on the `docker run` argv.
    if (container.unresolvedCommandElements?.length) {
      const remaining: typeof container.unresolvedCommandElements = [];
      for (const u of container.unresolvedCommandElements) {
        const target = argvTarget(container, u.field);
        const rawElement = rawArgv(c, u.field)?.[u.index];
        if (!target || !isCrossStackIntrinsic(rawElement)) {
          remaining.push(u);
          continue;
        }
        // The sync pass deferred this element before its secret check, so check for same-stack
        // secret reads here.
        const refusal =
          secretAttributeRead(rawElement, secretContext.resources) ??
          computedAttributeRead(rawElement);
        if (refusal !== undefined) {
          remaining.push({ ...u, reason: refusal });
          continue;
        }
        // A mask joined into a longer string escapes `argvValue`, so detect it at the resolver.
        const watched = watchResolved(secretContext, producerSecrets);
        const sub = await substituteAgainstStateAsync(rawElement, watched.context);
        const arg = watched.seen.masked
          ? {
              reason: `resolved a cross-stack value recorded as the secret mask (${SECRET_MASK}), not the deployed value`,
            }
          : watched.seen.producerSecret !== undefined
            ? { reason: producerSecretArgvReason(watched.seen.producerSecret) }
            : sub.kind === 'literal'
              ? argvValue(sub.value)
              : { reason: sub.reason };
        if ('value' in arg) {
          target[u.index] = arg.value;
          continue;
        }
        remaining.push({ ...u, reason: arg.reason });
      }
      if (remaining.length > 0) container.unresolvedCommandElements = remaining;
      else delete container.unresolvedCommandElements;
    }

    if (resolvedEnvKeys.size > 0 || resolvedSecretNames.size > 0) {
      container.warnings = container.warnings.filter((w) => {
        for (const k of resolvedEnvKeys) {
          if (w.startsWith(`Environment '${k}' dropped:`)) return false;
        }
        for (const k of resolvedSecretNames) {
          if (w.startsWith(`Secret '${k}' dropped:`)) return false;
        }
        return true;
      });
      task.warnings = task.warnings.filter((w) => {
        for (const k of resolvedEnvKeys) {
          if (w.startsWith(`Container '${containerName}': Environment '${k}' dropped:`)) {
            return false;
          }
        }
        for (const k of resolvedSecretNames) {
          if (w.startsWith(`Container '${containerName}': Secret '${k}' dropped:`)) {
            return false;
          }
        }
        return true;
      });
    }
  }
}

function redropSecret(
  task: ResolvedEcsTask,
  container: ResolvedEcsContainer,
  containerName: string,
  name: string,
  reason: string
): void {
  const line = `Secret '${name}' dropped: ${reason}`;
  const own = `Secret '${name}' dropped:`;
  container.warnings = [...container.warnings.filter((w) => !w.startsWith(own)), line];
  const taskOwn = `Container '${containerName}': ${own}`;
  task.warnings = [
    ...task.warnings.filter((w) => !w.startsWith(taskOwn)),
    `Container '${containerName}': ${line}`,
  ];
  if (!container.droppedSecretNames?.includes(name)) {
    container.droppedSecretNames = [...(container.droppedSecretNames ?? []), name];
  }
}
