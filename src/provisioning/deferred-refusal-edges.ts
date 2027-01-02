import { awaitDeferredResource } from './deferred-readiness.js';

/**
 * A refused create or update waits for what it depends on and is sent again without a row here
 * (`unreadyUpstream` in deployment/retry.ts). List only a call whose refusal is slow: the runtime
 * endpoint's handler retries, and a VPC link ends FAILED and has to be deleted first.
 */
const REFUSAL_EDGES: Readonly<
  Record<string, { readonly property: string; readonly what: string }>
> = {
  'AWS::BedrockAgentCore::RuntimeEndpoint': {
    property: 'AgentRuntimeId',
    what: 'AWS refuses a runtime endpoint until its runtime version is READY',
  },
  'AWS::ApiGateway::VpcLink': {
    property: 'TargetArns',
    what: 'a VPC link fails unless its Network Load Balancer is active',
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
  const targets = properties[edge.property];
  const reason = `${logicalId} is created or updated on it, and ${edge.what}`;
  for (const target of Array.isArray(targets) ? (targets as unknown[]) : [targets]) {
    if (typeof target !== 'string' || target === '') continue;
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
}
