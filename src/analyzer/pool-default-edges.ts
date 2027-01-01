import type { CloudFormationTemplate } from '../types/resource.js';

const UI_CUSTOMIZATION_TYPE = 'AWS::Cognito::UserPoolUICustomizationAttachment';

/** One key per pool spelling: a `Ref` and the `UserPoolId` attribute of a pool are the same. */
function poolKey(userPoolId: unknown): string | undefined {
  if (userPoolId === undefined || userPoolId === null) return undefined;
  if (typeof userPoolId === 'object') {
    const getAtt = (userPoolId as Record<string, unknown>)['Fn::GetAtt'];
    const path: unknown = Array.isArray(getAtt) ? getAtt.join('.') : getAtt;
    if (typeof path === 'string' && path.endsWith('.UserPoolId')) {
      return JSON.stringify({ Ref: path.slice(0, -'.UserPoolId'.length) });
    }
  }
  return JSON.stringify(userPoolId);
}

/**
 * Cognito answers a read of a client without its own UI customization with the pool-wide (`ALL`)
 * one, so the create handler refuses a client's attachment as existing once the pool's exists.
 * Only attachments known to share a pool pair: a wrong edge can make a needed one close a cycle.
 */
export function poolDefaultEdges(
  template: CloudFormationTemplate
): { clientId: string; defaultId: string }[] {
  const defaults: [string, string][] = [];
  const clients: [string, string][] = [];
  for (const [logicalId, resource] of Object.entries(template.Resources)) {
    if (resource?.Type !== UI_CUSTOMIZATION_TYPE) continue;
    const pool = poolKey(resource.Properties?.['UserPoolId']);
    if (pool === undefined) continue;
    (resource.Properties?.['ClientId'] === 'ALL' ? defaults : clients).push([logicalId, pool]);
  }
  return defaults.flatMap(([defaultId, pool]) =>
    clients
      .filter(([, clientPool]) => clientPool === pool)
      .map(([clientId]) => ({ clientId, defaultId }))
  );
}
