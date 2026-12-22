/** Where a template reads a create-only credential of another resource: positions, never values. */
import { createOnlyCredentialAttributesOf } from '../provisioning/create-only-credential-attributes.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { credentialReadSites } from './create-only-credential-reads.js';

export interface CredentialRead {
  producer: string;
  attribute: string;
  /** The property path holding exactly the credential; absent when it is composed or in a list. */
  path?: string[];
  /** The top-level property the read is under. */
  property?: string;
}

export interface TemplateEvaluation {
  conditions?: Readonly<Record<string, boolean>> | undefined;
  parameters?: Readonly<Record<string, unknown>> | undefined;
}

function resourcesOf(
  template: CloudFormationTemplate | undefined
): Record<string, unknown> | undefined {
  const resources = template?.Resources as Record<string, unknown> | undefined;
  return resources !== null && typeof resources === 'object' ? resources : undefined;
}

function credentialsOf(
  template: CloudFormationTemplate | undefined,
  logicalId: string
): readonly string[] {
  const resources = resourcesOf(template);
  if (resources === undefined || !Object.hasOwn(resources, logicalId)) return [];
  const type = (resources[logicalId] as { Type?: unknown } | null)?.Type;
  return createOnlyCredentialAttributesOf(typeof type === 'string' ? type : undefined);
}

function readsIn(
  template: CloudFormationTemplate | undefined,
  value: unknown,
  evaluation: TemplateEvaluation
): CredentialRead[] {
  return credentialReadSites(value, {
    conditions: evaluation.conditions,
    parameters: evaluation.parameters,
    credentialsOf: (id) => credentialsOf(template, id),
  }).map((site) => ({
    producer: site.producer,
    attribute: site.attribute,
    ...(site.bare && { path: [...site.path] }),
    ...(typeof site.path[0] === 'string' && site.path[0] !== '*' && { property: site.path[0] }),
  }));
}

/** The credential reads of `logicalId`'s properties (empty for none); `undefined` without its definition. */
export function credentialReadsOf(
  template: CloudFormationTemplate | undefined,
  logicalId: string,
  evaluation: TemplateEvaluation = {}
): CredentialRead[] | undefined {
  const resources = resourcesOf(template);
  if (resources === undefined || !Object.hasOwn(resources, logicalId)) return undefined;
  const definition = resources[logicalId] as { Properties?: unknown } | null;
  return readsIn(template, definition?.Properties, evaluation);
}

/** A `Condition` the evaluation proves false: such a resource or Output is not provisioned. */
function conditionedOff(entry: unknown, evaluation: TemplateEvaluation): boolean {
  const condition = (entry as { Condition?: unknown } | null)?.Condition;
  return typeof condition === 'string' && evaluation.conditions?.[condition] === false;
}

/** Whether any resource of `template` reads a create-only credential of `producer`. */
export function templateReadsCredentialOf(
  template: CloudFormationTemplate | undefined,
  producer: string,
  evaluation: TemplateEvaluation = {}
): boolean {
  const resources = resourcesOf(template);
  if (resources === undefined) return false;
  return (
    Object.keys(resources).some(
      (id) =>
        id !== producer &&
        !conditionedOff(resources[id], evaluation) &&
        (credentialReadsOf(template, id, evaluation) ?? []).some((r) => r.producer === producer)
    ) || outputsReadingCredentialOf(template, producer, evaluation).length > 0
  );
}

/** The names of `template`'s Outputs that read a create-only credential of `producer`. */
export function outputsReadingCredentialOf(
  template: CloudFormationTemplate | undefined,
  producer: string,
  evaluation: TemplateEvaluation = {}
): string[] {
  const outputs = (template as { Outputs?: unknown } | undefined)?.Outputs;
  if (outputs === null || typeof outputs !== 'object') return [];
  return Object.entries(outputs as Record<string, unknown>)
    .filter(
      ([, output]) =>
        !conditionedOff(output, evaluation) &&
        readsIn(
          template,
          { Value: (output as { Value?: unknown } | null)?.Value },
          evaluation
        ).some((r) => r.producer === producer)
    )
    .map(([name]) => name)
    .sort();
}

/** The journal field for a failed UPDATE of `logicalId`: always present when the template has it. */
export function credentialReadsField(
  template: CloudFormationTemplate | undefined,
  logicalId: string,
  evaluation: TemplateEvaluation = {}
): { credentialReads?: CredentialRead[] } {
  const reads = credentialReadsOf(template, logicalId, evaluation);
  return reads === undefined ? {} : { credentialReads: reads };
}

/** The journaled field, or `undefined` when absent or malformed. A list index is never a position. */
export function journaledCredentialReads(op: {
  credentialReads?: unknown;
}): CredentialRead[] | undefined {
  const field = op.credentialReads;
  if (!Array.isArray(field)) return undefined;
  const reads: CredentialRead[] = [];
  for (const entry of field as unknown[]) {
    if (entry === null || typeof entry !== 'object') return undefined;
    const { producer, attribute, path, property } = entry as Record<string, unknown>;
    if (typeof producer !== 'string' || typeof attribute !== 'string') return undefined;
    if (path !== undefined && !(Array.isArray(path) && path.every((s) => typeof s === 'string'))) {
      return undefined;
    }
    if (property !== undefined && typeof property !== 'string') return undefined;
    reads.push({
      producer,
      attribute,
      ...(path !== undefined && { path: path as string[] }),
      ...(property !== undefined && { property }),
    });
  }
  return reads;
}
