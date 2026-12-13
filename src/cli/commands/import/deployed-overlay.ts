/**
 * `cdkd import --migrate-from-cloudformation`: the overlay of the properties
 * CloudFormation last DEPLOYED onto the synthesized template (go-to-k/cdkd#6840),
 * split out of `deployed-properties.ts`, which re-exports it.
 */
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
 * The template whose `Properties` an import records: `synthTemplate` with each
 * resource's `Properties` replaced by the ones `deployedTemplate` holds for the
 * same logical id. Pure apart from the log lines; neither input is mutated.
 *
 * An `AWS::CloudFormation::Stack` row records its DEPLOYED properties too
 * (go-to-k/cdkd#7402): its `TemplateURL` names the child template's content,
 * so when the code changed the child after the last deploy the row diffs as an
 * UPDATE and the next deploy runs the child, as the next `cdk deploy` would
 * update the nested stack. Recording the synthesized one made the row
 * `NO_CHANGE`, and the deploy never reached the child's changes.
 *
 * Kept as the synthesized properties, by design:
 *  - a resource the deployed template does not hold (it was added to the code
 *    after the last deploy, so nothing in AWS is CloudFormation's for it);
 *  - a resource whose type changed, or whose deployed properties
 *    {@link deployedPropertiesBlocker} cannot vouch for — both WARNED, naming
 *    the resource, because the record then claims the synthesized
 *    configuration whatever AWS holds.
 *
 * A deployed resource the synthesized template no longer declares is not in
 * the answer: `deployed-only.ts` adopts it (go-to-k/cdkd#7402), and the ids it
 * adopts, `adoptedDeployedOnly`, are references the deployed properties of a
 * resource here may make.
 */
export function overlayDeployedProperties(
  synthTemplate: CloudFormationTemplate,
  deployedTemplate: CloudFormationTemplate,
  logger: Pick<ConsoleLogger, 'info' | 'warn'>,
  stackLabel: string,
  adoptedDeployedOnly: ReadonlySet<string> = new Set(),
  /** A nested child's parent-fed secret parameters (go-to-k/cdkd#7449). */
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
    // Own-key writes: a logical id is template text, and `__proto__` assigned
    // with `=` would become the bag's prototype.
    defineOwnKey(resources, logicalId, resource);
    if (!hasOwn(deployedResources, logicalId)) continue;
    const deployed = deployedResources[logicalId] as Partial<TemplateResource> | null;
    if (deployed === null || typeof deployed !== 'object') continue;
    const synthProperties = resource.Properties ?? {};
    const deployedProperties = deployed.Properties ?? {};
    if (isDeepStrictEqual(synthProperties, deployedProperties)) {
      // The synthesized properties ARE what CloudFormation deployed, unless a
      // value they read (a mapping, a condition) is defined differently now:
      // then the resolved record is the template's, which CloudFormation never
      // applied (go-to-k/cdkd#8212), and it is compared with AWS instead.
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

/**
 * The `Properties` `deployedTemplate` holds for `logicalId`, or `undefined`
 * when it holds no such row (or no object there).
 */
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

/** {@link overlayDeployedProperties}' answer. */
export interface DeployedPropertiesOverlay {
  /** The template whose `Properties` the import records. */
  template: CloudFormationTemplate;
  /**
   * The logical ids whose `Properties` are the DEPLOYED ones. The dispatch
   * hands a provider's `import()` these, since they are what AWS holds (an
   * `AWS::IAM::Policy` records its deployed `PolicyName`, not a renamed one).
   */
  overlaid: ReadonlySet<string>;
  /**
   * The logical ids whose recorded `Properties` are what CloudFormation
   * DEPLOYED: the overlaid ones, plus those whose synthesized properties equal
   * the deployed ones. Every other row records the template's, which
   * CloudFormation never applied (go-to-k/cdkd#8212).
   */
  recordsDeployed: ReadonlySet<string>;
}

/**
 * The dispatch's resource list with each overlaid resource's definition taken
 * from `overlay.template`, the rest unchanged (in cdkd-assets mode the
 * unchanged ones keep the asset-rewritten definition `provider.import()` got
 * before go-to-k/cdkd#6840).
 */
export function withDeployedDefinitions<
  T extends { logicalId: string; resource: TemplateResource },
>(resources: readonly T[], overlay: DeployedPropertiesOverlay): T[] {
  return resources.map((entry) =>
    overlay.overlaid.has(entry.logicalId)
      ? { ...entry, resource: overlay.template.Resources[entry.logicalId]! }
      : entry
  );
}
