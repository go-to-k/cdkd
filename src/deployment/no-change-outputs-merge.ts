/**
 * A merge must not add a bag's first secret expression beside carried values: diff would treat the
 * whole bag as redacted, hiding old plaintext.
 */

import { mentionsDynamicReferenceTo } from './secret-redaction/recorded-secrecy.js';
import type { TemplateOutput } from '../types/resource.js';

/** Plain `ssm:` is excluded: a String parameter is public and persisted resolved. */
export function isSecretBearingReferenceString(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return (
    mentionsDynamicReferenceTo(value, 'secretsmanager') ||
    mentionsDynamicReferenceTo(value, 'ssm-secure')
  );
}

/**
 * Unlike isSecretBearingReferenceString, plain `ssm` counts: a redacted bag keeps that token only
 * for a SecureString.
 */
export function bagHoldsSecretExpression(bag: Record<string, unknown> | null | undefined): boolean {
  if (bag === undefined || bag === null) return false;
  return Object.values(bag).some(
    (value) =>
      isSecretBearingReferenceString(value) ||
      (typeof value === 'string' && mentionsDynamicReferenceTo(value, 'ssm'))
  );
}

export type NoChangeOutputsKeptReason = 'intrinsic-export-name' | 'mixed-generation';

export type NoChangeOutputsMerge =
  | {
      kind: 'merged';
      outputs: Record<string, unknown>;
      exportNames: string[];
      carriedKeys: string[];
      refusedAliases: Array<{ outputKey: string; exportName: string; reason: string }>;
    }
  | { kind: 'kept'; reason: NoChangeOutputsKeptReason };

export interface NoChangeOutputsMergeInput {
  persisted: Record<string, unknown>;
  /**
   * An unresolved output is present as `undefined`; a condition-suppressed or deleted one is
   * absent.
   */
  resolved: Record<string, unknown>;
  declaredOutputs: Record<string, TemplateOutput> | undefined;
  previousExportNames: ReadonlySet<string>;
  resolvedExportNames: readonly string[];
  refusesCarriedAlias: (outputKey: string, exportName: string) => string | undefined;
}

function hasOwn(bag: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(bag, key);
}

export function mergeNoChangeOutputs(input: NoChangeOutputsMergeInput): NoChangeOutputsMerge {
  const {
    persisted,
    resolved,
    declaredOutputs,
    previousExportNames,
    resolvedExportNames,
    refusesCarriedAlias,
  } = input;
  const failedKeys = Object.keys(resolved).filter((key) => resolved[key] === undefined);

  const exportNameOf = (outputKey: string): unknown =>
    declaredOutputs !== undefined && hasOwn(declaredOutputs, outputKey)
      ? (declaredOutputs[outputKey]?.Export?.Name as unknown)
      : undefined;

  for (const outputKey of failedKeys) {
    const exportName = exportNameOf(outputKey);
    if (exportName !== null && typeof exportName === 'object' && hasOwn(persisted, outputKey)) {
      return { kind: 'kept', reason: 'intrinsic-export-name' };
    }
  }

  const outputs = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(resolved)) {
    if (value !== undefined) outputs[key] = value;
  }

  const carriedKeys: string[] = [];
  const exportNames = [...resolvedExportNames];
  const addExport = (name: string): void => {
    exportNames.push(name);
  };
  const refusedAliases: Array<{ outputKey: string; exportName: string; reason: string }> = [];
  const carryAllowed = (outputKey: string, exportName: string): boolean => {
    const reason = refusesCarriedAlias(outputKey, exportName);
    if (reason === undefined) return true;
    refusedAliases.push({ outputKey, exportName, reason });
    return false;
  };
  for (const outputKey of failedKeys) {
    const exportName = exportNameOf(outputKey);
    if (hasOwn(persisted, outputKey)) {
      outputs[outputKey] = persisted[outputKey];
      carriedKeys.push(outputKey);
      if (
        exportName === outputKey &&
        previousExportNames.has(outputKey) &&
        carryAllowed(outputKey, outputKey)
      ) {
        addExport(outputKey);
      }
    }
    if (typeof exportName !== 'string') continue;
    if (
      previousExportNames.has(exportName) &&
      hasOwn(persisted, exportName) &&
      !hasOwn(resolved, exportName) &&
      !hasOwn(outputs, exportName) &&
      carryAllowed(outputKey, exportName)
    ) {
      outputs[exportName] = persisted[exportName];
      carriedKeys.push(exportName);
      addExport(exportName);
    }
  }

  if (
    carriedKeys.length > 0 &&
    bagHoldsSecretExpression(outputs) &&
    !bagHoldsSecretExpression(persisted)
  ) {
    return { kind: 'kept', reason: 'mixed-generation' };
  }

  return { kind: 'merged', outputs, exportNames, carriedKeys, refusedAliases };
}

export function keptWholeReasonText(reason: NoChangeOutputsKeptReason): string {
  switch (reason) {
    case 'intrinsic-export-name':
      return (
        'An unresolved output declares an intrinsic Export.Name, so the export key it ' +
        'published before cannot be identified and carried.'
      );
    case 'mixed-generation':
      return (
        'Persisting only the outputs that resolved would put a redacted secret reference ' +
        'beside a carried value in a bag that held none, which would make that value read ' +
        'as redacted.'
      );
  }
}
