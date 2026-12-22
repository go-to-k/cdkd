/** Which create-only credentials of other resources a template reads: names, never values. */
import { createOnlyCredentialAttributesOf } from '../provisioning/create-only-credential-attributes.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { credentialReadSites } from './create-only-credential-reads.js';

export interface CredentialRead {
  producer: string;
  attribute: string;
}

interface TemplateEvaluation {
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
  const seen = new Set<string>();
  const reads: CredentialRead[] = [];
  for (const site of credentialReadSites(value, {
    conditions: evaluation.conditions,
    parameters: evaluation.parameters,
    credentialsOf: (id) => credentialsOf(template, id),
  })) {
    const key = JSON.stringify([site.producer, site.attribute]);
    if (seen.has(key)) continue;
    seen.add(key);
    reads.push({ producer: site.producer, attribute: site.attribute });
  }
  return reads;
}

/** `logicalId`'s credential reads (empty for none); `undefined` without its definition. */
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

/** A `Condition` the evaluation proves false: such an Output is not provisioned. */
function conditionedOff(entry: unknown, evaluation: TemplateEvaluation): boolean {
  const condition = (entry as { Condition?: unknown } | null)?.Condition;
  return typeof condition === 'string' && evaluation.conditions?.[condition] === false;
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

/**
 * The journal field for a failed or in-flight op of `logicalId`: its template's reads, `[]` for a
 * DELETE (it sends nothing), absent when the template lacks its definition (unknown).
 */
export function credentialReadsField(
  template: CloudFormationTemplate | undefined,
  logicalId: string,
  changeType: 'CREATE' | 'UPDATE' | 'DELETE',
  evaluation: TemplateEvaluation = {}
): { credentialReads?: CredentialRead[] } {
  if (changeType === 'DELETE') return { credentialReads: [] };
  const reads = credentialReadsOf(template, logicalId, evaluation);
  return reads === undefined ? {} : { credentialReads: reads };
}

/** The journaled field, `undefined` when absent or malformed. */
export function journaledCredentialReads(op: {
  credentialReads?: unknown;
}): CredentialRead[] | undefined {
  const field = op.credentialReads;
  if (!Array.isArray(field)) return undefined;
  const reads: CredentialRead[] = [];
  for (const entry of field as unknown[]) {
    if (entry === null || typeof entry !== 'object') return undefined;
    const { producer, attribute } = entry as Record<string, unknown>;
    // A logical id is alphanumeric; anything else names no producer cdkd can rule out.
    if (typeof producer !== 'string' || !/^[A-Za-z0-9]+$/.test(producer)) return undefined;
    if (typeof attribute !== 'string' || attribute === '') return undefined;
    reads.push({ producer, attribute });
  }
  return reads;
}
