import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { defineOwnKey } from '../../../utils/own-keys.js';
import { shouldRetainResource } from '../../../types/state/helpers.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { deployedPropertiesBlocker } from './deployed-properties.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../types/resource.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { ImportOutcome, ImportRow } from './types.js';

/**
 * go-to-k/cdkd#7402 — a `--migrate-from-cloudformation` import adopts each
 * resource that only the DEPLOYED template declares: the code removed it after
 * the last `cdk deploy`, so the next `cdk deploy` would have deleted it.
 *
 * Before this, such a resource got the Retain policy with every other row, was
 * left in AWS when the stack was deleted, and had no state record: neither
 * tool managed it any more, and nothing named it. Adopting it with its
 * deployed definition (`Properties`, `DependsOn`, `DeletionPolicy`,
 * `UpdateReplacePolicy`, read before the Retain update) gives it a record, so
 * the next `cdkd diff` shows it as a removal (an orphan when its deployed
 * policy keeps it) and `cdkd deploy` deletes it, as CloudFormation would.
 *
 * One that cannot be adopted (its deployed properties do not resolve against
 * this stack, its type has no import, the import fails) is WARNED, naming it,
 * before the confirmation.
 */

/** A resource only the deployed template declares, with the physical id CloudFormation holds. */
export interface DeployedOnlyResource {
  logicalId: string;
  /** Its deployed definition, as the migration records it. */
  resource: TemplateResource;
  physicalId: string;
}

/** One that cannot be adopted, and why (no template value in `reason`). */
export interface BlockedDeployedOnlyResource {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  reason: string;
}

export interface DeployedOnlyPlan {
  adoptable: DeployedOnlyResource[];
  blocked: BlockedDeployedOnlyResource[];
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function section(template: CloudFormationTemplate, name: string): Record<string, unknown> {
  const value = (template as unknown as Record<string, unknown>)[name];
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The resources `deployedTemplate` declares and `synthTemplate` does not,
 * split into those the migration adopts and those it cannot.
 *
 * Only a row CloudFormation holds a physical id for (`cfnMapping`, its
 * `DescribeStackResources` answer) counts: one whose `Condition` was false was
 * never created. `AWS::CDK::Metadata` is no AWS resource, and a nested-stack
 * row is `validateNestedStackShape`'s refusal, so neither counts either.
 *
 * A row is adoptable when its deployed properties resolve against the
 * synthesized template's sections the way any deployed properties must
 * ({@link deployedPropertiesBlocker}), a reference to another adoptable
 * deployed-only row included; a row referring to one that is not adoptable is
 * not adoptable either. The recorded definition drops the row's `Condition`
 * (it held, since the resource exists) and any `DependsOn` naming a row the
 * record will not hold.
 */
export function planDeployedOnlyResources(
  synthTemplate: CloudFormationTemplate,
  deployedTemplate: CloudFormationTemplate,
  cfnMapping: ReadonlyMap<string, string>
): DeployedOnlyPlan {
  const synthResources = section(synthTemplate, 'Resources');
  const synthParameters = section(synthTemplate, 'Parameters');
  const deployedResources = section(deployedTemplate, 'Resources');
  const blocked: BlockedDeployedOnlyResource[] = [];
  const candidates = new Map<string, DeployedOnlyResource>();
  for (const [logicalId, row] of Object.entries(deployedResources)) {
    if (hasOwn(synthResources, logicalId)) continue;
    const physicalId = cfnMapping.get(logicalId);
    if (physicalId === undefined || physicalId === '') continue;
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const deployed = row as Partial<TemplateResource> & Record<string, unknown>;
    const resourceType = typeof deployed.Type === 'string' ? deployed.Type : '';
    if (resourceType === 'AWS::CDK::Metadata' || resourceType === NESTED_STACK_RESOURCE_TYPE) {
      continue;
    }
    if (resourceType === '') {
      blocked.push({
        logicalId,
        resourceType: '(none)',
        physicalId,
        reason: 'its deployed definition has no Type',
      });
      continue;
    }
    if (hasOwn(synthParameters, logicalId)) {
      blocked.push({
        logicalId,
        resourceType,
        physicalId,
        reason: 'the synthesized template now declares a parameter of that name',
      });
      continue;
    }
    const resource: TemplateResource = { Type: resourceType };
    const properties = deployed.Properties;
    if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
      resource.Properties = structuredClone(properties);
    }
    for (const key of ['DependsOn', 'DeletionPolicy', 'UpdateReplacePolicy', 'Metadata'] as const) {
      if (deployed[key] !== undefined) {
        (resource as unknown as Record<string, unknown>)[key] = structuredClone(deployed[key]);
      }
    }
    candidates.set(logicalId, { logicalId, resource, physicalId });
  }

  // Drop each candidate whose properties do not resolve, against the
  // candidates still standing, until none is dropped.
  let changed = true;
  while (changed) {
    changed = false;
    const ids = new Set(candidates.keys());
    for (const [logicalId, candidate] of candidates) {
      const blocker = deployedPropertiesBlocker(
        candidate.resource.Properties ?? {},
        {},
        synthTemplate,
        deployedTemplate,
        ids
      );
      if (blocker === undefined) continue;
      candidates.delete(logicalId);
      blocked.push({
        logicalId,
        resourceType: candidate.resource.Type,
        physicalId: candidate.physicalId,
        reason: blocker,
      });
      changed = true;
    }
  }

  const recorded = new Set([...Object.keys(synthResources), ...candidates.keys()]);
  const adoptable = [...candidates.values()].map((candidate) => {
    const dependsOn = candidate.resource.DependsOn;
    if (dependsOn === undefined) return candidate;
    const kept = (Array.isArray(dependsOn) ? dependsOn : [dependsOn]).filter(
      (id): id is string => typeof id === 'string' && recorded.has(id)
    );
    const resource = { ...candidate.resource };
    if (kept.length > 0) resource.DependsOn = kept;
    else delete resource.DependsOn;
    return { ...candidate, resource };
  });
  return { adoptable, blocked };
}

/**
 * `template` with each adoptable deployed-only resource's deployed definition
 * added to its `Resources`, so the state record is built from it.
 */
export function withDeployedOnlyResources(
  template: CloudFormationTemplate,
  adoptable: readonly DeployedOnlyResource[]
): CloudFormationTemplate {
  if (adoptable.length === 0) return template;
  const resources: Record<string, TemplateResource> = {};
  for (const [logicalId, resource] of Object.entries(template.Resources)) {
    defineOwnKey(resources, logicalId, resource);
  }
  for (const { logicalId, resource } of adoptable) defineOwnKey(resources, logicalId, resource);
  return { ...template, Resources: resources };
}

/** What the next `cdkd deploy` does with an adopted deployed-only resource. */
export function removedFromCodeNote(resource: TemplateResource): string {
  return shouldRetainResource(resource.DeletionPolicy)
    ? `removed from the code after the last 'cdk deploy': the next 'cdkd deploy' drops it from ` +
        `state and its DeletionPolicy keeps it in AWS`
    : `removed from the code after the last 'cdk deploy': the next 'cdkd deploy' deletes it`;
}

/** `row` with the note {@link removedFromCodeNote} gives it, when the row was adopted. */
export function withRemovedFromCodeNote(row: ImportRow, resource: TemplateResource): ImportRow {
  return row.outcome === 'imported'
    ? { ...row, note: removedFromCodeNote(resource), deployedOnly: true }
    : row;
}

const UNADOPTED_REASON: Record<Exclude<ImportOutcome, 'imported'>, string> = {
  'skipped-no-impl': 'cdkd has no import for its type',
  'skipped-not-found': 'its provider did not find it in AWS',
  // Unreachable: a migration imports the whole stack.
  'skipped-out-of-scope': 'it was out of scope',
  failed: 'its import failed (the error is logged above)',
};

/**
 * Warn, naming each one, about deployed-only resources this migration leaves
 * in AWS with no record: `blocked` ones, and adoptable ones whose import did
 * not succeed (`rows`). Returns how many were warned about.
 */
export function warnUnadoptedDeployedOnly(
  logger: Pick<ConsoleLogger, 'warn'>,
  plan: DeployedOnlyPlan,
  rows: readonly ImportRow[],
  stackLabel: string
): number {
  const left: BlockedDeployedOnlyResource[] = [...plan.blocked];
  for (const { logicalId, resource, physicalId } of plan.adoptable) {
    const row = rows.find((r) => r.logicalId === logicalId);
    if (row === undefined || row.outcome === 'imported') continue;
    left.push({
      logicalId,
      resourceType: resource.Type,
      physicalId,
      // Never the row's own reason: a not-found row's offers `--resource`,
      // which refuses a logical id the synthesized template does not declare.
      reason: UNADOPTED_REASON[row.outcome],
    });
  }
  for (const { logicalId, resourceType, physicalId, reason } of left) {
    logger.warn(
      safeMsg`--migrate-from-cloudformation: ${logicalIdShown(logicalId)} (${resourceTypeShown(resourceType)}, ` +
        safeMsg`${String(displayPhysicalId(resourceType, physicalId))}) in ${stackLabel} was removed from the code ` +
        safeMsg`after the last 'cdk deploy', and cdkd cannot adopt it because ${reason}. The next 'cdk deploy' ` +
        `would have deleted it; after the CloudFormation stack is retired it stays in AWS, managed by ` +
        `neither CloudFormation nor cdkd. Delete it yourself if you no longer need it.`
    );
  }
  return left.length;
}
