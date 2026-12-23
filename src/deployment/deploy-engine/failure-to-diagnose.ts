import type { DeployEngine } from '../deploy-engine.js';
import {
  type FailureToDiagnose,
  diagnosisTargetOf,
  failedPhysicalId,
} from '../diagnosis/target.js';
import { isNameCollisionErrorFrom } from '../retryable-errors.js';
import { holdsStackSecret } from './masking.js';

/** Never throws: it runs while the resource's own error is being reported. */
export function failureToDiagnoseOf(
  engine: DeployEngine,
  failed: {
    logicalId: string;
    resourceType: string;
    /** Undefined for a replacement too: the recorded id names the old resource. */
    recordedPhysicalId: string | undefined;
    startedAt: number;
    error: unknown;
    message: string;
  }
): FailureToDiagnose | undefined {
  try {
    // The resource holding the name is not this stack's.
    if (isNameCollisionErrorFrom(failed.error, failed.logicalId)) return undefined;
    // How ECS answers a create whose name another service holds.
    if (
      failed.resourceType === 'AWS::ECS::Service' &&
      /creation of service was not idempotent/i.test(failed.message)
    ) {
      return undefined;
    }
    const target = diagnosisTargetOf(
      failed.resourceType,
      engine.attemptedResolvedProps.get(failed.logicalId),
      failedPhysicalId(failed.error, failed.logicalId) ?? failed.recordedPhysicalId,
      (value) => !holdsStackSecret(engine.secretsRun, [engine.options.inheritedSecrets], value)
    );
    if (target === undefined) return undefined;
    return {
      logicalId: failed.logicalId,
      resourceType: failed.resourceType,
      target,
      startedAt: failed.startedAt,
      failedAt: Date.now(),
      message: failed.message,
    };
  } catch {
    return undefined;
  }
}
