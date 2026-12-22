import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { defineOwnKey } from '../../../utils/own-keys.js';
import { shouldRetainResource } from '../../../types/state/helpers.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import {
  deployedPropertiesBlocker,
  migrationNoEchoSources,
  readsMigrationNoEchoSource,
} from './deployed-properties.js';
import type { NoEchoPositionSources } from '../../../deployment/secret-redaction.js';
import { valueMentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { SECRET_MASK } from '../../../deployment/secret-redaction/pairs.js';
import { recordKey } from './deployed-only-cross-stack.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../types/resource.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { ImportOutcome, ImportRow } from './types.js';

export interface DeployedOnlyResource {
  logicalId: string;
  resource: TemplateResource;
  physicalId: string;
  idFromSecret: boolean;
  /** The deployed Retain may be cdkd's own injection from an earlier run, not the user's policy. */
  policyMayBeInjected?: true;
}

/** `reason` must hold no template value. */
export interface BlockedDeployedOnlyResource {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  idFromSecret: boolean;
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
 * CloudFormation's physical id spells secrets resolved, so mask it when the properties read a
 * secret or NoEcho source.
 */
function idReadsSecret(properties: unknown, noEchoSources: NoEchoPositionSources): boolean {
  return (
    valueMentionsDynamicReference(properties) ||
    readsMigrationNoEchoSource(properties, noEchoSources)
  );
}

function policiesLookInjected(deployedTemplate: CloudFormationTemplate): boolean {
  const rows = Object.values(section(deployedTemplate, 'Resources')).filter(
    (row): row is Record<string, unknown> =>
      row !== null &&
      typeof row === 'object' &&
      (row as Record<string, unknown>)['Type'] !== NESTED_STACK_RESOURCE_TYPE
  );
  return (
    rows.length > 0 &&
    rows.every(
      (row) => row['DeletionPolicy'] === 'Retain' && row['UpdateReplacePolicy'] === 'Retain'
    )
  );
}

function withRecordedDependsOn(
  entry: DeployedOnlyResource,
  recorded: ReadonlySet<string>
): DeployedOnlyResource {
  const dependsOn = entry.resource.DependsOn;
  if (dependsOn === undefined) return entry;
  const kept = (Array.isArray(dependsOn) ? dependsOn : [dependsOn]).filter(
    (id): id is string => typeof id === 'string' && recorded.has(id)
  );
  const resource = { ...entry.resource };
  if (kept.length > 0) resource.DependsOn = kept;
  else delete resource.DependsOn;
  return { ...entry, resource };
}

/**
 * `deployedTemplate` must be read before cdkd's Retain update: its policies are what the record
 * keeps.
 */
export function planDeployedOnlyResources(
  synthTemplate: CloudFormationTemplate,
  deployedTemplate: CloudFormationTemplate,
  cfnMapping: ReadonlyMap<string, string>,
  inheritedNoEchoParameters: ReadonlySet<string> = new Set()
): DeployedOnlyPlan {
  const synthResources = section(synthTemplate, 'Resources');
  const synthParameters = section(synthTemplate, 'Parameters');
  const deployedResources = section(deployedTemplate, 'Resources');
  const noEchoSources = migrationNoEchoSources(
    synthTemplate,
    deployedTemplate,
    inheritedNoEchoParameters
  );
  const injected = policiesLookInjected(deployedTemplate);
  const blocked: BlockedDeployedOnlyResource[] = [];
  const candidates = new Map<string, DeployedOnlyResource>();
  for (const [logicalId, row] of Object.entries(deployedResources)) {
    if (hasOwn(synthResources, logicalId)) continue;
    const physicalId = cfnMapping.get(logicalId);
    if (physicalId === undefined || physicalId === '') continue;
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const deployed = row as Partial<TemplateResource> & Record<string, unknown>;
    const resourceType = typeof deployed.Type === 'string' ? deployed.Type : '';
    const idFromSecret = idReadsSecret(deployed.Properties, noEchoSources);
    if (resourceType === 'AWS::CDK::Metadata' || resourceType === NESTED_STACK_RESOURCE_TYPE) {
      continue;
    }
    if (resourceType === '') {
      blocked.push({
        logicalId,
        resourceType: '(none)',
        physicalId,
        idFromSecret,
        reason: 'its deployed definition has no Type',
      });
      continue;
    }
    if (hasOwn(synthParameters, logicalId)) {
      blocked.push({
        logicalId,
        resourceType,
        physicalId,
        idFromSecret,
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
    candidates.set(logicalId, {
      logicalId,
      resource,
      physicalId,
      idFromSecret,
      ...(injected && { policyMayBeInjected: true as const }),
    });
  }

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
        ids,
        noEchoSources
      );
      if (blocker === undefined) continue;
      candidates.delete(logicalId);
      blocked.push({
        logicalId,
        resourceType: candidate.resource.Type,
        physicalId: candidate.physicalId,
        idFromSecret: candidate.idFromSecret,
        reason: blocker,
      });
      changed = true;
    }
  }

  const recorded = new Set([...Object.keys(synthResources), ...candidates.keys()]);
  const adoptable = [...candidates.values()].map((c) => withRecordedDependsOn(c, recorded));
  return { adoptable, blocked };
}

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

const UNADOPTED_REASON: Record<Exclude<ImportOutcome, 'imported'>, string> = {
  'skipped-no-impl': 'cdkd has no import for its type',
  'skipped-not-found': 'its provider did not find it in AWS',
  'skipped-out-of-scope': 'it was out of scope',
  failed: 'its import failed (the error is logged above)',
};

export function removedFromCodeNote(
  entry: Pick<DeployedOnlyResource, 'resource' | 'policyMayBeInjected'>
): string {
  if (entry.policyMayBeInjected === true) {
    return (
      `removed from the code after the last 'cdk deploy': the stack already carries the Retain ` +
      `policy an earlier migration run added, so cdkd cannot tell its own DeletionPolicy and records ` +
      `Retain; the next 'cdkd deploy' drops it from state and keeps it in AWS`
    );
  }
  return shouldRetainResource(entry.resource.DeletionPolicy)
    ? `removed from the code after the last 'cdk deploy': the next 'cdkd deploy' drops it from ` +
        `state and its DeletionPolicy keeps it in AWS`
    : `removed from the code after the last 'cdk deploy': the next 'cdkd deploy' deletes it`;
}

export function withRemovedFromCodeNote(row: ImportRow, entry: DeployedOnlyResource): ImportRow {
  if (row.outcome === 'imported') {
    return {
      ...row,
      note: removedFromCodeNote(entry),
      deployedOnly: true,
      ...(entry.idFromSecret && { physicalIdShown: SECRET_MASK }),
    };
  }
  return { ...row, reason: `removed from the code; ${UNADOPTED_REASON[row.outcome]}` };
}

export function settleDeployedOnly(
  plan: DeployedOnlyPlan,
  rows: readonly ImportRow[],
  synthTemplate: CloudFormationTemplate,
  deployedTemplate: CloudFormationTemplate
): { plan: DeployedOnlyPlan; rows: ImportRow[]; adopted: ReadonlySet<string> } {
  const imported = new Set(rows.filter((r) => r.outcome === 'imported').map((r) => r.logicalId));
  const standing = new Map(
    plan.adoptable.filter((r) => imported.has(r.logicalId)).map((r) => [r.logicalId, r])
  );
  if (standing.size === plan.adoptable.length) {
    return {
      plan: {
        adoptable: plan.adoptable.map((r) => withRecordedDependsOn(r, imported)),
        blocked: plan.blocked,
      },
      rows: [...rows],
      adopted: new Set(standing.keys()),
    };
  }
  const blocked = [...plan.blocked];
  const dropped = new Set<string>();
  const noEchoSources = migrationNoEchoSources(synthTemplate, deployedTemplate);
  let changed = true;
  while (changed) {
    changed = false;
    const ids = new Set(standing.keys());
    for (const [logicalId, candidate] of standing) {
      const blocker = deployedPropertiesBlocker(
        candidate.resource.Properties ?? {},
        {},
        synthTemplate,
        deployedTemplate,
        ids,
        noEchoSources
      );
      if (blocker === undefined) continue;
      standing.delete(logicalId);
      dropped.add(logicalId);
      blocked.push({
        logicalId,
        resourceType: candidate.resource.Type,
        physicalId: candidate.physicalId,
        idFromSecret: candidate.idFromSecret,
        reason: blocker,
      });
      changed = true;
    }
  }
  const recorded = new Set([...imported].filter((id) => !dropped.has(id)));
  return {
    plan: {
      adoptable: plan.adoptable
        .filter((r) => !dropped.has(r.logicalId))
        .map((r) => withRecordedDependsOn(r, recorded)),
      blocked,
    },
    rows: rows.filter((r) => !dropped.has(r.logicalId)),
    adopted: new Set(standing.keys()),
  };
}

export function withoutRowsHeldByTemplateRows(
  logger: Pick<ConsoleLogger, 'info'>,
  rows: readonly ImportRow[],
  deployedOnlyIds: ReadonlySet<string>,
  stackLabel: string,
  elsewhere: ReadonlyMap<string, { stackName: string; logicalId: string }> = new Map()
): ImportRow[] {
  const held = new Map<string, string>();
  for (const [key, holder] of elsewhere) {
    held.set(key, `${logicalIdShown(holder.logicalId)} in ${holder.stackName}`);
  }
  for (const row of rows) {
    if (row.outcome !== 'imported' || row.physicalId === undefined) continue;
    if (deployedOnlyIds.has(row.logicalId)) continue;
    held.set(recordKey(row.resourceType, row.physicalId), logicalIdShown(row.logicalId));
  }
  return rows.filter((row) => {
    if (!deployedOnlyIds.has(row.logicalId) || row.outcome !== 'imported') return true;
    const holder = held.get(recordKey(row.resourceType, row.physicalId ?? ''));
    if (holder === undefined) return true;
    logger.info(
      safeMsg`--migrate-from-cloudformation: ${logicalIdShown(row.logicalId)} (${resourceTypeShown(row.resourceType)}) ` +
        safeMsg`in ${stackLabel}, which the code removed, is the same AWS resource as ${holder}, ` +
        `so cdkd records it once, under the logical id the code declares, and the next deploy does not delete it.`
    );
    return false;
  });
}

export function warnUnadoptedDeployedOnly(
  logger: Pick<ConsoleLogger, 'warn'>,
  plan: DeployedOnlyPlan,
  rows: readonly ImportRow[],
  stackLabel: string,
  alreadyWarned: Set<string> = new Set()
): number {
  const left: BlockedDeployedOnlyResource[] = [...plan.blocked];
  for (const { logicalId, resource, physicalId, idFromSecret } of plan.adoptable) {
    const row = rows.find((r) => r.logicalId === logicalId);
    if (row === undefined || row.outcome === 'imported') continue;
    left.push({
      logicalId,
      resourceType: resource.Type,
      physicalId,
      idFromSecret,
      // Never use the row's own reason: it suggests `--resource`, which rejects ids absent from
      // the synthesized template.
      reason: UNADOPTED_REASON[row.outcome],
    });
  }
  for (const { logicalId, resourceType, physicalId, idFromSecret, reason } of left) {
    if (alreadyWarned.has(logicalId)) continue;
    alreadyWarned.add(logicalId);
    logger.warn(
      safeMsg`--migrate-from-cloudformation: ${logicalIdShown(logicalId)} (${resourceTypeShown(resourceType)}, ` +
        safeMsg`${idFromSecret ? SECRET_MASK : String(displayPhysicalId(resourceType, physicalId))}) ` +
        safeMsg`in ${stackLabel} was removed from the code ` +
        safeMsg`after the last 'cdk deploy', and cdkd cannot adopt it because ${reason}. The next 'cdk deploy' ` +
        `would have deleted it; after the CloudFormation stack is retired it stays in AWS, managed by ` +
        `neither CloudFormation nor cdkd. Delete it yourself if you no longer need it.`
    );
  }
  const kept = plan.adoptable.filter(
    (r) =>
      r.policyMayBeInjected === true &&
      rows.some((row) => row.logicalId === r.logicalId && row.outcome === 'imported') &&
      !alreadyWarned.has(`retain:${r.logicalId}`)
  );
  for (const r of kept) alreadyWarned.add(`retain:${r.logicalId}`);
  if (kept.length > 0) {
    logger.warn(
      safeMsg`--migrate-from-cloudformation: ${stackLabel} already carries the Retain policy an earlier ` +
        safeMsg`migration run added, so cdkd records Retain for ${kept.map((r) => logicalIdShown(r.logicalId)).join(', ')}, ` +
        `which the code removed: the next 'cdkd deploy' drops each from state and keeps it in AWS. ` +
        `Delete them yourself if their own DeletionPolicy would have deleted them.`
    );
  }
  return left.length;
}

export function unmanagedTemplateRows(
  resources: readonly { logicalId: string }[],
  rows: readonly ImportRow[],
  held: ReadonlyMap<string, string>
): number {
  const imported = new Set(rows.filter((r) => r.outcome === 'imported').map((r) => r.logicalId));
  return resources.filter((r) => held.has(r.logicalId) && !imported.has(r.logicalId)).length;
}

export function withSettledDependsOn(
  template: CloudFormationTemplate,
  adoptable: readonly DeployedOnlyResource[]
): CloudFormationTemplate {
  const resources: Record<string, TemplateResource> = {};
  for (const [logicalId, resource] of Object.entries(template.Resources)) {
    defineOwnKey(resources, logicalId, resource);
  }
  for (const { logicalId, resource } of adoptable) {
    if (!hasOwn(resources, logicalId)) continue;
    const next = { ...resources[logicalId]! };
    if (resource.DependsOn === undefined) delete next.DependsOn;
    else next.DependsOn = resource.DependsOn;
    defineOwnKey(resources, logicalId, next);
  }
  return { ...template, Resources: resources };
}
