/**
 * Where a resource's template properties read a create-only credential
 * (`create-only-credential-attributes.ts`) of another resource. Positions
 * only, never a value: the rollback reads a failed reader's live value at a
 * bare position to tell whether its update landed.
 */
import { createOnlyCredentialAttributesOf } from '../provisioning/create-only-credential-attributes.js';
import type { CloudFormationTemplate } from '../types/resource.js';

export interface CredentialRead {
  producer: string;
  attribute: string;
  /** The property path holding exactly the credential; absent when another value surrounds it. */
  path?: (string | number)[];
}

const SUB_REFERENCE = /\$\{([^}!][^}]*)\}/g;

function typeOf(template: CloudFormationTemplate, logicalId: string): string | undefined {
  const resources = template.Resources as Record<string, unknown> | undefined;
  if (resources === null || typeof resources !== 'object' || !Object.hasOwn(resources, logicalId)) {
    return undefined;
  }
  const type = (resources[logicalId] as { Type?: unknown } | null)?.Type;
  return typeof type === 'string' ? type : undefined;
}

function getAttTarget(
  value: unknown
): { producer: string; attribute: string | undefined } | undefined {
  if (typeof value === 'string') {
    const dot = value.indexOf('.');
    return dot > 0 ? { producer: value.slice(0, dot), attribute: value.slice(dot + 1) } : undefined;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return { producer: value[0], attribute: typeof value[1] === 'string' ? value[1] : undefined };
  }
  return undefined;
}

/** The credential reads of `logicalId`'s properties (empty for none); `undefined` without its definition. */
export function credentialReadsOf(
  template: CloudFormationTemplate | undefined,
  logicalId: string
): CredentialRead[] | undefined {
  const resources = template?.Resources as Record<string, unknown> | undefined;
  if (resources === null || typeof resources !== 'object' || !Object.hasOwn(resources, logicalId)) {
    return undefined;
  }
  const definition = resources[logicalId] as { Properties?: unknown } | null;
  const reads: CredentialRead[] = [];
  const note = (
    producer: string,
    attribute: string | undefined,
    path: (string | number)[] | undefined
  ): void => {
    const credentials = createOnlyCredentialAttributesOf(typeOf(template!, producer));
    if (credentials.length === 0) return;
    // An attribute name an intrinsic computes may name the credential.
    for (const name of attribute === undefined ? credentials : [attribute]) {
      if (!credentials.includes(name)) continue;
      reads.push({ producer, attribute: name, ...(path !== undefined && { path: [...path] }) });
    }
  };
  const walk = (node: unknown, path: (string | number)[] | undefined): void => {
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, path === undefined ? undefined : [...path, i]));
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const keys = Object.keys(node);
    const record = node as Record<string, unknown>;
    if (keys.length === 1 && keys[0] === 'Fn::GetAtt') {
      const target = getAttTarget(record['Fn::GetAtt']);
      if (target !== undefined) note(target.producer, target.attribute, path);
      walk(record['Fn::GetAtt'], undefined);
      return;
    }
    for (const key of keys) {
      if (key === 'Fn::Sub') {
        const body = record[key];
        const text = typeof body === 'string' ? body : Array.isArray(body) ? body[0] : undefined;
        if (typeof text === 'string') {
          for (const match of text.matchAll(SUB_REFERENCE)) {
            const target = getAttTarget(match[1]!.trim());
            if (target !== undefined) note(target.producer, target.attribute, undefined);
          }
        }
        walk(body, undefined);
        continue;
      }
      // Under any other intrinsic the leaf is a function of the credential, not the credential.
      const intrinsic = key === 'Ref' || key.startsWith('Fn::');
      walk(record[key], intrinsic || path === undefined ? undefined : [...path, key]);
    }
  };
  walk(definition?.Properties, []);
  return reads;
}

/** Whether any resource of `template` reads a create-only credential of `producer`. */
export function templateReadsCredentialOf(
  template: CloudFormationTemplate | undefined,
  producer: string
): boolean {
  const resources = template?.Resources as Record<string, unknown> | undefined;
  if (resources === null || typeof resources !== 'object') return false;
  return Object.keys(resources).some(
    (id) =>
      id !== producer &&
      (credentialReadsOf(template, id) ?? []).some((r) => r.producer === producer)
  );
}

/** The journal field for a failed UPDATE of `logicalId`: always present when the template has it. */
export function credentialReadsField(
  template: CloudFormationTemplate | undefined,
  logicalId: string
): { credentialReads?: CredentialRead[] } {
  const reads = credentialReadsOf(template, logicalId);
  return reads === undefined ? {} : { credentialReads: reads };
}

/** The journaled field, or `undefined` when absent or malformed. */
export function journaledCredentialReads(op: {
  credentialReads?: unknown;
}): CredentialRead[] | undefined {
  const field = op.credentialReads;
  if (!Array.isArray(field)) return undefined;
  const reads: CredentialRead[] = [];
  for (const entry of field as unknown[]) {
    if (entry === null || typeof entry !== 'object') return undefined;
    const { producer, attribute, path } = entry as Record<string, unknown>;
    if (typeof producer !== 'string' || typeof attribute !== 'string') return undefined;
    if (
      path !== undefined &&
      !(Array.isArray(path) && path.every((s) => typeof s === 'string' || typeof s === 'number'))
    ) {
      return undefined;
    }
    reads.push({
      producer,
      attribute,
      ...(path !== undefined && { path: path as (string | number)[] }),
    });
  }
  return reads;
}
