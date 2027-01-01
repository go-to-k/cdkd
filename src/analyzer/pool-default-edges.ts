import type { CloudFormationTemplate } from '../types/resource.js';
import type { TemplateParser } from './template-parser.js';

const UI_CUSTOMIZATION_TYPE = 'AWS::Cognito::UserPoolUICustomizationAttachment';

/**
 * Cognito answers a read of a client without its own UI customization with the pool-wide (`ALL`)
 * one, so the create handler refuses a client's attachment as existing once the pool's exists.
 */
export function poolDefaultEdges(
  template: CloudFormationTemplate,
  parser: TemplateParser
): { clientId: string; defaultId: string }[] {
  const attachments = Object.entries(template.Resources).filter(
    ([, r]) => r?.Type === UI_CUSTOMIZATION_TYPE
  );
  const defaults = attachments.filter(([, r]) => r.Properties?.['ClientId'] === 'ALL');
  if (defaults.length === 0 || defaults.length === attachments.length) return [];

  const poolOf = (properties: Record<string, unknown> | undefined): string | undefined => {
    const pools = [...parser.extractReferences(properties?.['UserPoolId'])].filter(
      (id) =>
        Object.hasOwn(template.Resources, id) &&
        template.Resources[id]?.Type === 'AWS::Cognito::UserPool'
    );
    return pools.length === 1 ? pools[0] : undefined;
  };

  const edges: { clientId: string; defaultId: string }[] = [];
  for (const [defaultId, all] of defaults) {
    const pool = poolOf(all.Properties);
    for (const [clientId, client] of attachments) {
      if (client.Properties?.['ClientId'] === 'ALL') continue;
      // A pool the template does not declare can be the same one under another spelling.
      const clientPool = poolOf(client.Properties);
      if (pool !== undefined && clientPool !== undefined && pool !== clientPool) continue;
      edges.push({ clientId, defaultId });
    }
  }
  return edges;
}
