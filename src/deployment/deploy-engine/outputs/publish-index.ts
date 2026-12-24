import { maskCreateOnlyCredentialCopies } from '../../secret-redaction/create-only-credential-copies.js';
import { importableOutputs, type StackState } from '../../../types/state.js';
import type { ExportIndexStore } from '../../../state/export-index-store.js';
import { redactOutputs, type MaskingDeps } from '../masking.js';
import type { OutputsRunState } from './run-state.js';

/** Call only after the state save that persisted `state`: the index must never lead state. */
export async function publishStackExports(
  store: ExportIndexStore,
  deps: { maskingDeps: MaskingDeps; outputsRun: OutputsRunState },
  stackName: string,
  region: string,
  state: StackState
): Promise<void> {
  await store.updateForStack(
    stackName,
    region,
    // Exports only: indexing every output would let a plain Output shadow a real export. Redact
    // again: a drain can record a secret after the outputs pass.
    importableOutputs(
      maskCreateOnlyCredentialCopies(state.resources, {
        ...state,
        outputs: redactOutputs(deps.maskingDeps, state.outputs),
      })
    ),
    state,
    deps.outputsRun.importedCredentialNeedles()
  );
}
