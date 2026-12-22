import { awaitDeferredResource } from './deferred-readiness.js';

/**
 * List only calls AWS refuses while the target is not ready; DBProxyTargetGroup is accepted on a
 * creating DB, so it is not listed.
 */
const REFUSAL_EDGES: Readonly<
  Record<string, { readonly property: string; readonly what: string }>
> = {
  'AWS::BedrockAgentCore::RuntimeEndpoint': {
    property: 'AgentRuntimeId',
    what: 'AWS refuses a runtime endpoint until its runtime version is READY',
  },
};

export async function awaitRefusalEdgeTarget(
  logicalId: string,
  resourceType: string,
  properties: Readonly<Record<string, unknown>>
): Promise<void> {
  if (process.env['CDKD_NO_WAIT'] !== 'true') return;
  const edge = REFUSAL_EDGES[resourceType];
  if (edge === undefined) return;
  const target = properties[edge.property];
  if (typeof target !== 'string' || target === '') return;
  const reason = `${logicalId} is created or updated on it, and ${edge.what}`;
  const ready =
    awaitDeferredResource(logicalId, resourceType, target, reason) ??
    (target.includes('/')
      ? awaitDeferredResource(
          logicalId,
          resourceType,
          target.slice(target.lastIndexOf('/') + 1),
          reason
        )
      : undefined);
  if (ready !== undefined) await ready;
}
