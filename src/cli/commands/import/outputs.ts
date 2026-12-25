import { DagBuilder } from '../../../analyzer/dag-builder.js';
import { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import { DeployEngine } from '../../../deployment/deploy-engine.js';
import {
  type ImportedOutputs,
  recordOutputsOfImportedRecord,
} from '../../../deployment/deploy-engine/outputs/imported-record.js';
import { persistCrossStackReads } from './resolve-properties.js';
import type { ExportIndexStore } from '../../../state/export-index-store.js';
import type { LockManager } from '../../../state/lock-manager.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { DeployEngineOptions } from '../../../deployment/deploy-engine/options.js';
import type { StackState } from '../../../types/state.js';
import type { Logger } from '../../../types/config.js';

export type { ImportedOutputs };

export interface ImportedOutputsDeps {
  stateBackend: S3StateBackend;
  lockManager: LockManager;
  providerRegistry: ProviderRegistry;
  exportIndexStore: ExportIndexStore | undefined;
  logger: Pick<Logger, 'warn' | 'debug'>;
}

/**
 * Records the template's Outputs on the imported record through the deploy engine's own outputs
 * pass. Never throws.
 */
export async function recordImportedOutputs(
  deps: ImportedOutputsDeps,
  stackName: string,
  region: string,
  template: CloudFormationTemplate,
  stackState: StackState,
  existingState: StackState | null,
  deployedTemplate?: CloudFormationTemplate,
  nestedTemplates?: Readonly<Record<string, string>>,
  /** A nested child's: the parameters its parent passes. */
  child?: Pick<DeployEngineOptions, 'parameters'>
): Promise<ImportedOutputs> {
  const engine = new DeployEngine(
    deps.stateBackend,
    deps.lockManager,
    new DagBuilder({ quiet: true }),
    new DiffCalculator(),
    deps.providerRegistry,
    { ...child },
    region,
    deps.exportIndexStore
  );
  return recordOutputsOfImportedRecord(engine, {
    stackName,
    region,
    template,
    stackState,
    existingState,
    deployedTemplate,
    nestedTemplates,
    exportIndexStore: deps.exportIndexStore,
    logger: deps.logger,
    persistReads: (imports, outputReads, secrets) =>
      persistCrossStackReads(stackState, imports, outputReads, secrets),
  });
}
