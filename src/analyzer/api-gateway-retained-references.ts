import type { DeleteOrderingResource } from './implicit-delete-deps.js';

// #8328: child ids are scoped to their API. Use the recorded parent or
// the observed one, and never join records when the parents disagree.
function scopedId(
  resource: DeleteOrderingResource,
  parent: 'ApiId' | 'RestApiId',
  child: string
): string | undefined {
  const declared = resource.properties?.[parent];
  const observed = resource.observedProperties?.[parent];
  if (declared !== undefined && observed !== undefined && declared !== observed) return undefined;
  const api = declared ?? observed;
  if (typeof api !== 'string' || !/^[a-z0-9]+$/.test(api) || !/^[a-z0-9]+$/.test(child))
    return undefined;
  // Cloud Control primaryIdentifier order differs between REST Deployment
  // (DeploymentId first) and WebSocket Integration (ApiId first).
  return parent === 'RestApiId' ? `${child}|${api}` : `${api}|${child}`;
}

const integration = 'AWS::ApiGatewayV2::Integration';
const deployment = 'AWS::ApiGateway::Deployment';
const deploymentV2 = 'AWS::ApiGatewayV2::Deployment';

/** Normalize an SDK child id to the composite identity Cloud Control records. */
export function apiGatewayTargetId(target: DeleteOrderingResource): string | undefined {
  const id = target.physicalId;
  if (typeof id !== 'string') return undefined;
  switch (target.resourceType) {
    case integration:
      return scopedId(target, 'ApiId', id);
    case deployment:
      return scopedId(target, 'RestApiId', id);
    default:
      return undefined;
  }
}

/** Only called for measured, removed fields with a live observation. */
export function retainedApiGatewayChild(
  holder: DeleteOrderingResource,
  key: string,
  value: unknown
): [type: string, id: string] | undefined {
  if (typeof value !== 'string') return undefined;
  if (holder.resourceType === 'AWS::ApiGatewayV2::Route' && key === 'Target') {
    const child = /^integrations\/([a-z0-9]+)$/.exec(value)?.[1];
    const id = child && scopedId(holder, 'ApiId', child);
    if (id) return [integration, id];
  }
  if (holder.resourceType === 'AWS::ApiGateway::Stage' && key === 'DeploymentId') {
    const id = scopedId(holder, 'RestApiId', value);
    if (id) return [deployment, id];
  }
  // #8040 batch 10: an HTTP or WebSocket API stage keeps its deployment.
  if (holder.resourceType === 'AWS::ApiGatewayV2::Stage' && key === 'DeploymentId') {
    const id = scopedId(holder, 'ApiId', value);
    if (id) return [deploymentV2, id];
  }
  return undefined;
}
