import { isDeepStrictEqual } from 'node:util';
import { safeMsg } from '../../../utils/display-safe.js';
import { defineOwnKey } from '../../../utils/own-keys.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../types/resource.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import {
  deployedPropertiesBlocker,
  hasOwn,
  migrationNoEchoSources,
  section,
} from './deployed-properties.js';

/**
 * Nested-stack rows record deployed properties too, else a changed child diffs NO_CHANGE and is
 * never deployed.
 */
export function overlayDeployedProperties(
  synthTemplate: CloudFormationTemplate,
  deployedTemplate: CloudFormationTemplate,
  logger: Pick<ConsoleLogger, 'info' | 'warn'>,
  stackLabel: string,
  adoptedDeployedOnly: ReadonlySet<string> = new Set(),
  inheritedNoEchoParameters: ReadonlySet<string> = new Set()
): DeployedPropertiesOverlay {
  const deployedResources = section(deployedTemplate, 'Resources');
  const noEchoSources = migrationNoEchoSources(
    synthTemplate,
    deployedTemplate,
    inheritedNoEchoParameters
  );
  const resources: Record<string, TemplateResource> = {};
  const pending: string[] = [];
  const unchanged: string[] = [];
  for (const [logicalId, resource] of Object.entries(synthTemplate.Resources)) {
    // A `__proto__` logical id assigned with `=` would set the bag's prototype.
    defineOwnKey(resources, logicalId, resource);
    if (!hasOwn(deployedResources, logicalId)) continue;
    const deployed = deployedResources[logicalId] as Partial<TemplateResource> | null;
    if (deployed === null || typeof deployed !== 'object') continue;
    const synthProperties = resource.Properties ?? {};
    const deployedProperties = deployed.Properties ?? {};
    if (isDeepStrictEqual(synthProperties, deployedProperties)) {
      // Equal properties may still differ from what was deployed if a mapping or condition they
      // read has changed.
      if (
        deployed.Type === resource.Type &&
        deployedPropertiesBlocker(
          deployedProperties,
          synthProperties,
          synthTemplate,
          deployedTemplate,
          adoptedDeployedOnly,
          noEchoSources
        ) === undefined
      ) {
        unchanged.push(logicalId);
      }
      continue;
    }
    const blocker =
      deployed.Type !== resource.Type
        ? safeMsg`CloudFormation deployed it as ${resourceTypeShown(String(deployed.Type))}`
        : deployedPropertiesBlocker(
            deployedProperties,
            synthProperties,
            synthTemplate,
            deployedTemplate,
            adoptedDeployedOnly,
            noEchoSources
          );
    if (blocker !== undefined) {
      logger.warn(
        safeMsg`--migrate-from-cloudformation: ${logicalIdShown(logicalId)} (${resourceTypeShown(resource.Type)}) ` +
          safeMsg`in ${stackLabel} is recorded with the synthesized template's properties, not the ones ` +
          safeMsg`CloudFormation last deployed, because ${blocker}. If the code changed this resource after the ` +
          `last 'cdk deploy', the next 'cdkd diff' does not show that change and 'cdkd deploy' does not ` +
          `apply it: compare the resource in AWS with the template before relying on the record.`
      );
      continue;
    }
    defineOwnKey(resources, logicalId, {
      ...resource,
      Properties: structuredClone(deployedProperties) as Record<string, unknown>,
    });
    pending.push(logicalId);
  }
  if (pending.length > 0) {
    logger.info(
      safeMsg`${pending.length} resource(s) in ${stackLabel} differ from the template CloudFormation last ` +
        safeMsg`deployed (${pending.map((id) => logicalIdShown(id)).join(', ')}): state records what ` +
        `CloudFormation deployed, so the next 'cdkd diff' shows the change and 'cdkd deploy' applies it.`
    );
  }
  return {
    template: { ...synthTemplate, Resources: resources },
    overlaid: new Set(pending),
    recordsDeployed: new Set([...pending, ...unchanged]),
  };
}

export function deployedPropertiesOf(
  deployedTemplate: CloudFormationTemplate | undefined,
  logicalId: string
): Record<string, unknown> | undefined {
  if (deployedTemplate === undefined) return undefined;
  const rows = section(deployedTemplate, 'Resources');
  if (!hasOwn(rows, logicalId)) return undefined;
  const row = rows[logicalId] as { Properties?: unknown } | null;
  if (row === null || typeof row !== 'object') return undefined;
  const props = row.Properties;
  return props !== null && typeof props === 'object' && !Array.isArray(props)
    ? (props as Record<string, unknown>)
    : {};
}

export interface DeployedPropertiesOverlay {
  template: CloudFormationTemplate;
  overlaid: ReadonlySet<string>;
  recordsDeployed: ReadonlySet<string>;
}

export function withDeployedDefinitions<
  T extends { logicalId: string; resource: TemplateResource },
>(resources: readonly T[], overlay: DeployedPropertiesOverlay): T[] {
  return resources.map((entry) =>
    overlay.overlaid.has(entry.logicalId)
      ? { ...entry, resource: overlay.template.Resources[entry.logicalId]! }
      : entry
  );
}
