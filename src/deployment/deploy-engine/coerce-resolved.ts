import type { DeployEngine } from '../deploy-engine.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { markRefusedBeforeApplying } from '../prior-attempt-scope.js';
import {
  buildScalarRefusalLine,
  scalarRefusalError,
} from '../../provisioning/schema-scalar-coerce.js';
import { convertReplayedScalars, convertScalars, numberParameterText } from '../scalar-coerce.js';
import type { CloudFormationTemplate } from '../../types/resource.js';

/**
 * The secrets a deploy-side bag may hold: this resolution's recorded pairs,
 * the run's `NoEcho` values, and a nested child's inherited ones. Every
 * engine-side conversion (resolved bag, record comparison, #2790 refusal) reads
 * the same corpora.
 */
export function deploySecretCorpora(
  engine: DeployEngine,
  recordedSecretValues: RecordedSecretValues | undefined
): ReadonlyArray<RecordedSecretValues | undefined> {
  return [
    recordedSecretValues,
    engine.secretsRun.fingerprintNoEchoValues,
    engine.secretsRun.noEchoSplitPieces,
    engine.options.inheritedSecrets,
  ];
}

/**
 * The ONE place a resource's resolved properties are converted to their
 * schema's scalar types (go-to-k/cdkd#7896), called right after
 * `resolver.resolve` by the CREATE path (`create.ts`) and the UPDATE path
 * (`update/resolve-inputs.ts`), whose bag every replacement route (delete-first,
 * create-first, `--replace`, the update-failure fallback) provisions from.
 * Runs after resolution because a `Ref` to a `Number` parameter, or any
 * intrinsic, yields its value only then.
 *
 * The converted bag is what the provider receives AND what state records, so
 * the record holds what AWS was sent and `cdkd drift` compares like with like;
 * the diff converts both of its sides through the same helper
 * (`analyzer/diff-calculator/calculate-diff.ts`), so a record written before
 * this conversion compares equal to the converted template.
 *
 * A key a secret may have served is left as resolved: the state redaction
 * finds a secret by its TEXT, which a conversion to a number would hide.
 * A value CloudFormation would refuse is refused here, before the provider
 * runs, naming the member and its expected type, never the value.
 */
export async function coerceResolvedProperties(
  engine: DeployEngine,
  logicalId: string,
  resourceType: string,
  resolvedProps: Record<string, unknown>,
  recordedSecretValues: RecordedSecretValues | undefined,
  source: { template: CloudFormationTemplate | undefined; desiredProps: Record<string, unknown> }
): Promise<Record<string, unknown>> {
  const { properties, coerced, refusals } = await convertScalars(resourceType, resolvedProps, {
    secretCorpora: deploySecretCorpora(engine, recordedSecretValues),
    numberParameters: {
      template: source.desiredProps,
      text: numberParameterText(source.template, engine.options.parameters),
      ...(engine.noEchoRun.noEchoConditions !== undefined && {
        conditions: engine.noEchoRun.noEchoConditions,
      }),
    },
  });
  if (refusals.length > 0) {
    const cause = scalarRefusalError(
      refusals.map((refusal) => buildScalarRefusalLine(logicalId, refusal)),
      'resolved'
    );
    throw markRefusedBeforeApplying(
      markNonRetryable(
        new ProvisioningError(cause.message, resourceType, logicalId, undefined, cause)
      )
    );
  }
  if (coerced.length > 0) {
    engine.logger.debug(
      safeMsg`${logicalId} (${resourceType}): converted to the schema's scalar type, as CloudFormation does: ${coerced.join(', ')}`
    );
  }
  return properties;
}

/**
 * go-to-k/cdkd#8016: the deploy update's PREVIOUS bag as the provider is
 * handed it, in its schema's scalar types like the desired side (a record an
 * older cdkd wrote as the template spelled it, `'True'`, otherwise reaches a
 * provider reading only `true`). Never refused: the record is what AWS was
 * sent. Only the provider's copy; every other reader keeps the record.
 */
export async function previousAsSent(
  engine: DeployEngine,
  resourceType: string,
  previous: Record<string, unknown>,
  recordedSecretValues: RecordedSecretValues | undefined
): Promise<Record<string, unknown>> {
  return convertReplayedScalars(
    resourceType,
    previous,
    deploySecretCorpora(engine, recordedSecretValues)
  );
}
