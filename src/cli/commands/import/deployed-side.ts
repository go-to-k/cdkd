import type { CloudFormationTemplate, TemplateResource } from '../../../types/resource.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { deployedPropertiesOf } from './deployed-overlay.js';
import { parameterIndependentVerdicts } from './nested-preflight.js';

/** What CloudFormation deployed for one resource, and how to read its references. */
export interface DeployedSide {
  properties: Record<string, unknown>;
  /**
   * The logical ids that name the same resource in both templates. Another one can be a parameter
   * in the deployed template, with a value of its own.
   */
  siblings: ReadonlySet<string>;
  conditions: Readonly<Record<string, boolean>> | undefined;
}

export type DeployedLookup = (logicalId: string) => DeployedSide | undefined;

export async function deployedSideOf(
  deployedTemplate: CloudFormationTemplate | undefined,
  resources: readonly { logicalId: string; resource: TemplateResource }[],
  region: string
): Promise<DeployedLookup> {
  if (deployedTemplate === undefined) return () => undefined;
  const rows = deployedTemplate.Resources;
  const siblings = new Set(
    resources
      .filter((r) => hasOwnKey(rows, r.logicalId) && rows[r.logicalId]?.Type === r.resource.Type)
      .map((r) => r.logicalId)
  );
  const conditions = await parameterIndependentVerdicts(deployedTemplate, region);
  return (logicalId) => {
    const properties = deployedPropertiesOf(deployedTemplate, logicalId);
    return properties && { properties, siblings, conditions };
  };
}
