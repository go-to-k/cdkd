/**
 * Digest the pre-resolution template on both deploy and diff: resolved values would mismatch and
 * could put secrets into state.
 */

import { createHash } from 'node:crypto';
import type { CloudFormationTemplate, TemplateOutput } from '../types/resource.js';
import { declaresNoEcho } from '../deployment/noecho-declared.js';

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      // Null prototype: a `__proto__` template key must not vanish from the digest.
      const sorted: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[k] = (v as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return v;
  });
}

const NO_ECHO_DEFAULT_MASK = '<cdkd:noecho-default>';

/** NoEcho defaults are hashed as a constant so state.json gives no oracle for guessing them. */
function withNoEchoDefaultsMasked(parameters: unknown): unknown {
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return parameters;
  }
  const masked: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [name, decl] of Object.entries(parameters as Record<string, unknown>)) {
    const body = decl as Record<string, unknown> | null;
    masked[name] =
      typeof body === 'object' && body !== null && declaresNoEcho(body) && 'Default' in body
        ? { ...body, Default: NO_ECHO_DEFAULT_MASK }
        : decl;
  }
  return masked;
}

export function skippedOutputDigest(template: CloudFormationTemplate, outputKey: string): string {
  // Null prototype: a `__proto__` section must not vanish from the digest.
  const sections: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [section, body] of Object.entries(template)) {
    if (section === 'Resources' || section === 'Outputs') continue;
    sections[section] = section === 'Parameters' ? withNoEchoDefaultsMasked(body) : body;
  }
  const entry = template.Outputs?.[outputKey];
  return createHash('sha256')
    .update(canonicalJson({ output: entry, template: sections }))
    .digest('hex');
}

export function collectSkippedOutputs(
  template: CloudFormationTemplate,
  resolvedOutputs: Record<string, unknown>
): Record<string, string> | undefined {
  let record: Record<string, string> | undefined;
  for (const [outputKey, value] of Object.entries(resolvedOutputs)) {
    if (value !== undefined) continue;
    // Null prototype: an Output named `__proto__` must not be dropped.
    record ??= Object.create(null) as Record<string, string>;
    record[outputKey] = skippedOutputDigest(template, outputKey);
  }
  return record;
}

/**
 * Deliberately a superset: an extra id only un-binds a record, while a missed one hides a diff
 * row.
 */
export function referencedLogicalIds(entry: TemplateOutput | undefined): Set<string> {
  const ids = new Set<string>();
  const addName = (name: string): void => {
    const logicalId = name.split('.')[0];
    if (logicalId !== undefined && logicalId !== '' && !logicalId.startsWith('AWS::')) {
      ids.add(logicalId);
    }
  };
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const obj = value as Record<string, unknown>;
    if (typeof obj['Ref'] === 'string') addName(obj['Ref']);
    const getAtt = obj['Fn::GetAtt'];
    if (typeof getAtt === 'string') {
      // Keeps a dotless GetAtt too: dropping a reference would wrongly leave a record bound.
      addName(getAtt);
    } else if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') {
      addName(getAtt[0]);
    }
    for (const [key, nested] of Object.entries(obj)) {
      if (key === 'Fn::Sub') {
        walkSub(nested);
        continue;
      }
      walk(nested);
    }
  };
  /**
   * Walk only the Fn::Sub variable map's values: a variable named `Ref` must not read as a Ref
   * intrinsic.
   */
  const walkSub = (sub: unknown): void => {
    const isPair = Array.isArray(sub);
    const subTemplate = typeof sub === 'string' ? sub : isPair ? sub[0] : undefined;
    const variableMap =
      isPair && sub[1] !== null && typeof sub[1] === 'object'
        ? (sub[1] as Record<string, unknown>)
        : undefined;
    if (typeof subTemplate === 'string') {
      // Match the complete placeholder, as resolveSub does: a declared `A` does not shadow
      // `${A.Arn}`.
      const declaredVars = new Set(variableMap === undefined ? [] : Object.keys(variableMap));
      for (const [, placeholder] of subTemplate.matchAll(/\$\{([^}]*)\}/g)) {
        if (placeholder === undefined || placeholder.startsWith('!')) continue;
        if (declaredVars.has(placeholder)) continue;
        addName(placeholder);
      }
    }
    if (isPair) {
      for (const [index, element] of sub.entries()) {
        if (index === 1) {
          if (variableMap !== undefined) {
            for (const declared of Object.values(variableMap)) walk(declared);
          }
          continue;
        }
        walk(element);
      }
    } else {
      walk(sub);
    }
  };
  walk(entry);
  return ids;
}

export function bindingSkippedOutputs(
  pristineTemplate: CloudFormationTemplate,
  record: Record<string, string> | undefined,
  changedLogicalIds?: ReadonlySet<string>
): Set<string> {
  const binding = new Set<string>();
  if (record === null || record === undefined) return binding;
  const declared = pristineTemplate.Outputs ?? {};
  for (const [outputKey, digest] of Object.entries(record)) {
    if (!Object.prototype.hasOwnProperty.call(declared, outputKey)) continue;
    const entry = declared[outputKey];
    if (digest !== skippedOutputDigest(pristineTemplate, outputKey)) continue;
    if (
      changedLogicalIds !== undefined &&
      [...referencedLogicalIds(entry)].some((id) => changedLogicalIds.has(id))
    ) {
      continue;
    }
    binding.add(outputKey);
  }
  return binding;
}

export function skippedOutputsEqual(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined
): boolean {
  // Empty, absent and null (hand-edited state) records are all equal.
  const aKeys = a === null || a === undefined ? [] : Object.keys(a);
  const bKeys = b === null || b === undefined ? [] : Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (k) => Object.prototype.hasOwnProperty.call(b as object, k) && a?.[k] === b?.[k]
  );
}
